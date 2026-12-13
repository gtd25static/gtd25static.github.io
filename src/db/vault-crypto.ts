// Pure key primitives for the Paranoid Mode vault (no stateful side effects).
//
// Key hierarchy: a random data-encryption key (DEK) is wrapped by a
// key-encryption key (KEK) derived from a passphrase (Argon2id), from a WebAuthn
// PRF output, or handed over as a remote-unlock key. The same DEK can be wrapped
// multiple times so any method unlocks it.
//
// A wrap is a v2 envelope (crypto/envelope.ts) bound to the slot it lives in, so
// a wrap moved to another slot of the vault row fails to open there instead of
// changing what the passphrase that opens it means.
//
// Wraps in the two formats from before envelopes are STILL READ, on purpose and
// for good: a wrap is rewritten only when its KEK is at hand (vault.ts), and
// slot 2 — the secondary passphrase — is never looked at otherwise, nor reported
// by the encryption audit (that would describe it). Dropping these readers
// would turn a secondary passphrase set long ago into a "wrong passphrase" that
// counts toward the wipe. They are:
//  - bound: base64(iv ‖ AES-GCM(raw DEK, aad = "gtd25-vault:<slot>") ‖ tag);
//  - unbound (before slot binding): base64(iv ‖ AES-GCM(base64 text of the DEK) ‖ tag).

import { ctx, isEnvelopeText, sealBytes, openBytes, envelopeBytesToText, textToEnvelopeBytes } from '../crypto/envelope';

/** Where a wrap lives; each slot has its own binding. */
export type WrapSlot = 'slot1' | 'slot2' | 'ruk' | 'ruk-next' | `prf:${string}`;

// A pre-binding wrap: iv || AES-GCM(the 44-char base64 text of the 32-byte DEK) || tag.
// A bound wrap encrypts the 32 raw bytes instead, so the two never share a length.
const LEGACY_WRAP_BYTES = 12 + 44 + 16;

const te = new TextEncoder();
function slotAad(slot: WrapSlot): Uint8Array {
  return te.encode(`gtd25-vault:${slot}`);
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// --- the pre-envelope wrap formats (see the header) ---

async function legacyOpen(kek: CryptoKey, bytes: Uint8Array, aad?: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bytes.slice(0, 12), ...(aad ? { additionalData: aad as BufferSource } : {}) },
    kek,
    bytes.slice(12) as BufferSource,
  ));
}

async function legacySeal(kek: CryptoKey, plaintext: Uint8Array, aad?: Uint8Array): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, ...(aad ? { additionalData: aad as BufferSource } : {}) },
    kek,
    plaintext as BufferSource,
  ));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return bytesToBase64(out);
}

/** Fresh random AES-256-GCM data-encryption key. Extractable so it can be wrapped. */
export function generateDek(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

export async function exportDekRaw(dek: CryptoKey): Promise<string> {
  const raw = await crypto.subtle.exportKey('raw', dek);
  return bytesToBase64(new Uint8Array(raw));
}

export function importDekRaw(rawBase64: string): Promise<CryptoKey> {
  return importDekBytes(base64ToBytes(rawBase64));
}

function importDekBytes(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw as BufferSource, 'AES-GCM', true, ['encrypt', 'decrypt']);
}

/** True for a wrap written before slot binding existed (opens from any slot). */
export function isLegacyWrap(wrapped: string): boolean {
  return !isEnvelopeText(wrapped) && base64ToBytes(wrapped).length === LEGACY_WRAP_BYTES;
}

/** True for any wrap not yet in the v2 envelope (rewritten whenever its KEK is at hand). */
export function isPreEnvelopeWrap(wrapped: string): boolean {
  return !isEnvelopeText(wrapped);
}

/** Wrap the DEK with a KEK, bound to `slot` -> a v2 text envelope, safe to persist. */
export async function wrapDek(kek: CryptoKey, dek: CryptoKey, slot: WrapSlot): Promise<string> {
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', dek));
  try {
    return envelopeBytesToText(await sealBytes(kek, raw, ctx('wrap', slot)));
  } finally {
    raw.fill(0);
  }
}

/**
 * Unwrap a wrapped DEK with the KEK. Rejects if the KEK is wrong (AES-GCM auth),
 * or if a bound wrap sits in a slot it was not written for. A pre-binding wrap
 * opens from any slot.
 */
export async function unwrapDek(kek: CryptoKey, wrapped: string, slot: WrapSlot): Promise<CryptoKey> {
  const raw = isEnvelopeText(wrapped)
    ? await openBytes(kek, textToEnvelopeBytes(wrapped), ctx('wrap', slot))
    : isLegacyWrap(wrapped)
      ? base64ToBytes(new TextDecoder().decode(await legacyOpen(kek, base64ToBytes(wrapped))))
      : await legacyOpen(kek, base64ToBytes(wrapped), slotAad(slot));
  try {
    return await importDekBytes(raw);
  } finally {
    raw.fill(0);
  }
}

/**
 * A correctly-sized, unremovable garbage slot-2 blob (a throwaway DEK wrapped by
 * a throwaway KEK, bound to slot 2): no user passphrase can unwrap it, and it is
 * byte-shaped like a real secondary-passphrase wrap, so slot 2's contents never
 * reveal whether one is set up. With `like` (the slot 2 it replaces) it takes
 * that one's format too: slot 2 never changes format on its own, so it must not
 * change it here either (see vault-reinit).
 */
export async function generateGarbageSlot(like?: string): Promise<string> {
  const [kek, dek] = await Promise.all([
    crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']),
    generateDek(),
  ]);
  if (like !== undefined && isPreEnvelopeWrap(like)) {
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', dek));
    try {
      return isLegacyWrap(like)
        ? await legacySeal(kek, te.encode(bytesToBase64(raw))) // from before slot binding
        : await legacySeal(kek, raw, slotAad('slot2'));
    } finally {
      raw.fill(0);
    }
  }
  return wrapDek(kek, dek, 'slot2');
}

/** Import 32 raw bytes (e.g. a WebAuthn PRF output) as an AES-GCM KEK. */
export function importKekFromBytes(raw: ArrayBuffer | Uint8Array): Promise<CryptoKey> {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  return crypto.subtle.importKey('raw', bytes as BufferSource, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
