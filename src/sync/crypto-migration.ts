// The move to the v2 formats, done by the app on its own (the user chose that
// over a button):
//
//  - the repository: once a device of this build is unlocked, in the
//    foreground and online, with the sync password at hand, it re-encrypts the
//    whole repository under a v2 (Argon2id keyring) salt — a sync-password
//    "change" to the same password (sync/key-rotation.ts), which every step of
//    is resumable from any device. The other devices follow with the password
//    they already store: the new salt names its own derivation, and their
//    password opens its verifier.
//  - this device's at-rest store (Paranoid Mode): re-sealed under the same DEK
//    at unlock (db/vault-reseal.ts).
//
// Both show a progress dialog that asks to keep the window open (the user asked
// for it); an interruption is resumed at the next opportunity either way.

import { db } from '../db';
import { isParanoidFlagSet } from '../db/paranoid-flag';
import { getDEK, getVaultSecrets, isUnlocked } from '../db/vault';
import { resealAtRest, countLegacyAtRest } from '../db/vault-reseal';
import { isKeyringSalt } from '../crypto/keys';
import { writesV2 } from '../crypto/suites';
import { getCachedSalt } from './crypto';
import { rotateSyncKey, type RotationProgress } from './key-rotation';
import { recordError } from '../lib/diagnostics';

export type CryptoMigrationProgress =
  | { kind: 'repository'; rotation: RotationProgress }
  | { kind: 'device'; done: number; total: number };

let progress: CryptoMigrationProgress | null = null;
const listeners = new Set<() => void>();

function publish(next: CryptoMigrationProgress | null): void {
  progress = next;
  for (const l of listeners) l();
}

export function subscribeCryptoMigration(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function getCryptoMigrationProgress(): CryptoMigrationProgress | null {
  return progress;
}

// After a failure, wait before trying again (a flaky connection, another device
// mid-way): every sync would otherwise start a full re-encryption.
const RETRY_AFTER_MS = 15 * 60_000;
let lastRepoAttemptAt = 0;
let repoRunning = false;
let deviceRunning = false;

async function storedSyncPassword(): Promise<string | null> {
  if (isParanoidFlagSet()) return getVaultSecrets()?.syncPassword ?? null;
  return (await db.localSettings.get('local'))?.encryptionPassword ?? null;
}

function foregroundAndOnline(): boolean {
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  return true;
}

/**
 * Re-encrypt the repository under a v2 salt if it is still on a legacy one.
 * Called after a successful sync. Returns true when it ran to the end.
 */
export async function maybeMigrateRepository(now: number = Date.now()): Promise<boolean> {
  if (!writesV2() || repoRunning) return false;
  const salt = getCachedSalt();
  if (!salt || isKeyringSalt(salt)) return false;
  if (isParanoidFlagSet() && !isUnlocked()) return false;
  if (!foregroundAndOnline() || now - lastRepoAttemptAt < RETRY_AFTER_MS) return false;
  const password = await storedSyncPassword();
  if (!password) return false; // the key is held in memory only: another device migrates
  repoRunning = true;
  lastRepoAttemptAt = now;
  try {
    publish({ kind: 'repository', rotation: { phase: 'syncing' } });
    await rotateSyncKey(password, (rotation) => publish({ kind: 'repository', rotation }));
    return true;
  } catch (err) {
    // E.g. a password change of the user's own is pending (it is theirs to
    // finish), the connection dropped, another device is doing this right now.
    recordError('cryptoMigration.repository', err);
    return false;
  } finally {
    repoRunning = false;
    publish(null);
  }
}

/** Re-seal this device's at-rest store if anything in it is still legacy. Called after unlock. */
export async function maybeResealDevice(): Promise<boolean> {
  if (!writesV2() || deviceRunning || !isParanoidFlagSet()) return false;
  const dek = getDEK();
  if (!dek) return false;
  deviceRunning = true;
  try {
    if ((await countLegacyAtRest()) === 0) return false;
    publish({ kind: 'device', done: 0, total: 1 });
    await resealAtRest(dek, ({ done, total }) => publish({ kind: 'device', done, total }));
    return true;
  } catch (err) {
    recordError('cryptoMigration.device', err);
    return false;
  } finally {
    deviceRunning = false;
    publish(null);
  }
}

/** Tests only. */
export function __resetCryptoMigrationForTests(): void {
  lastRepoAttemptAt = 0;
  repoRunning = false;
  deviceRunning = false;
  publish(null);
}
