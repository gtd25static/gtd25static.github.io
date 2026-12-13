// Vault key-derivation: turns the unlock passphrase into the KEK that wraps the
// DEK. Defaults to Argon2id (memory-hard, via hash-wasm) so brute-forcing the
// passphrase is expensive even on GPUs/ASICs. The chosen algorithm + parameters
// are recorded in the vault row (Vault.kdf). Vaults from before Argon2id (no
// `kdf`, PBKDF2) are not opened any more: every one moved on its first passphrase
// unlock after 2026-07, and the passphrase wrap the encryption audit found
// rewritten on each of the user's devices (2026-12) only comes from that path.
//
// NOTE: this is the *vault* KEK only (device-local). The *sync* key's derivation
// is named by its salt (src/crypto/keys.ts).

import { argon2idBytes } from '../crypto/argon2';

export type KdfParams = { algo: 'argon2id'; memKiB: number; iterations: number; parallelism: number };

// ~0.5s on a typical laptop; 64 MiB forces real memory per guess, gutting GPU/ASIC
// parallelism. Tunable; the actual values used are persisted per-vault.
export const DEFAULT_ARGON2: KdfParams = {
  algo: 'argon2id',
  memKiB: 64 * 1024, // 64 MiB
  iterations: 3,
  parallelism: 1,
};

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** Derive the vault KEK from the passphrase using the vault's recorded KDF. */
export async function deriveVaultKek(
  passphrase: string,
  saltBase64: string,
  kdf: KdfParams | undefined,
): Promise<CryptoKey> {
  if (kdf?.algo !== 'argon2id') throw new Error('This vault uses a key derivation this app no longer supports');
  // In a worker when the platform allows it: the page keeps painting meanwhile.
  const raw = await argon2idBytes({
    password: passphrase,
    salt: base64ToBytes(saltBase64),
    parallelism: kdf.parallelism,
    iterations: kdf.iterations,
    memKiB: kdf.memKiB,
    hashLength: 32,
  });
  try {
    return await crypto.subtle.importKey('raw', raw as BufferSource, 'AES-GCM', false, ['encrypt', 'decrypt']);
  } finally {
    raw.fill(0); // the KEK lives on only inside the (non-extractable) CryptoKey
  }
}
