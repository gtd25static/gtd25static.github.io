import { describe, it, expect, beforeEach, vi } from 'vitest';
vi.setConfig({ testTimeout: 20_000 });

import { db } from '../../db';
import { resetDb } from '../helpers/db-helpers';
import * as vault from '../../db/vault';
import * as ru from '../../sync/remote-unlock';
import { generateIdentityKeys, publicIdentityOf, signPayload, hpkeSealTo } from '../../sync/remote-unlock-crypto';
import type { LocalSettings } from '../../db/models';
import { __keyringFromMasterForTests } from '../../crypto/keys';
import { cacheEncryptionKey, clearEncryptionKey } from '../../sync/crypto';

// In-memory GitHub mailbox. The fail* sets simulate unexpected backend errors (e.g. a GitHub
// 5xx) on specific paths so we can assert that atomic operations stay consistent under them.
let files: Record<string, { data: string; sha: string }> = {};
let failPutPaths: Set<string> = new Set();
let landedThenFailPaths: Set<string> = new Set();
let failGetPaths: Set<string> = new Set();
let failDeletePaths: Set<string> = new Set();
// A write that meets a stale sha once (a file just written or deleted reads back old).
let conflictOncePaths: Set<string> = new Set();
vi.mock('../../sync/github-api', () => ({
  getFile: vi.fn((_p: string, _r: string, path: string) => {
    if (failGetPaths.has(path)) return Promise.reject(new Error(`get failed (500): ${path}`));
    return Promise.resolve(files[path] ? { ...files[path] } : null);
  }),
  putFile: vi.fn((_p: string, _r: string, path: string, content: string) => {
    if (failPutPaths.has(path)) return Promise.reject(new Error(`put failed (500): ${path}`));
    if (conflictOncePaths.delete(path)) return Promise.reject(new Error('CONFLICT'));
    files[path] = { data: content, sha: `sha-${Math.random()}` };
    // Written, but the reply is lost (a timeout after GitHub stored it).
    if (landedThenFailPaths.has(path)) return Promise.reject(new Error(`timed out: ${path}`));
    return Promise.resolve(files[path].sha);
  }),
  deleteFile: vi.fn((_p: string, _r: string, path: string) => {
    if (failDeletePaths.has(path)) return Promise.reject(new Error(`delete failed (500): ${path}`));
    delete files[path];
    return Promise.resolve();
  }),
  getFileConditional: vi.fn((_p: string, _r: string, path: string, etag?: string | null) => {
    if (failGetPaths.has(path)) return Promise.reject(new Error(`get failed (500): ${path}`));
    const f = files[path];
    if (!f) return Promise.resolve({ status: 'absent' });
    if (etag && etag === f.sha) return Promise.resolve({ status: 'unchanged', etag });
    return Promise.resolve({ status: 'ok', data: f.data, sha: f.sha, etag: f.sha });
  }),
}));

const panicSpy = vi.fn();
vi.mock('../../lib/panic-wipe', () => ({ panicWipe: (...a: unknown[]) => panicSpy(...a) }));

const PARANOID_FLAG = 'gtd25-paranoid';
const LAP = 'laptop-1';
const PHONE = 'phone-1';
const PHONE2 = 'phone-2';
const PASS = 'remote unlock test passphrase';
const REPO = 'me/repo';
const PAT = 'ghp_test';

// The registry MAC key of a sync keyring (it seals names with its sibling key),
// minus the Argon2id.
async function fastMacKey(seed = 9): Promise<CryptoKey> {
  return (await __keyringFromMasterForTests(new Uint8Array(32).fill(seed))).registryMac;
}

let macKey: CryptoKey;
let phoneIdentity: Awaited<ReturnType<typeof generateIdentityKeys>>;
let phone2Identity: Awaited<ReturnType<typeof generateIdentityKeys>>;
let laptopLocal: LocalSettings;
let phoneLocal: LocalSettings;
let phone2Local: LocalSettings;

async function snapshotLocal(): Promise<LocalSettings> {
  return { ...(await db.localSettings.get('local'))! };
}
async function actAsLaptop(): Promise<void> {
  await db.localSettings.put(laptopLocal);
  localStorage.setItem(PARANOID_FLAG, '1');
}
async function actAsPhone(): Promise<void> {
  await db.localSettings.put(phoneLocal);
  localStorage.removeItem(PARANOID_FLAG);
}

// Bring two enrolled devices to a steady state: laptop (paranoid, unlocked) has
// enrolled the phone (non-paranoid) as approver, and the phone has accepted.
async function enrollPair(): Promise<void> {
  // Laptop: configure sync creds, enable paranoid (unlocked), enroll the phone.
  await db.localSettings.update('local', {
    deviceId: LAP, githubRepo: REPO, githubPat: PAT, encryptionPassword: 'syncpw', syncEnabled: true,
  });
  await vault.enableParanoid(PASS);
  // The phone publishes its (authentic, non-paranoid) registry entry.
  await ru.publishRegistryEntry(PAT, REPO, await ru.buildRegistryEntry(PHONE, 'My Phone', publicIdentityOf(phoneIdentity), false, macKey));
  // Laptop enrolls the phone.
  await ru.enableRemoteUnlock({ pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey }, [PHONE]);
  laptopLocal = await snapshotLocal();

  // Phone accepts the RUK invite.
  phoneLocal = { id: 'local', syncEnabled: true, syncIntervalMs: 300_000, deviceId: PHONE, githubRepo: REPO, deviceIdentity: phoneIdentity, deviceName: 'My Phone', paranoidEnabled: false };
  await actAsPhone();
  const accepted = await ru.pollApproverInbox(PAT, REPO, PHONE, macKey);
  expect(accepted).toBe(1);
  phoneLocal = await snapshotLocal();
}

async function repostLaptopInviteToPhone(): Promise<void> {
  await actAsLaptop();
  await ru.enableRemoteUnlock({ pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey }, [PHONE]);
  expect(files[ru.approverInboxPath(PHONE)]).toBeTruthy();
  await actAsPhone();
}

async function actAsPhone2(): Promise<void> {
  await db.localSettings.put(phone2Local);
  localStorage.removeItem(PARANOID_FLAG);
}

// Steady state with the laptop (paranoid) enrolling TWO non-paranoid approvers, both of
// which have accepted. Used to assert the shared, file-derived lifecycle across devices.
async function enrollTwoApprovers(): Promise<void> {
  await db.localSettings.update('local', {
    deviceId: LAP, githubRepo: REPO, githubPat: PAT, encryptionPassword: 'syncpw', syncEnabled: true,
  });
  await vault.enableParanoid(PASS);
  await ru.publishRegistryEntry(PAT, REPO, await ru.buildRegistryEntry(PHONE, 'My Phone', publicIdentityOf(phoneIdentity), false, macKey));
  await ru.publishRegistryEntry(PAT, REPO, await ru.buildRegistryEntry(PHONE2, 'Tablet', publicIdentityOf(phone2Identity), false, macKey));
  await ru.enableRemoteUnlock({ pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey }, [PHONE, PHONE2]);
  laptopLocal = await snapshotLocal();

  phoneLocal = { id: 'local', syncEnabled: true, syncIntervalMs: 300_000, deviceId: PHONE, githubRepo: REPO, githubPat: PAT, deviceIdentity: phoneIdentity, deviceName: 'My Phone', paranoidEnabled: false };
  await actAsPhone();
  expect(await ru.pollApproverInbox(PAT, REPO, PHONE, macKey)).toBe(1);
  phoneLocal = await snapshotLocal();

  phone2Local = { id: 'local', syncEnabled: true, syncIntervalMs: 300_000, deviceId: PHONE2, githubRepo: REPO, githubPat: PAT, deviceIdentity: phone2Identity, deviceName: 'Tablet', paranoidEnabled: false };
  await actAsPhone2();
  expect(await ru.pollApproverInbox(PAT, REPO, PHONE2, macKey)).toBe(1);
  phone2Local = await snapshotLocal();
}

function managedIds(devices: ru.ManagedDevice[]): string[] {
  return devices.map((d) => d.deviceId);
}

beforeEach(async () => {
  files = {};
  failPutPaths = new Set();
  landedThenFailPaths = new Set();
  failGetPaths = new Set();
  failDeletePaths = new Set();
  conflictOncePaths = new Set();
  panicSpy.mockClear();
  localStorage.removeItem(PARANOID_FLAG);
  localStorage.removeItem('gtd25-paranoid-key');
  for (const k of ['gtd25-ruk-handout-salt', 'gtd25-ruk-upgrade-backoff', 'gtd25-ruk-upgrade-staged']) localStorage.removeItem(k);
  clearEncryptionKey();
  await resetDb();
  vault.__resetVaultStateForTests();
  macKey = await fastMacKey();
  phoneIdentity = await generateIdentityKeys();
  phone2Identity = await generateIdentityKeys();
});

describe('remote unlock: enrollment', () => {
  it('enrolls a non-paranoid approver, wraps the DEK under RUK, keeps PAT usable while locked', async () => {
    await enrollPair();
    const v = await db.vault.get('vault');
    expect(v?.dekWrappedByRuk).toBeTruthy();
    expect(v?.rukWrappedByDek).toBeTruthy(); // RUK recoverable while unlocked (for adding approvers)
    expect(v?.remoteUnlock?.approvers.map((a) => a.deviceId)).toEqual([PHONE]);
    // The phone holds RUK; the laptop does not.
    expect(phoneLocal.remoteApproverFor?.[LAP]?.ruk).toBeTruthy();
    // PAT is plaintext (usable while locked).
    expect(laptopLocal.githubPat).toBe(PAT);
  });

  it('adds another approver without re-keying — existing approver still unlocks', async () => {
    await enrollPair(); // PHONE enrolled; laptop still unlocked
    const phone2 = await generateIdentityKeys();
    const PHONE2 = 'phone-2';
    await ru.publishRegistryEntry(PAT, REPO, await ru.buildRegistryEntry(PHONE2, 'Tablet', publicIdentityOf(phone2), false, macKey));

    // Laptop (unlocked) adds the second device.
    await actAsLaptop();
    const added = await ru.addApprovers({ pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey }, [PHONE2]);
    expect(added.map((a) => a.deviceId)).toEqual([PHONE2]);
    expect((await db.vault.get('vault'))?.remoteUnlock?.approvers.map((a) => a.deviceId).sort()).toEqual([PHONE, PHONE2]);

    // Phone2 picks up its RUK invite.
    await db.localSettings.put({ id: 'local', syncEnabled: true, syncIntervalMs: 300_000, deviceId: PHONE2, githubRepo: REPO, deviceIdentity: phone2, deviceName: 'Tablet', paranoidEnabled: false });
    localStorage.removeItem(PARANOID_FLAG);
    expect(await ru.pollApproverInbox(PAT, REPO, PHONE2, macKey)).toBe(1);

    // The ORIGINAL phone (unchanged RUK) still unlocks the laptop.
    await actAsLaptop();
    vault.lock();
    await ru.requestRemoteUnlock(PAT, REPO, LAP);
    await actAsPhone();
    const reReq = await ru.readPendingApproval(PAT, REPO, LAP);
    expect(reReq).not.toBeNull();
    await ru.approveRemoteUnlock(PAT, REPO, LAP, reReq!.requestDigest);
    await actAsLaptop();
    expect((await ru.pollRemoteUnlock(PAT, REPO, LAP)).status).toBe('unlocked');
  });

  it('refuses to enroll a Paranoid device as an approver', async () => {
    await db.localSettings.update('local', { deviceId: LAP, githubRepo: REPO, githubPat: PAT, encryptionPassword: 'p', syncEnabled: true });
    await vault.enableParanoid(PASS);
    // Phone publishes itself as paranoid:true (not eligible).
    await ru.publishRegistryEntry(PAT, REPO, await ru.buildRegistryEntry(PHONE, 'Other paranoid', publicIdentityOf(phoneIdentity), true, macKey));
    // The paranoid:true candidate is filtered out, leaving no eligible approver.
    await expect(ru.enableRemoteUnlock({ pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Lap', macKey }, [PHONE]))
      .rejects.toThrow(/eligible \(non-Paranoid\) approver/);
  });
});

describe('remote unlock keeps itself in working order (after a sync, unlocked)', () => {
  const lapCtx = () => ({ pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey });
  const KEYRING_SALT = `$g2a$m=65536,t=3,p=1$${btoa(String.fromCharCode(...new Uint8Array(16).fill(3)))}`;

  async function unlockRoundTrip(): Promise<void> {
    await actAsLaptop();
    vault.lock();
    await ru.requestRemoteUnlock(PAT, REPO, LAP);
    await actAsPhone();
    const pending = await ru.readPendingApproval(PAT, REPO, LAP);
    await ru.approveRemoteUnlock(PAT, REPO, LAP, pending!.requestDigest);
    await actAsLaptop();
    expect((await ru.pollRemoteUnlock(PAT, REPO, LAP)).status).toBe('unlocked');
  }

  it('hands the key out again for a new repository key, and restores a lost request psk; then rests', async () => {
    await enrollPair();
    await actAsLaptop();
    cacheEncryptionKey(await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']), KEYRING_SALT);
    const inviteBefore = files[ru.approverInboxPath(PHONE)]?.data;

    expect(await ru.maybeRehandoutRemoteUnlock(lapCtx())).toBe(true); // a repository key it never handed out under
    expect(files[ru.approverInboxPath(PHONE)]?.data).not.toBe(inviteBefore);
    expect(await ru.maybeRehandoutRemoteUnlock(lapCtx())).toBe(false); // done

    await db.localSettings.update('local', { remoteUnlockRequestPsk: undefined });
    await expect(ru.requestRemoteUnlock(PAT, REPO, LAP)).rejects.toThrow(/setting up again/);
    expect(await ru.maybeRehandoutRemoteUnlock(lapCtx())).toBe(true);
    expect((await db.localSettings.get('local'))?.remoteUnlockRequestPsk?.current).toBeTruthy();
    laptopLocal = await snapshotLocal();

    await actAsPhone();
    await ru.pollApproverInbox(PAT, REPO, PHONE, macKey);
    phoneLocal = await snapshotLocal();
    await unlockRoundTrip();
  });

  it('finishes a key the move to HPKE staged (some approvers may hold it), and leaves any other staged key alone', async () => {
    await enrollPair();
    await actAsLaptop();
    cacheEncryptionKey(await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']), KEYRING_SALT);
    expect(await ru.maybeRehandoutRemoteUnlock(lapCtx())).toBe(true);

    const other = crypto.getRandomValues(new Uint8Array(32));
    await vault.stageNextRuk(other);
    expect(await ru.maybeRehandoutRemoteUnlock(lapCtx())).toBe(false); // an interrupted removal's: the user's retry

    localStorage.setItem('gtd25-ruk-upgrade-staged', '1');
    expect(await ru.maybeRehandoutRemoteUnlock(lapCtx())).toBe(true);
    expect((await db.vault.get('vault'))?.rukNextWrappedByDek).toBeUndefined();
    expect(Array.from((await vault.getRukRaw())!)).toEqual(Array.from(other));
    expect(localStorage.getItem('gtd25-ruk-upgrade-staged')).toBeNull();
    laptopLocal = await snapshotLocal();

    await actAsPhone();
    await ru.pollApproverInbox(PAT, REPO, PHONE, macKey);
    phoneLocal = await snapshotLocal();
    await unlockRoundTrip();
  });

  it('finishes a removal a dead tab left half-way — without handing the key to the device removed', async () => {
    await enrollTwoApprovers();
    await actAsLaptop();
    cacheEncryptionKey(await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']), KEYRING_SALT);
    expect(await ru.maybeRehandoutRemoteUnlock(lapCtx())).toBe(true);

    // What removeApprover(PHONE2) leaves when its tab dies after staging.
    const next = crypto.getRandomValues(new Uint8Array(32));
    localStorage.setItem('gtd25-ruk-staged-for', JSON.stringify({ op: 'remove', target: PHONE2 }));
    await vault.stageNextRuk(next);

    expect(await ru.maybeRehandoutRemoteUnlock(lapCtx())).toBe(true);
    const v = (await db.vault.get('vault'))!;
    expect(v.remoteUnlock!.approvers.map((a) => a.deviceId)).toEqual([PHONE]);
    expect(v.rukNextWrappedByDek).toBeUndefined();
    expect(Array.from((await vault.getRukRaw())!)).toEqual(Array.from(next));
    // The tablet was never handed the key that now opens: no invite from the laptop is left for it.
    const tabletInboxAfter = files[ru.approverInboxPath(PHONE2)]?.data;
    expect(tabletInboxAfter ? JSON.parse(tabletInboxAfter)[LAP] : undefined).toBeUndefined();
    expect(localStorage.getItem('gtd25-ruk-staged-for')).toBeNull();
  });

  it('a removal never reuses a key staged for something else (it may be in the removed device\'s hands)', async () => {
    await enrollTwoApprovers();
    await actAsLaptop();
    const reissued = crypto.getRandomValues(new Uint8Array(32));
    localStorage.setItem('gtd25-ruk-staged-for', JSON.stringify({ op: 'reissue' }));
    await vault.stageNextRuk(reissued);
    await ru.removeApprover(lapCtx(), PHONE2);
    const now = (await vault.getRukRaw())!;
    expect(Array.from(now)).not.toEqual(Array.from(reissued));
    expect((await db.vault.get('vault'))!.remoteUnlock!.approvers.map((a) => a.deviceId)).toEqual([PHONE]);
  });

  it('refuses, before staging anything, to hand a key to an approver whose build cannot read HPKE', async () => {
    await enrollTwoApprovers();
    await actAsLaptop();
    // The tablet's entry says its build speaks nothing this one hands out.
    await ru.publishRegistryEntry(PAT, REPO, await ru.buildRegistryEntry(PHONE2, 'Tablet', publicIdentityOf(phone2Identity), false, macKey, []));
    await expect(ru.removeApprover(lapCtx(), PHONE)).rejects.toThrow(/Tablet.*older version/);
    expect((await db.vault.get('vault'))?.rukNextWrappedByDek).toBeUndefined();
  });
});

describe('remote unlock: full exchange', () => {
  it('locks, requests, approves with a matching code, and unlocks', async () => {
    await enrollPair();

    // Laptop locks and requests a remote unlock.
    await actAsLaptop();
    vault.lock();
    expect(vault.isUnlocked()).toBe(false);
    const { code } = await ru.requestRemoteUnlock(PAT, REPO, LAP);
    expect(code).toMatch(/^\d{2}-\d{2}$/);

    // Phone sees the request; the displayed code MATCHES the laptop's.
    await actAsPhone();
    const pending = await ru.readPendingApproval(PAT, REPO, LAP);
    expect(pending?.fromName).toBe('Work Laptop');
    expect(pending?.code).toBe(code);
    await ru.approveRemoteUnlock(PAT, REPO, LAP, pending!.requestDigest);

    // Laptop polls the response and unlocks.
    await actAsLaptop();
    const res = await ru.pollRemoteUnlock(PAT, REPO, LAP);
    expect(res.status).toBe('unlocked');
    expect(vault.isUnlocked()).toBe(true);
  });

  it('rejects a stale request and a request with a tampered signature', async () => {
    await enrollPair();
    await actAsLaptop();
    vault.lock();
    await ru.requestRemoteUnlock(PAT, REPO, LAP);

    // Tamper the stored request signature -> approver rejects it.
    const reqPath = ru.unlockReqPath(LAP);
    const req = JSON.parse(files[reqPath].data);
    files[reqPath] = { data: JSON.stringify({ ...req, sig: 'bm90LXNpZw==' }), sha: 'x' };
    await actAsPhone();
    expect(await ru.readPendingApproval(PAT, REPO, LAP)).toBeNull();

    // Stale request (ts far in the past) -> rejected.
    files[reqPath] = { data: JSON.stringify({ ...req, ts: Date.now() - 10 * 60_000 }), sha: 'y' };
    expect(await ru.readPendingApproval(PAT, REPO, LAP)).toBeNull();
  });

  it('a Paranoid device refuses to approve', async () => {
    await enrollPair();
    await actAsLaptop();
    vault.lock();
    await ru.requestRemoteUnlock(PAT, REPO, LAP);
    // Phone turns paranoid -> must refuse approver duties.
    await actAsPhone();
    localStorage.setItem(PARANOID_FLAG, '1');
    expect(await ru.readPendingApproval(PAT, REPO, LAP)).toBeNull();
    await expect(ru.approveRemoteUnlock(PAT, REPO, LAP, 'unused-digest')).rejects.toThrow(/Paranoid device cannot approve/);
  });

  it('refuses to approve a request that was swapped after the code was shown (ACR-001)', async () => {
    await enrollPair();
    await actAsLaptop();
    vault.lock();
    await ru.requestRemoteUnlock(PAT, REPO, LAP);

    // Phone reads + verifies the genuine request and would display its code/digest.
    await actAsPhone();
    const shown = await ru.readPendingApproval(PAT, REPO, LAP);
    expect(shown).not.toBeNull();

    // Attacker (backend/PAT writer) swaps the request file for one carrying attacker-
    // controlled key material before the user clicks approve.
    const reqPath = ru.unlockReqPath(LAP);
    const genuine = JSON.parse(files[reqPath].data);
    const attackerKey = await generateIdentityKeys();
    const attackerBlob = { hpke: [await hpkeSealTo(attackerKey.ecdhPub, crypto.getRandomValues(new Uint8Array(32)), new TextEncoder().encode('x'))] };
    files[reqPath] = {
      data: JSON.stringify({ ...genuine, kForApprover: { ...genuine.kForApprover, [LAP]: attackerBlob } }),
      sha: 'swapped',
    };

    // Approving against the digest the user actually saw must be rejected, and NO response
    // (which would carry RUK sealed to the attacker key) may be written.
    await expect(ru.approveRemoteUnlock(PAT, REPO, LAP, shown!.requestDigest)).rejects.toThrow();
    expect(files[ru.unlockRespPath(LAP)]).toBeUndefined();
  });

  it('refuses a different but validly-signed request (binding is to the shown request)', async () => {
    await enrollPair();
    await actAsLaptop();
    vault.lock();
    await ru.requestRemoteUnlock(PAT, REPO, LAP);

    await actAsPhone();
    const shown = await ru.readPendingApproval(PAT, REPO, LAP);
    expect(shown).not.toBeNull();

    // Laptop legitimately re-requests (fresh nonce + key material), re-signed by the real
    // requester identity. It verifies, but it is NOT the request whose code the user matched.
    await actAsLaptop();
    vault.lock();
    await ru.requestRemoteUnlock(PAT, REPO, LAP);
    await actAsPhone();
    const fresh = await ru.readPendingApproval(PAT, REPO, LAP);
    expect(fresh!.requestDigest).not.toBe(shown!.requestDigest);

    await expect(ru.approveRemoteUnlock(PAT, REPO, LAP, shown!.requestDigest)).rejects.toThrow(/changed since it was shown/);
    expect(files[ru.unlockRespPath(LAP)]).toBeUndefined();
  });

  it('signs the request digest into the response; tampered or stripped digests are rejected (ACR-001)', async () => {
    await enrollPair();
    await actAsLaptop();
    vault.lock();
    await ru.requestRemoteUnlock(PAT, REPO, LAP);

    await actAsPhone();
    const pending = await ru.readPendingApproval(PAT, REPO, LAP);
    await ru.approveRemoteUnlock(PAT, REPO, LAP, pending!.requestDigest);

    // The published response carries the digest of the approved request.
    const respPath = ru.unlockRespPath(LAP);
    const genuine = JSON.parse(files[respPath].data);
    expect(genuine.requestDigest).toBe(pending!.requestDigest);

    // Tampered digest -> the laptop ignores the response and stays locked.
    await actAsLaptop();
    files[respPath] = { data: JSON.stringify({ ...genuine, requestDigest: 'bm90LXRoZS1kaWdlc3Q=' }), sha: 'tampered' };
    expect((await ru.pollRemoteUnlock(PAT, REPO, LAP)).status).toBe('waiting');
    expect(vault.isUnlocked()).toBe(false);

    // Stripped digest (legacy/forged shape) -> ignored too.
    const { requestDigest: _drop, ...stripped } = genuine;
    files[respPath] = { data: JSON.stringify(stripped), sha: 'stripped' };
    expect((await ru.pollRemoteUnlock(PAT, REPO, LAP)).status).toBe('waiting');
    expect(vault.isUnlocked()).toBe(false);

    // The untouched genuine response still unlocks.
    files[respPath] = { data: JSON.stringify(genuine), sha: 'genuine' };
    expect((await ru.pollRemoteUnlock(PAT, REPO, LAP)).status).toBe('unlocked');
    expect(vault.isUnlocked()).toBe(true);
  });

  it('ignores an approver-signed response bound to a different request digest (ACR-001)', async () => {
    await enrollPair();
    await actAsLaptop();
    vault.lock();
    await ru.requestRemoteUnlock(PAT, REPO, LAP);
    const req = JSON.parse(files[ru.unlockReqPath(LAP)].data);

    // A coerced/buggy approver signs a response for the right nonce but for the WRONG
    // request digest. The signature itself is valid (real approver key), so only the
    // requester-side digest binding can reject it.
    const ts = Date.now();
    const respBlob = 'Z2FyYmFnZS1ibG9i';
    const wrongDigest = 'd3JvbmctZGlnZXN0LXZhbHVl';
    const sig = await signPayload(
      phoneIdentity.ecdsaPriv,
      new TextEncoder().encode(`resp|${req.nonce}|${PHONE}|${ts}|${respBlob}|${wrongDigest}`),
    );
    files[ru.unlockRespPath(LAP)] = {
      data: JSON.stringify({ forNonce: req.nonce, fromApproverDeviceId: PHONE, ts, respBlob, requestDigest: wrongDigest, sig }),
      sha: 'wrong-digest',
    };

    expect((await ru.pollRemoteUnlock(PAT, REPO, LAP)).status).toBe('waiting');
    expect(vault.isUnlocked()).toBe(false);
  });
});

describe('remote wipe', () => {
  it('wipes when an enrolled approver signs the command and publishes a verified ack', async () => {
    await enrollPair();
    // Phone issues the wipe.
    await actAsPhone();
    const command = await ru.sendRemoteWipe(PAT, REPO, LAP);
    phoneLocal = await snapshotLocal();
    expect(phoneLocal.remoteApproverFor?.[LAP]?.lastWipeCommand?.nonce).toBe(command.nonce);
    // Laptop polls its command file and wipes.
    await actAsLaptop();
    const r = await ru.pollRemoteCommands(PAT, REPO, LAP);
    expect(r.wiped).toBe(true);
    expect(panicSpy).toHaveBeenCalledTimes(1);
    expect(files[ru.wipeStatusPath(LAP)]).toBeTruthy();

    await actAsPhone();
    const status = await ru.readRemoteWipeStatus(PAT, REPO, LAP);
    expect(status?.commandNonce).toBe(command.nonce);
    const refreshed = await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);
    expect(refreshed.find((d) => d.deviceId === LAP)?.lastWipeAck?.commandNonce).toBe(command.nonce);
  });

  it('ignores a wipe command its approver signed before being (re)made an approver — a leftover, not an order', async () => {
    // Remote unlock turned off and on again keeps the device id; a wipe sent in
    // between (an "inactive" device wiped, then forgotten) sat in the command file.
    await enrollPair();
    const base = { target: LAP, nonce: 'old', ts: Date.now() - 60 * 60_000 };
    const sig = await signPayload(phoneIdentity.ecdsaPriv, new TextEncoder().encode(`wipe|${base.target}|${base.nonce}|${base.ts}`));
    files[ru.cmdPath(LAP)] = { data: JSON.stringify({ ...base, from: PHONE, sig }), sha: 'stale' };

    await actAsLaptop();
    expect((await ru.pollRemoteCommands(PAT, REPO, LAP)).wiped).toBe(false);
    expect(panicSpy).not.toHaveBeenCalled();

    // One sent after the enrolment is honoured as before.
    await actAsPhone();
    await ru.sendRemoteWipe(PAT, REPO, LAP);
    await actAsLaptop();
    expect((await ru.pollRemoteCommands(PAT, REPO, LAP)).wiped).toBe(true);
  });

  it('ignores a wipe command signed by a non-approver (forged)', async () => {
    await enrollPair();
    // Forge a command signed by a stranger key.
    const stranger = await generateIdentityKeys();
    const base = { target: LAP, nonce: 'n1', ts: Date.now() };
    const sig = await signPayload(stranger.ecdsaPriv, new TextEncoder().encode(`wipe|${base.target}|${base.nonce}|${base.ts}`));
    files[ru.cmdPath(LAP)] = { data: JSON.stringify({ ...base, from: 'attacker', sig }), sha: 'c1' };

    await actAsLaptop();
    const r = await ru.pollRemoteCommands(PAT, REPO, LAP);
    expect(r.wiped).toBe(false);
    expect(panicSpy).not.toHaveBeenCalled();
  });

  it('ignores a forged wipe confirmation status', async () => {
    await enrollPair();
    await actAsPhone();
    const stranger = await generateIdentityKeys();
    const status = {
      target: LAP,
      commandNonce: 'nonce-1',
      commandTs: Date.now(),
      wipedAt: Date.now() + 1,
      fromApproverDeviceId: PHONE,
      protectedDeviceId: LAP,
    };
    const bytes = new TextEncoder().encode(`wipe-status|${status.target}|${status.commandNonce}|${status.commandTs}|${status.wipedAt}|${status.fromApproverDeviceId}|${status.protectedDeviceId}`);
    const sig = await signPayload(stranger.ecdsaPriv, bytes);
    files[ru.wipeStatusPath(LAP)] = { data: JSON.stringify({ ...status, sig }), sha: 'fake-status' };

    expect(await ru.readRemoteWipeStatus(PAT, REPO, LAP)).toBeNull();
  });

  it('still wipes if publishing the confirmation ack fails', async () => {
    await enrollPair();
    await actAsPhone();
    await ru.sendRemoteWipe(PAT, REPO, LAP);
    failPutPaths.add(ru.wipeStatusPath(LAP));

    await actAsLaptop();
    const r = await ru.pollRemoteCommands(PAT, REPO, LAP);

    expect(r.wiped).toBe(true);
    expect(panicSpy).toHaveBeenCalledTimes(1);
    expect(files[ru.wipeStatusPath(LAP)]).toBeUndefined();
  });

  it('resends wipe commands by replacing local command metadata and clearing stale ack', async () => {
    await enrollPair();
    await actAsPhone();
    const first = await ru.sendRemoteWipe(PAT, REPO, LAP);
    await db.localSettings.update('local', {
      remoteApproverFor: {
        ...(await db.localSettings.get('local'))!.remoteApproverFor,
        [LAP]: {
          ...(await db.localSettings.get('local'))!.remoteApproverFor![LAP],
          lastWipeAck: { commandNonce: first.nonce, wipedAt: Date.now(), verifiedAt: Date.now() },
        },
      },
    });

    const second = await ru.sendRemoteWipe(PAT, REPO, LAP);
    const entry = (await db.localSettings.get('local'))?.remoteApproverFor?.[LAP];

    expect(second.nonce).not.toBe(first.nonce);
    expect(entry?.lastWipeCommand?.nonce).toBe(second.nonce);
    expect(entry?.lastWipeAck).toBeUndefined();
  });

  it('purges a confirmed wiped device locally and cleans remote wipe files', async () => {
    await enrollPair();
    await repostLaptopInviteToPhone();
    await actAsPhone();
    await ru.sendRemoteWipe(PAT, REPO, LAP);
    phoneLocal = await snapshotLocal();
    await actAsLaptop();
    await ru.pollRemoteCommands(PAT, REPO, LAP);

    await actAsPhone();
    await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);
    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]?.lastWipeAck).toBeTruthy();

    await ru.purgeManagedDevice(PAT, REPO, LAP, macKey);

    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]).toBeUndefined();
    expect(files[ru.approverInboxPath(PHONE)]).toBeUndefined();
    expect(files[ru.cmdPath(LAP)]).toBeUndefined();
    expect(files[ru.wipeStatusPath(LAP)]).toBeUndefined();
  });

  it('forgets an unconfirmed device locally while leaving the wipe command pending', async () => {
    await enrollPair();
    await repostLaptopInviteToPhone();
    await actAsPhone();
    const command = await ru.sendRemoteWipe(PAT, REPO, LAP);
    expect(files[ru.cmdPath(LAP)]).toBeTruthy();

    await ru.forgetManagedDeviceAfterWipeCommand(PAT, REPO, LAP, macKey);

    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]).toBeUndefined();
    expect(files[ru.approverInboxPath(PHONE)]).toBeUndefined();
    expect(files[ru.cmdPath(LAP)]).toBeTruthy();
    expect(JSON.parse(files[ru.cmdPath(LAP)].data).nonce).toBe(command.nonce);
    expect(await ru.pollApproverInbox(PAT, REPO, PHONE, macKey)).toBe(0);
    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]).toBeUndefined();
  });

  it('recovers pending wipe metadata for a device that was recreated from a stale invite', async () => {
    await enrollPair();
    await repostLaptopInviteToPhone();
    const command = await ru.sendRemoteWipe(PAT, REPO, LAP);
    await db.localSettings.update('local', { remoteApproverFor: undefined });

    expect(await ru.pollApproverInbox(PAT, REPO, PHONE, macKey)).toBe(1);
    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]?.lastWipeCommand).toBeUndefined();

    const refreshed = await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);

    expect(refreshed.find((d) => d.deviceId === LAP)?.lastWipeCommand?.nonce).toBe(command.nonce);
    await ru.forgetManagedDeviceAfterWipeCommand(PAT, REPO, LAP, macKey);
    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]).toBeUndefined();
  });

  it('refuses to forget a confirmed wiped device so purge can clean remote status files', async () => {
    await enrollPair();
    await actAsPhone();
    await ru.sendRemoteWipe(PAT, REPO, LAP);
    phoneLocal = await snapshotLocal();
    await actAsLaptop();
    await ru.pollRemoteCommands(PAT, REPO, LAP);
    await actAsPhone();
    await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);

    await expect(ru.forgetManagedDeviceAfterWipeCommand(PAT, REPO, LAP, macKey)).rejects.toThrow(/Use purge/);
    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]).toBeTruthy();
  });

  it('refuses to forget a managed device before a wipe command has been sent', async () => {
    await enrollPair();
    await actAsPhone();

    await expect(ru.forgetManagedDeviceAfterWipeCommand(PAT, REPO, LAP, macKey)).rejects.toThrow(/Send a wipe command/);
    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]).toBeTruthy();
  });

  it('a Paranoid device refuses to issue a wipe', async () => {
    await enrollPair();
    await actAsPhone();
    localStorage.setItem(PARANOID_FLAG, '1');
    await expect(ru.sendRemoteWipe(PAT, REPO, LAP)).rejects.toThrow(/Paranoid device cannot issue/);
  });
});

describe('remote wipe: shared lifecycle across trusted devices', () => {
  it('shows a pending wipe to a second approver that did not send it', async () => {
    await enrollTwoApprovers();

    // Phone 1 issues the wipe.
    await actAsPhone();
    const command = await ru.sendRemoteWipe(PAT, REPO, LAP);
    phoneLocal = await snapshotLocal();

    // Phone 2 (never acted) derives the same "pending" state from the shared command file.
    await actAsPhone2();
    const refreshed = await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);
    const dev = refreshed.find((d) => d.deviceId === LAP);
    expect(dev?.lastWipeCommand?.nonce).toBe(command.nonce);
    expect(dev?.lastWipeAck).toBeUndefined();
    phone2Local = await snapshotLocal();
  });

  it('converges both approvers to confirmed after the target wipes', async () => {
    await enrollTwoApprovers();
    await actAsPhone();
    const command = await ru.sendRemoteWipe(PAT, REPO, LAP);
    phoneLocal = await snapshotLocal();

    // Target self-wipes and publishes the signed status.
    await actAsLaptop();
    expect((await ru.pollRemoteCommands(PAT, REPO, LAP)).wiped).toBe(true);

    await actAsPhone2();
    const r2 = await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);
    expect(r2.find((d) => d.deviceId === LAP)?.lastWipeAck?.commandNonce).toBe(command.nonce);
    phone2Local = await snapshotLocal();

    await actAsPhone();
    const r1 = await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);
    expect(r1.find((d) => d.deviceId === LAP)?.lastWipeAck?.commandNonce).toBe(command.nonce);
  });

  it('purge by one approver decommissions the device for the others', async () => {
    await enrollTwoApprovers();
    await actAsPhone();
    await ru.sendRemoteWipe(PAT, REPO, LAP);
    phoneLocal = await snapshotLocal();
    await actAsLaptop();
    await ru.pollRemoteCommands(PAT, REPO, LAP);

    // Phone 1 confirms then purges.
    await actAsPhone();
    await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);
    await ru.purgeManagedDevice(PAT, REPO, LAP, macKey);
    phoneLocal = await snapshotLocal();
    expect(phoneLocal.remoteApproverFor?.[LAP]).toBeUndefined();

    // Phone 2 still has the local entry, but a refresh drops it (registry entry + files gone).
    await actAsPhone2();
    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]).toBeTruthy();
    const r = await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);
    expect(managedIds(r)).not.toContain(LAP);
    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]).toBeUndefined();
  });

  it('forget by one approver decommissions the device for the others while keeping the wipe armed', async () => {
    await enrollTwoApprovers();
    await actAsPhone();
    await ru.sendRemoteWipe(PAT, REPO, LAP);
    phoneLocal = await snapshotLocal();

    await ru.forgetManagedDeviceAfterWipeCommand(PAT, REPO, LAP, macKey);
    phoneLocal = await snapshotLocal();
    expect(phoneLocal.remoteApproverFor?.[LAP]).toBeUndefined();
    expect(files[ru.cmdPath(LAP)]).toBeTruthy(); // still armed

    // Phone 2 drops it on refresh even though the command file is still present.
    await actAsPhone2();
    const r = await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);
    expect(managedIds(r)).not.toContain(LAP);

    // The target still self-wipes from the armed command.
    await actAsLaptop();
    expect((await ru.pollRemoteCommands(PAT, REPO, LAP)).wiped).toBe(true);
  });

  it('does not resurrect a device when a refresh and a purge run concurrently', async () => {
    await enrollTwoApprovers();
    await actAsPhone();
    await ru.sendRemoteWipe(PAT, REPO, LAP);
    await actAsLaptop();
    await ru.pollRemoteCommands(PAT, REPO, LAP);
    await actAsPhone();
    await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey); // record the confirmed ack

    // Kick off a refresh (which has already snapshotted state) and a purge together.
    const refresh = ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);
    const purge = ru.purgeManagedDevice(PAT, REPO, LAP, macKey);
    await Promise.all([refresh, purge]);

    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]).toBeUndefined();
  });

  it('does not drop managed devices when the registry file is missing entirely', async () => {
    await enrollTwoApprovers();
    delete files[ru.REGISTRY_PATH];
    await actAsPhone();
    const r = await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);
    expect(managedIds(r)).toContain(LAP);
  });

  it('removes the local entry even when remote cleanup fails (purge)', async () => {
    await enrollTwoApprovers();
    await actAsPhone();
    await ru.sendRemoteWipe(PAT, REPO, LAP);
    await actAsLaptop();
    await ru.pollRemoteCommands(PAT, REPO, LAP);
    await actAsPhone();
    await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);

    // A 409-style failure on the registry rewrite must not abort the local removal.
    failPutPaths.add(ru.REGISTRY_PATH);
    await ru.purgeManagedDevice(PAT, REPO, LAP, macKey);
    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]).toBeUndefined();
  });

  it('removes the local entry even when remote cleanup fails (forget)', async () => {
    await enrollTwoApprovers();
    await actAsPhone();
    await ru.sendRemoteWipe(PAT, REPO, LAP);

    failPutPaths.add(ru.REGISTRY_PATH);
    await ru.forgetManagedDeviceAfterWipeCommand(PAT, REPO, LAP, macKey);
    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]).toBeUndefined();
  });
});

describe('remote wipe: resilience to unexpected backend errors', () => {
  it('refresh tolerates a 500 reading a device status and keeps its cached state', async () => {
    await enrollTwoApprovers();
    await actAsPhone();
    const command = await ru.sendRemoteWipe(PAT, REPO, LAP);
    await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey); // cache "pending"

    // GitHub returns 500 for the status read on the next refresh.
    failGetPaths.add(ru.wipeStatusPath(LAP));
    const r = await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);

    // No throw; the device is retained with its previously-cached command metadata.
    const dev = r.find((d) => d.deviceId === LAP);
    expect(dev).toBeTruthy();
    expect(dev?.lastWipeCommand?.nonce).toBe(command.nonce);
  });

  it('refresh does not drop devices when the registry read returns 500', async () => {
    await enrollTwoApprovers();
    await actAsPhone();
    failGetPaths.add(ru.REGISTRY_PATH);

    const r = await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);
    expect(managedIds(r)).toContain(LAP);
  });

  it('purge aborts without local changes when the confirmation read returns 500', async () => {
    await enrollTwoApprovers();
    await actAsPhone();
    await ru.sendRemoteWipe(PAT, REPO, LAP);
    await actAsLaptop();
    await ru.pollRemoteCommands(PAT, REPO, LAP);
    await actAsPhone();
    await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);

    failGetPaths.add(ru.wipeStatusPath(LAP));
    await expect(ru.purgeManagedDevice(PAT, REPO, LAP, macKey)).rejects.toThrow();
    // The managed entry must survive a failed purge so the user can retry.
    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]).toBeTruthy();
  });

  it('purge still removes the local entry when a remote delete returns 500', async () => {
    await enrollTwoApprovers();
    await actAsPhone();
    await ru.sendRemoteWipe(PAT, REPO, LAP);
    await actAsLaptop();
    await ru.pollRemoteCommands(PAT, REPO, LAP);
    await actAsPhone();
    await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);

    failDeletePaths.add(ru.cmdPath(LAP));
    await ru.purgeManagedDevice(PAT, REPO, LAP, macKey);
    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]).toBeUndefined();
  });

  it('forget still removes the local entry when a remote delete returns 500', async () => {
    await enrollTwoApprovers();
    await actAsPhone();
    await ru.sendRemoteWipe(PAT, REPO, LAP);

    failDeletePaths.add(ru.unlockReqPath(LAP));
    await ru.forgetManagedDeviceAfterWipeCommand(PAT, REPO, LAP, macKey);
    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]).toBeUndefined();
  });

  it('sendRemoteWipe surfaces a 500 and records no false "command sent" state', async () => {
    await enrollTwoApprovers();
    await actAsPhone();

    failPutPaths.add(ru.cmdPath(LAP));
    await expect(ru.sendRemoteWipe(PAT, REPO, LAP)).rejects.toThrow();
    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]?.lastWipeCommand).toBeUndefined();
  });

  it('a backend 500 on the command poll never triggers a wipe', async () => {
    await enrollTwoApprovers();
    await actAsPhone();
    await ru.sendRemoteWipe(PAT, REPO, LAP);

    await actAsLaptop();
    failGetPaths.add(ru.cmdPath(LAP));
    await expect(ru.pollRemoteCommands(PAT, REPO, LAP)).rejects.toThrow();
    expect(panicSpy).not.toHaveBeenCalled();
  });
});

describe('remote unlock: polling & lifecycle branches', () => {
  it('pollRemoteCommands is a no-op when there is no command', async () => {
    await enrollPair();
    await actAsLaptop();
    const r = await ru.pollRemoteCommands(PAT, REPO, LAP);
    expect(r).toEqual({ etag: null, wiped: false });
    expect(panicSpy).not.toHaveBeenCalled();
  });

  it('ignores an unlock response that does not match the pending nonce', async () => {
    await enrollPair();
    await actAsLaptop();
    vault.lock();
    await ru.requestRemoteUnlock(PAT, REPO, LAP);
    files[ru.unlockRespPath(LAP)] = {
      data: JSON.stringify({ forNonce: 'some-other-nonce', fromApproverDeviceId: PHONE, ts: Date.now(), respBlob: 'x', sig: 'y' }),
      sha: 'r1',
    };
    const res = await ru.pollRemoteUnlock(PAT, REPO, LAP);
    expect(res.status).toBe('waiting');
    expect(vault.isUnlocked()).toBe(false);
  });

  it('disableRemoteUnlock clears the RUK wrapping and re-locks the PAT away', async () => {
    await enrollPair();
    await actAsLaptop();
    await ru.disableRemoteUnlock();
    const v = await db.vault.get('vault');
    expect(v?.dekWrappedByRuk).toBeUndefined();
    expect(v?.remoteUnlock).toBeUndefined();
    expect((await db.localSettings.get('local'))?.githubPat).toBeUndefined();
  });

  it('buildEnrollContext requires sync creds and a cached salt', async () => {
    await db.localSettings.update('local', { deviceId: LAP, githubRepo: REPO, githubPat: PAT, encryptionPassword: 'p', syncEnabled: true });
    await vault.enableParanoid(PASS); // unlocked but never synced -> no cached salt
    await expect(ru.buildEnrollContext()).rejects.toThrow(/sync/i);
  });
});

describe('remote unlock: approver inbox enforcement', () => {
  it('consumes accepted and stale approver invites so they cannot recreate forgotten devices', async () => {
    await enrollPair();
    expect(files[ru.approverInboxPath(PHONE)]).toBeUndefined();

    await repostLaptopInviteToPhone();
    expect(await ru.pollApproverInbox(PAT, REPO, PHONE, macKey)).toBe(0);

    expect(files[ru.approverInboxPath(PHONE)]).toBeUndefined();
  });

  it('a Paranoid device will not accept approver invites', async () => {
    await enrollPair();
    await repostLaptopInviteToPhone();
    await db.localSettings.update('local', { remoteApproverFor: undefined }); // forget prior acceptance
    localStorage.setItem(PARANOID_FLAG, '1');
    expect(await ru.pollApproverInbox(PAT, REPO, PHONE, macKey)).toBe(0);
    expect(files[ru.approverInboxPath(PHONE)]).toBeTruthy();
  });

  it('rejects an invite whose sender is not in the authenticated registry (ACR-007)', async () => {
    await enrollPair();
    await repostLaptopInviteToPhone(); // a fresh, validly-signed invite sits in PHONE's inbox
    await db.localSettings.update('local', { remoteApproverFor: undefined });
    // Drop the laptop's MAC-authenticated registry entry: the sender can no longer be
    // authenticated, so a PAT-only writer's invite cannot register an approver bond.
    const reg = JSON.parse(files[ru.REGISTRY_PATH].data);
    delete reg[LAP];
    files[ru.REGISTRY_PATH] = { data: JSON.stringify(reg), sha: 'reg-no-lap' };
    expect(await ru.pollApproverInbox(PAT, REPO, PHONE, macKey)).toBe(0);
    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]).toBeUndefined();
  });

  it('rejects an invite with a tampered/invalid signature (ACR-007)', async () => {
    await enrollPair();
    await repostLaptopInviteToPhone();
    await db.localSettings.update('local', { remoteApproverFor: undefined });
    const inbox = JSON.parse(files[ru.approverInboxPath(PHONE)].data);
    inbox[LAP].sig = 'bm90LXNpZw=='; // garbage signature
    files[ru.approverInboxPath(PHONE)] = { data: JSON.stringify(inbox), sha: 'tampered' };
    expect(await ru.pollApproverInbox(PAT, REPO, PHONE, macKey)).toBe(0);
    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]).toBeUndefined();
  });

  it('rejects an unsigned invite even from a registry-known sender (ACR-007)', async () => {
    await enrollPair();
    await repostLaptopInviteToPhone();
    await db.localSettings.update('local', { remoteApproverFor: undefined });
    const inbox = JSON.parse(files[ru.approverInboxPath(PHONE)].data);
    delete inbox[LAP].sig;
    files[ru.approverInboxPath(PHONE)] = { data: JSON.stringify(inbox), sha: 'unsigned' };
    expect(await ru.pollApproverInbox(PAT, REPO, PHONE, macKey)).toBe(0);
  });
});

describe('remote unlock: requester-side expiry (ACR-006)', () => {
  it('expires the pending request, wipes the key, and deletes the stale remote request', async () => {
    await enrollPair();
    await actAsLaptop();
    vault.lock();
    await ru.requestRemoteUnlock(PAT, REPO, LAP);
    expect(files[ru.unlockReqPath(LAP)]).toBeTruthy();

    // Jump past the 2-minute TTL.
    const future = Date.now() + 3 * 60_000;
    const spy = vi.spyOn(Date, 'now').mockReturnValue(future);
    try {
      const r = await ru.pollRemoteUnlock(PAT, REPO, LAP);
      expect(r.status).toBe('expired');
      // Stale remote request deleted so other devices' prompts clear too.
      expect(files[ru.unlockReqPath(LAP)]).toBeUndefined();
      // Pending key wiped: a subsequent poll has nothing to act on.
      const again = await ru.pollRemoteUnlock(PAT, REPO, LAP);
      expect(again.status).toBe('waiting');
      expect(vault.isUnlocked()).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('also deletes a late approval response on expiry (no dead ceremony files)', async () => {
    await enrollPair();
    await actAsLaptop();
    vault.lock();
    await ru.requestRemoteUnlock(PAT, REPO, LAP);
    // A late response landed, but the request expires before it is consumed.
    files[ru.unlockRespPath(LAP)] = { data: '{"stale":true}', sha: 'stale-resp' };

    const future = Date.now() + 3 * 60_000;
    const spy = vi.spyOn(Date, 'now').mockReturnValue(future);
    try {
      expect((await ru.pollRemoteUnlock(PAT, REPO, LAP)).status).toBe('expired');
      expect(files[ru.unlockReqPath(LAP)]).toBeUndefined();
      expect(files[ru.unlockRespPath(LAP)]).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
});

// Removing an approver did not exist: the only options were "add" and "turn the
// whole thing off", while the threat model claimed "revocation re-keys RUK so a
// removed approver's copy opens nothing".
describe('remote unlock: removing one approver', () => {
  const rukBytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

  it('rotates the key so the removed device opens nothing, and the one that stays still unlocks', async () => {
    await enrollTwoApprovers();
    const staleRuk = rukBytes(phone2Local.remoteApproverFor![LAP]!.ruk);
    const wrapBefore = (await db.vault.get('vault'))?.dekWrappedByRuk;

    await actAsLaptop();
    const { remaining } = await ru.removeApprover(
      { pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey }, PHONE2);
    laptopLocal = await snapshotLocal(); // the request psk follows the rotated key (kept on disk)

    expect(remaining).toBe(1);
    expect((await db.vault.get('vault'))?.remoteUnlock?.approvers.map((a) => a.deviceId)).toEqual([PHONE]);
    expect((await db.vault.get('vault'))?.dekWrappedByRuk).not.toBe(wrapBefore);

    // The removed device's copy is now dead against this vault.
    vault.lock();
    expect(await vault.unlockWithRemoteKey(staleRuk)).toBe(false);

    // The approver that stayed picks up the rotated key and can still unlock.
    // A rotation refreshes an existing bond, so it is not a NEW enrollment (0).
    await actAsPhone();
    expect(await ru.pollApproverInbox(PAT, REPO, PHONE, macKey)).toBe(0);
    phoneLocal = await snapshotLocal(); // keep the rotated RUK across actAs* swaps
    await actAsLaptop();
    await ru.requestRemoteUnlock(PAT, REPO, LAP);
    await actAsPhone();
    const req = await ru.readPendingApproval(PAT, REPO, LAP);
    await ru.approveRemoteUnlock(PAT, REPO, LAP, req!.requestDigest);
    await actAsLaptop();
    expect((await ru.pollRemoteUnlock(PAT, REPO, LAP)).status).toBe('unlocked');
  });

  it('will not let a replayed OLD invite push an approver back to a stale key', async () => {
    await enrollTwoApprovers();
    // Keep the invite that carried the PRE-rotation key.
    await actAsLaptop();
    await ru.enableRemoteUnlock({ pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey }, [PHONE, PHONE2]);
    const staleInbox = { ...files[ru.approverInboxPath(PHONE)] };

    await ru.removeApprover({ pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey }, PHONE2);
    await actAsPhone();
    await ru.pollApproverInbox(PAT, REPO, PHONE, macKey);
    const rotated = (await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]?.ruk;
    expect(rotated).toBeTruthy();

    // A backend writer puts the old, validly-signed invite back.
    files[ru.approverInboxPath(PHONE)] = staleInbox;
    await ru.pollApproverInbox(PAT, REPO, PHONE, macKey);

    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]?.ruk).toBe(rotated);
  });

  it('clears the removed device’s mailbox invite', async () => {
    await enrollTwoApprovers();
    await actAsLaptop();

    await ru.removeApprover({ pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey }, PHONE2);

    const inbox = files[ru.approverInboxPath(PHONE2)];
    expect(inbox ? JSON.parse(inbox.data)[LAP] : undefined).toBeUndefined();
  });

  it('interrupted after the delivery, the approver that got the new key can still unlock (reliability review)', async () => {
    await enrollTwoApprovers();
    await actAsLaptop();
    // The tab dies between handing out the new key and making it the one that opens.
    const promote = vi.spyOn(vault, 'promoteNextRuk').mockRejectedValueOnce(new Error('tab killed'));
    await expect(ru.removeApprover({ pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey }, PHONE2)).rejects.toThrow();
    promote.mockRestore();

    await actAsPhone();
    await ru.pollApproverInbox(PAT, REPO, PHONE, macKey);
    const fresh = rukBytes((await db.localSettings.get('local'))!.remoteApproverFor![LAP]!.ruk);
    await actAsLaptop();
    vault.lock();
    expect(await vault.isRemoteUnlockEnrolled()).toBe(true);
    expect(await vault.unlockWithRemoteKey(fresh)).toBe(true);
  });

  it('a retry of an interrupted removal hands out the SAME staged key (one approver already holds it)', async () => {
    await enrollTwoApprovers();
    await actAsLaptop();
    const promote = vi.spyOn(vault, 'promoteNextRuk').mockRejectedValueOnce(new Error('tab killed'));
    await expect(ru.removeApprover({ pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey }, PHONE2)).rejects.toThrow();
    promote.mockRestore();
    await actAsPhone();
    await ru.pollApproverInbox(PAT, REPO, PHONE, macKey);
    phoneLocal = await snapshotLocal();
    const held = rukBytes(phoneLocal.remoteApproverFor![LAP]!.ruk);

    // The retry cannot reach the phone this time.
    await actAsLaptop();
    failPutPaths.add(ru.approverInboxPath(PHONE));
    await expect(ru.removeApprover({ pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey }, PHONE2)).rejects.toThrow();
    vault.lock();
    expect(await vault.unlockWithRemoteKey(held)).toBe(true); // what the phone holds still opens
  });

  it('the key to hand to new approvers comes from the staged slot when that is all an interrupted re-issue left', async () => {
    await enrollTwoApprovers();
    await actAsLaptop();
    await vault.clearRemoteUnlock();
    const ruk = crypto.getRandomValues(new Uint8Array(32));
    await vault.stageNextRuk(ruk);
    expect(Array.from((await vault.getRukRaw())!)).toEqual(Array.from(ruk));
  });

  it('a registry entry that is not an object (a corrupt or hostile file) is skipped, not thrown on', async () => {
    files[ru.REGISTRY_PATH] = { data: JSON.stringify({ x: 7, y: 'str', z: true }), sha: 's' };
    await expect(ru.readAuthenticRegistry(PAT, REPO, macKey)).resolves.toEqual([]);
  });

  it('a completed removal leaves no staged key behind', async () => {
    await enrollTwoApprovers();
    await actAsLaptop();
    await ru.removeApprover({ pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey }, PHONE2);
    const v = await db.vault.get('vault');
    expect(v?.dekWrappedByRukNext).toBeUndefined();
    expect(v?.rukNextWrappedByDek).toBeUndefined();
  });

  it('removing the LAST approver turns remote unlock off rather than leaving a dead wrap', async () => {
    await enrollPair();
    await actAsLaptop();

    const { remaining } = await ru.removeApprover(
      { pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey }, PHONE);

    expect(remaining).toBe(0);
    const v = await db.vault.get('vault');
    expect(v?.dekWrappedByRuk).toBeUndefined();
    expect(v?.remoteUnlock).toBeUndefined();
    // The mailbox PAT goes back to vault-only once nothing needs it while locked.
    expect((await db.localSettings.get('local'))?.githubPat).toBeUndefined();
  });

  it('a failed re-delivery leaves the old key working, and keeps the staged one for the retry', async () => {
    await enrollTwoApprovers();
    const oldWrap = (await db.vault.get('vault'))?.dekWrappedByRuk;
    const goodRuk = rukBytes(phoneLocal.remoteApproverFor![LAP]!.ruk);
    failPutPaths.add(ru.approverInboxPath(PHONE)); // the device that STAYS is unreachable

    await actAsLaptop();
    await expect(ru.removeApprover(
      { pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey }, PHONE2)).rejects.toThrow();

    // Nothing rotated, nothing dropped: the old key opens as before.
    const v = await db.vault.get('vault');
    expect(v?.dekWrappedByRuk).toBe(oldWrap);
    expect(v?.dekWrappedByRukNext).toBeDefined(); // kept: a retry hands out the same one
    expect(v?.remoteUnlock?.approvers.map((a) => a.deviceId).sort()).toEqual([PHONE, PHONE2]);
    vault.lock();
    expect(await vault.unlockWithRemoteKey(goodRuk)).toBe(true);
  });

  it('a hand-out that landed with its reply lost still lets that approver unlock', async () => {
    await enrollTwoApprovers();
    landedThenFailPaths.add(ru.approverInboxPath(PHONE));

    await actAsLaptop();
    await expect(ru.removeApprover(
      { pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey }, PHONE2)).rejects.toThrow();

    // The phone got the staged key and swaps to it (a newer invite)...
    await actAsPhone();
    await ru.pollApproverInbox(PAT, REPO, PHONE, macKey);
    phoneLocal = await snapshotLocal();
    const handedOut = rukBytes(phoneLocal.remoteApproverFor![LAP]!.ruk);

    // ...and the laptop still opens with it: the staged key was not thrown away.
    await actAsLaptop();
    vault.lock();
    expect(await vault.unlockWithRemoteKey(handedOut)).toBe(true);
  });
});

// Option 1 (user decision): a device wiped by its secondary passphrase sends no
// signal. Its trusted devices infer it from silence: while unlocked, a protected
// device refreshes its registry entry at most daily, and they show "last seen".
describe('remote unlock: activity heartbeat and "last seen"', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const ownEntry = () => JSON.parse(files[ru.REGISTRY_PATH].data)[LAP];
  const registrySha = () => files[ru.REGISTRY_PATH]?.sha;

  beforeEach(() => ru.__resetHeartbeatForTests());

  it('refreshes the entry once the last refresh is a day old, and not before', async () => {
    await enrollPair();
    await actAsLaptop();
    const enrolledAt = ownEntry().updatedAt;
    const shaBefore = registrySha();

    expect(await ru.refreshRegistryHeartbeat(enrolledAt + 60 * 60 * 1000, macKey)).toBe(false);
    expect(registrySha()).toBe(shaBefore);

    expect(await ru.refreshRegistryHeartbeat(enrolledAt + ru.REGISTRY_HEARTBEAT_MS + 1, macKey)).toBe(true);
    expect(registrySha()).not.toBe(shaBefore);
    expect(ownEntry().paranoid).toBe(false); // sealed: the wire never says Paranoid
    expect((await ru.readAuthenticRegistry(PAT, REPO, macKey)).find((e) => e.deviceId === LAP)?.paranoid).toBe(true);
    expect(await ru.isAuthenticEntry(ownEntry(), macKey)).toBe(true);

    // The next one is a day after that refresh.
    const shaAfter = registrySha();
    expect(await ru.refreshRegistryHeartbeat(enrolledAt + ru.REGISTRY_HEARTBEAT_MS + 2 * 60 * 60 * 1000, macKey)).toBe(false);
    expect(registrySha()).toBe(shaAfter);
  });

  it('stays silent while locked', async () => {
    await enrollPair();
    await actAsLaptop();
    vault.lock();
    const shaBefore = registrySha();
    expect(await ru.refreshRegistryHeartbeat(Date.now() + 3 * DAY, macKey)).toBe(false);
    expect(registrySha()).toBe(shaBefore);
  });

  it('is only for an enrolled Paranoid device', async () => {
    await enrollPair(); // ends acting as the (non-Paranoid) phone
    const shaBefore = registrySha();
    expect(await ru.refreshRegistryHeartbeat(Date.now() + 3 * DAY, macKey)).toBe(false);
    expect(registrySha()).toBe(shaBefore);
  });

  it('waits 15 minutes after a failure before trying again', async () => {
    await enrollPair();
    await actAsLaptop();
    const t = Date.now() + 3 * DAY;
    failGetPaths.add(ru.REGISTRY_PATH);
    await expect(ru.refreshRegistryHeartbeat(t, macKey)).rejects.toThrow();
    failGetPaths.clear();
    expect(await ru.refreshRegistryHeartbeat(t + 60_000, macKey)).toBe(false);
    expect(await ru.refreshRegistryHeartbeat(t + 16 * 60_000, macKey)).toBe(true);
  });

  it('a trusted device keeps when it was last seen, from its authentic entry only', async () => {
    await enrollPair(); // acting as the phone
    const seenAt = ownEntry().updatedAt;
    let managed = await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);
    expect(managed.find((m) => m.deviceId === LAP)?.lastSeenAt).toBe(seenAt);

    // A newer time written by someone without the registry key is ignored.
    const reg = JSON.parse(files[ru.REGISTRY_PATH].data);
    reg[LAP] = { ...reg[LAP], updatedAt: seenAt + 5 * DAY };
    files[ru.REGISTRY_PATH] = { data: JSON.stringify(reg), sha: 'forged' };
    managed = await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);
    expect(managed.find((m) => m.deviceId === LAP)?.lastSeenAt).toBe(seenAt);
    expect((await ru.listApprovedDevices()).find((m) => m.deviceId === LAP)?.lastSeenAt).toBe(seenAt);
  });
});

// ---------------------------------------------------------------------------
// Threat-model review, batch 3 (2026-10-03): remote unlock & wipe.
// ---------------------------------------------------------------------------

describe('decommission needs an authenticated tombstone (review batch 3)', () => {
  // Devices used to be dropped by the mere ABSENCE of their registry entry — so a
  // PAT-only writer could disarm remote unlock and wipe for every approver, and a
  // corrupt registry dropped everyone.
  it('an entry deleted by a PAT-only writer is not a decommission', async () => {
    await enrollTwoApprovers();
    const reg = JSON.parse(files[ru.REGISTRY_PATH].data);
    delete reg[LAP];
    files[ru.REGISTRY_PATH] = { data: JSON.stringify(reg), sha: 'w' };
    await actAsPhone();
    const r = await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey);
    expect(managedIds(r)).toContain(LAP);
  });

  for (const garbage of ['not json', '[]', 'null', '"x"']) {
    it(`a corrupt registry (${garbage}) drops nobody`, async () => {
      await enrollTwoApprovers();
      files[ru.REGISTRY_PATH] = { data: garbage, sha: 'g' };
      await actAsPhone();
      expect(managedIds(await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey))).toContain(LAP);
    });
  }

  it('a forged tombstone (wrong MAC) drops nobody', async () => {
    await enrollTwoApprovers();
    const reg = JSON.parse(files[ru.REGISTRY_PATH].data);
    reg[LAP] = { deviceId: LAP, removed: true, removedAt: Date.now(), mac: 'Zm9yZ2Vk' };
    files[ru.REGISTRY_PATH] = { data: JSON.stringify(reg), sha: 't' };
    await actAsPhone();
    expect(managedIds(await ru.refreshManagedDeviceWipeStatuses(PAT, REPO, macKey))).toContain(LAP);
  });

  it('a forget by one approver reaches the other through the background check alone', async () => {
    await enrollTwoApprovers();
    await actAsPhone();
    await ru.sendRemoteWipe(PAT, REPO, LAP);
    await ru.forgetManagedDeviceAfterWipeCommand(PAT, REPO, LAP, macKey);
    expect(JSON.parse(files[ru.REGISTRY_PATH].data)[LAP]?.removed).toBe(true);

    await actAsPhone2();
    expect(await ru.dropDecommissionedDevices(PAT, REPO, macKey)).toEqual([LAP]);
    expect((await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]).toBeUndefined();
  });
});

describe('enrolment hands out nothing it cannot finish (review batch 3)', () => {
  it('a failed delivery leaves remote unlock off, with no invite left behind', async () => {
    await db.localSettings.update('local', { deviceId: LAP, githubRepo: REPO, githubPat: PAT, encryptionPassword: 'syncpw', syncEnabled: true });
    await vault.enableParanoid(PASS);
    await ru.publishRegistryEntry(PAT, REPO, await ru.buildRegistryEntry(PHONE, 'My Phone', publicIdentityOf(phoneIdentity), false, macKey));
    await ru.publishRegistryEntry(PAT, REPO, await ru.buildRegistryEntry(PHONE2, 'Tablet', publicIdentityOf(phone2Identity), false, macKey));
    failPutPaths.add(ru.approverInboxPath(PHONE2));

    await expect(ru.enableRemoteUnlock({ pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey }, [PHONE, PHONE2])).rejects.toThrow();
    expect(await vault.isRemoteUnlockEnrolled()).toBe(false);
    expect(files[ru.approverInboxPath(PHONE)]).toBeUndefined(); // the one already delivered was taken back
  });

  it('adding approvers keeps the PAT usable while locked (the wipe watcher needs it)', async () => {
    await enrollPair();
    await actAsLaptop();
    await db.localSettings.update('local', { githubPat: undefined });
    await ru.publishRegistryEntry(PAT, REPO, await ru.buildRegistryEntry(PHONE2, 'Tablet', publicIdentityOf(phone2Identity), false, macKey));
    await ru.addApprovers({ pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey }, [PHONE2]);
    expect((await db.localSettings.get('local'))?.githubPat).toBe(PAT);
  });
});

describe('an approver that turned Paranoid gets no more keys (review batch 3)', () => {
  it('a rotation skips an approver whose registry entry now says Paranoid', async () => {
    await enrollTwoApprovers();
    // PHONE2 turned Paranoid and re-published itself as such.
    await ru.publishRegistryEntry(PAT, REPO, await ru.buildRegistryEntry(PHONE2, 'Tablet', publicIdentityOf(phone2Identity), true, macKey));
    delete files[ru.approverInboxPath(PHONE2)];
    await actAsLaptop();
    await ru.removeApprover({ pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey }, PHONE);
    expect(files[ru.approverInboxPath(PHONE2)]).toBeUndefined();
    expect((await db.vault.get('vault'))?.remoteUnlock?.approvers.map((a) => a.deviceId) ?? []).not.toContain(PHONE2);
  });

  it('turning Paranoid on drops this device\'s approver identity', async () => {
    // A phone that approves for the laptop (its own database: no vault yet).
    await db.localSettings.put({
      id: 'local', syncEnabled: false, syncIntervalMs: 300_000, deviceId: PHONE, deviceIdentity: phoneIdentity,
      remoteApproverFor: { [LAP]: { ruk: 'x', ecdsaPub: {}, name: 'Work Laptop' } },
    } as LocalSettings);
    const before = (await db.localSettings.get('local'))?.deviceIdentity;
    expect(before).toBeTruthy();
    await vault.enableParanoid('phone turns paranoid passphrase 4 river');
    const after = (await db.localSettings.get('local'))?.deviceIdentity;
    expect(after?.ecdhPub).not.toEqual(before?.ecdhPub);
    expect((await db.localSettings.get('local'))?.remoteApproverFor).toBeUndefined();
  });
});

describe('the cached approver list is sealed under the DEK (review batch 3)', () => {
  it('an approver key swapped on disk while locked is caught at the next unlock', async () => {
    await enrollPair();
    await actAsLaptop();
    vault.lock();
    const v = (await db.vault.get('vault'))!;
    const attacker = await generateIdentityKeys();
    await db.vault.update('vault', {
      remoteUnlock: { ...v.remoteUnlock!, approvers: v.remoteUnlock!.approvers.map((a) => ({ ...a, ecdhPub: publicIdentityOf(attacker).ecdhPub })) },
    });
    expect(await vault.unlockWithPassphrase(PASS)).toBe(true);
    expect(await vault.isRemoteUnlockEnrolled()).toBe(false); // turned off: the key may be out
    expect((await db.localSettings.get('local'))?.remoteUnlockTampered).toBeGreaterThan(0);
  });

  it('an untouched list unlocks as usual and stays enrolled', async () => {
    await enrollPair();
    await actAsLaptop();
    vault.lock();
    expect(await vault.unlockWithPassphrase(PASS)).toBe(true);
    expect(await vault.isRemoteUnlockEnrolled()).toBe(true);
    expect((await db.localSettings.get('local'))?.remoteUnlockTampered).toBeUndefined();
  });
});

describe('unlock requests the approver will show (review batch 3)', () => {
  it('ignores a request dated in the future', async () => {
    await enrollPair();
    await actAsLaptop();
    vault.lock();
    vi.useFakeTimers({ now: Date.now() + 30 * 24 * 60 * 60 * 1000, toFake: ['Date'] });
    await ru.requestRemoteUnlock(PAT, REPO, LAP);
    vi.useRealTimers();
    await actAsPhone();
    expect(await ru.readPendingApproval(PAT, REPO, LAP)).toBeNull();
  });

  it('a denial is remembered, and requests from that device are held back for a while — not dropped', async () => {
    await enrollPair();
    await actAsLaptop();
    vault.lock();
    await ru.requestRemoteUnlock(PAT, REPO, LAP);
    await actAsPhone();
    const first = await ru.readPendingApproval(PAT, REPO, LAP);
    expect(first).not.toBeNull();
    expect(first?.heldUntil).toBeUndefined();
    await ru.recordRemoteDenial(LAP);
    const deniedAt = (await db.localSettings.get('local'))?.remoteApproverFor?.[LAP]?.lastDeniedAt;
    expect(deniedAt).toBeGreaterThan(0);
    phoneLocal = await snapshotLocal();

    await actAsLaptop();
    const { code } = await ru.requestRemoteUnlock(PAT, REPO, LAP); // asked again right away
    await actAsPhone();
    const again = await ru.readPendingApproval(PAT, REPO, LAP);
    // Held: the request is there (with the code the laptop shows), flagged as paused.
    expect(again?.code).toBe(code);
    expect(again?.heldUntil).toBe(deniedAt! + ru.DENIAL_PAUSE_MS);

    // Once the pause has run out, it is an ordinary request again.
    await db.localSettings.put({
      ...phoneLocal,
      remoteApproverFor: { ...phoneLocal.remoteApproverFor, [LAP]: { ...phoneLocal.remoteApproverFor![LAP], lastDeniedAt: Date.now() - ru.DENIAL_PAUSE_MS - 1 } },
    });
    expect((await ru.readPendingApproval(PAT, REPO, LAP))?.heldUntil).toBeUndefined();
  });
});

describe('this device\'s fingerprint, as the other side computes it (review batch 3)', () => {
  it('ownFingerprint matches the fingerprint the protected device shows for this entry', async () => {
    const { identityFingerprint } = await import('../../sync/remote-unlock-crypto');
    await db.localSettings.update('local', { deviceIdentity: phoneIdentity });
    expect(await ru.ownFingerprint()).toBe(await identityFingerprint(publicIdentityOf(phoneIdentity)));
  });
});

describe('a re-key hands the approvers a new remote-unlock key (review batch 5)', () => {
  // The re-key kept the remote-unlock key, which the approvers hold and whoever
  // had the old DEK could read from any old image: re-keying protected nothing
  // from such a person while remote unlock was on.
  it('the old key opens nothing; the approver picks up the new one and unlocks', async () => {
    await enrollPair();
    const oldRuk = b64decodeRuk(phoneLocal.remoteApproverFor![LAP].ruk);
    await actAsLaptop();
    const result = await vault.rekeyVault(PASS, undefined, {
      remoteUnlockContext: { pat: PAT, repo: REPO, deviceId: LAP, deviceName: 'Work Laptop', macKey },
    });
    expect(result.remoteUnlock).toBe('rotated');
    laptopLocal = await snapshotLocal();
    vault.lock();
    expect(await vault.unlockWithRemoteKey(oldRuk)).toBe(false);

    await actAsPhone();
    // A refreshed bond, not a new enrolment (0), but the RUK it holds changed.
    expect(await ru.pollApproverInbox(PAT, REPO, PHONE, macKey)).toBe(0);
    phoneLocal = await snapshotLocal();
    expect(phoneLocal.remoteApproverFor![LAP].ruk).not.toBe(btoa(String.fromCharCode(...oldRuk)));

    await actAsLaptop();
    const { code } = await ru.requestRemoteUnlock(PAT, REPO, LAP);
    await actAsPhone();
    const pending = await ru.readPendingApproval(PAT, REPO, LAP);
    expect(pending?.code).toBe(code);
    await ru.approveRemoteUnlock(PAT, REPO, LAP, pending!.requestDigest);
    await actAsLaptop();
    expect((await ru.pollRemoteUnlock(PAT, REPO, LAP)).status).toBe('unlocked');
  });
});

function b64decodeRuk(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

describe('unlock requests that used to fail without a word (reliability review 2026-10-08)', () => {
  async function requestedByLaptop(): Promise<string> {
    await enrollPair();
    await actAsLaptop();
    vault.lock();
    const { code } = await ru.requestRemoteUnlock(PAT, REPO, LAP);
    await actAsPhone();
    return code;
  }
  const problemOf = async () => {
    const inspected = await ru.inspectPendingRequest(PAT, REPO, LAP);
    return inspected && 'undeliverable' in inspected ? inspected.undeliverable : null;
  };

  it('control: an answerable request is the approval, with its code', async () => {
    const code = await requestedByLaptop();
    const inspected = await ru.inspectPendingRequest(PAT, REPO, LAP);
    expect(inspected && 'approval' in inspected && inspected.approval.code).toBe(code);
  });

  it('one that carries no key for this device says so', async () => {
    await requestedByLaptop();
    await db.localSettings.update('local', { deviceId: 'phone-set-up-again' });
    expect(await problemOf()).toMatchObject({ problem: 'not-for-this-device', fromName: 'Work Laptop' });
  });

  it('one made for an older key of this device says so', async () => {
    await requestedByLaptop();
    await db.localSettings.update('local', { deviceIdentity: await generateIdentityKeys() });
    expect((await problemOf())?.problem).toBe('undecryptable');
  });

  it('one not signed by the key this device holds for the sender says so', async () => {
    await requestedByLaptop();
    const path = ru.unlockReqPath(LAP);
    const req = JSON.parse(files[path].data);
    files[path] = { data: JSON.stringify({ ...req, nonce: 'another-nonce' }), sha: 'forged' };
    expect((await problemOf())?.problem).toBe('bad-signature');
  });

  it('one dated ahead of this clock says by how much', async () => {
    await enrollPair();
    await actAsLaptop();
    vault.lock();
    vi.useFakeTimers({ now: Date.now() + 10 * 60_000, toFake: ['Date'] });
    await ru.requestRemoteUnlock(PAT, REPO, LAP);
    vi.useRealTimers();
    await actAsPhone();
    const problem = await problemOf();
    expect(problem?.problem).toBe('dated-ahead');
    expect(problem!.aheadMs!).toBeGreaterThan(9 * 60_000);
    expect(await ru.readPendingApproval(PAT, REPO, LAP)).toBeNull(); // still never approvable
  });

  it('a malformed request file is nothing — it no longer throws (which stopped every look for requests)', async () => {
    await requestedByLaptop();
    const path = ru.unlockReqPath(LAP);
    const req = JSON.parse(files[path].data);
    files[path] = { data: JSON.stringify({ ...req, kForApprover: { [PHONE]: {} } }), sha: 'garbage' };
    await expect(ru.inspectPendingRequest(PAT, REPO, LAP)).resolves.toBeNull();
    await expect(ru.approveRemoteUnlock(PAT, REPO, LAP, 'digest')).rejects.toThrow('No unlock request found');
  });

  it('a request and an approval survive a stale sha (written again, not "CONFLICT")', async () => {
    await enrollPair();
    await actAsLaptop();
    vault.lock();
    conflictOncePaths.add(ru.unlockReqPath(LAP));
    const { code } = await ru.requestRemoteUnlock(PAT, REPO, LAP);

    await actAsPhone();
    const pending = await ru.readPendingApproval(PAT, REPO, LAP);
    expect(pending?.code).toBe(code);
    conflictOncePaths.add(ru.unlockRespPath(LAP));
    await ru.approveRemoteUnlock(PAT, REPO, LAP, pending!.requestDigest);

    await actAsLaptop();
    expect((await ru.pollRemoteUnlock(PAT, REPO, LAP)).status).toBe('unlocked');
  });

  it('an approval with a key that no longer opens the vault is said on the locked device — which keeps waiting', async () => {
    await requestedByLaptop();
    const stale = new Uint8Array(32).fill(7);
    await db.localSettings.put({
      ...phoneLocal,
      remoteApproverFor: { [LAP]: { ...phoneLocal.remoteApproverFor![LAP], ruk: btoa(String.fromCharCode(...stale)) } },
    });
    // In HPKE the request's psk derives from the remote-unlock key: an approver
    // holding a stale one cannot read the request at all — and says so, rather
    // than answering with a key that opens nothing.
    expect(await ru.readPendingApproval(PAT, REPO, LAP)).toBeNull();
    const inspected = await ru.inspectPendingRequest(PAT, REPO, LAP);
    expect(inspected && 'undeliverable' in inspected ? inspected.undeliverable.problem : null).toBe('undecryptable');

    await actAsLaptop();
    expect(vault.isUnlocked()).toBe(false);
    expect(ru.hasPendingUnlock()).toBe(true); // another trusted device may still approve
  });
});
