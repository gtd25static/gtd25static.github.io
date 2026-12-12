// Cobblestone: C2SP chunked encryption (https://c2sp.org/chunked-encryption,
// version "@v1"), on WebCrypto. For large data, where one AEAD call over the
// whole message is what Filippo Valsorda's "Right Answers" says not to do.
//
//   key ‖ base nonce ‖ commitment = HKDF-Expand-SHA-512(prk = input key,
//       info = "c2sp.org/chunked-encryption@v1+" ‖ AEAD name ‖ 0x00 ‖ salt ‖ context)
//   ciphertext = salt(24) ‖ commitment(32) ‖ chunk_0 ‖ … ‖ chunk_last
//   chunk_n = AES-GCM(key, nonce = base nonce XOR n (big-endian), aad = empty, 16 KiB of plaintext)
//
// Every chunk is 16 KiB except the last, which is shorter (possibly empty): a
// stream cut at a chunk boundary is a truncation, never a shorter message. The
// commitment binds the ciphertext to one key and one context (no other key
// opens it). WebCrypto's HKDF always extracts first, so Expand is written out
// here with HMAC-SHA-512 — verified against the Wycheproof vectors.

import { concatBytes, utf8 } from './bytes';

const CHUNK = 16 * 1024;
const TAG = 16;
const SALT = 24;
const COMMITMENT = 32;
const NONCE = 12;
const HEADER = SALT + COMMITMENT;
const MAX_CHUNKS = 2 ** 32; // the spec allows 2^38; it says not to go below 2^32
const INFO_PREFIX = utf8.encode('c2sp.org/chunked-encryption@v1+');
const AEAD_NAMES: Record<number, string> = { 16: 'AEAD_AES_128_GCM', 32: 'AEAD_AES_256_GCM' };

/** RFC 5869 §2.3, with HMAC-SHA-512. */
async function hkdfExpandSha512(prk: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const hmac = await crypto.subtle.importKey('raw', prk as BufferSource, { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
  const blocks: Uint8Array[] = [];
  let t: Uint8Array = new Uint8Array(0);
  for (let i = 1; blocks.length * 64 < length; i++) {
    t = new Uint8Array(await crypto.subtle.sign('HMAC', hmac, concatBytes(t, info, new Uint8Array([i])) as BufferSource));
    blocks.push(t);
  }
  return concatBytes(...blocks).slice(0, length);
}

interface Derived { key: CryptoKey; baseNonce: Uint8Array; commitment: Uint8Array }

async function derive(inputKey: Uint8Array, salt: Uint8Array, context: Uint8Array): Promise<Derived> {
  const name = AEAD_NAMES[inputKey.length];
  if (!name) throw new Error('Chunked encryption: the key must be 16 or 32 bytes');
  const info = concatBytes(INFO_PREFIX, utf8.encode(name), new Uint8Array([0]), salt, context);
  const okm = await hkdfExpandSha512(inputKey, info, inputKey.length + NONCE + COMMITMENT);
  try {
    const key = await crypto.subtle.importKey('raw', okm.subarray(0, inputKey.length) as BufferSource, 'AES-GCM', false, ['encrypt', 'decrypt']);
    return {
      key,
      baseNonce: okm.slice(inputKey.length, inputKey.length + NONCE),
      commitment: okm.slice(inputKey.length + NONCE),
    };
  } finally {
    okm.fill(0);
  }
}

function chunkNonce(base: Uint8Array, n: number): Uint8Array {
  if (n >= MAX_CHUNKS) throw new Error('Chunked encryption: too many chunks');
  const nonce = base.slice();
  // n big-endian into the last 5 bytes (n < 2^32 here, so the top byte stays 0).
  let v = n;
  for (let i = NONCE - 1; i >= NONCE - 5 && v > 0; i--) {
    nonce[i] ^= v & 0xff;
    v = Math.floor(v / 256);
  }
  return nonce;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Encrypt `plaintext` under `inputKey` (16 or 32 uniformly random bytes) for `context`. */
export async function cobblestoneEncrypt(inputKey: Uint8Array, plaintext: Uint8Array, context: Uint8Array): Promise<Uint8Array> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT));
  const { key, baseNonce, commitment } = await derive(inputKey, salt, context);
  const fullChunks = Math.floor(plaintext.length / CHUNK);
  const parts: Uint8Array[] = [salt, commitment];
  for (let n = 0; n <= fullChunks; n++) {
    const chunk = plaintext.subarray(n * CHUNK, Math.min((n + 1) * CHUNK, plaintext.length));
    parts.push(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: chunkNonce(baseNonce, n) as BufferSource }, key, chunk as BufferSource)));
  }
  return concatBytes(...parts);
}

/** Decrypt a whole ciphertext; throws on any tampering, truncation, wrong key or wrong context. */
export async function cobblestoneDecrypt(inputKey: Uint8Array, ciphertext: Uint8Array, context: Uint8Array): Promise<Uint8Array> {
  if (ciphertext.length < HEADER) throw new Error('Chunked encryption: truncated header');
  const { key, baseNonce, commitment } = await derive(inputKey, ciphertext.subarray(0, SALT), context);
  if (!sameBytes(commitment, ciphertext.subarray(SALT, HEADER))) throw new Error('Chunked encryption: wrong key or context');
  const body = ciphertext.subarray(HEADER);
  const fullChunks = Math.floor(body.length / (CHUNK + TAG));
  const last = body.length - fullChunks * (CHUNK + TAG);
  // The stream ends with a short chunk (at least a tag): ending on a boundary is a cut.
  if (last < TAG) throw new Error('Chunked encryption: truncated');
  const out = new Uint8Array(fullChunks * CHUNK + (last - TAG));
  for (let n = 0; n <= fullChunks; n++) {
    const start = n * (CHUNK + TAG);
    const end = n < fullChunks ? start + CHUNK + TAG : body.length;
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: chunkNonce(baseNonce, n) as BufferSource }, key, body.subarray(start, end) as BufferSource);
    out.set(new Uint8Array(pt), n * CHUNK);
  }
  return out;
}
