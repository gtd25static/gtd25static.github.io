// The sync keyring: one password-based derivation, then one HKDF subkey per use.
//
// A sync salt names how it is used. (Bare base64 salts — PBKDF2-SHA256, from
// before 2026-12 — are not accepted any more.) A salt is
//
//   $g2a$m=<KiB>,t=<iterations>,p=<lanes>$<base64 of 16 random bytes>
//
// and means: master = Argon2id(password, salt bytes, m, t, p) → 32 bytes, and
// each key below = HKDF-SHA256(master, salt = KEYRING_SALT, info = its label).
// The salt travels everywhere the old one did (the snapshot, the rotation mark,
// syncMeta, an export manifest), so the parameters go with it and no record
// format changes. '$' is not in the base64 alphabet: the two never collide.
//
// The parameters come from data a repository writer controls, so a build only
// accepts ones inside its own bounds: weaker than the floor would make the
// password cheap to guess from that ciphertext, huge would exhaust the device.

import { argon2idBytes } from './argon2';
import { base64ToBytes, bytesToBase64, utf8 } from './bytes';

export interface Argon2Cost { memKiB: number; iterations: number; parallelism: number }

/** What new sync salts use: Filippo's interactive memory, one more pass. */
export const SYNC_ARGON2: Argon2Cost = { memKiB: 64 * 1024, iterations: 3, parallelism: 1 };

const FLOOR: Argon2Cost = { memKiB: 64 * 1024, iterations: 2, parallelism: 1 };
// hash-wasm runs one lane on one thread, so p > 1 only adds cost; the ceiling
// leaves room above what this app mints, not room to exhaust a phone.
const CEILING: Argon2Cost = { memKiB: 128 * 1024, iterations: 4, parallelism: 1 };

const SCHEME_RE = /^\$g2a\$m=(\d{1,7}),t=(\d{1,3}),p=(\d{1,2})\$([A-Za-z0-9+/]{22}==)$/;

const KEYRING_SALT = utf8.encode('gtd25-sync-keyring-v2');
const LABELS = {
  content: 'gtd25/v2/content',
  registryMac: 'gtd25/v2/registry-mac',
  registrySeal: 'gtd25/v2/registry-seal',
} as const;
/** HKDF label of the remote-unlock pre-shared key (remote-unlock-crypto). */
export const HPKE_PSK_LABEL = 'gtd25/v2/hpke-psk';

export type SaltScheme = { kind: 'argon2id'; salt: Uint8Array; cost: Argon2Cost };

/** A fresh v2 sync salt. */
export function generateKeyringSalt(cost: Argon2Cost = SYNC_ARGON2): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `$g2a$m=${cost.memKiB},t=${cost.iterations},p=${cost.parallelism}$${bytesToBase64(bytes)}`;
}

export function isKeyringSalt(salt: string): boolean {
  return salt.startsWith('$');
}

/** Parse a sync salt; throws on anything malformed or outside this build's bounds. */
export function parseSalt(salt: string): SaltScheme {
  const m = SCHEME_RE.exec(salt);
  if (!m) throw new Error('Unrecognised encryption salt');
  const cost: Argon2Cost = { memKiB: Number(m[1]), iterations: Number(m[2]), parallelism: Number(m[3]) };
  for (const k of ['memKiB', 'iterations', 'parallelism'] as const) {
    if (cost[k] < FLOOR[k]) throw new Error('Encryption salt asks for a key derivation weaker than this app accepts');
    if (cost[k] > CEILING[k]) throw new Error('Encryption salt asks for a key derivation heavier than this app allows');
  }
  return { kind: 'argon2id', salt: base64ToBytes(m[4]), cost };
}

export interface SyncKeyring {
  content: CryptoKey;       // AES-256-GCM: records, files, backups, verifiers
  registryMac: CryptoKey;   // HMAC-SHA256: the trusted-device registry
  registrySeal: CryptoKey;  // AES-256-GCM: sealed registry fields
  /** HKDF base the keyring came from (non-extractable), for later labelled subkeys. */
  base: CryptoKey;
}

async function deriveKeyring(password: string, scheme: Extract<SaltScheme, { kind: 'argon2id' }>): Promise<SyncKeyring> {
  const master = await argon2idBytes({
    password,
    salt: scheme.salt,
    memKiB: scheme.cost.memKiB,
    iterations: scheme.cost.iterations,
    parallelism: scheme.cost.parallelism,
    hashLength: 32,
  });
  return keyringFromMaster(master);
}

async function keyringFromMaster(master: Uint8Array): Promise<SyncKeyring> {
  let base: CryptoKey;
  try {
    base = await crypto.subtle.importKey('raw', master as BufferSource, 'HKDF', false, ['deriveKey', 'deriveBits']);
  } finally {
    master.fill(0);
  }
  const hkdf = (label: string) => ({ name: 'HKDF', hash: 'SHA-256', salt: KEYRING_SALT as BufferSource, info: utf8.encode(label) as BufferSource });
  const [content, registryMac, registrySeal] = await Promise.all([
    crypto.subtle.deriveKey(hkdf(LABELS.content), base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
    crypto.subtle.deriveKey(hkdf(LABELS.registryMac), base, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign', 'verify']),
    crypto.subtle.deriveKey(hkdf(LABELS.registrySeal), base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
  ]);
  return { content, registryMac, registrySeal, base };
}

/** Tests only: a keyring straight from a master secret, without the Argon2id. */
export async function __keyringFromMasterForTests(master: Uint8Array): Promise<SyncKeyring> {
  const ring = await keyringFromMaster(master.slice());
  ringOf.set(ring.content, ring);
  ringOf.set(ring.registryMac, ring);
  return ring;
}

/** 32 bytes for `label` from a keyring (e.g. the remote-unlock PSK). */
export async function keyringBits(ring: SyncKeyring, label: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: KEYRING_SALT as BufferSource, info: utf8.encode(label) as BufferSource },
    ring.base,
    256,
  ));
}

// One Argon2id per password and salt — the content key and the registry keys
// come from the same derivation. Only the latest two are kept (the current key
// and, during a change, the other one), so a wrong password typed at a prompt
// does not stay in memory beside the right one. Dropped on lock.
const MAX_KEYRINGS = 2;
const keyrings = new Map<string, Promise<SyncKeyring>>();
// Which keyring a subkey came from (to find its siblings without the password).
const ringOf = new WeakMap<CryptoKey, SyncKeyring>();

export function deriveSyncKeyring(password: string, salt: string): Promise<SyncKeyring> {
  const scheme = parseSalt(salt);
  const id = `${salt}\u0000${password}`;
  let ring = keyrings.get(id);
  if (ring) {
    keyrings.delete(id); // most recently used last
    keyrings.set(id, ring);
  } else {
    ring = deriveKeyring(password, scheme).then((r) => {
      ringOf.set(r.content, r);
      ringOf.set(r.registryMac, r);
      return r;
    });
    keyrings.set(id, ring);
    while (keyrings.size > MAX_KEYRINGS) keyrings.delete(keyrings.keys().next().value!);
    ring.catch(() => { if (keyrings.get(id) === ring) keyrings.delete(id); });
  }
  return ring;
}

/** The keyring a content or registry key belongs to, if it came from one. */
export function keyringOf(key: CryptoKey): SyncKeyring | undefined {
  return ringOf.get(key);
}

/** Forget every derived keyring (locking, sign-out). */
export function forgetKeyrings(): void {
  keyrings.clear();
}
