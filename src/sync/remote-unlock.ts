// Orchestration for Paranoid-Mode remote unlock & wipe: device identity, the
// MAC-authenticated device registry, and mailbox/credential plumbing. Pure crypto
// lives in ./remote-unlock-crypto; this module is the db + backend glue.

import { db } from '../db';
import type { LocalSettings, RemoteApproverInfo } from '../db/models';
import {
  generateIdentityKeys, publicIdentityOf, registryMac, verifyRegistryMac,
  registryEntryBytes, identityFingerprint, type DeviceIdentity, type PublicIdentity,
} from './remote-unlock-crypto';
import { getFile, putFile, deleteFile, getFileConditional, type ConditionalFile } from './github-api';
import {
  eciesEncryptTo, eciesDecrypt, signPayload, verifyPayload, verificationCode,
  b64encode, b64decode, type EciesBlob,
  hpkeSealTo, hpkeOpenWith, isHpkeBlob, requestPskFromRuk, CAP_HPKE, type HpkeBlob,
} from './remote-unlock-crypto';
import { encryptBlob, decryptBlob, markLegacyWriteKey } from './crypto';
import { ctx } from '../crypto/envelope';
import { importKekFromBytes } from '../db/vault-crypto';
import { isParanoidFlagSet } from '../db/paranoid-flag';
import { wrapDekWithRuk, stageNextRuk, promoteNextRuk, getStagedRukRaw, unlockWithRemoteKey, clearRemoteUnlock, getVaultSecrets, getRukRaw, isRemoteUnlockEnrolled, isUnlocked, setRemoteApprovers } from '../db/vault';
export { isRemoteUnlockEnrolled } from '../db/vault'; // re-exported so the UI imports it from one place
import { getCachedSalt } from './crypto';
import { keyringBits, keyringOf, isKeyringSalt, HPKE_PSK_LABEL } from '../crypto/keys';
import { isRotationInFlight } from './rotation-state';
import { deriveRegistryMacKey, deriveRegistrySealKey } from './remote-unlock-crypto';
import { recordError } from '../lib/diagnostics';
import { requestDefaultBranchSquash } from './history-compaction';

// --- Mailbox file paths (live in the existing sync repo) ---
export const REGISTRY_PATH = 'gtd25-devices.json';
export const unlockReqPath = (deviceId: string): string => `gtd25-unlock-req-${deviceId}.json`;
export const unlockRespPath = (deviceId: string): string => `gtd25-unlock-resp-${deviceId}.json`;
export const cmdPath = (deviceId: string): string => `gtd25-cmd-${deviceId}.json`;
export const wipeStatusPath = (deviceId: string): string => `gtd25-wipe-status-${deviceId}.json`;

// --- Device identity (persisted plaintext in localSettings) ---

/** Return this device's identity keypairs, generating + persisting them on first use. */
export async function ensureDeviceIdentity(): Promise<DeviceIdentity> {
  const local = await db.localSettings.get('local');
  if (local?.deviceIdentity) return local.deviceIdentity;
  const identity = await generateIdentityKeys();
  // Two tabs generating at once: the first write wins and both return it (one
  // used to publish its keys while the other's were stored, and invites sent
  // to the published ones never opened).
  return db.transaction('rw', db.localSettings, async () => {
    const now = await db.localSettings.get('local');
    if (now?.deviceIdentity) return now.deviceIdentity;
    await db.localSettings.update('local', { deviceIdentity: identity });
    return identity;
  });
}

function defaultDeviceName(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/Android/i.test(ua)) return 'Android phone';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iPhone/iPad';
  if (/Macintosh|Mac OS/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'Windows PC';
  if (/Linux/i.test(ua)) return 'Linux';
  return 'This device';
}

export async function getDeviceName(): Promise<string> {
  const local = await db.localSettings.get('local');
  return local?.deviceName || defaultDeviceName();
}
export async function setDeviceName(name: string): Promise<void> {
  await db.localSettings.update('local', { deviceName: name.trim() || defaultDeviceName() });
}

/**
 * The plaintext PAT usable while the vault is LOCKED, for the mailbox poll. Present
 * only when remote features are enrolled (enrollment writes it back to plaintext);
 * null otherwise — callers then have no while-locked backend access (by design).
 */
export async function getMailboxPat(): Promise<string | null> {
  const local = await db.localSettings.get('local');
  return local?.githubPat ?? null;
}
export async function getRepo(): Promise<string | null> {
  const local = await db.localSettings.get('local');
  return local?.githubRepo ?? null;
}

// --- Registry (MAC-authenticated; see remote-unlock-crypto + THREAT_MODEL.md) ---

export interface RegistryEntry extends RemoteApproverInfo {
  paranoid: boolean;
  updatedAt: number;
  mac: string;
}
/**
 * A device decommissioned for every trusted device ("forget" / "purge"): MAC'd
 * like an entry, so a PAT-only writer cannot forge one. Devices used to be
 * dropped by the mere ABSENCE of their entry — which anyone holding the PAT could
 * arrange, disarming remote unlock and wipe for every approver at once.
 */
export interface RegistryTombstone { deviceId: string; removed: true; removedAt: number; mac: string }
type Registry = Record<string, RegistryEntry | RegistryTombstone>; // keyed by deviceId

const te0 = new TextEncoder();
function tombstoneBytes(deviceId: string, removedAt: number): Uint8Array {
  return te0.encode(`registry-tombstone|${deviceId}|${removedAt}`);
}

async function isAuthenticTombstone(e: unknown, macKey: CryptoKey): Promise<boolean> {
  const t = e as Partial<RegistryTombstone> | null;
  if (!t || t.removed !== true || typeof t.deviceId !== 'string' || !Number.isFinite(t.removedAt) || typeof t.mac !== 'string') return false;
  return verifyRegistryMac(macKey, t.mac, tombstoneBytes(t.deviceId, t.removedAt!));
}

// The device name and Paranoid flag travel sealed (AES-GCM under a key derived
// from the registry MAC key, so readable only with the sync password): on the
// wire `name` is SEALED_PREFIX + ciphertext and `paranoid` is always false. The
// MAC covers those wire values, so a build from before sealing still verifies
// the entry (it shows the ciphertext as the name until it updates). Entries
// written before sealing (plaintext name) are still read, and sealed in place by
// sealLegacyRegistryEntries.
const SEALED_PREFIX = 'sealed:v1:';
// The plaintext is padded to a multiple of this, so the ciphertext's length
// does not give away the name's.
const SEAL_PAD = 128;
const sealAad = (deviceId: string): Uint8Array => te0.encode(`registry-seal|${deviceId}`);

export function isSealedEntry(e: { name?: unknown }): boolean {
  return typeof e.name === 'string' && e.name.startsWith(SEALED_PREFIX);
}

async function sealedWireEntry(
  e: { deviceId: string; name: string; ecdhPub: JsonWebKey; ecdsaPub: JsonWebKey; paranoid: boolean; updatedAt: number; caps?: string[] },
  macKey: CryptoKey,
): Promise<RegistryEntry> {
  // `c`: what the device's build speaks (sealed with the name, so authenticated
  // with it; older builds read past it).
  const body = JSON.stringify({ n: e.name, p: e.paranoid, ...(e.caps?.length ? { c: e.caps } : {}) });
  const plaintext = body + ' '.repeat((SEAL_PAD - (te0.encode(body).length % SEAL_PAD)) % SEAL_PAD);
  const sealed = await encryptBlob(await deriveRegistrySealKey(macKey), plaintext, ctx('registry-seal', e.deviceId), sealAad(e.deviceId));
  const wire = { deviceId: e.deviceId, name: SEALED_PREFIX + sealed, ecdhPub: e.ecdhPub, ecdsaPub: e.ecdsaPub, paranoid: false, updatedAt: e.updatedAt };
  return { ...wire, mac: await registryMac(macKey, registryEntryBytes(wire)) };
}

/** An authentic entry with its real name and Paranoid flag; null when a sealed one does not open. */
async function openEntry(e: RegistryEntry, macKey: CryptoKey): Promise<RegistryEntry | null> {
  if (!isSealedEntry(e)) return e; // written before sealing
  try {
    const body = JSON.parse(await decryptBlob(await deriveRegistrySealKey(macKey), e.name.slice(SEALED_PREFIX.length), ctx('registry-seal', e.deviceId), sealAad(e.deviceId))) as { n?: unknown; p?: unknown; c?: unknown };
    if (typeof body.n !== 'string' || typeof body.p !== 'boolean') return null;
    const caps = Array.isArray(body.c) ? body.c.filter((c): c is string => typeof c === 'string') : undefined;
    return { ...e, name: body.n, paranoid: body.p, ...(caps?.length ? { caps } : {}) };
  } catch {
    return null;
  }
}

/** The entry as published: name and Paranoid flag sealed, MAC'd under the sync-derived key. */
export async function buildRegistryEntry(
  deviceId: string, name: string, pub: PublicIdentity, paranoid: boolean, macKey: CryptoKey,
  /** What the device's build speaks; this build's by default. */
  caps: string[] = [CAP_HPKE],
): Promise<RegistryEntry> {
  return sealedWireEntry({ deviceId, name, ecdhPub: pub.ecdhPub, ecdsaPub: pub.ecdsaPub, paranoid, updatedAt: Date.now(), caps }, macKey);
}

/** True only if the entry's MAC verifies under the syncPassword-derived key. */
export async function isAuthenticEntry(e: RegistryEntry | RegistryTombstone, macKey: CryptoKey): Promise<boolean> {
  if (!e || typeof e !== 'object' || 'removed' in e) return false; // a primitive in the file is nobody
  if (!e || typeof e.mac !== 'string' || !e.deviceId || !e.ecdhPub || !e.ecdsaPub) return false;
  return verifyRegistryMac(macKey, e.mac, registryEntryBytes({
    deviceId: e.deviceId, name: e.name, ecdhPub: e.ecdhPub, ecdsaPub: e.ecdsaPub,
    paranoid: e.paranoid, updatedAt: e.updatedAt,
  }));
}

export function mergeEntry(reg: Registry, entry: RegistryEntry): Registry {
  return { ...reg, [entry.deviceId]: entry };
}

/** The registry map, or null when the file is not one (corrupt, an array, a primitive). */
function safeParseRegistry(s: string): Registry | null {
  try {
    const v = JSON.parse(s) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Registry) : null;
  } catch {
    return null;
  }
}

/** Publish/update this device's authenticated registry entry (merges into the file). */
export async function publishRegistryEntry(pat: string, repo: string, entry: RegistryEntry): Promise<void> {
  const existing = await getFile(pat, repo, REGISTRY_PATH);
  // A corrupt file holds nothing worth keeping: its entries are already gone.
  const next = mergeEntry((existing && safeParseRegistry(existing.data)) ?? {}, entry);
  await putFile(pat, repo, REGISTRY_PATH, JSON.stringify(next), existing?.sha);
}

/**
 * A sync key rotation: re-MAC, under the new key, every entry and tombstone that
 * verifies under the old one, re-sealing each entry's name and Paranoid flag
 * under the new key too (entries from before sealing come out sealed). Re-MACing
 * only this device's own entry (all it used to do) left the other devices
 * unverifiable until each republished, and a forgotten device's tombstone — the
 * signal that drops it from every approver — stopped counting for good. Anything
 * not authentic under either key is left as it is (it counts for nothing either
 * way). Retried on a concurrent write.
 */
export async function remacRegistry(pat: string, repo: string, oldMacKey: CryptoKey, newMacKey: CryptoKey): Promise<void> {
  await rewriteRegistry(pat, repo, oldMacKey, newMacKey, false);
}

/**
 * Seal, in place, every authentic entry still carrying its name and Paranoid
 * flag in the clear (written before sealing, or by a build that predates it).
 * True when it rewrote the file.
 */
export async function sealLegacyRegistryEntries(pat: string, repo: string, macKey: CryptoKey): Promise<boolean> {
  return rewriteRegistry(pat, repo, macKey, macKey, true);
}

/**
 * Drop the registry records that do not authenticate under `macKey` — left by
 * devices forgotten long ago or from before a key change, ignored everywhere
 * already (readAuthenticRegistry), and the last older-format ciphertext in the
 * repository. Authentic records stay, entries and tombstones alike, even one
 * whose sealed name does not open here (a newer build's, say).
 *
 * Deleting on a failed MAC is safe only with the repository's CURRENT key, so
 * it refuses to touch anything unless that is evident from the file itself: at
 * least one record verifies, and this device's own entry, if present, does.
 * A concurrent write (CONFLICT) is not retried here — the key that judged the
 * file may be stale by then; the caller tries again later. Returns how many it
 * dropped, or -1 when it refused.
 */
export async function pruneUnreadableRegistryEntries(pat: string, repo: string, macKey: CryptoKey, ownDeviceId?: string): Promise<number> {
  const existing = await getFile(pat, repo, REGISTRY_PATH);
  const reg = existing ? safeParseRegistry(existing.data) : null;
  if (!existing || !reg) return 0;
  const authentic = new Set<string>();
  for (const [id, e] of Object.entries(reg)) {
    if (e && typeof e === 'object' && (await isAuthenticTombstone(e, macKey) || await isAuthenticEntry(e, macKey))) authentic.add(id);
  }
  if (authentic.size === 0) return -1; // nothing verifies: this key is not the file's
  if (ownDeviceId && Object.prototype.hasOwnProperty.call(reg, ownDeviceId) && !authentic.has(ownDeviceId)) return -1;
  const drop = Object.keys(reg).filter((id) => !authentic.has(id));
  if (drop.length === 0) return 0;
  for (const id of drop) delete reg[id];
  try {
    await putFile(pat, repo, REGISTRY_PATH, JSON.stringify(reg), existing.sha);
  } catch (err) {
    if (err instanceof Error && err.message === 'CONFLICT') return -1;
    throw err;
  }
  return drop.length;
}

async function rewriteRegistry(pat: string, repo: string, oldMacKey: CryptoKey, newMacKey: CryptoKey, legacyOnly: boolean): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    const existing = await getFile(pat, repo, REGISTRY_PATH);
    const reg = existing ? safeParseRegistry(existing.data) : null;
    if (!existing || !reg) return false;
    let changed = false;
    for (const [id, e] of Object.entries(reg)) {
      if (!e || typeof e !== 'object') continue;
      if (legacyOnly && 'name' in e && isSealedEntry(e)) continue;
      if (await isAuthenticTombstone(e, oldMacKey)) {
        if (legacyOnly) continue; // nothing in a tombstone to seal
        const t = e as RegistryTombstone;
        reg[id] = { ...t, mac: await registryMac(newMacKey, tombstoneBytes(t.deviceId, t.removedAt)) };
        changed = true;
      } else if (await isAuthenticEntry(e, oldMacKey)) {
        const entry = await openEntry(e as RegistryEntry, oldMacKey);
        if (!entry) continue; // authentic but unreadable: leave it as it is
        reg[id] = await sealedWireEntry(entry, newMacKey);
        changed = true;
      }
    }
    if (!changed) return false;
    try {
      await putFile(pat, repo, REGISTRY_PATH, JSON.stringify(reg), existing.sha);
      return true;
    } catch (err) {
      if (!(err instanceof Error && err.message === 'CONFLICT') || attempt >= 3) throw err;
    }
  }
}

/** Read the registry and return ONLY entries whose MAC verifies (forged/foreign
 *  dropped), with their name and Paranoid flag unsealed. */
export async function readAuthenticRegistry(pat: string, repo: string, macKey: CryptoKey): Promise<RegistryEntry[]> {
  const file = await getFile(pat, repo, REGISTRY_PATH);
  if (!file) return [];
  const reg = safeParseRegistry(file.data) ?? {};
  const out: RegistryEntry[] = [];
  for (const e of Object.values(reg)) {
    if (!e || !(await isAuthenticEntry(e, macKey))) continue;
    const opened = await openEntry(e as RegistryEntry, macKey);
    if (opened) out.push(opened);
  }
  return out;
}

// ===========================================================================
// Enrollment, remote wipe, and remote unlock protocol
// ===========================================================================

export const approverInboxPath = (deviceId: string): string => `gtd25-approver-${deviceId}.json`;
const REQUEST_TTL_MS = 2 * 60_000;
// A request dated further ahead than this is not shown: one dated a month out
// (signed with a key lifted from a disk image) would otherwise wait on every
// approver for a month. Covers ordinary clock drift between two devices.
const REQUEST_FUTURE_SKEW_MS = 2 * 60_000;
// After a denial, that device's requests are not shown for this long: a request
// you did not make, repeated every few seconds until someone taps Approve, was the
// way to wear an approver down.
export const DENIAL_PAUSE_MS = 10 * 60_000;

function safeParseObj<T>(s: string): Record<string, T> {
  try {
    const v = JSON.parse(s) as unknown;
    return v && typeof v === 'object' ? (v as Record<string, T>) : {};
  } catch {
    return {};
  }
}

// --- Canonical byte encodings for signatures (built identically on both ends) ---
const te = new TextEncoder();
function wipeBytes(c: { target: string; nonce: string; ts: number }): Uint8Array {
  return te.encode(`wipe|${c.target}|${c.nonce}|${c.ts}`);
}
function wipeStatusBytes(s: {
  target: string;
  commandNonce: string;
  commandTs: number;
  wipedAt: number;
  fromApproverDeviceId: string;
  protectedDeviceId: string;
}): Uint8Array {
  return te.encode(`wipe-status|${s.target}|${s.commandNonce}|${s.commandTs}|${s.wipedAt}|${s.fromApproverDeviceId}|${s.protectedDeviceId}`);
}
function requestKeyBytes(k: RequestKey): string {
  return isHpkeRequestKey(k)
    ? `hpke:${k.hpke.map((b) => `${b.suite}.${b.mode}.${b.enc}.${b.ct}`).join('+')}`
    : `${k.epk.x}:${k.ct}`;
}
function requestBytes(r: { fromDeviceId: string; nonce: string; ts: number; kForApprover: Record<string, RequestKey> }): Uint8Array {
  const ks = Object.keys(r.kForApprover).sort().map((id) => `${id}:${requestKeyBytes(r.kForApprover[id])}`).join(',');
  return te.encode(`req|${r.fromDeviceId}|${r.nonce}|${r.ts}|${ks}`);
}
// The approver's signature also covers the digest of the exact request being answered,
// so a response is end-to-end bound to the request the user verified (ACR-001).
function responseBytes(r: { forNonce: string; fromApproverDeviceId: string; ts: number; respBlob: string; requestDigest: string }): Uint8Array {
  return te.encode(`resp|${r.forNonce}|${r.fromApproverDeviceId}|${r.ts}|${r.respBlob}|${r.requestDigest}`);
}
// Canonical bytes an approver-invite is signed over. Binds the invite to THIS recipient
// (so it can't be re-targeted), the sender, the timestamp, and the exact ECIES blob
// carrying RUK — signed by the sender's device key and verified against the
// MAC-authenticated registry on accept (ACR-007).
function inviteBytesV2(recipientDeviceId: string, i: { fromDeviceId: string; ts: number; rukHpke: HpkeBlob }): Uint8Array {
  return te.encode(`invite2|${recipientDeviceId}|${i.fromDeviceId}|${i.ts}|${i.rukHpke.suite}.${i.rukHpke.mode}.${i.rukHpke.enc}.${i.rukHpke.ct}`);
}
function inviteBytes(recipientDeviceId: string, i: { fromDeviceId: string; ts: number; rukEcies: EciesBlob }): Uint8Array {
  return te.encode(`invite|${recipientDeviceId}|${i.fromDeviceId}|${i.ts}|${i.rukEcies.epk.x}:${i.rukEcies.ct}`);
}

/**
 * Canonical SHA-256 digest of an unlock request over the SAME signed bytes used for
 * `requestBytes` — i.e. it pins fromDeviceId, nonce, ts, and the full kForApprover map
 * (so the exact ECIES key material the user's verification code was derived from). Used
 * to bind approval to the request that was verified + displayed (see ACR-001).
 */
async function requestDigest(r: { fromDeviceId: string; nonce: string; ts: number; kForApprover: Record<string, RequestKey> }): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', requestBytes(r) as BufferSource);
  return b64encode(new Uint8Array(hash));
}

// --- Wire shapes ---
// rukEcies (older builds) or rukHpke (HPKE; the signature then covers inviteBytesV2).
interface ApproverInvite { fromDeviceId: string; fromEcdsaPub: JsonWebKey; rukEcies?: EciesBlob; rukHpke?: HpkeBlob; ts: number; sig?: string }
/** k for one approver: ECIES (an older approver) or HPKE, sealed under each request psk the requester holds. */
type RequestKey = EciesBlob | { hpke: HpkeBlob[] };
const isHpkeRequestKey = (k: RequestKey): k is { hpke: HpkeBlob[] } => 'hpke' in k;
interface WipeCommand { target: string; nonce: string; ts: number; from: string; sig: string }
interface WipeStatus { target: string; commandNonce: string; commandTs: number; wipedAt: number; fromApproverDeviceId: string; protectedDeviceId: string; sig: string }
interface UnlockRequest { fromDeviceId: string; nonce: string; ts: number; kForApprover: Record<string, RequestKey>; sig: string }
interface UnlockResponse { forNonce: string; fromApproverDeviceId: string; ts: number; respBlob: string; requestDigest: string; sig: string }

export interface ManagedDevice {
  deviceId: string;
  name: string;
  lastWipeCommand?: { nonce: string; sentAt: number };
  lastWipeAck?: { commandNonce: string; wipedAt: number; verifiedAt: number };
  /** Its registry entry's last refresh (see refreshRegistryHeartbeat); absent until first read. */
  lastSeenAt?: number;
  /** When an unlock request from it was last declined here (see recordRemoteDenial). */
  lastDeniedAt?: number;
}

/** A protected device refreshes its registry entry at most this often, while unlocked. */
export const REGISTRY_HEARTBEAT_MS = 24 * 60 * 60 * 1000;

export interface WipeCommandReceipt {
  nonce: string;
  ts: number;
}

export interface VerifiedWipeStatus {
  commandNonce: string;
  commandTs: number;
  wipedAt: number;
  fromApproverDeviceId: string;
}

// === Paranoid device (unlocked): enroll / disable remote unlock+wipe ===

export interface EnrollContext { pat: string; repo: string; deviceId: string; deviceName: string; macKey: CryptoKey }

// --- HPKE hand-outs and requests (see remote-unlock-crypto) ---

// One hand-out of the remote-unlock key at a time, across this device's tabs:
// two at once (a sync's automatic upgrade beside a removal in Settings, two
// tabs' syncs) each staged a key of its own, delivered both in turn and promoted
// one — leaving an approver holding the other, or a removed device back on the list.
const HANDOUT_LOCK = 'gtd25-ruk-handout';
let handoutChain: Promise<unknown> = Promise.resolve();

function withHandoutLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (locks) return locks.request(HANDOUT_LOCK, fn) as Promise<T>;
  const run = handoutChain.then(fn, fn);
  handoutChain = run.catch(() => undefined);
  return run;
}

// The repository salt the approvers' current invites were sealed for (their psk
// is a subkey of its keyring): after a sync-password change an approver that had
// not opened its invite yet could never open it — so the key is handed out again.
const HANDOUT_SALT_KEY = 'gtd25-ruk-handout-salt';
// Which hand-out staged the key now staged: only one the upgrade staged is the
// upgrade's to finish (a removal's staged key must not reach the removed device).
const UPGRADE_STAGED_KEY = 'gtd25-ruk-upgrade-staged';
// Back-off of the automatic upgrade after a failure (15 min doubling, to a day).
const UPGRADE_BACKOFF_KEY = 'gtd25-ruk-upgrade-backoff';

function readLocal(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function writeLocal(key: string, value: string | null): void {
  try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* no storage */ }
}

const INVITE_PSK_ID = 'gtd25-sync-keyring-v2';
const REQUEST_PSK_ID = 'gtd25-ruk-request-v1';
const inviteInfo = (from: string, to: string, ts: number) => te.encode(`gtd25 remote-unlock invite v2|${from}|${to}|${ts}`);
const requestInfo = (from: string, to: string, nonce: string) => te.encode(`gtd25 remote-unlock request v2|${from}|${to}|${nonce}`);

/** The invite psk: a keyring subkey (sync password), when the repository has a keyring. */
async function invitePsk(macKey: CryptoKey): Promise<{ psk: Uint8Array; id: string } | undefined> {
  const ring = keyringOf(macKey);
  return ring ? { psk: await keyringBits(ring, HPKE_PSK_LABEL), id: INVITE_PSK_ID } : undefined;
}

/**
 * Hand `ruk` to one approver: HPKE (psk mode under the keyring, when there is
 * one) if its build speaks it, else ECIES as every older build reads.
 */
async function deliverRuk(
  c: { pat: string; repo: string; deviceId: string; macKey: CryptoKey }, identity: DeviceIdentity, a: RemoteApproverInfo, ruk: Uint8Array,
): Promise<void> {
  const ts = Date.now();
  let invite: ApproverInvite;
  if (a.caps?.includes(CAP_HPKE)) {
    const psk = await invitePsk(c.macKey);
    try {
      const rukHpke = await hpkeSealTo(a.ecdhPub, ruk, inviteInfo(c.deviceId, a.deviceId, ts), psk);
      const sig = await signPayload(identity.ecdsaPriv, inviteBytesV2(a.deviceId, { fromDeviceId: c.deviceId, ts, rukHpke }));
      invite = { fromDeviceId: c.deviceId, fromEcdsaPub: identity.ecdsaPub, rukHpke, ts, sig };
    } finally {
      psk?.psk.fill(0);
    }
  } else {
    const rukEcies = await eciesEncryptTo(a.ecdhPub, ruk);
    const sig = await signPayload(identity.ecdsaPriv, inviteBytes(a.deviceId, { fromDeviceId: c.deviceId, ts, rukEcies }));
    invite = { fromDeviceId: c.deviceId, fromEcdsaPub: identity.ecdsaPub, rukEcies, ts, sig };
  }
  await postApproverInvite(c.pat, c.repo, a.deviceId, invite);
  writeLocal(HANDOUT_SALT_KEY, getCachedSalt());
}

/** `listed` with what each device's build speaks now, from the authentic registry. */
function withCurrentCaps(listed: RemoteApproverInfo[], authentic: RegistryEntry[]): RemoteApproverInfo[] {
  return listed.map((a) => {
    const caps = authentic.find((e) => e.deviceId === a.deviceId)?.caps;
    return caps ? { ...a, caps } : a;
  });
}

/** The info a protected device keeps about an approver (its seal covers all of it). */
const approverInfo = (a: RemoteApproverInfo, addedAt: number): RemoteApproverInfo =>
  ({ deviceId: a.deviceId, name: a.name, ecdhPub: a.ecdhPub, ecdsaPub: a.ecdsaPub, addedAt, ...(a.caps ? { caps: a.caps } : {}) });

/**
 * Enroll the chosen (Paranoid-OFF) approver devices. Publishes this device's
 * registry entry, wraps the DEK under a fresh RUK, ECIES-delivers RUK to each
 * approver's inbox, caches approver public keys locally, and keeps the PAT in
 * plaintext so the locked device can poll the mailbox. Requires the vault unlocked.
 */
export function enableRemoteUnlock(ctx: EnrollContext, approverDeviceIds: string[]): Promise<RegistryEntry[]> {
  return withHandoutLock(() => enableRemoteUnlockLocked(ctx, approverDeviceIds));
}

async function enableRemoteUnlockLocked(ctx: EnrollContext, approverDeviceIds: string[]): Promise<RegistryEntry[]> {
  const { pat, repo, deviceId, deviceName, macKey } = ctx;
  const identity = await ensureDeviceIdentity();
  await publishRegistryEntry(pat, repo, await buildRegistryEntry(deviceId, deviceName, publicIdentityOf(identity), true, macKey));

  const authentic = await readAuthenticRegistry(pat, repo, macKey);
  const approvers = authentic.filter((e) => approverDeviceIds.includes(e.deviceId) && !e.paranoid && e.deviceId !== deviceId);
  if (approvers.length === 0) throw new Error('Select at least one eligible (non-Paranoid) approver device');

  // Deliver first, wrap last — like removeApprover. The other way round, a failed
  // delivery left the DEK wrapped under a key some approvers held while Settings
  // read "Enabled" with no approver listed and no PAT for the wipe watcher.
  const ruk = crypto.getRandomValues(new Uint8Array(32));
  const delivered: string[] = [];
  try {
    for (const a of approvers) {
      await deliverRuk(ctx, identity, a, ruk);
      delivered.push(a.deviceId);
    }
    await wrapDekWithRuk(ruk);
  } catch (err) {
    // Take back what was handed out: nothing opens with it, but nobody should hold it.
    for (const id of delivered) {
      await removeApproverInvite(pat, repo, id, deviceId).catch((e) => recordError('remoteUnlock.enable.rollback', e));
    }
    throw err;
  } finally {
    ruk.fill(0);
  }

  const addedAt = Date.now();
  await setRemoteApprovers(approvers.map((a) => approverInfo(a, addedAt)));
  // Keep the PAT plaintext so the locked device can reach the mailbox.
  await db.localSettings.update('local', { githubPat: pat });
  return approvers;
}

/**
 * Add MORE approver devices to an already-enrolled circle WITHOUT re-keying the
 * existing ones: recover the stable RUK (needs the vault unlocked) and ECIES-deliver
 * it to each new approver, then append them to the cached approver list.
 */
export function addApprovers(ctx: EnrollContext, approverDeviceIds: string[]): Promise<RegistryEntry[]> {
  return withHandoutLock(() => addApproversLocked(ctx, approverDeviceIds));
}

async function addApproversLocked(ctx: EnrollContext, approverDeviceIds: string[]): Promise<RegistryEntry[]> {
  const { pat, repo, deviceId, macKey } = ctx;
  const ruk = await getRukRaw();
  if (!ruk) throw new Error('Unlock the vault first (remote unlock must already be set up here)');
  const authentic = await readAuthenticRegistry(pat, repo, macKey);
  const vault = await db.vault.get('vault');
  const existing = new Set((vault?.remoteUnlock?.approvers ?? []).map((a) => a.deviceId));
  const toAdd = authentic.filter((e) => approverDeviceIds.includes(e.deviceId) && !e.paranoid && e.deviceId !== deviceId && !existing.has(e.deviceId));
  if (toAdd.length === 0) throw new Error('Select at least one new eligible (non-Paranoid) device');
  const identity = await ensureDeviceIdentity();
  try {
    for (const a of toAdd) await deliverRuk(ctx, identity, a, ruk);
  } finally {
    ruk.fill(0);
  }
  const addedAt = Date.now();
  const merged = [...(vault?.remoteUnlock?.approvers ?? []), ...toAdd.map((a) => approverInfo(a, addedAt))];
  await setRemoteApprovers(merged);
  // The locked device's mailbox poll (and the wipe watcher) needs the PAT in the clear.
  await db.localSettings.update('local', { githubPat: pat });
  return toAdd;
}

/**
 * The approvers that may still receive a key. One that has since turned Paranoid
 * (its entry says so) or replaced its identity no longer qualifies: a key sent to
 * it would sit in a mailbox nobody empties, encrypted to a private key left in
 * plaintext on that disk. One missing from the registry right now is kept —
 * nothing says otherwise.
 */
function stillEligible(approvers: RemoteApproverInfo[], authentic: RegistryEntry[]): RemoteApproverInfo[] {
  return approvers.filter((a) => {
    const e = authentic.find((r) => r.deviceId === a.deviceId);
    if (!e) return true;
    return !e.paranoid && JSON.stringify(e.ecdhPub) === JSON.stringify(a.ecdhPub);
  });
}

/**
 * After a re-key (vault-rekey drops the remote-unlock key with the old DEK): hand
 * the approvers a NEW remote-unlock key and wrap the new DEK under it — delivered
 * first, wrapped last, as everywhere. The old key, which the approvers hold and
 * whoever had the old DEK could read from any old image, opens nothing written
 * from now on. Returns whether remote unlock works again; on any failure it is
 * left off (the caller says so) rather than half-done.
 */
export function reissueRemoteUnlock(ctx?: EnrollContext): Promise<boolean> {
  return withHandoutLock(() => reissueRemoteUnlockLocked(ctx));
}

async function reissueRemoteUnlockLocked(ctx?: EnrollContext): Promise<boolean> {
  const vault = await db.vault.get('vault');
  const listed = vault?.remoteUnlock?.approvers ?? [];
  if (listed.length === 0) return false;
  const ruk = crypto.getRandomValues(new Uint8Array(32));
  try {
    const c = ctx ?? await buildEnrollContext();
    const authentic = await readAuthenticRegistry(c.pat, c.repo, c.macKey);
    const approvers = withCurrentCaps(stillEligible(listed, authentic), authentic);
    if (approvers.length === 0) throw new Error('No approver can receive the new key');
    const identity = await ensureDeviceIdentity();
    const staged = await getStagedRukRaw(); // an earlier interrupted hand-out: reuse what some may hold
    if (staged) ruk.set(staged);
    else await stageNextRuk(ruk); // opens the vault for whoever gets it, even if the hand-out dies
    for (const a of approvers) await deliverRuk(c, identity, a, ruk);
    await promoteNextRuk(ruk);
    await setRemoteApprovers(approvers);
    await db.localSettings.update('local', { githubPat: c.pat });
    return true;
  } catch (err) {
    recordError('remoteUnlock.reissue', err);
    await disableRemoteUnlock();
    return false;
  } finally {
    ruk.fill(0);
  }
}

/**
 * Remove ONE approver and rotate the RUK, so the removed device's copy no longer
 * opens this vault. Requires the vault unlocked (the re-wrap needs the DEK).
 *
 * Ordering is deliberate: deliver the new RUK to everyone who stays FIRST, and
 * only re-wrap once every delivery succeeded. The other way round, a delivery
 * failure would leave the device wrapped under a key none of the remaining
 * approvers hold — remote unlock dead, silently. This way a failure aborts with
 * the old RUK still valid for everyone, and the operation is idempotent, so
 * running it again converges.
 *
 * Honest about the limit: rotation protects THIS disk from here on. A disk image
 * taken before the removal is still openable with the old RUK the removed
 * approver already copied — a key cannot be un-copied.
 *
 * Removing the last approver tears the whole thing down instead of leaving a
 * wrap nobody can open.
 */
export function removeApprover(ctx: EnrollContext, targetDeviceId: string): Promise<{ remaining: number }> {
  return withHandoutLock(() => removeApproverLocked(ctx, targetDeviceId));
}

async function removeApproverLocked(ctx: EnrollContext, targetDeviceId: string): Promise<{ remaining: number }> {
  const { pat, repo, deviceId } = ctx;
  const vault = await db.vault.get('vault');
  const approvers = vault?.remoteUnlock?.approvers ?? [];
  if (!approvers.some((a) => a.deviceId === targetDeviceId)) {
    throw new Error('That device is not one of this vault’s approvers');
  }
  const authentic = await readAuthenticRegistry(pat, repo, ctx.macKey).catch(() => [] as RegistryEntry[]);
  const staying = withCurrentCaps(stillEligible(approvers.filter((a) => a.deviceId !== targetDeviceId), authentic), authentic);

  if (staying.length === 0) {
    // Nothing left to hold a rotated RUK; a lone wrap would just be dead weight.
    await removeApproverInvite(pat, repo, targetDeviceId, deviceId)
      .catch((err) => recordError('remoteUnlock.removeApprover.invite', err));
    await disableRemoteUnlock();
    return { remaining: 0 };
  }

  const identity = await ensureDeviceIdentity();
  // A retry after an interrupted removal hands out the key already staged: some
  // approvers hold it, and a fresh one replaced it before reaching them — then,
  // if nobody was reached, was discarded, leaving them a key that opened nothing.
  const staged = await getStagedRukRaw();
  const ruk = staged ?? crypto.getRandomValues(new Uint8Array(32));
  let delivered = 0;
  try {
    // Staged first: an approver handed the new key can unlock with it even if
    // this dies before the end (it used to hold a key that opened nothing).
    if (!staged) await stageNextRuk(ruk);
    for (const a of staying) {
      await deliverRuk(ctx, identity, a, ruk);
      delivered++;
    }
    // Every remaining approver has the new key — now make it the one that opens.
    await promoteNextRuk(ruk);
  } catch (err) {
    // Be exact about the state we are leaving behind. The staged key opens the
    // vault too, so those already handed it can unlock; the device being removed
    // still can as well until this runs again (retrying is safe: a fresh RUK
    // with a newer timestamp wins). "Nothing was changed" would be a lie.
    // The staged key is kept even when no hand-out seemed to land: a write that
    // reached GitHub with its reply lost counts as failed here, and that approver
    // swapped its working key for the staged one — discarded, it opened nothing.
    // A staged key nobody holds is harmless (unlock tries both), and a retry
    // hands out that same one.
    recordError('remoteUnlock.removeApprover.partial', err);
    throw new Error(delivered === 0
      ? 'Could not reach the trusted devices — remote unlock still works as before; try again to remove it.'
      : `Interrupted after handing the new key to ${delivered} of ${staying.length} device(s). Until you run this again the device you are removing can still unlock this one — the vault itself is unaffected, and retrying is safe.`);
  } finally {
    ruk.fill(0);
  }

  // Best-effort: the rotation above is what actually revokes them; a leftover
  // invite only carries a RUK that no longer opens anything.
  await removeApproverInvite(pat, repo, targetDeviceId, deviceId)
    .catch((err) => recordError('remoteUnlock.removeApprover.invite', err));
  await setRemoteApprovers(staying);
  return { remaining: staying.length };
}

/**
 * Move this protected device's remote unlock to HPKE, once: a NEW remote-unlock
 * key handed to every approver in HPKE (psk under the sync keyring), the DEK
 * re-wrapped under it, the request psk derived from it, and this device's old
 * request/answer files (ECIES) deleted, the history squashed at the next sync.
 * The old key, which an ECIES message in the repository's history carries,
 * opens nothing from then on.
 *
 * Only when it can complete for everyone: the repository has its keyring (the
 * invites' psk) and every approver's build speaks HPKE (its registry entry says
 * so) — until then nothing changes and the next sync asks again. Unlike
 * reissueRemoteUnlock, a failure turns nothing off: the key is staged first
 * (both keys open the vault meanwhile), and a retry hands out the same one.
 * Returns true when it ran to the end.
 */
export function maybeUpgradeRemoteUnlock(): Promise<boolean> {
  return withHandoutLock(() => maybeUpgradeRemoteUnlockLocked());
}

async function maybeUpgradeRemoteUnlockLocked(): Promise<boolean> {
  if (!isParanoidFlagSet() || !isUnlocked() || isRotationInFlight() || !(await isRemoteUnlockEnrolled())) return false;
  // Before anything costly: on a legacy salt deriving the registry key is a
  // PBKDF2 (seconds on a phone) — and nothing can be done until the move.
  const salt = getCachedSalt();
  if (!salt || !isKeyringSalt(salt)) return false;
  const backoff = (() => { try { return JSON.parse(readLocal(UPGRADE_BACKOFF_KEY) ?? 'null') as { failures: number; nextAt: number } | null; } catch { return null; } })();
  if (backoff && Date.now() < backoff.nextAt) return false;
  const vault = await db.vault.get('vault');
  const listed = vault?.remoteUnlock?.approvers ?? [];
  const local = await db.localSettings.get('local');
  if (listed.length === 0) return false;
  const upgraded = listed.every((a) => a.caps?.includes(CAP_HPKE)) && !!local?.remoteUnlockRequestPsk?.current;
  // Upgraded, and the approvers' invites sealed for this repository key: done.
  if (upgraded && readLocal(HANDOUT_SALT_KEY) === salt) return false;
  // A key staged by another hand-out (an interrupted removal: its target is
  // still listed) is not this one's to hand out: the user's retry finishes it.
  const staged = await getStagedRukRaw();
  if (staged && readLocal(UPGRADE_STAGED_KEY) !== '1') { staged.fill(0); return false; }
  const c = await buildEnrollContext().catch(() => null);
  if (!c || !keyringOf(c.macKey)) { staged?.fill(0); return false; }
  const authentic = await readAuthenticRegistry(c.pat, c.repo, c.macKey);
  const approvers = withCurrentCaps(stillEligible(listed, authentic), authentic);
  // Someone left (turned Paranoid, new identity): that is the user's call to make, in Settings.
  if (approvers.length !== listed.length || !approvers.every((a) => a.caps?.includes(CAP_HPKE))) { staged?.fill(0); return false; }
  const identity = await ensureDeviceIdentity();
  try {
    if (upgraded && !staged) {
      // The same key again, sealed for the repository key in use now (a password
      // change since the last hand-out, or invites sealed before the move).
      const ruk = await getRukRaw();
      if (!ruk) return false;
      try {
        for (const a of approvers) await deliverRuk(c, identity, a, ruk);
      } finally {
        ruk.fill(0);
      }
    } else {
      const ruk = staged ?? crypto.getRandomValues(new Uint8Array(32));
      try {
        if (!staged) {
          writeLocal(UPGRADE_STAGED_KEY, '1');
          await stageNextRuk(ruk);
        }
        for (const a of approvers) await deliverRuk(c, identity, a, ruk);
        await promoteNextRuk(ruk);
        writeLocal(UPGRADE_STAGED_KEY, null);
        await setRemoteApprovers(approvers);
      } finally {
        ruk.fill(0);
      }
    }
  } catch (err) {
    recordError('remoteUnlock.upgrade', err);
    const failures = (backoff?.failures ?? 0) + 1;
    writeLocal(UPGRADE_BACKOFF_KEY, JSON.stringify({ failures, nextAt: Date.now() + Math.min(24 * 3600_000, 15 * 60_000 * 2 ** (failures - 1)) }));
    return false;
  }
  writeLocal(UPGRADE_BACKOFF_KEY, null);
  if (upgraded) return true; // a re-hand-out: no old files to clear
  for (const path of [unlockReqPath(c.deviceId), unlockRespPath(c.deviceId)]) {
    try {
      const file = await getFile(c.pat, c.repo, path);
      if (file) await deleteFile(c.pat, c.repo, path, file.sha);
    } catch (err) {
      recordError('remoteUnlock.upgradeCleanup', err);
    }
  }
  await requestDefaultBranchSquash().catch((err) => recordError('remoteUnlock.upgradeSquash', err));
  return true;
}

/** Tear down remote unlock on this (paranoid) device and re-lock the PAT away. */
export async function disableRemoteUnlock(): Promise<void> {
  await clearRemoteUnlock();
  if (isParanoidFlagSet()) {
    // PAT goes back to vault-only (it remains encrypted in vault.secrets).
    await db.localSettings.update('local', { githubPat: undefined });
  }
}

/**
 * Read `path`, write what `next` makes of it, and start over on a conflict: a
 * file just written or deleted (the last request, the other approver's answer)
 * can read back with a stale sha for a moment, and the write then failed with a
 * bare "CONFLICT" — a request not sent, an approval lost, a re-key's hand-out
 * aborted (which turns remote unlock off).
 */
async function rewriteFile(pat: string, repo: string, path: string, next: (current: string | null) => string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const existing = await getFile(pat, repo, path);
    try {
      await putFile(pat, repo, path, next(existing?.data ?? null), existing?.sha);
      return;
    } catch (err) {
      if (!(err instanceof Error && err.message === 'CONFLICT') || attempt >= 3) throw err;
    }
  }
}

async function postApproverInvite(pat: string, repo: string, approverDeviceId: string, invite: ApproverInvite): Promise<void> {
  await rewriteFile(pat, repo, approverInboxPath(approverDeviceId), (current) => {
    const inbox = current ? safeParseObj<ApproverInvite>(current) : {};
    inbox[invite.fromDeviceId] = invite;
    return JSON.stringify(inbox);
  });
}

async function writeApproverInbox(pat: string, repo: string, approverDeviceId: string, inbox: Record<string, ApproverInvite>, sha: string): Promise<void> {
  const path = approverInboxPath(approverDeviceId);
  if (Object.keys(inbox).length === 0) {
    await deleteFile(pat, repo, path, sha);
  } else {
    await putFile(pat, repo, path, JSON.stringify(inbox), sha);
  }
}

async function removeApproverInvite(pat: string, repo: string, approverDeviceId: string, fromDeviceId: string): Promise<void> {
  const file = await getFile(pat, repo, approverInboxPath(approverDeviceId));
  if (!file) return;
  const inbox = safeParseObj<ApproverInvite>(file.data);
  if (!Object.prototype.hasOwnProperty.call(inbox, fromDeviceId)) return;
  delete inbox[fromDeviceId];
  await writeApproverInbox(pat, repo, approverDeviceId, inbox, file.sha);
}

// === Approver device (Paranoid OFF): accept invites, approve, wipe ===

/**
 * Pick up RUK invites addressed to this device and store them. Refuses entirely
 * if THIS device is in Paranoid Mode (a Paranoid device must never be an approver).
 * Returns the number of newly-accepted enrollments.
 *
 * Each invite must be SIGNED by a sender device whose identity key is published in the
 * MAC-authenticated registry — a decryptable-but-unsigned/foreign invite is rejected,
 * so a PAT-only writer cannot register an attacker-controlled approver relationship
 * (ACR-007). `macKey` derives from the syncPassword; if omitted it is derived here, and
 * when no key is available (sync not yet established) the poll is a no-op until it is.
 */
export async function pollApproverInbox(pat: string, repo: string, deviceId: string, macKey?: CryptoKey): Promise<number> {
  if (isParanoidFlagSet()) return 0;
  // The inbox first: deriving the key (PBKDF2) on every 12 s poll, invites or not,
  // cost a phone up to a second or two of CPU each time.
  const file = await getFile(pat, repo, approverInboxPath(deviceId));
  if (!file) return 0;
  const inbox = safeParseObj<ApproverInvite>(file.data);
  if (Object.keys(inbox).length === 0) return 0;
  const key = macKey ?? (await getRegistryMacKey());
  if (!key) return 0; // can't authenticate senders yet — skip; invites stay for next poll
  const identity = await ensureDeviceIdentity();
  const local = await db.localSettings.get('local');
  const existing = local?.remoteApproverFor ?? {};

  // The set of sender devices we can trust — registry entries whose MAC verifies.
  const authentic = await readAuthenticRegistry(pat, repo, key);
  const trustedByDeviceId = new Map(authentic.map((e) => [e.deviceId, e]));

  const consumedInviteIds = new Set<string>();
  // ECIES decryption is async, so accepted entries are built here (outside the lock) and
  // merged into the live map below; the merge re-checks presence against the fresh map.
  const toAdd: Record<string, ApproverEntry> = {};
  let accepted = 0;
  for (const invite of Object.values(inbox)) {
    if (!invite?.fromDeviceId) continue;
    // An invite from a device we already hold a key for is normally just the
    // consumed one still sitting in the mailbox — EXCEPT when that device
    // rotated its RUK (it removed one of its approvers), in which case this is a
    // re-issue and ignoring it would leave us holding a key that opens nothing.
    // Only a NEWER invite is taken, so replaying an old one cannot push us back
    // to a stale key; the signature check below still gates who may re-key us.
    const held = existing[invite.fromDeviceId];
    if (held) {
      const fresher = typeof invite.ts === 'number' && invite.ts > (held.acceptedTs ?? 0);
      if (!fresher) {
        // Ordinary case: the already-consumed invite still sitting in the
        // mailbox — drop it. But if it is a genuine RE-ISSUE whose ts is not
        // ahead (the protected device's clock went backwards: NTP, a manual
        // change, a phone booting with a bogus clock), eating it would discard
        // the re-key permanently and every later rotation would fail the same
        // way. Leave those in place and say so, so it is recoverable.
        if (held.acceptedTs === undefined || typeof invite.ts !== 'number' || invite.ts === held.acceptedTs) {
          consumedInviteIds.add(invite.fromDeviceId);
        } else {
          recordError('remoteUnlock.staleInvite',
            new Error(`Invite from ${invite.fromDeviceId} is older than the key held (clock went backwards?) — kept for retry`));
        }
        continue;
      }
    }
    // The sender must be a registry-authenticated device, and the invite must carry a
    // valid signature from that device's identity key over THIS recipient's id. We use
    // the registry's key/name (not the invite's self-asserted ones) for the stored entry.
    const trusted = trustedByDeviceId.get(invite.fromDeviceId);
    if (!trusted || !invite.sig) continue;
    const hpke = isHpkeBlob(invite.rukHpke) ? invite.rukHpke : null;
    if (!hpke && !invite.rukEcies) continue;
    const sigOk = await verifyPayload(trusted.ecdsaPub, invite.sig, hpke
      ? inviteBytesV2(deviceId, { fromDeviceId: invite.fromDeviceId, ts: invite.ts, rukHpke: hpke })
      : inviteBytes(deviceId, { fromDeviceId: invite.fromDeviceId, ts: invite.ts, rukEcies: invite.rukEcies! }));
    if (!sigOk) continue;
    try {
      let ruk: Uint8Array;
      if (hpke) {
        // psk mode needs this device's keyring (the same repository key): until
        // this device has followed the repository there, the invite waits.
        const psk = hpke.mode === 1 ? await invitePsk(key) : undefined;
        if (hpke.mode === 1 && !psk) continue;
        try {
          ruk = await hpkeOpenWith(identity.ecdhPriv, identity.ecdhPub, hpke, inviteInfo(invite.fromDeviceId, deviceId, invite.ts), psk);
        } catch (err) {
          // Kept in the mailbox: sealed under a keyring this device does not hold
          // (yet, or any more) — the protected device hands it out again once it
          // follows the same repository key. Said, rather than swallowed.
          recordError('remoteUnlock.inviteUnreadable', err);
          continue;
        } finally {
          psk?.psk.fill(0);
        }
      } else {
        ruk = await eciesDecrypt(identity.ecdhPriv, invite.rukEcies!);
      }
      toAdd[invite.fromDeviceId] = { ruk: b64encode(ruk), ecdsaPub: trusted.ecdsaPub, name: trusted.name, acceptedTs: invite.ts };
      ruk.fill(0);
      consumedInviteIds.add(invite.fromDeviceId);
      // A rotation refreshes a bond we already have; only a first-time invite is
      // a NEW enrollment, which is what the return value (and its "N devices
      // added" toast) means.
      if (!held) accepted++;
    } catch { /* not for us / corrupt */ }
  }
  if (Object.keys(toAdd).length > 0) {
    await mutateRemoteApproverFor((cur) => {
      for (const [id, entry] of Object.entries(toAdd)) {
        // Spread over the existing entry: a rotation replaces the key material,
        // it must not drop this device's wipe-lifecycle bookkeeping for it.
        if (!cur[id] || (entry.acceptedTs ?? 0) > (cur[id].acceptedTs ?? 0)) {
          cur[id] = { ...cur[id], ...entry };
        }
      }
      return cur;
    });
  }
  if (consumedInviteIds.size > 0) {
    for (const id of consumedInviteIds) delete inbox[id];
    try {
      await writeApproverInbox(pat, repo, deviceId, inbox, file.sha);
    } catch (err) {
      recordError('remoteUnlock.consumeApproverInvite', err);
    }
  }
  return accepted;
}

/** Devices this (approver) device is enrolled to unlock/wipe. */
export async function listApprovedDevices(): Promise<ManagedDevice[]> {
  const local = await db.localSettings.get('local');
  return Object.entries(local?.remoteApproverFor ?? {}).map(([deviceId, v]) => ({
    deviceId,
    name: v.name,
    lastWipeCommand: v.lastWipeCommand,
    lastWipeAck: v.lastWipeAck,
    lastSeenAt: v.lastSeenAt,
    lastDeniedAt: v.lastDeniedAt,
  }));
}

/** Approver: sign and post a remote-wipe command for an enrolled device. */
export async function sendRemoteWipe(pat: string, repo: string, targetDeviceId: string): Promise<WipeCommandReceipt> {
  if (isParanoidFlagSet()) throw new Error('A Paranoid device cannot issue remote-wipe commands');
  const local = await db.localSettings.get('local');
  const me = local?.deviceId ?? 'unknown';
  if (!local?.remoteApproverFor?.[targetDeviceId]) throw new Error('Not enrolled to manage that device');
  const identity = await ensureDeviceIdentity();
  const base = { target: targetDeviceId, nonce: crypto.randomUUID(), ts: Date.now() };
  const sig = await signPayload(identity.ecdsaPriv, wipeBytes(base));
  const cmd: WipeCommand = { ...base, from: me, sig };
  const path = cmdPath(targetDeviceId);
  const existing = await getFile(pat, repo, path);
  await putFile(pat, repo, path, JSON.stringify(cmd), existing?.sha);
  await updateManagedDevice(targetDeviceId, {
    lastWipeCommand: { nonce: base.nonce, sentAt: base.ts },
    lastWipeAck: undefined,
  });
  return base;
}

type ApproverMap = NonNullable<LocalSettings['remoteApproverFor']>;
type ApproverEntry = ApproverMap[string];

// Serialize every read-modify-write of `remoteApproverFor`. The approver UI refreshes
// wipe statuses on a timer that performs slow network IO, while the user can purge/forget
// in parallel. Without serialization the timer's stale snapshot could clobber a purge and
// resurrect a removed device (TOCTOU). The mutation `fn` must be synchronous (no IO inside
// the critical section); compute anything async BEFORE calling this, then merge here against
// the freshly re-read map. Return null to skip the write.
let approverMapChain: Promise<void> = Promise.resolve();
function mutateRemoteApproverFor(fn: (cur: ApproverMap) => ApproverMap | null): Promise<void> {
  const run = approverMapChain.then(async () => {
    const local = await db.localSettings.get('local');
    const cur: ApproverMap = { ...(local?.remoteApproverFor ?? {}) };
    const next = fn(cur);
    if (next) await db.localSettings.update('local', { remoteApproverFor: next });
  });
  // Keep the chain alive even if one mutation throws, and never reject the chain itself.
  approverMapChain = run.catch((err) => { recordError('remoteUnlock.mutateApproverMap', err); });
  return run;
}

async function updateManagedDevice(
  targetDeviceId: string,
  patch: Partial<ManagedDevice>,
): Promise<void> {
  await mutateRemoteApproverFor((cur) => {
    const entry = cur[targetDeviceId];
    if (!entry) return null;
    cur[targetDeviceId] = { ...entry, ...patch };
    return cur;
  });
}

async function deleteRemoteFileIfExists(pat: string, repo: string, path: string): Promise<void> {
  try {
    const file = await getFile(pat, repo, path);
    if (file) await deleteFile(pat, repo, path, file.sha);
  } catch (err) {
    recordError('remoteUnlock.deleteRemoteFile', err);
  }
}

/** Best-effort: replace a device's registry entry with an authenticated tombstone —
 *  the shared "decommissioned" signal every trusted device acts on (see
 *  RegistryTombstone). Without the MAC key nothing authentic can be written; the
 *  device is then forgotten here only. */
async function writeRegistryTombstone(pat: string, repo: string, deviceId: string, macKey: CryptoKey | null): Promise<void> {
  if (!macKey) {
    recordError('remoteUnlock.tombstone', new Error('No registry key: the device is forgotten on this device only'));
    return;
  }
  // A concurrent registry write (another device's heartbeat) is a 409: read again
  // and retry — swallowing it left the device forgotten here and trusted elsewhere.
  for (let attempt = 1; ; attempt++) {
    try {
      const existing = await getFile(pat, repo, REGISTRY_PATH);
      const reg = (existing && safeParseRegistry(existing.data)) ?? {};
      const removedAt = Date.now();
      reg[deviceId] = { deviceId, removed: true, removedAt, mac: await registryMac(macKey, tombstoneBytes(deviceId, removedAt)) };
      await putFile(pat, repo, REGISTRY_PATH, JSON.stringify(reg), existing?.sha);
      return;
    } catch (err) {
      if (err instanceof Error && err.message === 'CONFLICT' && attempt < 3) continue;
      recordError('remoteUnlock.tombstone', err);
      return;
    }
  }
}

/** Raw registry key presence (NOT MAC-verified) used only to detect decommissioned devices.
 *  Raw keys avoid false drops if an entry's MAC is transiently unverifiable. `present` is
 *  false when the file is absent OR unreadable (e.g. a GitHub 5xx) so a transient backend
 *  failure can never be misread as a mass decommission. */
/**
 * Which devices the registry lists, and — for the entries whose MAC verifies
 * (so a backend writer can't fake one) — when each was last refreshed.
 */
async function readRegistryKeys(pat: string, repo: string, macKey: CryptoKey | null): Promise<{ present: boolean; ids: Set<string>; seenAt: Map<string, number>; tombstoned: Set<string>; authentic: Map<string, RegistryEntry> }> {
  const seenAt = new Map<string, number>();
  const tombstoned = new Set<string>();
  const authentic = new Map<string, RegistryEntry>();
  try {
    const file = await getFile(pat, repo, REGISTRY_PATH);
    const reg = file ? safeParseRegistry(file.data) : null;
    if (!reg) return { present: false, ids: new Set<string>(), seenAt, tombstoned, authentic };
    if (macKey) {
      for (const e of Object.values(reg)) {
        if (!e || typeof e !== 'object') continue; // a primitive in the file is nobody
        if (await isAuthenticTombstone(e, macKey)) tombstoned.add(e.deviceId);
        else if ('updatedAt' in e && Number.isFinite(e.updatedAt) && await isAuthenticEntry(e, macKey)) {
          seenAt.set(e.deviceId, e.updatedAt);
          authentic.set(e.deviceId, e);
        }
      }
    }
    return { present: true, ids: new Set(Object.keys(reg)), seenAt, tombstoned, authentic };
  } catch (err) {
    recordError('remoteUnlock.readRegistryKeys', err);
    return { present: false, ids: new Set<string>(), seenAt, tombstoned, authentic };
  }
}

// === Locked device: poll for commands (wipe) and unlock responses ===

/**
 * Poll this device's command file; if it carries a wipe command validly signed by
 * ANY enrolled approver, run panicWipe(). Uses a conditional request (etag) so
 * repeated polls are rate-limit-free; pass the prior etag, store the returned one.
 */
export async function pollRemoteCommands(pat: string, repo: string, deviceId: string, etag?: string | null): Promise<{ etag: string | null; wiped: boolean }> {
  const res: ConditionalFile = await getFileConditional(pat, repo, cmdPath(deviceId), etag);
  if (res.status === 'unchanged') return { etag: res.etag, wiped: false };
  if (res.status === 'absent') return { etag: null, wiped: false };

  const cmd = (() => { try { return JSON.parse(res.data) as WipeCommand; } catch { return null; } })();
  if (cmd && cmd.target === deviceId && typeof cmd.sig === 'string' && Number.isFinite(cmd.ts)) {
    const approvers = await approverVerifyKeys();
    for (const approver of approvers) {
      // A command signed before this device (re)made that approver one is a
      // leftover: turning remote unlock off and on again — or removing and
      // re-adding an approver — kept the same device id, and a wipe sent in
      // between (an "inactive" device wiped, then forgotten) fired on the
      // device in use the moment it was enrolled again.
      if (approver.addedAt && cmd.ts < approver.addedAt - WIPE_COMMAND_SKEW_MS) continue;
      if (await verifyPayload(approver.ecdsaPub, cmd.sig, wipeBytes({ target: cmd.target, nonce: cmd.nonce, ts: cmd.ts }))) {
        try {
          await publishWipeStatus(pat, repo, cmd, approver.deviceId, deviceId);
        } catch (err) {
          recordError('remoteUnlock.publishWipeStatus', err);
        }
        const { panicWipe } = await import('../lib/panic-wipe');
        await panicWipe();
        return { etag: res.etag, wiped: true };
      }
    }
  }
  return { etag: res.etag, wiped: false };
}

/** Cached approver verify-keys for THIS protected device (from the vault). */
async function approverVerifyKeys(): Promise<Array<{ deviceId: string; ecdsaPub: JsonWebKey; addedAt?: number }>> {
  const vault = await db.vault.get('vault');
  return (vault?.remoteUnlock?.approvers ?? []).map((a) => ({ deviceId: a.deviceId, ecdsaPub: a.ecdsaPub, addedAt: a.addedAt }));
}
// Clock difference allowed between an approver and this device when dating a command.
const WIPE_COMMAND_SKEW_MS = 10 * 60_000;

async function publishWipeStatus(
  pat: string,
  repo: string,
  cmd: WipeCommand,
  fromApproverDeviceId: string,
  protectedDeviceId: string,
): Promise<void> {
  const local = await db.localSettings.get('local');
  const identity = local?.deviceIdentity;
  if (!identity) throw new Error('This device has no identity key for wipe confirmation');
  const base = {
    target: protectedDeviceId,
    commandNonce: cmd.nonce,
    commandTs: cmd.ts,
    wipedAt: Date.now(),
    fromApproverDeviceId,
    protectedDeviceId,
  };
  const sig = await signPayload(identity.ecdsaPriv, wipeStatusBytes(base));
  const status: WipeStatus = { ...base, sig };
  const path = wipeStatusPath(protectedDeviceId);
  const existing = await getFile(pat, repo, path);
  await putFile(pat, repo, path, JSON.stringify(status), existing?.sha, undefined, { keepalive: true });
}

export async function readRemoteWipeStatus(
  pat: string,
  repo: string,
  targetDeviceId: string,
): Promise<VerifiedWipeStatus | null> {
  if (isParanoidFlagSet()) return null;
  const local = await db.localSettings.get('local');
  const entry = local?.remoteApproverFor?.[targetDeviceId];
  if (!entry) return null;
  const file = await getFile(pat, repo, wipeStatusPath(targetDeviceId));
  if (!file) return null;
  const status = (() => { try { return JSON.parse(file.data) as WipeStatus; } catch { return null; } })();
  if (!status || status.target !== targetDeviceId || status.protectedDeviceId !== targetDeviceId || typeof status.sig !== 'string') {
    return null;
  }
  const ok = await verifyPayload(entry.ecdsaPub, status.sig, wipeStatusBytes({
    target: status.target,
    commandNonce: status.commandNonce,
    commandTs: status.commandTs,
    wipedAt: status.wipedAt,
    fromApproverDeviceId: status.fromApproverDeviceId,
    protectedDeviceId: status.protectedDeviceId,
  }));
  if (!ok) return null;
  return {
    commandNonce: status.commandNonce,
    commandTs: status.commandTs,
    wipedAt: status.wipedAt,
    fromApproverDeviceId: status.fromApproverDeviceId,
  };
}

/**
 * Read the (shared) wipe command file for a managed device. Display-only: any approver's
 * command counts, and the signature is NOT verified here — an approver only holds the
 * protected device's verify key, not the other approvers'. Authority is unaffected: the
 * actual wipe runs on the protected device, which verifies the approver signature in
 * pollRemoteCommands(). This just lets every trusted device show the same "pending" state.
 */
async function readRemoteWipeCommand(pat: string, repo: string, targetDeviceId: string): Promise<ManagedDevice['lastWipeCommand'] | null> {
  const file = await getFile(pat, repo, cmdPath(targetDeviceId));
  if (!file) return null;
  const cmd = (() => { try { return JSON.parse(file.data) as WipeCommand; } catch { return null; } })();
  if (!cmd || cmd.target !== targetDeviceId || typeof cmd.nonce !== 'string' || typeof cmd.ts !== 'number') {
    return null;
  }
  return { nonce: cmd.nonce, sentAt: cmd.ts };
}

type LifecycleDecision =
  | { kind: 'confirmed'; command: ManagedDevice['lastWipeCommand']; ack: ManagedDevice['lastWipeAck'] }
  | { kind: 'pending'; command: ManagedDevice['lastWipeCommand'] }
  | { kind: 'idle' }
  | { kind: 'drop' };

/**
 * Derive each managed device's lifecycle from the SHARED repo files so all trusted devices
 * converge on the same view: confirmed (signed wipe-status) > pending (wipe command present)
 * > decommissioned (gone from the registry, our shared "forgotten/wiped" signal) > idle.
 * Network reads happen here; the resulting decisions are applied atomically (and without
 * resurrecting concurrently-removed devices) via mutateRemoteApproverFor.
 */
export async function refreshManagedDeviceWipeStatuses(pat: string, repo: string, macKey?: CryptoKey): Promise<ManagedDevice[]> {
  if (isParanoidFlagSet()) return [];
  const local = await db.localSettings.get('local');
  const snapshot = local?.remoteApproverFor ?? {};
  const key = macKey ?? await getRegistryMacKey().catch(() => null);
  const registry = await readRegistryKeys(pat, repo, key);

  // A name stored as a sealed blob: the invite was accepted by a build that could
  // not open the registry's sealed names. Opened here once the entry verifies.
  const repairedNames = new Map<string, string>();
  for (const [deviceId, entry] of Object.entries(snapshot)) {
    const raw = registry.authentic.get(deviceId);
    if (!key || !raw || !isSealedEntry(entry)) continue;
    const opened = await openEntry(raw, key);
    if (opened) repairedNames.set(deviceId, opened.name);
  }

  const decisions: Record<string, LifecycleDecision> = {};
  for (const deviceId of Object.keys(snapshot)) {
    // Decommission wins over everything: a device another trusted device forgot or purged
    // is gone for all of them — even with a wipe command still armed. Only an AUTHENTIC
    // tombstone counts: absence, a corrupt file or a forged tombstone are things anyone
    // with the PAT can produce.
    if (registry.tombstoned.has(deviceId)) {
      decisions[deviceId] = { kind: 'drop' };
      continue;
    }
    // Per-device read failures (e.g. a transient GitHub 5xx) must not abort the whole refresh
    // or wipe out this device's cached state — skip it this cycle and retry on the next.
    try {
      const status = await readRemoteWipeStatus(pat, repo, deviceId);
      if (status) {
        decisions[deviceId] = {
          kind: 'confirmed',
          command: { nonce: status.commandNonce, sentAt: status.commandTs },
          ack: { commandNonce: status.commandNonce, wipedAt: status.wipedAt, verifiedAt: Date.now() },
        };
        continue;
      }
      const command = await readRemoteWipeCommand(pat, repo, deviceId);
      if (command) {
        decisions[deviceId] = { kind: 'pending', command };
        continue;
      }
      decisions[deviceId] = { kind: 'idle' };
    } catch (err) {
      recordError('remoteUnlock.refreshDevice', err);
    }
  }

  await mutateRemoteApproverFor((cur) => {
    let changed = false;
    for (const [deviceId, name] of repairedNames) {
      if (cur[deviceId] && isSealedEntry(cur[deviceId])) {
        cur[deviceId] = { ...cur[deviceId], name };
        changed = true;
      }
    }
    // "Last seen": only ever moves forward (entries are MAC-verified above).
    for (const [deviceId, seen] of registry.seenAt) {
      const entry = cur[deviceId];
      if (entry && seen > (entry.lastSeenAt ?? 0)) {
        cur[deviceId] = { ...entry, lastSeenAt: seen };
        changed = true;
      }
    }
    for (const [deviceId, decision] of Object.entries(decisions)) {
      const entry = cur[deviceId];
      if (!entry) continue; // concurrently purged/forgotten — do not resurrect
      if (decision.kind === 'drop') {
        delete cur[deviceId];
        changed = true;
      } else if (decision.kind === 'confirmed') {
        cur[deviceId] = { ...entry, lastWipeCommand: decision.command, lastWipeAck: decision.ack };
        changed = true;
      } else if (decision.kind === 'pending') {
        cur[deviceId] = { ...entry, lastWipeCommand: decision.command, lastWipeAck: undefined };
        changed = true;
      } else if (entry.lastWipeCommand || entry.lastWipeAck) {
        cur[deviceId] = { ...entry, lastWipeCommand: undefined, lastWipeAck: undefined };
        changed = true;
      }
    }
    return changed ? cur : null;
  });
  return listApprovedDevices();
}

/**
 * Approver, in the background: drop the managed devices another trusted device has
 * decommissioned (authentic tombstones only). The full refresh runs only while the
 * Security settings are open, so a forgotten — maybe stolen — device's unlock
 * prompts kept appearing on the others until someone opened them. Returns the ids dropped.
 */
export async function dropDecommissionedDevices(pat: string, repo: string, macKey?: CryptoKey): Promise<string[]> {
  if (isParanoidFlagSet()) return [];
  const local = await db.localSettings.get('local');
  const managed = Object.keys(local?.remoteApproverFor ?? {});
  if (managed.length === 0) return [];
  const registry = await readRegistryKeys(pat, repo, macKey ?? await getRegistryMacKey().catch(() => null));
  const gone = managed.filter((id) => registry.tombstoned.has(id));
  if (gone.length > 0) {
    await mutateRemoteApproverFor((cur) => {
      for (const id of gone) delete cur[id];
      return cur;
    });
  }
  return gone;
}

export async function purgeManagedDevice(pat: string, repo: string, targetDeviceId: string, macKey?: CryptoKey): Promise<void> {
  if (isParanoidFlagSet()) throw new Error('A Paranoid device cannot manage remote wipe records');
  const local = await db.localSettings.get('local');
  if (!local?.remoteApproverFor?.[targetDeviceId]) throw new Error('Not enrolled to manage that device');
  if (!local.deviceId) throw new Error('This trusted device has no device ID');
  const status = await readRemoteWipeStatus(pat, repo, targetDeviceId);
  if (!status) throw new Error('Purge is only available after a verified wipe confirmation');

  // Best-effort remote cleanup; the local entry is removed regardless (so a transient GitHub
  // failure can never leave a phantom device on this trusted device's list).
  await removeApproverInvite(pat, repo, local.deviceId, targetDeviceId).catch((err) => recordError('remoteUnlock.purge.removeInvite', err));
  await writeRegistryTombstone(pat, repo, targetDeviceId, macKey ?? await getRegistryMacKey().catch(() => null));
  // One at a time: GitHub documents that concurrent writes to one branch
  // conflict, and the parallel deletes left some of these files behind.
  for (const path of [cmdPath(targetDeviceId), wipeStatusPath(targetDeviceId), unlockReqPath(targetDeviceId), unlockRespPath(targetDeviceId)]) {
    await deleteRemoteFileIfExists(pat, repo, path);
  }
  await mutateRemoteApproverFor((cur) => { delete cur[targetDeviceId]; return cur; });
}

export async function forgetManagedDeviceAfterWipeCommand(pat: string, repo: string, targetDeviceId: string, macKey?: CryptoKey): Promise<void> {
  if (isParanoidFlagSet()) throw new Error('A Paranoid device cannot manage remote wipe records');
  const local = await db.localSettings.get('local');
  const entry = local?.remoteApproverFor?.[targetDeviceId];
  if (!entry) throw new Error('Not enrolled to manage that device');
  if (!local.deviceId) throw new Error('This trusted device has no device ID');
  const status = await readRemoteWipeStatus(pat, repo, targetDeviceId);
  if (status) throw new Error('Use purge for confirmed wiped devices');
  const recoveredCommand = await readRemoteWipeCommand(pat, repo, targetDeviceId);
  if (!entry.lastWipeCommand && !recoveredCommand) throw new Error('Send a wipe command before forgetting this device');

  // Decommission across all trusted devices (registry-entry removal) but KEEP the wipe command
  // armed so the target still self-wipes if it ever comes back online. Best-effort remote ops;
  // local entry always removed.
  await removeApproverInvite(pat, repo, local.deviceId, targetDeviceId).catch((err) => recordError('remoteUnlock.forget.removeInvite', err));
  await writeRegistryTombstone(pat, repo, targetDeviceId, macKey ?? await getRegistryMacKey().catch(() => null));
  for (const path of [unlockReqPath(targetDeviceId), unlockRespPath(targetDeviceId)]) {
    await deleteRemoteFileIfExists(pat, repo, path);
  }
  await mutateRemoteApproverFor((cur) => { delete cur[targetDeviceId]; return cur; });
}

// --- Unlock exchange (laptop side, while locked) ---

let pendingUnlock: { nonce: string; k: Uint8Array; code: string; expiresAt: number; requestDigest: string } | null = null;

/** Build + post an unlock request to all enrolled approvers; returns the code to display. */
export async function requestRemoteUnlock(pat: string, repo: string, deviceId: string): Promise<{ code: string }> {
  const vault = await db.vault.get('vault');
  const approvers = vault?.remoteUnlock?.approvers ?? [];
  if (approvers.length === 0) throw new Error('No trusted devices are enrolled');
  const local = await db.localSettings.get('local');
  const identity = local?.deviceIdentity;
  if (!identity) throw new Error('This device has no identity key');

  const k = crypto.getRandomValues(new Uint8Array(32));
  const nonce = crypto.randomUUID();
  const ts = Date.now();
  // HPKE for an approver whose build speaks it, under each request psk this
  // device holds (the current remote-unlock key's and, mid hand-out, the staged
  // one's: the approver may hold either); ECIES for an older one.
  const psks = [local?.remoteUnlockRequestPsk?.current, local?.remoteUnlockRequestPsk?.next].filter((p): p is string => !!p);
  // All or nothing: an older approver drops a whole request that has an HPKE
  // part for anyone (its reader takes every part for ECIES).
  const hpke = psks.length > 0 && approvers.every((a) => a.caps?.includes(CAP_HPKE));
  const kForApprover: Record<string, RequestKey> = {};
  for (const a of approvers) {
    if (!hpke) {
      kForApprover[a.deviceId] = await eciesEncryptTo(a.ecdhPub, k);
      continue;
    }
    const blobs: HpkeBlob[] = [];
    for (const p of psks) {
      const psk = b64decode(p);
      try {
        blobs.push(await hpkeSealTo(a.ecdhPub, k, requestInfo(deviceId, a.deviceId, nonce), { psk, id: REQUEST_PSK_ID }));
      } finally {
        psk.fill(0);
      }
    }
    kForApprover[a.deviceId] = { hpke: blobs };
  }

  const sig = await signPayload(identity.ecdsaPriv, requestBytes({ fromDeviceId: deviceId, nonce, ts, kForApprover }));
  const req: UnlockRequest = { fromDeviceId: deviceId, nonce, ts, kForApprover, sig };
  await rewriteFile(pat, repo, unlockReqPath(deviceId), () => JSON.stringify(req));

  const code = await verificationCode(concat(k, te.encode(nonce)));
  const digest = await requestDigest({ fromDeviceId: deviceId, nonce, ts, kForApprover });
  pendingUnlock = { nonce, k, code, expiresAt: ts + REQUEST_TTL_MS, requestDigest: digest };
  return { code };
}

/** True once the in-RAM pending request has passed its TTL (or there is none). */
function pendingUnlockExpired(): boolean {
  return !pendingUnlock || Date.now() > pendingUnlock.expiresAt;
}

/**
 * Drop the pending ephemeral key and best-effort delete the stale remote request
 * AND any late approval response — its session key is gone, so the response is
 * undecryptable; deleting it just keeps the repo clean of dead ceremony files.
 */
export async function expirePendingUnlock(pat: string, repo: string, deviceId: string): Promise<void> {
  cancelRemoteUnlock(); // zeroes k and clears pendingUnlock
  await deleteRemoteFileIfExists(pat, repo, unlockReqPath(deviceId));
  await deleteRemoteFileIfExists(pat, repo, unlockRespPath(deviceId));
}

export function cancelRemoteUnlock(): void {
  if (pendingUnlock) { pendingUnlock.k.fill(0); pendingUnlock = null; }
}

/** Whether a request this device posted can still be approved (it hasn't run out). */
export function isUnlockRequestLive(): boolean {
  return !pendingUnlockExpired();
}

/** Whether a ceremony is in flight — lets a caller skip the teardown's network I/O. */
export function hasPendingUnlock(): boolean {
  return pendingUnlock !== null;
}

/**
 * Poll for an approver's response to the pending request. On a valid, approver-
 * signed response, decrypt RUK with the in-RAM session key and unlock. Returns
 * 'unlocked' | 'waiting'. Uses conditional requests for cheap polling.
 */
export async function pollRemoteUnlock(pat: string, repo: string, deviceId: string, etag?: string | null): Promise<{
  etag: string | null;
  status: 'unlocked' | 'waiting' | 'expired' | 'wrong-key';
  /** 'wrong-key': the trusted device that approved — its key no longer opens this vault. */
  approverName?: string;
}> {
  if (!pendingUnlock) return { etag: etag ?? null, status: 'waiting' };
  // Enforce the TTL on the requester side too: once expired, wipe the in-RAM session
  // key and delete the stale request so a late/replayed response can't be accepted
  // against still-resident key material (ACR-006).
  if (pendingUnlockExpired()) {
    await expirePendingUnlock(pat, repo, deviceId);
    return { etag: null, status: 'expired' };
  }
  const res = await getFileConditional(pat, repo, unlockRespPath(deviceId), etag);
  if (res.status !== 'ok') return { etag: res.status === 'unchanged' ? res.etag : null, status: 'waiting' };

  const resp = (() => { try { return JSON.parse(res.data) as UnlockResponse; } catch { return null; } })();
  if (!resp || resp.forNonce !== pendingUnlock.nonce) return { etag: res.etag, status: 'waiting' };
  // The signed response must answer the EXACT request this device posted (ACR-001):
  // a response bound to any other request digest is ignored, even if approver-signed.
  if (resp.requestDigest !== pendingUnlock.requestDigest) return { etag: res.etag, status: 'waiting' };

  const vault = await db.vault.get('vault');
  const approver = (vault?.remoteUnlock?.approvers ?? []).find((a) => a.deviceId === resp.fromApproverDeviceId);
  if (!approver) return { etag: res.etag, status: 'waiting' };
  const ok = await verifyPayload(approver.ecdsaPub, resp.sig, responseBytes({
    forNonce: resp.forNonce, fromApproverDeviceId: resp.fromApproverDeviceId, ts: resp.ts, respBlob: resp.respBlob, requestDigest: resp.requestDigest,
  }));
  if (!ok) return { etag: res.etag, status: 'waiting' };

  // Approved — with a key that does not open this vault (one this device replaced
  // and the approver never picked up): said, where it used to wait out the TTL
  // in silence. Still waiting: another trusted device may approve.
  // A failure on this side (a database error) is retried: no ETag kept, so the
  // next poll reads the response again instead of hearing "unchanged" forever.
  const retry = { etag: null, status: 'waiting' as const };
  let ruk: Uint8Array;
  try {
    const sessionKey = await importKekFromBytes(pendingUnlock.k);
    ruk = b64decode(await decryptBlob(sessionKey, resp.respBlob, ctx('unlock-response', `${pendingUnlock.nonce}|${pendingUnlock.requestDigest}`)));
  } catch {
    return retry;
  }
  let unlocked: boolean;
  try {
    unlocked = await unlockWithRemoteKey(ruk);
  } catch {
    return retry;
  } finally {
    ruk.fill(0);
  }
  // Approved — with a key that does not open this vault (one this device replaced
  // and the approver never picked up): said, where it used to wait out the TTL in
  // silence. Still waiting: another trusted device may approve.
  if (!unlocked) return { etag: res.etag, status: 'wrong-key', approverName: approver.name };
  cancelRemoteUnlock();
  // Consume the response AND the request so it can't be replayed and so other
  // trusted devices' prompts detect it was handled (request gone before expiry).
  try { const r = await getFile(pat, repo, unlockRespPath(deviceId)); if (r) await deleteFile(pat, repo, unlockRespPath(deviceId), r.sha); } catch { /* best effort */ }
  try { const q = await getFile(pat, repo, unlockReqPath(deviceId)); if (q) await deleteFile(pat, repo, unlockReqPath(deviceId), q.sha); } catch { /* best effort */ }
  return { etag: res.etag, status: 'unlocked' };
}

// --- Unlock exchange (approver side) ---

export interface PendingApproval {
  fromDeviceId: string; fromName: string; nonce: string; code: string; expiresAt: number; requestDigest: string;
  // Set while requests from this device are paused (one was declined less than
  // DENIAL_PAUSE_MS ago): it is held back — not raised as a prompt — until then,
  // unless the user asks to see it. Held back, not dropped: dropped, the paused
  // device just waited on a code nobody would ever see.
  heldUntil?: number;
}

/**
 * Approver: read a pending unlock request from a managed device, verify its
 * signature + freshness, and return the request + verification code to show the
 * user. Returns null if none / invalid / not enrolled / this device is Paranoid.
 */
/**
 * Why a request from a managed device cannot be answered here — said on screen,
 * where it used to be dropped without a word (the locked device just waited on a
 * code nobody saw):
 * - 'bad-signature': not signed by the key this device holds for it (it was set
 *   up again — or someone else wrote it);
 * - 'dated-ahead': dated more than REQUEST_FUTURE_SKEW_MS ahead of this clock;
 * - 'not-for-this-device': it carries no key for this device (no longer one of
 *   its trusted devices);
 * - 'undecryptable': made for an older key of this device.
 */
export type RequestProblem = 'bad-signature' | 'dated-ahead' | 'not-for-this-device' | 'undecryptable';
export interface UndeliverableRequest { fromDeviceId: string; fromName: string; nonce: string; problem: RequestProblem; aheadMs?: number }
export type InspectedRequest = { approval: PendingApproval } | { undeliverable: UndeliverableRequest };

// A request file anyone with the token could have written: the shape is checked
// before anything reads into it (a missing blob field threw, every poll).
function isWellFormedRequest(v: unknown): v is UnlockRequest {
  const r = v as Partial<UnlockRequest> | null;
  if (!r || typeof r !== 'object' || typeof r.fromDeviceId !== 'string' || typeof r.nonce !== 'string'
    || !Number.isFinite(r.ts) || typeof r.sig !== 'string' || !r.kForApprover || typeof r.kForApprover !== 'object') return false;
  return Object.values(r.kForApprover).every((b) => !!b && typeof b === 'object' && ('hpke' in b
    ? Array.isArray(b.hpke) && b.hpke.length > 0 && b.hpke.length <= 2 && b.hpke.every(isHpkeBlob)
    : typeof (b as EciesBlob).ct === 'string' && typeof (b as EciesBlob).epk?.x === 'string'));
}

/**
 * Approver: the session key `k` of a request, from this device's part of it —
 * HPKE under the request psk (derived from the remote-unlock key this device
 * holds), or ECIES from an older requester.
 */
async function openRequestKey(
  identity: DeviceIdentity, blob: RequestKey, rukB64: string, fromDeviceId: string, myId: string, nonce: string,
): Promise<Uint8Array> {
  if (!isHpkeRequestKey(blob)) return eciesDecrypt(identity.ecdhPriv, blob);
  const ruk = b64decode(rukB64);
  const psk = await requestPskFromRuk(ruk, fromDeviceId);
  ruk.fill(0);
  try {
    for (const b of blob.hpke) {
      try {
        return await hpkeOpenWith(identity.ecdhPriv, identity.ecdhPub, b, requestInfo(fromDeviceId, myId, nonce), { psk, id: REQUEST_PSK_ID });
      } catch { /* sealed under the other psk: try the next */ }
    }
    throw new Error('No part of this request opens here');
  } finally {
    psk.fill(0);
  }
}

/**
 * Approver: read a pending unlock request from a managed device, verify its
 * signature + freshness, and return the request + verification code to show the
 * user — or, for one that cannot be answered here, why. Returns null if there is
 * none / it is stale or garbage / not enrolled / this device is Paranoid.
 */
export async function inspectPendingRequest(pat: string, repo: string, fromDeviceId: string): Promise<InspectedRequest | null> {
  if (isParanoidFlagSet()) return null;
  const local = await db.localSettings.get('local');
  const entry = local?.remoteApproverFor?.[fromDeviceId];
  if (!entry) return null;
  const file = await getFile(pat, repo, unlockReqPath(fromDeviceId));
  if (!file) return null;
  const req = (() => { try { return JSON.parse(file.data) as unknown; } catch { return null; } })();
  if (!isWellFormedRequest(req) || req.fromDeviceId !== fromDeviceId) return null;
  if (Date.now() - req.ts > REQUEST_TTL_MS) return null; // stale / replay
  const undeliverable = (problem: RequestProblem, extra: Partial<UndeliverableRequest> = {}): InspectedRequest =>
    ({ undeliverable: { fromDeviceId, fromName: entry.name, nonce: req.nonce, problem, ...extra } });
  if (!(await verifyPayload(entry.ecdsaPub, req.sig, requestBytes({ fromDeviceId: req.fromDeviceId, nonce: req.nonce, ts: req.ts, kForApprover: req.kForApprover })))) {
    return undeliverable('bad-signature');
  }
  if (req.ts > Date.now() + REQUEST_FUTURE_SKEW_MS) return undeliverable('dated-ahead', { aheadMs: req.ts - Date.now() });
  const myId = local?.deviceId ?? '';
  const myBlob = Object.prototype.hasOwnProperty.call(req.kForApprover, myId) ? req.kForApprover[myId] : undefined;
  if (!myBlob) return undeliverable('not-for-this-device');
  const identity = await ensureDeviceIdentity();
  let k: Uint8Array;
  try { k = await openRequestKey(identity, myBlob, entry.ruk, fromDeviceId, myId, req.nonce); } catch { return undeliverable('undecryptable'); }
  const code = await verificationCode(concat(k, te.encode(req.nonce)));
  k.fill(0);
  const digest = await requestDigest({ fromDeviceId: req.fromDeviceId, nonce: req.nonce, ts: req.ts, kForApprover: req.kForApprover });
  const paused = !!entry.lastDeniedAt && Date.now() - entry.lastDeniedAt < DENIAL_PAUSE_MS; // just denied
  return {
    approval: {
      fromDeviceId, fromName: entry.name, nonce: req.nonce, code, expiresAt: req.ts + REQUEST_TTL_MS, requestDigest: digest,
      ...(paused ? { heldUntil: entry.lastDeniedAt! + DENIAL_PAUSE_MS } : {}),
    },
  };
}

/** The answerable request from `fromDeviceId`, or null (see inspectPendingRequest). */
export async function readPendingApproval(pat: string, repo: string, fromDeviceId: string): Promise<PendingApproval | null> {
  const inspected = await inspectPendingRequest(pat, repo, fromDeviceId);
  return inspected && 'approval' in inspected ? inspected.approval : null;
}

/**
 * Approver: APPROVE a pending request — re-derive the session key, wrap RUK under
 * it, sign, and post the response. The user must have matched the code first.
 *
 * `expectedDigest` is the `requestDigest` returned by `readPendingApproval` for the
 * request whose verification code the user just matched. We re-verify the requester
 * signature AND require the re-read request to hash to `expectedDigest`, so a backend
 * /PAT writer that swaps the request after the code is shown cannot redirect RUK to
 * attacker-controlled key material (ACR-001).
 */
export async function approveRemoteUnlock(pat: string, repo: string, fromDeviceId: string, expectedDigest: string): Promise<void> {
  if (isParanoidFlagSet()) throw new Error('A Paranoid device cannot approve remote unlock');
  const local = await db.localSettings.get('local');
  const entry = local?.remoteApproverFor?.[fromDeviceId];
  if (!entry) throw new Error('Not enrolled for that device');
  const myId = local?.deviceId ?? '';
  const file = await getFile(pat, repo, unlockReqPath(fromDeviceId));
  if (!file) throw new Error('No unlock request found');
  const req = (() => { try { return JSON.parse(file.data) as unknown; } catch { return null; } })();
  if (!isWellFormedRequest(req) || req.fromDeviceId !== fromDeviceId || !Object.prototype.hasOwnProperty.call(req.kForApprover, myId)) {
    throw new Error('No unlock request found');
  }
  if (Date.now() - req.ts > REQUEST_TTL_MS) throw new Error('Request expired');
  if (req.ts > Date.now() + REQUEST_FUTURE_SKEW_MS) throw new Error('Unlock request is dated in the future — approval aborted');
  // Re-verify the requester signature (the request must be genuine)...
  if (!(await verifyPayload(entry.ecdsaPub, req.sig, requestBytes({ fromDeviceId: req.fromDeviceId, nonce: req.nonce, ts: req.ts, kForApprover: req.kForApprover })))) {
    throw new Error('Unlock request signature is invalid — approval aborted');
  }
  // ...and that it is byte-for-byte the request the user saw and matched the code for.
  if ((await requestDigest({ fromDeviceId: req.fromDeviceId, nonce: req.nonce, ts: req.ts, kForApprover: req.kForApprover })) !== expectedDigest) {
    throw new Error('Unlock request changed since it was shown — approval aborted');
  }
  const identity = await ensureDeviceIdentity();
  const myBlob = req.kForApprover[myId];
  const k = await openRequestKey(identity, myBlob, entry.ruk, fromDeviceId, myId, req.nonce);
  try {
    const sessionKey = await importKekFromBytes(k);
    // Answered in the format the requester's build reads: an ECIES request
    // comes from a build without envelopes.
    if (!isHpkeRequestKey(myBlob)) markLegacyWriteKey(sessionKey);
    const respBlob = await encryptBlob(sessionKey, entry.ruk, ctx('unlock-response', `${req.nonce}|${expectedDigest}`)); // entry.ruk is base64; recovered as base64 on the other end
    const ts = Date.now();
    const sig = await signPayload(identity.ecdsaPriv, responseBytes({ forNonce: req.nonce, fromApproverDeviceId: myId, ts, respBlob, requestDigest: expectedDigest }));
    const resp: UnlockResponse = { forNonce: req.nonce, fromApproverDeviceId: myId, ts, respBlob, requestDigest: expectedDigest, sig };
    await rewriteFile(pat, repo, unlockRespPath(fromDeviceId), () => JSON.stringify(resp));
  } finally {
    k.fill(0);
  }
}

/**
 * Approver: remember that a request from this device was declined. Its requests
 * are not shown for DENIAL_PAUSE_MS, and Settings says what a request you did not
 * expect means (its key is likely out: remove it, re-key it).
 */
export async function recordRemoteDenial(fromDeviceId: string): Promise<void> {
  await mutateRemoteApproverFor((cur) => {
    const entry = cur[fromDeviceId];
    if (!entry) return null;
    cur[fromDeviceId] = { ...entry, lastDeniedAt: Date.now() };
    return cur;
  });
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a); out.set(b, a.length);
  return out;
}

// === High-level helpers for the UI ===

/**
 * The sync password, wherever it currently lives: in the unlocked vault (Paranoid
 * Mode) or plaintext in localSettings (non-Paranoid). Needed by both the protected
 * device and the approver to derive the registry MAC key.
 */
async function getSyncPassword(): Promise<string | null> {
  const fromVault = getVaultSecrets()?.syncPassword;
  if (fromVault) return fromVault;
  const local = await db.localSettings.get('local');
  return local?.encryptionPassword ?? null;
}

/** The PAT, wherever it currently lives (vault when Paranoid+unlocked, else localSettings). */
async function getActivePat(): Promise<string | null> {
  const fromVault = getVaultSecrets()?.githubPat;
  if (fromVault) return fromVault;
  const local = await db.localSettings.get('local');
  return local?.githubPat ?? null;
}

/** Registry MAC key from the current syncPassword + the cached sync salt, or null. */
/**
 * This device's identity fingerprint — what a protected device shows for it while
 * enrolling approvers. Settings shows it here so the two can actually be compared
 * (it used to be shown on the protected side only). Null before an identity exists.
 */
export async function ownFingerprint(): Promise<string | null> {
  const local = await db.localSettings.get('local');
  return local?.deviceIdentity ? identityFingerprint(publicIdentityOf(local.deviceIdentity)) : null;
}

/**
 * Right after this device turned Paranoid: publish its (new) identity as Paranoid,
 * so protected devices stop offering it as an approver and stop sending it keys,
 * and empty the mailbox of invites addressed to the old identity. Best effort;
 * needs sync.
 */
export async function retireApproverRole(): Promise<void> {
  await publishOwnRegistryEntry();
  const local = await db.localSettings.get('local');
  const repo = local?.githubRepo;
  const pat = getVaultSecrets()?.githubPat;
  if (!pat || !repo || !local?.deviceId) return;
  await deleteRemoteFileIfExists(pat, repo, approverInboxPath(local.deviceId));
}

// The last registry key derived on a device NOT in Paranoid Mode (its sync
// password is on disk in the clear anyway). A Paranoid device derives it each
// time: no key from its password outlives a lock.
let registryMacKeyCache: { sp: string; salt: string; key: Promise<CryptoKey> } | null = null;

export async function getRegistryMacKey(): Promise<CryptoKey | null> {
  const sp = await getSyncPassword();
  const salt = getCachedSalt();
  if (!sp || !salt) return null;
  if (isParanoidFlagSet()) {
    registryMacKeyCache = null;
    return deriveRegistryMacKey(sp, salt);
  }
  if (registryMacKeyCache?.sp !== sp || registryMacKeyCache.salt !== salt) {
    const key = deriveRegistryMacKey(sp, salt);
    registryMacKeyCache = { sp, salt, key };
    key.catch(() => { if (registryMacKeyCache?.key === key) registryMacKeyCache = null; });
  }
  return registryMacKeyCache.key;
}

/**
 * Publish/refresh THIS device's authenticated registry entry so other devices can
 * discover and trust it (a Paranoid-OFF device becomes an eligible approver
 * candidate; a Paranoid device advertises itself as ineligible). No-op (returns
 * false) until sync is set up and the encryption salt is cached. Safe to call
 * repeatedly; callers throttle.
 */
export async function publishOwnRegistryEntry(): Promise<boolean> {
  const local = await db.localSettings.get('local');
  const pat = await getActivePat();
  const repo = local?.githubRepo;
  const deviceId = local?.deviceId;
  const macKey = await getRegistryMacKey();
  if (!pat || !repo || !deviceId || !macKey) return false;
  const identity = await ensureDeviceIdentity();
  const entry = await buildRegistryEntry(deviceId, await getDeviceName(), publicIdentityOf(identity), isParanoidFlagSet(), macKey);
  await publishRegistryEntry(pat, repo, entry);
  return true;
}

/**
 * Once per device, after a successful sync: seal the registry entries still
 * carrying a device name / Paranoid flag in the clear, then have the next sync
 * squash the default branch so the history that held them is no longer
 * reachable (GitHub collects it later, on its own schedule). Squashing once on every device, not just the
 * first to seal, also covers names an older build wrote in between. Needs the
 * sync password, so a locked Paranoid device waits for its next unlocked sync.
 * Residual: a registry whose only participating devices never run this build
 * keeps its names in the clear.
 */
export async function maybeSealRegistry(pat: string, repo: string): Promise<void> {
  const meta = await db.syncMeta.get('sync-meta');
  if (!meta || meta.registrySealedAt) return;
  // Only a device that takes part in the registry (it has published an entry)
  // does it — and seals every entry, not just its own. The rest never touch the
  // network for this, like the other after-sync housekeeping.
  if (!(await db.localSettings.get('local'))?.deviceIdentity) return;
  const done = () => db.syncMeta.update('sync-meta', { registrySealedAt: Date.now() });
  // No registry, no names: nothing to seal (and no PBKDF2 on every sync).
  if (!(await getFile(pat, repo, REGISTRY_PATH))) { await done(); return; }
  const macKey = await getRegistryMacKey();
  if (!macKey) return;
  await sealLegacyRegistryEntries(pat, repo, macKey);
  // Squashed by the next sync, not here: a squash right after this device's own
  // write could read the branch before that write and force it back (the ref
  // update is not compare-and-swap).
  await requestDefaultBranchSquash();
  await done();
}

let heartbeatBaseline: number | null = null;
// After a failed attempt (offline, GitHub error) wait before the next one: each
// attempt derives the registry key (PBKDF2), too costly for the 12 s poll.
const HEARTBEAT_RETRY_MS = 15 * 60 * 1000;
let heartbeatNotBefore = 0;
export function __resetHeartbeatForTests(): void { heartbeatBaseline = null; heartbeatNotBefore = 0; }

/**
 * Protected device (Paranoid, enrolled, UNLOCKED): refresh its own registry entry
 * when the last refresh is over REGISTRY_HEARTBEAT_MS old, so its trusted devices
 * can show when it was last seen. Nothing else is signalled — deliberately (user
 * decision, "option 1"): a device wiped by the secondary passphrase just goes
 * silent, and its trusted devices see "no activity since …", which could as well
 * be a device left in a drawer; nothing in the repo tells a coercer a wipe
 * happened. Locked, there is no MAC key, so no refresh. The first call of a
 * session reads the entry's own (MAC-verified) time as the baseline.
 */
export async function refreshRegistryHeartbeat(now: number = Date.now(), macKey?: CryptoKey): Promise<boolean> {
  if (now < heartbeatNotBefore) return false;
  if (!isParanoidFlagSet() || !isUnlocked() || !(await isRemoteUnlockEnrolled())) return false;
  if (heartbeatBaseline !== null && now - heartbeatBaseline < REGISTRY_HEARTBEAT_MS) return false;
  const local = await db.localSettings.get('local');
  const pat = await getActivePat();
  const repo = local?.githubRepo;
  const deviceId = local?.deviceId;
  if (!pat || !repo || !deviceId) return false;
  try {
    const key = macKey ?? await getRegistryMacKey();
    if (!key) return false;
    if (heartbeatBaseline === null) {
      const own = (await readAuthenticRegistry(pat, repo, key)).find((e) => e.deviceId === deviceId);
      heartbeatBaseline = own?.updatedAt ?? 0;
      if (now - heartbeatBaseline < REGISTRY_HEARTBEAT_MS) return false;
    }
    const identity = await ensureDeviceIdentity();
    const entry = await buildRegistryEntry(deviceId, await getDeviceName(), publicIdentityOf(identity), true, key);
    await publishRegistryEntry(pat, repo, entry);
    heartbeatBaseline = now;
    return true;
  } catch (err) {
    heartbeatNotBefore = now + HEARTBEAT_RETRY_MS;
    throw err;
  }
}

/** Gather everything needed to enroll approvers (requires unlocked vault + a prior sync). */
export async function buildEnrollContext(): Promise<EnrollContext> {
  const local = await db.localSettings.get('local');
  const secrets = getVaultSecrets();
  const macKey = await getRegistryMacKey();
  if (!secrets?.githubPat || !local?.githubRepo || !local.deviceId || !macKey) {
    throw new Error('Set up sync and sync at least once (so the encryption salt is available), then unlock the vault');
  }
  return { pat: secrets.githubPat, repo: local.githubRepo, deviceId: local.deviceId, deviceName: await getDeviceName(), macKey };
}

/** Authentic, non-Paranoid, OTHER devices eligible to be approvers (excludes ones
 *  already enrolled, so the same list drives both first-time setup and "add more"). */
export async function listApproverCandidates(): Promise<RegistryEntry[]> {
  const ctx = await buildEnrollContext();
  const reg = await readAuthenticRegistry(ctx.pat, ctx.repo, ctx.macKey);
  const vault = await db.vault.get('vault');
  // Listed approvers count as enrolled only while a wrap exists: a re-key cut
  // before its re-issue keeps the list but no key, and excluding them then left
  // nothing to pick in "Set up remote unlock".
  const listed = (await isRemoteUnlockEnrolled()) ? vault?.remoteUnlock?.approvers ?? [] : [];
  const enrolled = new Set(listed.map((a) => a.deviceId));
  return reg.filter((e) => !e.paranoid && e.deviceId !== ctx.deviceId && !enrolled.has(e.deviceId));
}

/** Cached approver display info for the enrolled (protected) device. */
export async function listEnrolledApprovers(): Promise<Array<{ deviceId: string; name: string }>> {
  const vault = await db.vault.get('vault');
  // A sealed blob for a name: enrolled by a build that could not open the
  // registry's sealed names. Not rewritten here (the list is checked against its
  // sealed copy at every unlock): just not shown as base64.
  return (vault?.remoteUnlock?.approvers ?? []).map((a) => ({ deviceId: a.deviceId, name: isSealedEntry(a) ? 'Unnamed device' : a.name }));
}
