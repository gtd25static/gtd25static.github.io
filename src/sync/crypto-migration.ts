// The move to the v2 formats, done by the app on its own (the user chose that
// over a button):
//
//  - the repository: a device of this build WITHOUT Paranoid Mode (a Paranoid
//    one cannot be locked while the move holds its vault open, so there it runs
//    only when the user asks, from Settings → Diagnostics), in the foreground
//    and online, with the sync password stored, re-encrypts the whole
//    repository under a v2 (Argon2id keyring) salt — a sync-password "change"
//    to the same password (sync/key-rotation.ts), every step of which is
//    resumable. The other devices follow with the password they already store:
//    the new salt names its own derivation, and their password opens its verifier.
//  - this device's at-rest store (Paranoid Mode): re-sealed under the same DEK
//    inside the unlock, before the app is shown (db/vault.ts, db/vault-reseal.ts).
//
// Both show a progress dialog that asks to keep the window open (the user asked
// for it). Everything cheap is checked BEFORE the dialog shows, so a move that
// cannot run now (another device mid-way, a password change of the user's
// own pending) neither flashes it nor retries in a loop.

import { db } from '../db';
import { isParanoidFlagSet } from '../db/paranoid-flag';
import { getVaultSecrets, isUnlocked } from '../db/vault';
import { isKeyringSalt } from '../crypto/keys';
import { writesV2 } from '../crypto/suites';
import { getCachedSalt, getCachedEncryptionKey, deriveKey, checkVerifier, createVerifier } from './crypto';
import { rotateSyncKey } from './key-rotation';
import { isRotationInFlight } from './rotation-state';
import { getFile } from './github-api';
import { ROTATION_MARKER_FILE } from './sync-engine';
import { getSyncPat, forgetPreviousSyncPassword } from './sync-credentials';
import { recordError } from '../lib/diagnostics';
import { publishCryptoMigration } from '../crypto/migration-progress';

const publish = publishCryptoMigration;

// After a failure, wait before trying again — longer each time (a flaky
// connection, a precondition that does not clear on its own), and across
// restarts: every launch would otherwise start a full re-encryption.
const BACKOFF_KEY = 'gtd25-crypto-move';
const FIRST_RETRY_MS = 15 * 60_000;
const MAX_RETRY_MS = 24 * 60 * 60_000;
// A mark another device left this recently is a move (or a password change)
// under way there: joined, both would upload every file. Older is abandoned.
const FRESH_MARK_MS = 60 * 60_000;

let repoRunning = false;
// Unit tests sync against fakes all the time; only the ones about this move turn it on.
let enabled = import.meta.env?.MODE !== 'test';

interface Backoff { failures: number; nextAt: number }

function readBackoff(): Backoff {
  try {
    const v = JSON.parse(localStorage.getItem(BACKOFF_KEY) ?? 'null') as Backoff | null;
    return v && typeof v.failures === 'number' && typeof v.nextAt === 'number' ? v : { failures: 0, nextAt: 0 };
  } catch {
    return { failures: 0, nextAt: 0 };
  }
}

function writeBackoff(b: Backoff | null): void {
  try {
    if (b) localStorage.setItem(BACKOFF_KEY, JSON.stringify(b));
    else localStorage.removeItem(BACKOFF_KEY);
  } catch { /* no storage: in-memory retries only */ }
}

async function storedSyncPassword(): Promise<string | null> {
  if (isParanoidFlagSet()) return getVaultSecrets()?.syncPassword ?? null;
  return (await db.localSettings.get('local'))?.encryptionPassword ?? null;
}

function foregroundAndOnline(): boolean {
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  return true;
}

/** Whether `password` derives `key` under `salt` (the stored password is the one in use). */
async function passwordOpens(password: string, salt: string, key: CryptoKey): Promise<boolean> {
  return checkVerifier(await deriveKey(password, salt), await createVerifier(key));
}

type Plan = 'start' | 'resume' | 'nothing';

/** What to do, from what is cheap to know. Settles a local pin another device finished. */
async function plan(password: string, now: number): Promise<Plan> {
  const salt = getCachedSalt();
  const key = getCachedEncryptionKey();
  if (!salt || !key) return 'nothing';
  const local = await db.localSettings.get('local');
  const pat = await getSyncPat();
  if (!pat || !local?.githubRepo) return 'nothing';
  const pin = (await db.syncMeta.get('sync-meta'))?.keyRotation;

  if (pin) {
    // Only a move of this kind (to a v2 salt, with this same password) is ours
    // to resume; a password change the user started is theirs to finish.
    if (!isKeyringSalt(pin.newSalt)) return 'nothing';
    if (!(await checkVerifier(await deriveKey(password, pin.newSalt), pin.newVerifier))) return 'nothing';
    if (salt === pin.newSalt && !(await getFile(pat, local.githubRepo, ROTATION_MARKER_FILE))) {
      // Committed and finished — by another device: nothing left but this pin.
      await db.syncMeta.update('sync-meta', { keyRotation: undefined });
      await forgetPreviousSyncPassword();
      return 'nothing';
    }
    return 'resume';
  }

  if (isKeyringSalt(salt)) return 'nothing'; // moved already
  if (!(await passwordOpens(password, salt, key))) return 'nothing'; // a stale stored password
  const mark = await getFile(pat, local.githubRepo, ROTATION_MARKER_FILE);
  if (mark) {
    try {
      const startedAt = Number((JSON.parse(mark.data) as { startedAt?: unknown }).startedAt) || 0;
      if (now - startedAt < FRESH_MARK_MS) return 'nothing'; // under way elsewhere
    } catch {
      return 'nothing'; // not ours to judge
    }
  }
  return 'start';
}

/**
 * Re-encrypt the repository under a v2 salt if it is still on a legacy one, or
 * finish this device's own interrupted move. Called after a successful sync,
 * and (`manual`) from Settings. Returns true when a move ran to the end.
 */
export async function maybeMigrateRepository(now: number = Date.now(), opts: { manual?: boolean } = {}): Promise<boolean> {
  if (!enabled || !writesV2() || repoRunning || isRotationInFlight()) return false;
  if (isParanoidFlagSet() && (!opts.manual || !isUnlocked())) return false;
  if (!foregroundAndOnline()) return false;
  const backoff = readBackoff();
  if (!opts.manual && now < backoff.nextAt) return false;
  const password = await storedSyncPassword();
  if (!password) return false; // the key is held in memory only: another device moves it
  repoRunning = true;
  try {
    if ((await plan(password, now)) === 'nothing') return false;
    publish({ kind: 'repository', rotation: { phase: 'syncing' } });
    await rotateSyncKey(password, (rotation) => publish({ kind: 'repository', rotation }), { quiet: true, moveOnly: true });
    writeBackoff(null);
    return true;
  } catch (err) {
    recordError('cryptoMigration.repository', err);
    const failures = backoff.failures + 1;
    writeBackoff({ failures, nextAt: now + Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** (failures - 1)) });
    return false;
  } finally {
    repoRunning = false;
    publish(null);
  }
}

/**
 * After a sync: the repository move, then — on a Paranoid device with remote
 * unlock — its move to HPKE (sync/remote-unlock.ts maybeUpgradeRemoteUnlock).
 */
export async function afterSync(): Promise<void> {
  if (!enabled || !writesV2()) return;
  await maybeMigrateRepository();
  const { maybeUpgradeRemoteUnlock } = await import('./remote-unlock');
  await maybeUpgradeRemoteUnlock();
  await maybePruneRegistry();
  await maybeSquashAfterMove();
}

// Once per repository key on each device, after its registry prune: the
// default branch's history squashed now, not at the monthly squash — what the
// move and the prune replaced (older-format ciphertext, unusable registry
// records) should not stay reachable from the branch for weeks. A squash that
// loses a race with another device's push is tried again at the next sync.
const SQUASHED_FOR_KEY = 'gtd25-history-squashed';

async function maybeSquashAfterMove(): Promise<void> {
  const salt = getCachedSalt();
  if (!salt || !isKeyringSalt(salt) || isRotationInFlight() || readPrunedFor() !== salt) return;
  try { if (localStorage.getItem(SQUASHED_FOR_KEY) === salt) return; } catch { return; }
  if (isParanoidFlagSet() && !isUnlocked()) return;
  const local = await db.localSettings.get('local');
  const pat = await getSyncPat();
  if (!pat || !local?.githubRepo) return;
  try {
    if (await getFile(pat, local.githubRepo, ROTATION_MARKER_FILE)) return; // a key change under way: later
    const { squashDefaultBranchOutcome } = await import('./history-compaction');
    const outcome = await squashDefaultBranchOutcome(pat, local.githubRepo);
    if (outcome === 'raced') return; // next sync
    if (outcome === 'squashed') await db.syncMeta.update('sync-meta', { lastMainSquashAt: Date.now(), mainSquashFailedAt: undefined });
    try { localStorage.setItem(SQUASHED_FOR_KEY, salt); } catch { /* next sync tries again */ }
  } catch (err) {
    recordError('cryptoMigration.historySquash', err);
  }
}

// Once per repository key on each device: the registry's unusable entries go
// (sync/remote-unlock pruneUnreadableRegistryEntries), and the history that held
// them is squashed at the next sync. Only when nothing about the key is in doubt:
// no key change pinned here or marked on the remote (its re-MAC of the registry
// may not have run yet), and the stored password derives exactly the key in use
// (a key typed at a prompt with "remember" unticked leaves an older one stored).
// Refused or failed: tried again at a later sync, backing off.
const REGISTRY_PRUNED_KEY = 'gtd25-registry-pruned';
const PRUNE_BACKOFF_KEY = 'gtd25-registry-prune-backoff';

async function maybePruneRegistry(now: number = Date.now()): Promise<void> {
  const salt = getCachedSalt();
  const key = getCachedEncryptionKey();
  if (!salt || !key || !isKeyringSalt(salt) || isRotationInFlight() || readPrunedFor() === salt) return;
  if (isParanoidFlagSet() && !isUnlocked()) return;
  let backoff: Backoff = { failures: 0, nextAt: 0 };
  try { backoff = JSON.parse(localStorage.getItem(PRUNE_BACKOFF_KEY) ?? 'null') ?? backoff; } catch { /* none */ }
  if (now < backoff.nextAt) return;
  const local = await db.localSettings.get('local');
  const pat = await getSyncPat();
  const password = await storedSyncPassword();
  if (!pat || !local?.githubRepo || !password) return;
  if ((await db.syncMeta.get('sync-meta'))?.keyRotation) return;
  const fail = () => {
    const failures = backoff.failures + 1;
    try { localStorage.setItem(PRUNE_BACKOFF_KEY, JSON.stringify({ failures, nextAt: now + Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** (failures - 1)) })); } catch { /* no storage */ }
  };
  try {
    if (await getFile(pat, local.githubRepo, ROTATION_MARKER_FILE)) return; // a key change under way: later
    if (!(await passwordOpens(password, salt, key))) { fail(); return; }
    const { pruneUnreadableRegistryEntries } = await import('./remote-unlock');
    const { deriveRegistryMacKey } = await import('./remote-unlock-crypto');
    const dropped = await pruneUnreadableRegistryEntries(pat, local.githubRepo, await deriveRegistryMacKey(password, salt), local.deviceId);
    if (dropped < 0) { fail(); return; }
    if (dropped > 0) {
      const { requestDefaultBranchSquash } = await import('./history-compaction');
      await requestDefaultBranchSquash();
    }
    try {
      localStorage.setItem(REGISTRY_PRUNED_KEY, salt);
      localStorage.removeItem(PRUNE_BACKOFF_KEY);
    } catch { /* next sync tries again */ }
  } catch (err) {
    recordError('cryptoMigration.registryPrune', err);
    fail();
  }
}

function readPrunedFor(): string | null {
  try { return localStorage.getItem(REGISTRY_PRUNED_KEY); } catch { return null; }
}

/** Tests only. */
export function __enableCryptoMigrationForTests(on: boolean): void {
  enabled = on;
}

/** Tests only. */
export function __resetCryptoMigrationForTests(): void {
  repoRunning = false;
  writeBackoff(null);
  publish(null);
}
