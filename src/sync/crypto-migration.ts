// Housekeeping after each successful sync, once per repository key (a sync
// salt) on each device, for what a key change leaves behind:
//  - on a Paranoid device with remote unlock: the remote-unlock key handed out
//    again, sealed for the new keyring (sync/remote-unlock maybeRehandoutRemoteUnlock);
//  - the registry records nothing can authenticate any more, pruned;
//  - the default branch's history squashed, so what was replaced is no longer
//    reachable from it.
// (Until 2026-12 this module also moved repositories off the formats from
// before envelopes; every repository and device has moved, and that is gone.)

import { db } from '../db';
import { isParanoidFlagSet } from '../db/paranoid-flag';
import { getVaultSecrets, isUnlocked } from '../db/vault';
import { isKeyringSalt } from '../crypto/keys';
import { getCachedSalt, getCachedEncryptionKey, deriveKey, checkVerifier, createVerifier } from './crypto';
import { isRotationInFlight } from './rotation-state';
import { getFile } from './github-api';
import { ROTATION_MARKER_FILE, SYNC_LOCK_NAME } from './sync-engine';
import { getSyncPat } from './sync-credentials';
import { recordError } from '../lib/diagnostics';

const FIRST_RETRY_MS = 15 * 60_000;
const MAX_RETRY_MS = 24 * 60 * 60_000;

// Unit tests sync against fakes all the time; only the ones about this turn it on.
let enabled = import.meta.env?.MODE !== 'test';

interface Backoff { failures: number; nextAt: number }

async function storedSyncPassword(): Promise<string | null> {
  if (isParanoidFlagSet()) return getVaultSecrets()?.syncPassword ?? null;
  return (await db.localSettings.get('local'))?.encryptionPassword ?? null;
}

/** Whether `password` derives `key` under `salt` (the stored password is the one in use). */
async function passwordOpens(password: string, salt: string, key: CryptoKey): Promise<boolean> {
  return checkVerifier(await deriveKey(password, salt), await createVerifier(key));
}

// One run at a time in this tab: syncs that end close together each scheduled one.
let afterSyncRunning = false;

export async function afterSync(): Promise<void> {
  if (!enabled || afterSyncRunning) return;
  afterSyncRunning = true;
  try {
    const { maybeRehandoutRemoteUnlock } = await import('./remote-unlock');
    await maybeRehandoutRemoteUnlock();
    await maybePruneRegistry();
    await maybeSquashAfterMove();
  } finally {
    afterSyncRunning = false;
  }
}

// Once per repository key on each device, after its registry prune: the
// default branch's history squashed now, not at the monthly squash — what the
// move and the prune replaced (older-format ciphertext, unusable registry
// records) should not stay reachable from the branch for weeks. A squash that
// loses a race with another device's push is tried again at the next sync.
const SQUASHED_FOR_KEY = 'gtd25-history-squashed';
// After a squash that raced or failed: not before this time (an hour on).
const SQUASH_RETRY_AT_KEY = 'gtd25-history-squash-retry-at';
const SQUASH_RETRY_MS = 60 * 60_000;

async function maybeSquashAfterMove(): Promise<void> {
  const salt = getCachedSalt();
  if (!salt || !isKeyringSalt(salt) || isRotationInFlight() || readPrunedFor() !== salt) return;
  try {
    if (localStorage.getItem(SQUASHED_FOR_KEY) === salt) return;
    if (Date.now() < Number(localStorage.getItem(SQUASH_RETRY_AT_KEY) ?? 0)) return;
  } catch { return; }
  if (isParanoidFlagSet() && !isUnlocked()) return;
  const local = await db.localSettings.get('local');
  const pat = await getSyncPat();
  if (!pat || !local?.githubRepo) return;
  try {
    if (await getFile(pat, local.githubRepo, ROTATION_MARKER_FILE)) return; // a key change under way: later
    const { squashDefaultBranchOutcome } = await import('./history-compaction');
    // Under the sync lock: this tab's own next push cannot land between the
    // squash's last read of the branch and its forced move.
    const squash = () => squashDefaultBranchOutcome(pat, local.githubRepo!);
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    const outcome = locks ? await locks.request(SYNC_LOCK_NAME, squash) : await squash();
    if (outcome === 'raced') { holdSquashRetry(); return; }
    if (outcome === 'squashed') await db.syncMeta.update('sync-meta', { lastMainSquashAt: Date.now(), mainSquashFailedAt: undefined });
    try { localStorage.setItem(SQUASHED_FOR_KEY, salt); localStorage.removeItem(SQUASH_RETRY_AT_KEY); } catch { /* next sync tries again */ }
  } catch (err) {
    holdSquashRetry();
    recordError('cryptoMigration.historySquash', err);
  }
}

function holdSquashRetry(): void {
  try { localStorage.setItem(SQUASH_RETRY_AT_KEY, String(Date.now() + SQUASH_RETRY_MS)); } catch { /* every sync then */ }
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
