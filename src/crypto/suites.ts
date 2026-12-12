// Crypto agility: every ciphertext this app writes from SYNC_VERSION 13 on names
// the suite that made it (one byte in its envelope, see envelope.ts), so a later
// algorithm change is a new id here plus a re-encryption, not a format hunt.
//
// What a build accepts is decided HERE, never by data: a remote that names an
// older or unknown suite does not lower it (a PAT holder can write the repo).

/** AES-256-GCM, 96-bit random nonce, AAD = envelope header ‖ purpose ‖ binding. */
export const SUITE_AES256GCM = 0x02;

/** Chunked STREAM over AES-256-GCM (large shared files): see stream.ts. */
export const SUITE_STREAM_AES256GCM = 0x03;

export const KNOWN_SUITES: ReadonlySet<number> = new Set([SUITE_AES256GCM, SUITE_STREAM_AES256GCM]);

/**
 * Whether ciphertext written before envelopes existed (no header: base64 of
 * iv‖ct, or raw iv‖ct bytes) is still read. True until every device of the
 * user has re-encrypted everything (the crypto audit shows none left); then a
 * release turns it off and deletes the legacy readers — EXCEPT two that must
 * outlive it, because what they read is outside any audit:
 *  - DEK wraps (db/vault-crypto.ts): slot 2 is rewritten only when its
 *    passphrase is used, and the audit never looks at it (deniability); an
 *    unused security key's wrap likewise. Dropping the reader would turn a
 *    secondary passphrase into a "wrong passphrase" that counts toward the wipe.
 *  - importing an export ZIP the user keeps (db/export-import.ts).
 */
export const ACCEPT_LEGACY = true;

/**
 * Whether this build writes envelopes. Off, it writes the legacy formats only
 * (readers first). On: every key writes v2 except a sync key from a legacy
 * (PBKDF2) salt, whose repository older builds may still share — until the
 * repository moves to a v2 salt (sync/crypto-migration.ts).
 */
export const WRITE_V2 = true;

let writeV2 = WRITE_V2;

/** Whether envelopes are written (WRITE_V2, unless a test switched it). */
export function writesV2(): boolean {
  return writeV2;
}

/** Tests only: run the v2 writers before the build turns them on. */
export function __setWriteV2ForTests(on: boolean): void {
  writeV2 = on;
}
