// HPKE, RFC 9180, on WebCrypto: DHKEM(P-256, HKDF-SHA256) + HKDF-SHA256 +
// AES-128-GCM (suite 0x0010 / 0x0001 / 0x0001), modes base (0) and psk (1).
// Checked against the RFC's test vectors (src/__tests__/crypto/hpke.test.ts).
//
// Why this and not the ECIES it replaces (sync/remote-unlock-crypto.ts): it is
// the standard construction Filippo Valsorda's "Right Answers" point to (they
// want MLKEM768-X25519 as the KEM; WebCrypto has no ML-KEM yet, and the suite id
// travels with every message so that KEM is a new id, not a new protocol). HPKE
// binds the encapsulated key and the recipient's key into the derivation, takes
// application `info` and AAD, and in psk mode mixes in a pre-shared secret: a
// party who records the messages and one day breaks P-256 still needs that
// secret too.
//
// WebCrypto's HKDF runs Extract and Expand as one step, and HPKE needs them
// apart with labels, so both are written out with HMAC-SHA256 here.

import { concatBytes, utf8 } from './bytes';

export const KEM_P256_HKDF_SHA256 = 0x0010;
export const KDF_HKDF_SHA256 = 0x0001;
export const AEAD_AES_128_GCM = 0x0001;

export const MODE_BASE = 0x00;
export const MODE_PSK = 0x01;

const NH = 32;      // HKDF-SHA256 output
const NSECRET = 32; // DHKEM(P-256) shared secret
const NK = 16;      // AES-128-GCM key
const NN = 12;      // AES-128-GCM nonce
const HPKE_V1 = utf8.encode('HPKE-v1');
const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const;

function i2osp(n: number, len: number): Uint8Array {
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0 && n > 0; i--) {
    out[i] = n & 0xff;
    n = Math.floor(n / 256);
  }
  return out;
}

const KEM_SUITE = concatBytes(utf8.encode('KEM'), i2osp(KEM_P256_HKDF_SHA256, 2));
const HPKE_SUITE = concatBytes(utf8.encode('HPKE'), i2osp(KEM_P256_HKDF_SHA256, 2), i2osp(KDF_HKDF_SHA256, 2), i2osp(AEAD_AES_128_GCM, 2));

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  // An empty salt is HashLen zero bytes (RFC 5869): the same HMAC, and WebCrypto refuses empty keys.
  const k = await crypto.subtle.importKey('raw', (key.length ? key : new Uint8Array(NH)) as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data as BufferSource));
}

async function expand(prk: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const blocks: Uint8Array[] = [];
  let t: Uint8Array = new Uint8Array(0);
  for (let i = 1; blocks.length * NH < length; i++) {
    t = await hmac(prk, concatBytes(t, info, new Uint8Array([i])));
    blocks.push(t);
  }
  return concatBytes(...blocks).slice(0, length);
}

function labeledExtract(suite: Uint8Array, salt: Uint8Array, label: string, ikm: Uint8Array): Promise<Uint8Array> {
  return hmac(salt, concatBytes(HPKE_V1, suite, utf8.encode(label), ikm));
}

function labeledExpand(suite: Uint8Array, prk: Uint8Array, label: string, info: Uint8Array, length: number): Promise<Uint8Array> {
  return expand(prk, concatBytes(i2osp(length, 2), HPKE_V1, suite, utf8.encode(label), info), length);
}

// --- DHKEM(P-256, HKDF-SHA256) ---

/** The uncompressed point (0x04 ‖ x ‖ y) of a P-256 public JWK. */
export function serializePublicJwk(jwk: JsonWebKey): Uint8Array {
  const b64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) throw new Error('Not a P-256 public key');
  const x = b64url(jwk.x);
  const y = b64url(jwk.y);
  if (x.length !== 32 || y.length !== 32) throw new Error('Not a P-256 public key');
  return concatBytes(new Uint8Array([0x04]), x, y);
}

async function dh(priv: CryptoKey, pubBytes: Uint8Array): Promise<Uint8Array> {
  const pub = await crypto.subtle.importKey('raw', pubBytes as BufferSource, ECDH, false, []);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256));
}

async function extractAndExpand(dhBytes: Uint8Array, kemContext: Uint8Array): Promise<Uint8Array> {
  const eaePrk = await labeledExtract(KEM_SUITE, new Uint8Array(0), 'eae_prk', dhBytes);
  return labeledExpand(KEM_SUITE, eaePrk, 'shared_secret', kemContext, NSECRET);
}

export interface EphemeralKeyPair { privateKey: CryptoKey; publicBytes: Uint8Array }

async function generateEphemeral(): Promise<EphemeralKeyPair> {
  // Not extractable: only the public half is exported (always allowed).
  const pair = await crypto.subtle.generateKey(ECDH, false, ['deriveBits']) as CryptoKeyPair;
  return { privateKey: pair.privateKey, publicBytes: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)) };
}

// --- key schedule ---

interface Schedule { key: CryptoKey; baseNonce: Uint8Array }

async function keySchedule(mode: number, sharedSecret: Uint8Array, info: Uint8Array, psk: Uint8Array, pskId: Uint8Array): Promise<Schedule> {
  const gotPsk = psk.length > 0;
  const gotPskId = pskId.length > 0;
  if (gotPsk !== gotPskId) throw new Error('HPKE: inconsistent PSK inputs');
  if (gotPsk && mode === MODE_BASE) throw new Error('HPKE: PSK input provided when not needed');
  if (!gotPsk && mode === MODE_PSK) throw new Error('HPKE: missing required PSK input');
  if (gotPsk && psk.length < 32) throw new Error('HPKE: a PSK must have at least 32 bytes of entropy');
  const pskIdHash = await labeledExtract(HPKE_SUITE, new Uint8Array(0), 'psk_id_hash', pskId);
  const infoHash = await labeledExtract(HPKE_SUITE, new Uint8Array(0), 'info_hash', info);
  const context = concatBytes(new Uint8Array([mode]), pskIdHash, infoHash);
  const secret = await labeledExtract(HPKE_SUITE, sharedSecret, 'secret', psk);
  const keyBytes = await labeledExpand(HPKE_SUITE, secret, 'key', context, NK);
  const baseNonce = await labeledExpand(HPKE_SUITE, secret, 'base_nonce', context, NN);
  try {
    return { key: await crypto.subtle.importKey('raw', keyBytes as BufferSource, 'AES-GCM', false, ['encrypt', 'decrypt']), baseNonce };
  } finally {
    keyBytes.fill(0);
    secret.fill(0);
  }
}

function nonceFor(base: Uint8Array, seq: number): Uint8Array {
  const n = base.slice();
  const s = i2osp(seq, NN);
  for (let i = 0; i < NN; i++) n[i] ^= s[i];
  return n;
}

export interface HpkeOptions {
  mode: typeof MODE_BASE | typeof MODE_PSK;
  info: Uint8Array;
  aad: Uint8Array;
  psk?: Uint8Array;
  pskId?: Uint8Array;
}

/** Single-shot seal to `recipient` (an uncompressed P-256 point). Returns the encapsulated key and the ciphertext. */
export async function hpkeSeal(
  recipient: Uint8Array, plaintext: Uint8Array, opts: HpkeOptions,
  /** Tests only: the RFC vectors' fixed ephemeral key. */
  ephemeral?: EphemeralKeyPair,
): Promise<{ enc: Uint8Array; ct: Uint8Array }> {
  const eph = ephemeral ?? await generateEphemeral();
  const dhBytes = await dh(eph.privateKey, recipient);
  const shared = await extractAndExpand(dhBytes, concatBytes(eph.publicBytes, recipient));
  dhBytes.fill(0);
  const { key, baseNonce } = await keySchedule(opts.mode, shared, opts.info, opts.psk ?? new Uint8Array(0), opts.pskId ?? new Uint8Array(0));
  shared.fill(0);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonceFor(baseNonce, 0) as BufferSource, additionalData: opts.aad as BufferSource }, key, plaintext as BufferSource));
  return { enc: eph.publicBytes, ct };
}

/**
 * Single-shot open with the recipient's private key and its own public point.
 * `seq` is for the RFC vectors' later messages only (a context's nth message).
 */
export async function hpkeOpen(
  recipientPriv: CryptoKey, recipientPub: Uint8Array, enc: Uint8Array, ct: Uint8Array, opts: HpkeOptions, seq = 0,
): Promise<Uint8Array> {
  if (enc.length !== 65 || enc[0] !== 0x04) throw new Error('HPKE: malformed encapsulated key');
  const dhBytes = await dh(recipientPriv, enc);
  const shared = await extractAndExpand(dhBytes, concatBytes(enc, recipientPub));
  dhBytes.fill(0);
  const { key, baseNonce } = await keySchedule(opts.mode, shared, opts.info, opts.psk ?? new Uint8Array(0), opts.pskId ?? new Uint8Array(0));
  shared.fill(0);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonceFor(baseNonce, seq) as BufferSource, additionalData: opts.aad as BufferSource }, key, ct as BufferSource));
}

/** Tests only: seal the nth message of a context (the RFC vectors). */
export async function __hpkeSealSeqForTests(recipient: Uint8Array, plaintext: Uint8Array, opts: HpkeOptions, ephemeral: EphemeralKeyPair, seq: number): Promise<Uint8Array> {
  const dhBytes = await dh(ephemeral.privateKey, recipient);
  const shared = await extractAndExpand(dhBytes, concatBytes(ephemeral.publicBytes, recipient));
  const { key, baseNonce } = await keySchedule(opts.mode, shared, opts.info, opts.psk ?? new Uint8Array(0), opts.pskId ?? new Uint8Array(0));
  return new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonceFor(baseNonce, seq) as BufferSource, additionalData: opts.aad as BufferSource }, key, plaintext as BufferSource));
}
