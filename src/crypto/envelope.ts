// The v2 ciphertext envelope.
//
//   bytes:  "GTD" ‖ suite(1) ‖ nonce(12) ‖ AES-256-GCM ciphertext ‖ tag(16)
//   text:   "g." ‖ base64(bytes)          ('.' is not in the base64 alphabet, so
//                                           a legacy base64 blob never starts so)
//
// The additional data is the 4-byte header ‖ purpose ‖ 0x00 ‖ binding: the
// header so the suite byte cannot be swapped, the purpose so a ciphertext made
// for one use (a wrap, a verifier, a shared file) never opens as another under
// the same key, and the binding (a record id, a slot, a blob id) so it never
// opens on another record. Every v2 ciphertext carries all three: there is no
// "no AAD" variant to fall back to.
//
// Legacy (header-less) ciphertext is not handled here: each caller keeps its own
// legacy reader, reached only while ACCEPT_LEGACY is on (see suites.ts).

import { SUITE_AES256GCM, KNOWN_SUITES } from './suites';
import { bytesToBase64, base64ToBytes, concatBytes, utf8 } from './bytes';

/** What a ciphertext is for. A closed list: a new use gets a new name. */
export type Purpose =
  | 'entity'          // a record's sensitive fields (wire and at rest); bind = type:id
  | 'verifier'        // a key check value; bind = 'sync' | 'vault' | 'export'
  | 'shared-blob'     // a Shared Folder file on the wire; bind = blobId
  | 'blob-cache'      // the same file in this device's cache; bind = blobId
  | 'local-backup'    // a local backup copy; bind = backup id
  | 'export'          // an export ZIP's data.enc
  | 'wrap'            // the DEK wrapped by a KEK; bind = slot
  | 'vault-secrets'   // the PAT and sync password in the vault row
  | 'ruk-by-dek'      // a remote-unlock key wrapped by the DEK; bind = 'current' | 'next'
  | 'approvers'       // the sealed approver list
  | 'registry-seal'   // a registry entry's name + Paranoid flag; bind = deviceId
  | 'unlock-response'; // remote unlock answer; bind = nonce|requestDigest

export interface CryptoContext {
  purpose: Purpose;
  /** What the ciphertext belongs to; '' when it is one of a kind. */
  bind: string;
}

const MAGIC = [0x47, 0x54, 0x44]; // "GTD"
const HEADER_BYTES = 4;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const TEXT_PREFIX = 'g.';

export function ctx(purpose: Purpose, bind = ''): CryptoContext {
  return { purpose, bind };
}

/** The 4-byte header of an envelope of `suite`. Exported for the chunked suite (sync/shared-blobs.ts). */
export function envelopeHeader(suite: number): Uint8Array {
  return header(suite);
}

function header(suite: number): Uint8Array {
  return new Uint8Array([...MAGIC, suite]);
}

/** The additional data a v2 ciphertext is authenticated with. Exported for stream.ts. */
export function envelopeAad(head: Uint8Array, c: CryptoContext): Uint8Array {
  return concatBytes(head, utf8.encode(c.purpose), new Uint8Array([0]), utf8.encode(c.bind));
}

/** True when the bytes start with the envelope magic (they may still fail to open). */
export function isEnvelopeBytes(bytes: Uint8Array): boolean {
  return bytes.length >= HEADER_BYTES && bytes[0] === MAGIC[0] && bytes[1] === MAGIC[1] && bytes[2] === MAGIC[2];
}

export function isEnvelopeText(text: string): boolean {
  return text.startsWith(TEXT_PREFIX);
}

/** The suite byte of an envelope, or null for anything else. */
export function envelopeSuite(bytes: Uint8Array): number | null {
  return isEnvelopeBytes(bytes) ? bytes[3] : null;
}

export function textToEnvelopeBytes(text: string): Uint8Array {
  if (!isEnvelopeText(text)) throw new Error('Not an envelope');
  return base64ToBytes(text.slice(TEXT_PREFIX.length));
}

export function envelopeBytesToText(bytes: Uint8Array): string {
  return TEXT_PREFIX + bytesToBase64(bytes);
}

export async function sealBytes(key: CryptoKey, plaintext: Uint8Array, c: CryptoContext): Promise<Uint8Array> {
  const head = header(SUITE_AES256GCM);
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: envelopeAad(head, c) as BufferSource },
    key,
    plaintext as BufferSource,
  ));
  return concatBytes(head, nonce, ct);
}

/** Open a v2 envelope. Throws on anything but an authentic one made for `c`. */
export async function openBytes(key: CryptoKey, envelope: Uint8Array, c: CryptoContext): Promise<Uint8Array> {
  const suite = envelopeSuite(envelope);
  if (suite === null) throw new Error('Not an envelope');
  if (!KNOWN_SUITES.has(suite)) throw new Error(`Unknown cipher suite ${suite}`);
  if (suite !== SUITE_AES256GCM) throw new Error(`Cipher suite ${suite} is not a single-shot suite`);
  if (envelope.length < HEADER_BYTES + NONCE_BYTES + TAG_BYTES) throw new Error('Envelope too short');
  const head = envelope.subarray(0, HEADER_BYTES);
  const nonce = envelope.subarray(HEADER_BYTES, HEADER_BYTES + NONCE_BYTES);
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: envelopeAad(head, c) as BufferSource },
    key,
    envelope.subarray(HEADER_BYTES + NONCE_BYTES) as BufferSource,
  );
  return new Uint8Array(pt);
}

export async function sealText(key: CryptoKey, plaintext: string, c: CryptoContext): Promise<string> {
  return envelopeBytesToText(await sealBytes(key, utf8.encode(plaintext), c));
}

export async function openText(key: CryptoKey, text: string, c: CryptoContext): Promise<string> {
  return new TextDecoder().decode(await openBytes(key, textToEnvelopeBytes(text), c));
}
