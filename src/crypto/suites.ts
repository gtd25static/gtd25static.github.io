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

// What this build does not read any more (2026-12, once every device of the
// user had moved, the encryption audit clean on each): ciphertext without an
// envelope header. Two readers outlive that, because what they read is outside
// any audit: DEK wraps (db/vault-crypto.ts — slot 2 is rewritten only when its
// passphrase is used, and the audit never looks at it), and importing an export
// ZIP the user keeps (db/export-import.ts).
