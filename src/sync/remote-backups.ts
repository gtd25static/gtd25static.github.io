import { getFile, putFile } from './github-api';
import { db } from '../db';
import {
  encryptSyncData,
  decryptSyncData,
  getCachedSalt,
  getCachedEncryptionKey,
  createVerifier,
  checkVerifier,
} from './crypto';
import { getLocalSnapshot, remoteKeyIsCurrent } from './sync-engine';
import { SYNC_VERSION } from './version';
import { recordError } from '../lib/diagnostics';
import { isRotationInFlight } from './rotation-state';
import { isParanoidFlagSet } from '../db/paranoid-flag';
import type { SyncData } from '../db/models';

// --- Types ---
export const BACKUP_FILES = {
  hourly: 'gtd25-backup-hourly.json',
  daily: 'gtd25-backup-daily.json',
  weekly: 'gtd25-backup-weekly.json',
} as const;

export type BackupTier = keyof typeof BACKUP_FILES;

export interface BackupInfo {
  tier: BackupTier;
  backedUpAt: number;
}

// --- Constants ---
const TIER_THRESHOLDS: Record<BackupTier, number> = {
  hourly: 3_600_000,       // 1 hour
  daily: 86_400_000,       // 24 hours
  weekly: 604_800_000,     // 7 days
};

const BACKUP_CHECK_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
/** How long after a reset the daily and weekly tiers keep the state before it. */
export const RESET_HOLD_MS = 7 * 24 * 60 * 60 * 1000;

// --- Module state ---
let lastBackupCheckAt = 0;

function getLocalTimestampKey(tier: BackupTier): string {
  return `gtd25-backup-${tier}-at`;
}

// What this device last wrote to each tier, as a SHA-256 of the plaintext.
// Only devices without Paranoid Mode write tiers, and so only they keep one.
function getLocalFingerprintKey(tier: BackupTier): string {
  return `gtd25-backup-${tier}-fp`;
}

async function fingerprint(data: SyncData): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(data)));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Attempts to create backups for stale tiers. Called fire-and-forget after sync.
 * Uses local gates, remote freshness checks, random jitter, and GitHub SHA
 * optimistic locking to coordinate across devices.
 */
export async function maybeCreateBackups(
  pat: string,
  repo: string,
  encKey: CryptoKey,
): Promise<void> {
  // Paranoid devices initiate no remote backup PUTs — fewer writes for an
  // inspecting proxy to observe. Other (non-paranoid) devices keep them fresh.
  if (isParanoidFlagSet()) return;
  // Gate: skip if checked recently
  if (Date.now() - lastBackupCheckAt < BACKUP_CHECK_INTERVAL_MS) return;
  lastBackupCheckAt = Date.now();

  const now = Date.now();
  // For a week after a reset (Wipe All Data, an import, a restore) only the
  // hourly tier follows: the daily and weekly ones keep the state before it.
  // They used to fill with the emptied or imported state within a day (daily)
  // and at most a week (weekly), and the restore points the wipe dialog
  // promised were gone.
  const resetAt = (await db.syncMeta.get('sync-meta'))?.lastWipeSeenAt ?? 0;
  const tiers = (Object.keys(BACKUP_FILES) as BackupTier[])
    .filter((tier) => tier === 'hourly' || now - resetAt >= RESET_HOLD_MS);

  // Check localStorage for each tier — collect stale tiers
  const staleTiers = tiers.filter((tier) => {
    const lastAt = parseInt(localStorage.getItem(getLocalTimestampKey(tier)) ?? '0', 10);
    return now - lastAt >= TIER_THRESHOLDS[tier];
  });

  if (staleTiers.length === 0) return;

  // Random jitter: spread out devices to avoid thundering herd
  await new Promise((r) => setTimeout(r, Math.random() * 30_000));
  // Checked again: Paranoid Mode may have been enabled during the wait — or the
  // vault locked, or re-keyed by the secondary passphrase — and what gets read and
  // pushed below is whatever this device holds by now.
  if (isParanoidFlagSet()) return;

  // Fetch existing backup files in parallel for SHA + remote freshness check
  const remoteResults = await Promise.allSettled(
    staleTiers.map((tier) => getFile(pat, repo, BACKUP_FILES[tier])),
  );

  // Check remote freshness — another device may have already backed up
  const tiersToWrite: Array<{ tier: BackupTier; sha?: string }> = [];
  for (let i = 0; i < staleTiers.length; i++) {
    const tier = staleTiers[i];
    const result = remoteResults[i];

    if (result.status === 'fulfilled' && result.value) {
      try {
        const remote = JSON.parse(result.value.data);
        if (remote.backedUpAt && now - remote.backedUpAt < TIER_THRESHOLDS[tier]) {
          // Another device already did it — update local timestamp and skip
          localStorage.setItem(getLocalTimestampKey(tier), String(remote.backedUpAt));
          continue;
        }
        tiersToWrite.push({ tier, sha: result.value.sha });
      } catch {
        tiersToWrite.push({ tier, sha: result.value.sha });
      }
    } else {
      // File doesn't exist or fetch failed — create it
      tiersToWrite.push({ tier });
    }
  }

  if (tiersToWrite.length === 0) return;
  // Not under a key the remote no longer uses: written after a sync-password
  // change (the jitter above is long enough), an old-key tier at the tip opened
  // with the old password again and with the new one not at all.
  if (!(await remoteKeyIsCurrent())) {
    // Said in the diagnostics log: a change left unfinished kept every device
    // from backing up, with nothing anywhere to show it.
    recordError('sync.backup.keyChanging', new Error('Remote backups skipped: the sync password is changing (or a change was left unfinished)'));
    return;
  }
  // And the key this backup was handed (the sync's, captured when it ended) must
  // still be the one in use, with no key change running in this tab: one that
  // started meanwhile (the automatic move starts right after a sync) left tiers
  // encrypted under the old key and labelled with the new salt — unreadable,
  // and in the old format. Checked again before every write below.
  const stillCurrent = () => getCachedEncryptionKey() === encKey && !isRotationInFlight();
  if (!stillCurrent()) return;

  // A tier whose file holds what this device would write now (nothing changed
  // since it wrote it) is left as it is: each rewrite of the same data added a
  // snapshot-sized object to the repository's history, every hour.
  const localData = await getLocalSnapshot();
  const current = await fingerprint(localData);
  const changed = tiersToWrite.filter(({ tier, sha }) => {
    if (!sha || localStorage.getItem(getLocalFingerprintKey(tier)) !== current) return true;
    localStorage.setItem(getLocalTimestampKey(tier), String(Date.now()));
    return false;
  });
  if (changed.length === 0) return;

  // Create encrypted snapshot once
  const salt = getCachedSalt()!;
  localData.encryptionSalt = salt;
  localData.encryptionVerifier = await createVerifier(encKey);
  localData.syncVersion = SYNC_VERSION;
  const encrypted = await encryptSyncData(encKey, localData);

  const backedUpAt = Date.now();

  // One tier at a time: GitHub documents that concurrent writes to one branch
  // conflict, and the parallel PUTs made the tiers collide with each other.
  for (const { tier, sha } of changed) {
    if (!stillCurrent()) return;
    try {
      const backupData: SyncData & { backedUpAt: number } = {
        ...encrypted,
        backedUpAt,
      };
      await putFile(pat, repo, BACKUP_FILES[tier], JSON.stringify(backupData), sha);
      localStorage.setItem(getLocalTimestampKey(tier), String(backedUpAt));
      localStorage.setItem(getLocalFingerprintKey(tier), current);
    } catch {
      // 409 = another device won the race, network error = retry next period
      // Don't update localStorage — allow retry on next check cycle
    }
  }
}

/**
 * Re-encrypt all three tiers under the new key, now. A key rotation calls this:
 * the tiers hold the last snapshot each was taken from, under whatever key was
 * current then, and would otherwise keep old-key ciphertext at the tip for up to
 * a week. Each tier keeps ITS OWN content and time — they used to be overwritten
 * with today's snapshot, so a password change wiped out the hourly, daily and
 * weekly restore points. A tier already under the new key (a resumed rotation)
 * is left alone; one neither key opens holds nothing anyone can restore and is
 * replaced by `current`. Not gated by the Paranoid flag — a rotation is one
 * explicit burst of writes the user asked for.
 */
export async function rekeyAllBackups(
  pat: string, repo: string, oldKey: CryptoKey, newKey: CryptoKey, newSalt: string, current: SyncData,
): Promise<void> {
  const newVerifier = await createVerifier(newKey);
  for (const tier of Object.keys(BACKUP_FILES) as BackupTier[]) {
    const existing = await getFile(pat, repo, BACKUP_FILES[tier]);
    let backup: (SyncData & { backedUpAt?: number }) | null = null;
    try {
      backup = existing ? JSON.parse(existing.data) as SyncData & { backedUpAt?: number } : null;
    } catch {
      backup = null;
    }
    if (backup?.encryptionVerifier && backup.encryptionSalt === newSalt && await checkVerifier(newKey, backup.encryptionVerifier)) continue;
    let next: SyncData & { backedUpAt: number };
    let plain: SyncData | null = null;
    if (backup?.encryptionVerifier && await checkVerifier(oldKey, backup.encryptionVerifier)) {
      // A corrupt row in it would throw here and keep the change pending for
      // ever: such a tier is treated as one neither key opens.
      plain = await decryptSyncData(oldKey, backup).catch(() => null);
    }
    if (plain && backup) {
      const reencrypted = await encryptSyncData(newKey, { ...plain, encryptionSalt: newSalt, encryptionVerifier: newVerifier });
      next = { ...reencrypted, backedUpAt: backup.backedUpAt ?? Date.now() };
    } else {
      next = { ...current, syncVersion: SYNC_VERSION, backedUpAt: Date.now() };
    }
    await putFile(pat, repo, BACKUP_FILES[tier], JSON.stringify(next), existing?.sha);
    localStorage.setItem(getLocalTimestampKey(tier), String(next.backedUpAt));
  }
}

export function __resetForTesting() {
  lastBackupCheckAt = 0;
}

/**
 * Lists available remote backups without decrypting them.
 * Reads backedUpAt from the top-level JSON (not encrypted).
 */
export async function listRemoteBackups(
  pat: string,
  repo: string,
): Promise<BackupInfo[]> {
  const tiers = Object.keys(BACKUP_FILES) as BackupTier[];

  const results = await Promise.allSettled(
    tiers.map((tier) => getFile(pat, repo, BACKUP_FILES[tier])),
  );

  const backups: BackupInfo[] = [];
  for (let i = 0; i < tiers.length; i++) {
    const result = results[i];
    if (result.status === 'fulfilled' && result.value) {
      try {
        const data = JSON.parse(result.value.data);
        if (data.backedUpAt) {
          backups.push({ tier: tiers[i], backedUpAt: data.backedUpAt });
        }
      } catch {
        // Corrupted file — skip
      }
    }
  }

  return backups;
}
