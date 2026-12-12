import { db } from '../db';
import type { SyncData, SyncMeta, Settings, ChangeEntry, PomodoroSettings, SoundPreset, SyncConflict, Task } from '../db/models';
import type { ImportData } from '../db/export-import';
import { getFile, getFileConditional, putFile, deleteFile, RateLimitError, type ConditionalFile } from './github-api';
import { jitterInterval } from './poll-jitter';
import { cleanupSoftDeletes, archiveOldCompleted, TOMBSTONE_RETENTION_MS } from './conflict-resolution';
import { applyRemoteEntries as applyRemoteEntriesToDb, notePushedEntries, pendingIdsAddedSince, getPendingEntries, getPendingIds, clearEntriesByIds, pendingEntryCount, isKnownEntityType, validateEntityShape } from './change-log';
import { mergeEntity, stampUpdatedFields, capFutureTimestamps, MAX_FUTURE_SKEW_MS, withoutLocalSyncFields } from './field-timestamps';
import { noteRemoteDeletions, noteRemoteDeletionsInTx } from '../db/purge';
import { toast } from '../components/ui/Toast';
import { SYNC_VERSION, isCompatibleVersion, needsMigration } from './version';
import { runRemoteMigrations, normalizeLegacyWorkingStatus, migrateEntryData } from './migrations';
import { maybeCreateBackups, BACKUP_FILES } from './remote-backups';
import type { BackupTier } from './remote-backups';
import { isParanoidFlagSet } from '../db/paranoid-flag';
import { getVaultSecrets } from '../db/vault';
import { recordError } from '../lib/diagnostics';
import { storeTheme } from '../lib/theme';
import { classifySyncError, type SyncErrorInfo } from './sync-errors';
import { prepareEntityRowsForAtRest, prepareSyncDataForAtRest, prepareConflictRowsForAtRest } from './at-rest-writes';
import { detectConflicts, isConflictEntity, advanceBase, effectiveBase, sweepConflictsSafely, openConflictSpots, mergeIntoSpot } from './conflicts';
import { maybeCompactBlobBranch, compactBlobBranch, withBlobBranchLock } from './shared-blobs';
import { maybeSquashDefaultBranch } from './history-compaction';
import {
  deriveKey,
  generateSyncSalt,
  encryptSyncData,
  decryptSyncData,
  encryptChangeEntries,
  decryptChangeEntries,
  createVerifier,
  checkVerifier,
  hasEncryptionKey,
  getCachedEncryptionKey,
  cacheEncryptionKey,
  getCachedSalt,
  clearEncryptionKey,
} from './crypto';
import { getClockSkewMs, isClockSkewed, formatSkew } from '../lib/clock-skew';
import { createLocalBackup, createLocalBackupOrWarn } from '../db/backup';
import { SYNC_LOCK_NAME, withSyncLock } from './sync-lock';
import { inCriticalSection } from '../lib/critical-section';

export const SNAPSHOT_FILE = 'gtd25-snapshot.json';
export const CHANGELOG_FILE = 'gtd25-changelog.json';
const LEGACY_FILE = 'gtd25-data.json';
const COMPACTION_THRESHOLD = 30;
const MAX_CHANGELOG_ENTRIES = 500;
// The most pending changes one sync pushes; the rest go with the next ones (the
// idle poll syncs while any are pending). A device back from months offline used
// to send them all in one body — tens of MB, base64-encoded on a phone.
const MAX_PUSH_ENTRIES = 500;
// A compaction rewrites the whole snapshot (every row decrypted and encrypted
// again, all of it uploaded), so it also waits for the changelog to reach this
// share of the snapshot's size: at a fixed 30 entries a 5 MB snapshot cost
// ~230 KB of upload per edit. MAX_CHANGELOG_ENTRIES still forces one.
const COMPACTION_MIN_SHARE = 0.1;
// After a failed one (a big upload timing out on a slow link) the next waits
// this long: it was redone, in full, on every sync.
const COMPACTION_RETRY_MS = 10 * 60_000;
let compactionFailedAt = 0;

function compactionDue(entries: number, changelogBytes: number, snapshotBytes: number): boolean {
  if (Date.now() - compactionFailedAt < COMPACTION_RETRY_MS) return false;
  if (entries > MAX_CHANGELOG_ENTRIES) return true;
  return entries >= COMPACTION_THRESHOLD && changelogBytes >= snapshotBytes * COMPACTION_MIN_SHARE;
}
const MAX_RETRIES = 3;
// How many folded entry ids the snapshot remembers (SyncData.compactedEntryIds):
// ~25 KB, a few compactions' worth.
const MAX_COMPACTED_IDS = 1000;
const MAX_REMOTE_BACKUPS = 2;
const SYNC_TIMEOUT_MS = 45_000;

// Every local write of fetched data first checks that the operation that fetched
// it is still alive: endSyncSession() (the vault locking) aborts it, and what it
// already holds must then never reach the disk. Shadowing the import keeps each
// call site as it was and makes the check impossible to forget at a new one.
async function applyRemoteEntries(entries: ChangeEntry[]): Promise<boolean> {
  syncAbort?.signal.throwIfAborted();
  return applyRemoteEntriesToDb(entries);
}

// --- Snapshot reconciliation (catches compaction gaps) ---
// Returns how many entities it changed here, for the "↓ n" the indicator shows —
// or null when local edits kept landing under the merge and nothing was written
// (see applyRemoteEntries in change-log): the caller must then not record the
// snapshot as seen, so the next sync reconciles it again.
async function reconcileFromSnapshot(snapshot: SyncData): Promise<number | null> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const changed = await reconcileEntitiesOnce(snapshot);
    if (changed !== null) {
      await reconcileSnapshotOnlyData(snapshot);
      return changed;
    }
  }
  return null;
}

/**
 * Rows deleted on another device while this one was away for longer than the
 * tombstone window: compaction has dropped their tombstones, so to this device
 * they looked like rows nobody had seen — and the first automatic write of one
 * (a recurring reset, a Focus pick, an orphan repair) brought it back on every
 * device. The remote is the source of truth: a row it lists nowhere (snapshot or
 * changelog), with nothing pending here and unchanged since the last pull, goes
 * to this device's Trash — locally only, nothing is sent; restoring it from the
 * Trash brings it back everywhere. Returns how many, or null if it must be retried.
 */
type AwayRow = { id: string; deletedAt?: number; updatedAt?: number; fieldTimestamps?: Record<string, number>; _decryptError?: boolean };

async function trashRowsDeletedWhileAway(snapshot: SyncData, remoteEntries: ChangeEntry[], lastPulledAt: number): Promise<number | null> {
  const collections = [
    ['taskLists', snapshot.taskLists], ['tasks', snapshot.tasks], ['subtasks', snapshot.subtasks],
    ['sharedItems', snapshot.sharedItems], ['mindmapFolders', snapshot.mindmapFolders],
    ['mindmaps', snapshot.mindmaps], ['mindmapNodes', snapshot.mindmapNodes],
  ] as const;
  const onRemote = new Set<string>(remoteEntries.map((e) => e.entityId));
  for (const [, rows] of collections) for (const row of rows ?? []) onRemote.add(row.id);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const pending = await getPendingEntries();
    const pendingBefore = new Set(pending.map((e) => e.id));
    const pendingEntities = new Set(pending.map((e) => e.entityId));
    const now = Date.now();
    const ghosts: Array<[typeof collections[number][0], AwayRow[]]> = [];
    for (const [tableName, remoteRows] of collections) {
      if (!remoteRows) continue; // a snapshot without the collection says nothing about it
      const rows = (await db.table(tableName).toArray()) as AwayRow[];
      const away = rows.filter((r) => !r.deletedAt && !r._decryptError && !onRemote.has(r.id)
        && !pendingEntities.has(r.id) && (r.updatedAt ?? 0) <= lastPulledAt);
      if (away.length > 0) {
        ghosts.push([tableName, away.map((r) => ({
          ...r, deletedAt: now, updatedAt: now,
          fieldTimestamps: stampUpdatedFields(r.fieldTimestamps, ['deletedAt'], now),
        }))]);
      }
    }
    if (ghosts.length === 0) return 0;
    await createLocalBackup();
    const prepared = await Promise.all(ghosts.map(async ([tableName, rows]) =>
      // (one overload per table; any of them encrypts by the table name)
      [tableName, await prepareEntityRowsForAtRest(tableName as 'tasks', rows as unknown as Task[])] as const));
    const written = await db.transaction('rw', [...prepared.map(([t]) => db.table(t)), db.changeLog], async () => {
      if (await pendingIdsAddedSince(pendingBefore)) return false;
      for (const [tableName, rows] of prepared) await db.table(tableName).bulkPut(rows);
      return true;
    });
    if (written) return ghosts.reduce((n, [, rows]) => n + rows.length, 0);
  }
  return null; // local edits kept landing: the next sync tries again
}

async function reconcileEntitiesOnce(snapshot: SyncData): Promise<number | null> {
  syncAbort?.signal.throwIfAborted();
  const pendingBefore = new Set(await getPendingIds());
  // Records this moves into the Trash: their 30 days run from now (db/purge).
  const newlyDeleted: string[] = [];
  // Snapshot rows carry no writer's base: only a change of the field not yet
  // pushed is known to be unseen (sync/conflicts.ts).
  const since = (await db.syncMeta.get('sync-meta'))?.conflictBaseSince ?? 0;
  const spots = await openConflictSpots([
    ...snapshot.taskLists, ...snapshot.tasks, ...snapshot.subtasks,
    ...(snapshot.mindmapFolders ?? []), ...(snapshot.mindmaps ?? []), ...(snapshot.mindmapNodes ?? []),
  ].map((r) => r.id));
  const conflicts = new Map<string, SyncConflict>();
  // Helper: reconcile a collection using field-level merge. Crypto for Paranoid
  // at-rest storage is done before the write transaction so Safari cannot
  // auto-close the transaction during a crypto.subtle await.
  // Rows that took a change from the snapshot (base-only writes are not "pulled").
  let mergedCount = 0;
  let malformed = 0;
  async function reconcileCollection<T extends { id: string; updatedAt: number }>(
    table: import('dexie').Table<T, string>,
    remoteEntities: T[],
    entityType: ChangeEntry['entityType'],
  ): Promise<T[]> {
    const localMap = new Map<string, T>();
    for (const e of await table.toArray()) localMap.set(e.id, e);

    const toPut: T[] = [];
    const now = Date.now();
    for (const remoteRow of remoteEntities) {
      // Timestamps beyond the skew tolerance are capped (see capFutureTimestamps).
      const remoteFields = withoutLocalSyncFields(capFutureTimestamps(remoteRow as unknown as Record<string, unknown>, now));
      // A row missing what its kind requires (an empty record: a title-less task)
      // is skipped, as a change entry would be. Merged, one without field
      // timestamps replaced the whole local row by row-level last-writer-wins.
      if (!validateEntityShape(remoteFields, entityType)) {
        malformed++;
        continue;
      }
      const remote = remoteFields as unknown as T;
      const remoteFT = remoteFields.fieldTimestamps as Record<string, number> | undefined;
      const local = localMap.get(remote.id);
      if (!local) {
        if ((remote as { deletedAt?: number }).deletedAt) newlyDeleted.push(remote.id);
        toPut.push({ ...remote, _base: remoteFT ? { ...remoteFT } : undefined } as T);
        mergedCount++;
      } else {
        const row = local as unknown as Record<string, unknown>;
        if (isConflictEntity(entityType)) {
          for (const c of detectConflicts(entityType, row, remoteFields, null, { since })) {
            const merged = mergeIntoSpot(spots, c);
            conflicts.set(merged.id, merged);
          }
        }
        const currentBase = effectiveBase(row, since);
        const nextBase = advanceBase(currentBase, remoteFT);
        const merged = mergeEntity(row, remoteFields, remote.updatedAt);
        if (merged?.deletedAt && !(local as { deletedAt?: number }).deletedAt) newlyDeleted.push(remote.id);
        if (merged) {
          toPut.push({ ...merged, _base: nextBase } as unknown as T);
          mergedCount++;
        } else if (nextBase !== currentBase && !row._decryptError) {
          toPut.push({ ...local, _base: nextBase } as T); // what is known to be there: not "pulled"
        }
      }
    }
    return toPut;
  }

  // Pre-v5 snapshot bytes can still carry the removed 'working' status (this path
  // re-parses the pre-migration snapshot within the same sync) — normalize first.
  const [taskListsToPut, tasksToPut, subtasksToPut, sharedItemsToPut, mindmapFoldersToPut, mindmapsToPut, mindmapNodesToPut] = await Promise.all([
    reconcileCollection(db.taskLists, snapshot.taskLists, 'taskList'),
    reconcileCollection(db.tasks, normalizeLegacyWorkingStatus(snapshot.tasks), 'task'),
    reconcileCollection(db.subtasks, normalizeLegacyWorkingStatus(snapshot.subtasks), 'subtask'),
    reconcileCollection(db.sharedItems, snapshot.sharedItems ?? [], 'sharedItem'),
    reconcileCollection(db.mindmapFolders, snapshot.mindmapFolders ?? [], 'mindmapFolder'),
    reconcileCollection(db.mindmaps, snapshot.mindmaps ?? [], 'mindmap'),
    reconcileCollection(db.mindmapNodes, snapshot.mindmapNodes ?? [], 'mindmapNode'),
  ]);
  const [taskLists, tasks, subtasks, sharedItems, mindmapFolders, mindmaps, mindmapNodes] = await Promise.all([
    prepareEntityRowsForAtRest('taskLists', taskListsToPut),
    prepareEntityRowsForAtRest('tasks', tasksToPut),
    prepareEntityRowsForAtRest('subtasks', subtasksToPut),
    prepareEntityRowsForAtRest('sharedItems', sharedItemsToPut),
    prepareEntityRowsForAtRest('mindmapFolders', mindmapFoldersToPut),
    prepareEntityRowsForAtRest('mindmaps', mindmapsToPut),
    prepareEntityRowsForAtRest('mindmapNodes', mindmapNodesToPut),
  ]);

  if (malformed > 0) recordSyncMessage('reconcile.malformed', `Skipped ${malformed} malformed snapshot row(s)`);
  const conflictRows = await prepareConflictRowsForAtRest([...conflicts.values()]);
  const writes = taskLists.length + tasks.length + subtasks.length + sharedItems.length
    + mindmapFolders.length + mindmaps.length + mindmapNodes.length;
  if (writes === 0 && conflictRows.length === 0) return 0;
  const written = await db.transaction('rw', [db.taskLists, db.tasks, db.subtasks, db.sharedItems, db.mindmapFolders, db.mindmaps, db.mindmapNodes, db.changeLog, db.syncConflicts], async () => {
    if (await pendingIdsAddedSince(pendingBefore)) return false;
    if (conflictRows.length > 0) await db.syncConflicts.bulkPut(conflictRows);
    if (taskLists.length > 0) await db.taskLists.bulkPut(taskLists);
    if (tasks.length > 0) await db.tasks.bulkPut(tasks);
    if (subtasks.length > 0) await db.subtasks.bulkPut(subtasks);
    if (sharedItems.length > 0) await db.sharedItems.bulkPut(sharedItems);
    if (mindmapFolders.length > 0) await db.mindmapFolders.bulkPut(mindmapFolders);
    if (mindmaps.length > 0) await db.mindmaps.bulkPut(mindmaps);
    if (mindmapNodes.length > 0) await db.mindmapNodes.bulkPut(mindmapNodes);
    return true;
  });
  if (!written) return null;
  await noteRemoteDeletions(newlyDeleted);
  return mergedCount;
}

/** Pomodoro settings and sound presets: snapshot-only, row-level last-writer-wins. */
async function reconcileSnapshotOnlyData(snapshot: SyncData): Promise<void> {
  // Reconcile pomodoro settings (outside entity transaction)
  if (snapshot.pomodoroSettings) {
    const local = await db.pomodoroSettings.get('pomodoro');
    if (!local || (snapshot.pomodoroSettings.updatedAt ?? 0) > (local.updatedAt ?? 0)) {
      await db.pomodoroSettings.put(snapshot.pomodoroSettings);
    }
  }

  // Reconcile sound presets
  if (snapshot.soundPresets && snapshot.soundPresets.length > 0) {
    const localPresets = new Map(
      (await db.soundPresets.toArray()).map(p => [p.id, p.updatedAt])
    );
    for (const preset of snapshot.soundPresets) {
      const localTs = localPresets.get(preset.id);
      if (localTs === undefined || preset.updatedAt > localTs) {
        await db.soundPresets.put(preset);
      }
    }
  }
}

/**
 * What a whole-state replace commits together with the rows: the pending changes
 * the new state makes obsolete, the sync bookkeeping that says it happened, and
 * the snapshot-only data. Separate transactions here used to leave, after a kill,
 * replaced rows with the old pending changes (pushed next, over the new state) or
 * an empty preset list.
 */
interface ReplaceExtras {
  clearPendingIds?: string[];
  /** A reset at this time: pending changes made up to it are what it replaced. */
  dropPendingUpTo?: number;
  /** Refuse (ReplaceRacedError) if a local edit was recorded since these ids were read. */
  pendingBefore?: Set<string>;
  /** The rows carry bases computed by the caller (a reset adopted under local edits). */
  keepBase?: boolean;
  syncMeta?: Partial<SyncMeta>;
  pomodoroSettings?: PomodoroSettings;
  soundPresets?: SoundPreset[];
  /** A wipe: the cached Shared Folder bytes go too. */
  clearSharedBlobs?: boolean;
}

type EntityCollections = Pick<SyncData, 'taskLists' | 'tasks' | 'subtasks' | 'sharedItems' | 'mindmapFolders' | 'mindmaps' | 'mindmapNodes'>;

/** Every row with `_base` = its field timestamps where it has none (sync/conflicts.ts). */
function withOwnBase<T extends EntityCollections>(data: T): T {
  const own = <R extends { fieldTimestamps?: Record<string, number>; _base?: Record<string, number> }>(rows: R[] | undefined) =>
    rows?.map((r) => (r._base || !r.fieldTimestamps ? r : { ...r, _base: { ...r.fieldTimestamps } }));
  return {
    ...data,
    taskLists: own(data.taskLists)!, tasks: own(data.tasks)!, subtasks: own(data.subtasks)!,
    ...(data.sharedItems ? { sharedItems: own(data.sharedItems) } : {}),
    ...(data.mindmapFolders ? { mindmapFolders: own(data.mindmapFolders) } : {}),
    ...(data.mindmaps ? { mindmaps: own(data.mindmaps) } : {}),
    ...(data.mindmapNodes ? { mindmapNodes: own(data.mindmapNodes) } : {}),
  };
}

/** A local edit landed while a whole-state replace was being prepared: it retries. */
class ReplaceRacedError extends Error {
  constructor() {
    super('A local edit landed during the replace');
    this.name = 'ReplaceRacedError';
  }
}

/** Rows as they go to the remote: a device's `_base` / `_pushed` are its own, never synced. */
function withoutBase<T extends EntityCollections>(data: T): T {
  const strip = <R,>(rows: R[] | undefined) => rows?.map((r) => withoutLocalSyncFields(r));
  return {
    ...data,
    taskLists: strip(data.taskLists)!, tasks: strip(data.tasks)!, subtasks: strip(data.subtasks)!,
    ...(data.sharedItems ? { sharedItems: strip(data.sharedItems) } : {}),
    ...(data.mindmapFolders ? { mindmapFolders: strip(data.mindmapFolders) } : {}),
    ...(data.mindmaps ? { mindmaps: strip(data.mindmaps) } : {}),
    ...(data.mindmapNodes ? { mindmapNodes: strip(data.mindmapNodes) } : {}),
  };
}

async function replaceLocalEntitiesFromSnapshot(
  snapshot: EntityCollections,
  extras: ReplaceExtras = {},
): Promise<void> {
  syncAbort?.signal.throwIfAborted(); // see applyRemoteEntries above
  // Whatever arrives already in the Trash gets its 30 days from now (db/purge).
  const inTrash = [snapshot.taskLists, snapshot.tasks, snapshot.subtasks, snapshot.sharedItems ?? [],
    snapshot.mindmapFolders ?? [], snapshot.mindmaps ?? [], snapshot.mindmapNodes ?? []]
    .flatMap((rows) => (rows as Array<{ id: string; deletedAt?: number }>).filter((r) => r.deletedAt).map((r) => r.id));
  // Everything a replace writes is the state everyone now shares: each row's
  // base is its own field timestamps (sync/conflicts.ts) — whatever base a row
  // arrived with was another device's (an import of an export carried one).
  snapshot = extras.keepBase ? withOwnBase(snapshot) : withOwnBase(withoutBase(snapshot));
  // Cached file bytes of items the new state no longer lists (another device's
  // wipe, a restore): nothing would ever read or remove them.
  const keptBlobs = snapshot.sharedItems ? new Set(snapshot.sharedItems.map((i) => i.blobId).filter(Boolean)) : null;
  // Bootstrap / force-pull / ZIP import / backup-restore can all carry pre-v5
  // data with the removed 'working' status — normalize before writing locally.
  const prepared = await prepareSyncDataForAtRest({
    ...snapshot,
    tasks: normalizeLegacyWorkingStatus(snapshot.tasks),
    subtasks: normalizeLegacyWorkingStatus(snapshot.subtasks),
  });
  // Only replace shared items when the source actually carries them. Authoritative
  // remote snapshots always include the field (at least []), so an empty folder
  // still clears local; ZIP imports / pre-v4 backups omit it, so we preserve local
  // shared items instead of silently wiping them.
  const replaceShared = snapshot.sharedItems !== undefined;
  const sharedItems = replaceShared
    ? await prepareEntityRowsForAtRest('sharedItems', snapshot.sharedItems ?? [])
    : [];
  // Same guard for mindmaps (added in v6): pre-v6 sources omit the fields.
  const replaceMindmaps = snapshot.mindmaps !== undefined;
  const [mindmapFolders, mindmaps, mindmapNodes] = replaceMindmaps
    ? await Promise.all([
        prepareEntityRowsForAtRest('mindmapFolders', snapshot.mindmapFolders ?? []),
        prepareEntityRowsForAtRest('mindmaps', snapshot.mindmaps ?? []),
        prepareEntityRowsForAtRest('mindmapNodes', snapshot.mindmapNodes ?? []),
      ])
    : [[], [], []];
  await db.transaction('rw', [
    db.taskLists, db.tasks, db.subtasks, db.sharedItems, db.mindmapFolders, db.mindmaps, db.mindmapNodes,
    db.changeLog, db.syncMeta, db.pomodoroSettings, db.soundPresets, db.localSettings, db.sharedBlobs, db.syncConflicts,
  ], async () => {
    if (extras.pendingBefore && await pendingIdsAddedSince(extras.pendingBefore)) throw new ReplaceRacedError();
    await db.taskLists.clear();
    await db.tasks.clear();
    await db.subtasks.clear();
    await db.taskLists.bulkPut(prepared.taskLists);
    await db.tasks.bulkPut(prepared.tasks);
    await db.subtasks.bulkPut(prepared.subtasks);
    if (replaceShared) {
      await db.sharedItems.clear();
      if (sharedItems.length > 0) await db.sharedItems.bulkPut(sharedItems);
    }
    if (replaceMindmaps) {
      await db.mindmapFolders.clear();
      await db.mindmaps.clear();
      await db.mindmapNodes.clear();
      if (mindmapFolders.length > 0) await db.mindmapFolders.bulkPut(mindmapFolders);
      if (mindmaps.length > 0) await db.mindmaps.bulkPut(mindmaps);
      if (mindmapNodes.length > 0) await db.mindmapNodes.bulkPut(mindmapNodes);
    }
    if (extras.clearSharedBlobs) await db.sharedBlobs.clear();
    else if (keptBlobs) {
      const orphaned = ((await db.sharedBlobs.toCollection().primaryKeys()) as string[]).filter((id) => !keptBlobs.has(id));
      if (orphaned.length) await db.sharedBlobs.bulkDelete(orphaned);
    }
    // Open conflicts were about the state just replaced (both versions of
    // content that may be gone): they go with it.
    await db.syncConflicts.clear();
    if (extras.clearPendingIds?.length) await db.changeLog.bulkDelete(extras.clearPendingIds);
    if (extras.dropPendingUpTo !== undefined) {
      // Keys only (timestamp index): no decryption inside the transaction.
      const replaced = await db.changeLog.where('timestamp').belowOrEqual(extras.dropPendingUpTo).primaryKeys();
      if (replaced.length) await db.changeLog.bulkDelete(replaced as string[]);
    }
    if (extras.pomodoroSettings) await db.pomodoroSettings.put(extras.pomodoroSettings);
    if (extras.soundPresets && extras.soundPresets.length > 0) {
      await db.soundPresets.clear();
      await db.soundPresets.bulkPut(extras.soundPresets);
    }
    if (extras.syncMeta) {
      await db.syncMeta.update('sync-meta', {
        ...extras.syncMeta, initialUploadAt: undefined, initialUploadRepo: undefined, pendingChanges: (await db.changeLog.count()) > 0,
      });
    }
    await noteRemoteDeletionsInTx(inTrash);
  });
}

// --- Safe JSON parsing ---
function safeParseJson<T>(raw: string, label: string): { ok: true; value: T } | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(raw);
    return { ok: true, value: parsed as T };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`Failed to parse ${label}: ${msg}`);
    recordError(`sync.parse.${label}`, err);
    return { ok: false, error: msg };
  }
}

function recordSyncMessage(context: string, message: string): void {
  recordError(`sync.${context}`, new Error(message));
}

/**
 * The changelog's entries, or null when it cannot be read as a list of them (not
 * JSON, or JSON that is not an array). A null, number or string where an entry
 * should be is left out: one such element used to throw on every sync, for good.
 */
function parseChangelog(raw: string, label: string): ChangeEntry[] | null {
  const parsed = safeParseJson<unknown>(raw, label);
  if (!parsed.ok) return null;
  if (!Array.isArray(parsed.value)) {
    recordSyncMessage(`parse.${label}`, 'The changelog is not a list of entries');
    return null;
  }
  return parsed.value.filter((e): e is ChangeEntry => !!e && typeof e === 'object' && !Array.isArray(e));
}

/**
 * A changelog this device cannot read is never written over: its entries may be
 * the only copy (their writers cleared them as pushed). Treated as empty, it used
 * to be replaced by this device's own entries on the next push.
 */
function refuseUnreadableChangelog(manual: boolean): -1 {
  reportError('Remote changelog unreadable', {
    category: 'corrupt-remote',
    message: 'The remote changelog cannot be read. Nothing was changed — use Force Push to replace it with this device\'s data.',
  });
  if (manual) toast('The remote changelog cannot be read — nothing was changed', 'error');
  return -1;
}

/** The ids a compaction folded into the snapshot (SyncData.compactedEntryIds), as written by whoever can write it. */
function compactedIdsOf(snapshot: SyncData | undefined): string[] {
  const ids = snapshot?.compactedEntryIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
}

/** A sync went through: the error backoff, and a rate-limit pause it outlived, end. */
function noteSyncSucceeded(): void {
  consecutiveErrors = 0;
  pausedUntil = 0;
  lastSyncCompletedAt = Date.now();
}

// A wrong device clock silently reorders every merge (see lib/clock-skew).
// Told once per session: it is a device setting, not something a retry fixes.
let skewWarned = false;
function warnIfClockSkewed(): void {
  if (skewWarned || !isClockSkewed()) return;
  skewWarned = true;
  const skew = getClockSkewMs() ?? 0;
  toast(
    `This device's clock is ${skew > 0 ? 'ahead' : 'behind'} by ${formatSkew(Math.abs(skew))}. ` +
    'Fix the date & time — edits merge by timestamp, so other devices\' changes can be lost.',
    'error',
    undefined,
    12_000,
  );
}

let syncStartedAt: number | null = null;
let syncAbort: AbortController | null = null;
let legacyChecked = localStorage.getItem('gtd25-legacy-checked') === '1';

// --- Cached sync state for flushOnHide ---
let cachedChangelogSha: string | undefined;
let cachedRemoteEntries: ChangeEntry[] = [];
let cachedCreds: { pat: string; repo: string; deviceId: string } | null = null;
let cachedChangelogTimestamp = 0;

// --- Scheduler constants ---
const POLL_INTERVAL_MS = 30_000;
const FIRST_BATCH_DELAY_MS = 15_000;
const IDLE_THRESHOLD_MS = 3_000; // Sync after 3s of user inactivity
const BATCH_INTERVAL_MS = 30_000;
const FIRST_BATCH_SIZE = 5;
const BATCH_SIZE = 10;
const MIN_RESYNC_INTERVAL_MS = 10_000;

// --- Scheduler state machine ---
type SchedulerState = 'stopped' | 'idle' | 'first-wait' | 'batching';
let schedulerState: SchedulerState = 'stopped';
let schedulerTimer: ReturnType<typeof setTimeout> | null = null;
let lastSyncCompletedAt = 0;

// --- Batch accumulator: accumulates pulled/pushed counts across a batch cycle ---
let batchAccum: { pulled: number; pushed: number } | null = null;

// --- Idle-aware sync state ---
let lastActivityAt = Date.now();
let batchDeadline: number | null = null;

// --- Error backoff state ---
let consecutiveErrors = 0;
let rateLimitTimer: ReturnType<typeof setTimeout> | null = null;
// No automatic sync before this (a rate limit's reset). A manual sync still goes.
let pausedUntil = 0;
// Bumped by every scheduler transition: an idle poll re-arms only if nothing
// replaced it meanwhile. It used to re-arm whenever the state read 'idle', so a
// poll in flight across a network flap or a hide left a chain nothing could stop.
let pollGeneration = 0;
let lastErrorToastAt = 0;

// --- Version incompatibility callbacks ---
type VersionCallback = () => void;
const versionIncompatibleListeners: Set<VersionCallback> = new Set();

export function onVersionIncompatible(cb: VersionCallback) {
  versionIncompatibleListeners.add(cb);
}

export function offVersionIncompatible(cb: VersionCallback) {
  versionIncompatibleListeners.delete(cb);
}

/**
 * Refuse a destructive whole-snapshot write when the remote was produced by a
 * NEWER app version. The READ paths have always refused this; the three write
 * paths did not — and "Force push" is exactly what a user reaches for when their
 * un-updated device starts saying "update required". Without this, that click
 * replaces the newer snapshot with this device's older-format data and deletes
 * the changelog, destroying every edit the updated devices made since. Returns
 * true when the caller must abort.
 */
function refuseWriteOverNewerRemote(existingData: string | undefined, where: string): boolean {
  if (!existingData) return false;
  const parsed = safeParseJson<SyncData>(existingData, `existing snapshot (${where} version guard)`);
  // Unreadable remote is a different failure with its own handling; this guard
  // only ever speaks about a version it could actually read.
  if (!parsed.ok || isCompatibleVersion(parsed.value.syncVersion)) return false;
  recordSyncMessage(`${where}.versionIncompatible`,
    `Remote sync version ${parsed.value.syncVersion ?? 'unknown'} requires a newer app version`);
  notifyVersionIncompatible();
  reportError('Update required', { category: 'update-required', message: 'Remote data requires a newer app version' });
  toast('Refused: the remote data was written by a newer version of the app. Update this device first.', 'error');
  return true;
}

function notifyVersionIncompatible() {
  for (const cb of versionIncompatibleListeners) cb();
}

// --- Sync success callbacks ---
const syncSuccessListeners: Set<() => void> = new Set();

export function onSyncSuccess(cb: () => void) {
  syncSuccessListeners.add(cb);
}

export function offSyncSuccess(cb: () => void) {
  syncSuccessListeners.delete(cb);
}

function notifySyncSuccess() {
  for (const cb of syncSuccessListeners) cb();
}

// --- Encryption password callbacks ---
// `keyChanged`: this device's saved password no longer opens the repository. Its
// key was changed on another device — or by whoever can write the repository; the
// prompt says so, and the saved password is kept (it used to be deleted).
type PasswordNeededCallback = (salt: string, opts?: { keyChanged?: boolean }) => void;
const passwordNeededListeners: Set<PasswordNeededCallback> = new Set();

export function onEncryptionPasswordNeeded(cb: PasswordNeededCallback) {
  passwordNeededListeners.add(cb);
}

export function offEncryptionPasswordNeeded(cb: PasswordNeededCallback) {
  passwordNeededListeners.delete(cb);
}

function notifyPasswordNeeded(salt: string, opts?: { keyChanged?: boolean }) {
  for (const cb of passwordNeededListeners) cb(salt, opts);
}

/** Note that `repo` opened with a verified key under `salt` (see SyncMeta.encryptedRepo/encryptedSalt). */
async function rememberEncryptedRepo(repo: string, salt: string): Promise<void> {
  const meta = await db.syncMeta.get('sync-meta');
  if (meta && (meta.encryptedRepo !== repo || meta.encryptedSalt !== salt)) {
    await db.syncMeta.update('sync-meta', { encryptedRepo: repo, encryptedSalt: salt });
  }
}

/** The remote is at this build's SYNC_VERSION now (it was, or was just migrated up). */
async function rememberSyncVersion(): Promise<void> {
  const meta = await db.syncMeta.get('sync-meta');
  if (meta && (meta.maxSyncVersionSeen ?? 0) < SYNC_VERSION) await db.syncMeta.update('sync-meta', { maxSyncVersionSeen: SYNC_VERSION });
}

// --- Sync progress reporting ---
export type SyncPhase = 'connecting' | 'pulling' | 'applying' | 'pushing' | 'compacting' | 'done' | 'error';

export interface SyncProgress {
  phase: SyncPhase;
  label: string;
  progress: number; // 0 to 1
  pulled?: number;
  pushed?: number;
  /** Structured failure info (phase 'error' only) — the UI labels from this, not from string-matching. */
  errorInfo?: SyncErrorInfo;
}

let onSyncProgress: ((progress: SyncProgress) => void) | null = null;

export function setSyncProgressCallback(cb: ((progress: SyncProgress) => void) | null) {
  onSyncProgress = cb;
}

function reportProgress(phase: SyncPhase, label: string, progress: number, pulled?: number, pushed?: number) {
  onSyncProgress?.({ phase, label, progress, pulled, pushed });
}

function reportError(label: string, errorInfo: SyncErrorInfo, progress = 0) {
  onSyncProgress?.({ phase: 'error', label, progress, errorInfo });
}

// --- Sync lock ---
function acquireSyncLock(): AbortSignal | null {
  if (syncStartedAt !== null) {
    if (Date.now() - syncStartedAt < SYNC_TIMEOUT_MS) return null; // still valid
    // Lock expired — force-reset and abort previous
    console.warn('Sync lock expired, force-resetting');
    syncAbort?.abort();
  }
  syncStartedAt = Date.now();
  syncAbort = new AbortController();
  return syncAbort.signal;
}

/**
 * For user-initiated whole-state operations (wipe, import, restore, force
 * push/pull): wait for this tab's in-flight sync to finish instead of returning
 * as if nothing happened — they used to return silently when a sync was running,
 * so e.g. an import on a slow phone connection did nothing and said nothing.
 * acquireSyncLock force-resets a lock older than SYNC_TIMEOUT_MS, so this ends.
 */
async function waitForSyncLock(): Promise<AbortSignal> {
  for (;;) {
    const signal = acquireSyncLock();
    if (signal) return signal;
    await new Promise((r) => setTimeout(r, 200));
  }
}

/**
 * Release the lock — only by its holder. After a force-reset (an operation over
 * SYNC_TIMEOUT_MS), the old operation's `finally` used to clear the NEW holder's
 * lock and abort controller: a third operation could then start alongside it,
 * and endSyncSession() could no longer abort it.
 */
function releaseSyncLock(signal: AbortSignal | null) {
  if (!signal || syncAbort?.signal !== signal) return;
  syncStartedAt = null;
  syncAbort = null;
}

/**
 * End this tab's sync session — called when a Paranoid vault locks. Aborts the
 * operation in flight, which stops at its next request or local write, so nothing
 * it already fetched lands on disk afterwards (unencrypted while locked, or inside
 * whichever vault is unlocked next); and drops the credentials and remote state
 * cached for flushOnHide. The sync lock is released by that operation's finally.
 */
/**
 * A syncing device pointed at another repository joins it as a new link: what it
 * knew of the old one goes (the pull cursor, the reset it last saw, the salt,
 * an unfinished password change, the highest version seen...). Carried over, the
 * device skipped the "this replaces what is here" question and the join,
 * merged the two repositories silently, adopted the new one's last reset as if
 * it had just happened, or sent a month-old repository's rows to the Trash.
 */
export async function forgetRepositorySyncState(): Promise<void> {
  const before = await db.syncMeta.get('sync-meta');
  endSyncSession();
  clearEncryptionKey();
  await db.syncMeta.put({ id: 'sync-meta', pendingChanges: false, conflictBaseSince: before?.conflictBaseSince });
}

export function endSyncSession(): void {
  syncAbort?.abort();
  cachedCreds = null;
  cachedChangelogSha = undefined;
  cachedRemoteEntries = [];
  cachedChangelogTimestamp = 0;
  probeChangelogEtag = null;
  probeSnapshotEtag = null;
  remoteLeftUnapplied = false;
}

// --- Scheduler functions ---

function clearSchedulerTimer() {
  pollGeneration++;
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = null;
  }
}

function getBackoffInterval(): number {
  // A rate limit: nothing before its reset.
  const paused = Math.max(0, pausedUntil - Date.now());
  // jitterInterval applies ±30% only in Paranoid Mode (else identity) so the idle
  // poll doesn't fire on a fixed grid that a network monitor can fingerprint.
  if (consecutiveErrors === 0) return Math.max(paused, jitterInterval(POLL_INTERVAL_MS));
  // Exponential backoff: 30s → 60s → 120s → 240s → 300s (cap at 5 min)
  return Math.max(paused, jitterInterval(Math.min(POLL_INTERVAL_MS * Math.pow(2, consecutiveErrors), 300_000)));
}

function isHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

// --- Conditional-GET idle probe (Paranoid-only steady-state poll) ---
// Cached ETags for the two synced files so the idle poll can ask "has anything
// changed?" with a cheap conditional GET (mostly 304s) instead of pulling full
// bodies every 30s. Reduces the wire footprint and doesn't burn rate limit.
let probeChangelogEtag: string | null = null;
let probeSnapshotEtag: string | null = null;
// The last sync could not apply everything it read (a merge gave up after local
// edits kept landing): the probe must not take "unchanged since" for "applied".
let remoteLeftUnapplied = false;

/**
 * Returns true when a full syncNow() is warranted — remote changed, a file is
 * absent, we have pending local pushes, or anything is uncertain. Returns false
 * only when BOTH changelog and snapshot are definitively the versions the last
 * successful sync applied (a 304 against the ETags it read, or a 200 whose sha
 * it already knows — this device's own push changes the changelog after that
 * sync read it) and nothing is pending, letting the idle tick skip the heavier
 * full sync. The default on any doubt is true, so this can only save work,
 * never lose changes.
 */
export async function cheapIdleProbe(): Promise<boolean> {
  try {
    const creds = await getCredentials();
    if (!creds) return false; // sync disabled / vault locked — a full sync would no-op too
    if ((await pendingEntryCount()) > 0) return true; // something to push
    if (remoteLeftUnapplied) return true; // what the last sync read is not all applied here
    const [cl, snap] = await Promise.all([
      getFileConditional(creds.pat, creds.repo, CHANGELOG_FILE, probeChangelogEtag),
      getFileConditional(creds.pat, creds.repo, SNAPSHOT_FILE, probeSnapshotEtag),
    ]);
    const lastSnapshotSha = (await db.syncMeta.get('sync-meta'))?.lastSnapshotSha;
    const applied = (file: ConditionalFile, sha: string | undefined) =>
      file.status === 'unchanged' || (file.status === 'ok' && !!sha && file.sha === sha);
    const changelogApplied = applied(cl, cachedChangelogSha);
    const snapshotApplied = applied(snap, lastSnapshotSha);
    // Remember an ETag only for content already applied. Keeping the ETag of a
    // change not yet applied made every later probe a 304 if the sync that
    // followed failed — and the device stopped pulling. A successful sync sets
    // the ETags of what it applied.
    if (changelogApplied && cl.status !== 'absent') probeChangelogEtag = cl.etag;
    if (snapshotApplied && snap.status !== 'absent') probeSnapshotEtag = snap.etag;
    return !(changelogApplied && snapshotApplied);
  } catch {
    return true; // any error → fall through to the real sync
  }
}

async function idlePollOnce(): Promise<void> {
  // Gate the full sync behind a cheap conditional-GET probe so the steady state
  // is two bodyless 304s rather than two full-body pulls. On every device: only
  // Paranoid ones did, and the others downloaded the whole snapshot every 30 s
  // while visible (~0.6 GB an hour at 5 MB).
  if (!(await cheapIdleProbe())) return;
  await syncNow();
}

function startIdlePoll() {
  clearSchedulerTimer();
  batchAccum = null;
  batchDeadline = null;
  schedulerState = 'idle';
  if (isHidden()) return; // the visibility handler restarts it
  const generation = pollGeneration;
  const current = () => generation === pollGeneration && schedulerState === 'idle' && !isHidden();
  schedulerTimer = setTimeout(async function poll() {
    if (!current()) return;
    await idlePollOnce();
    if (current()) schedulerTimer = setTimeout(poll, getBackoffInterval());
  }, getBackoffInterval());
}

async function onBatchTimerFired(batchSize: number) {
  const remaining = await syncNow(false, batchSize);
  if (remaining > 0) {
    // More entries to push — continue batching
    schedulerState = 'batching';
    schedulerTimer = setTimeout(() => onBatchTimerFired(BATCH_SIZE), jitterInterval(BATCH_INTERVAL_MS));
  } else {
    // All pushed — final pull then back to idle. Through the idle gate: in
    // Paranoid Mode that is a probe recognising our own push (no second full
    // download), and a full sync only if another device wrote meanwhile.
    await idlePollOnce();
    startIdlePoll();
  }
}

function scheduleIdleCheck() {
  clearSchedulerTimer();
  const now = Date.now();
  const idleSince = now - lastActivityAt;
  const deadline = batchDeadline!;

  if (idleSince >= IDLE_THRESHOLD_MS || now >= deadline) {
    batchDeadline = null;
    onBatchTimerFired(FIRST_BATCH_SIZE);
    return;
  }

  const nextIdleAt = lastActivityAt + IDLE_THRESHOLD_MS;
  const delay = Math.min(nextIdleAt - now, deadline - now);
  schedulerTimer = setTimeout(scheduleIdleCheck, delay);
}

function notifyLocalChange() {
  if (schedulerState === 'stopped') return;
  lastActivityAt = Date.now();
  if (schedulerState === 'idle') {
    clearSchedulerTimer();
    batchAccum = { pulled: 0, pushed: 0 };
    schedulerState = 'first-wait';
    batchDeadline = Date.now() + FIRST_BATCH_DELAY_MS;
    scheduleIdleCheck();
  }
  // If already in first-wait or batching, activity timestamp is updated above
}

export function scheduleSyncDebounced() {
  // Mark pending immediately so UI shows "Pending" before sync starts
  db.syncMeta.update('sync-meta', { pendingChanges: true });
  notifyLocalChange();
}

const KEEPALIVE_CONTENT_LIMIT = 45_000;

async function flushOnHide() {
  if (!cachedCreds || !cachedChangelogSha || !hasEncryptionKey()) return;
  // Skip flush if cached state is stale (>60s since last sync).
  // Data is safe in IndexedDB and will sync on next visibility change.
  if (Date.now() - cachedChangelogTimestamp > 60_000) return;
  try {
    const pending = await getPendingEntries();
    if (pending.length === 0) return;
    const encKey = getCachedEncryptionKey()!;
    const encrypted = await encryptChangeEntries(encKey, await withWriterBase(pending));
    const updatedChangelog = [...cachedRemoteEntries, ...encrypted];
    const content = JSON.stringify(updatedChangelog);
    // Browsers refuse a keepalive body over 64 KiB, and this one carries the
    // whole changelog base64-encoded (~1.37×): skip rather than fail unseen —
    // the entries are safe here and go with the next sync.
    if (content.length > KEEPALIVE_CONTENT_LIMIT) return;
    // Fire-and-forget PUT with keepalive — browser completes it after page suspends
    putFile(cachedCreds.pat, cachedCreds.repo, CHANGELOG_FILE, content, cachedChangelogSha, undefined, { keepalive: true })
      .catch((err) => recordError('sync.flushOnHide', err));
  } catch {
    // Best-effort — data is safe in local IndexedDB
  }
}

function handleVisibilityChange() {
  if (schedulerState === 'stopped') return;
  if (document.visibilityState === 'hidden') {
    clearSchedulerTimer();
    schedulerState = 'idle';
    flushOnHide(); // single keepalive PUT, no GETs needed
  } else {
    // Visible — skip sync if we synced recently, or while rate limited
    if (Date.now() - lastSyncCompletedAt < MIN_RESYNC_INTERVAL_MS || Date.now() < pausedUntil) {
      startIdlePoll();
      return;
    }
    const generation = pollGeneration;
    syncNow().then(() => { if (generation === pollGeneration) startIdlePoll(); });
  }
}

function handleOnline() {
  if (schedulerState === 'stopped' || Date.now() < pausedUntil) return;
  const generation = pollGeneration;
  syncNow().then(() => {
    if (generation === pollGeneration && schedulerState === 'idle') startIdlePoll();
  });
}

function onUserActivity() {
  lastActivityAt = Date.now();
}

export function startScheduler() {
  syncNow(); // initial pull on startup
  startIdlePoll();
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('online', handleOnline);
  document.addEventListener('pointerdown', onUserActivity, { passive: true });
  document.addEventListener('keydown', onUserActivity, { passive: true });
}

export function stopScheduler() {
  clearSchedulerTimer();
  schedulerState = 'stopped';
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  window.removeEventListener('online', handleOnline);
  document.removeEventListener('pointerdown', onUserActivity);
  document.removeEventListener('keydown', onUserActivity);
}

async function getCredentials() {
  const local = await db.localSettings.get('local');
  if (!local?.githubRepo || !local.syncEnabled) return null;
  // In Paranoid Mode the PAT lives only in the (encrypted) vault, available
  // in-memory while unlocked. Locked -> no PAT -> sync no-ops, which is the
  // desired gate. Non-paranoid devices keep reading it from localSettings.
  const pat = isParanoidFlagSet() ? getVaultSecrets()?.githubPat : local.githubPat;
  if (!pat) return null;
  return { pat, repo: local.githubRepo, deviceId: local.deviceId ?? 'unknown' };
}

export async function getLocalSnapshot(): Promise<SyncData> {
  return (await getLocalSnapshotWithPendingIds()).snapshot;
}

/**
 * The local state plus the ids of the pending changes it already reflects, read
 * in one transaction. A whole-snapshot upload may then clear exactly those: an
 * edit recorded after the read is not in the upload and must stay pending (they
 * used to be cleared wholesale, and such an edit never reached another device).
 */
const ROW_COLLECTIONS = ['taskLists', 'tasks', 'subtasks', 'sharedItems', 'mindmapFolders', 'mindmaps', 'mindmapNodes'] as const;
type RowCollection = typeof ROW_COLLECTIONS[number];

/**
 * A whole-snapshot upload (first upload, Force Push) never carries a row this
 * device could not read: its placeholder ("⚠︎ unreadable", no content, no field
 * timestamps) won the merge on every other device and replaced the good copy
 * there. Returns the rows without them, and which ids were left out.
 */
function dropUnreadableRows(data: SyncData): { data: SyncData; unreadable: Array<{ collection: RowCollection; id: string }> } {
  const unreadable: Array<{ collection: RowCollection; id: string }> = [];
  const out: SyncData = { ...data };
  for (const collection of ROW_COLLECTIONS) {
    const rows = (data[collection] ?? []) as Array<{ id: string; _decryptError?: boolean }>;
    if (!rows.some((r) => r._decryptError)) continue;
    (out as unknown as Record<string, unknown[]>)[collection] = rows.filter((r) => {
      if (r._decryptError) unreadable.push({ collection, id: r.id });
      return !r._decryptError;
    });
  }
  return { data: out, unreadable };
}

async function getLocalSnapshotWithPendingIds(): Promise<{ snapshot: SyncData; pendingIds: string[]; unreadable: Array<{ collection: RowCollection; id: string }> }> {
  const { taskLists, tasks, subtasks, sharedItems, mindmapFolders, mindmaps, mindmapNodes, pendingIds } = await db.transaction(
    'r',
    [db.taskLists, db.tasks, db.subtasks, db.sharedItems, db.mindmapFolders, db.mindmaps, db.mindmapNodes, db.changeLog],
    async () => ({
      taskLists: await db.taskLists.toArray(),
      tasks: await db.tasks.toArray(),
      subtasks: await db.subtasks.toArray(),
      sharedItems: await db.sharedItems.toArray(),
      mindmapFolders: await db.mindmapFolders.toArray(),
      mindmaps: await db.mindmaps.toArray(),
      mindmapNodes: await db.mindmapNodes.toArray(),
      pendingIds: await getPendingIds(),
    }),
  );
  const settings: Settings = {
    theme: (localStorage.getItem('gtd25-theme') as Settings['theme']) ?? 'system',
  };
  const pomodoroSettings = await db.pomodoroSettings.get('pomodoro') ?? undefined;
  const soundPresets = await db.soundPresets.toArray();
  const { data, unreadable } = dropUnreadableRows(withoutBase({
    syncVersion: SYNC_VERSION, taskLists, tasks, subtasks, sharedItems,
    mindmapFolders, mindmaps, mindmapNodes, settings,
    pomodoroSettings, soundPresets,
  }));
  return { snapshot: data, pendingIds, unreadable };
}

/**
 * Re-derive the sync key on demand from the STORED password and the last-seen
 * salt — no network fetch, no prompt. Heals the cache after its idle /
 * hidden-tab expiry (the salt deliberately survives those; see sync/crypto.ts),
 * so blob operations between syncs don't fail with NO_SYNC_KEY until a restart.
 * Null when the material isn't at hand (sync unconfigured, Paranoid vault
 * locked, or no salt seen yet this page-life — startup covers that via sync).
 */
export async function ensureEncryptionKey(): Promise<CryptoKey | null> {
  const cached = getCachedEncryptionKey();
  if (cached) return cached;
  const salt = getCachedSalt();
  if (!salt) return null;
  const local = await db.localSettings.get('local');
  const password = isParanoidFlagSet() ? getVaultSecrets()?.syncPassword : local?.encryptionPassword;
  if (!password) return null;
  const key = await deriveKey(password, salt);
  cacheEncryptionKey(key, salt);
  return key;
}

/**
 * Resolves the encryption key for a sync operation.
 * Encryption is ALWAYS required — returns CryptoKey or 'needs-password'.
 * Never returns null: sync cannot proceed without encryption.
 */
async function resolveEncryptionKey(
  remoteSalt?: string,
): Promise<CryptoKey | 'needs-password'> {
  const local = await db.localSettings.get('local');
  // Same split as the PAT: the sync password comes from the vault when paranoid.
  const localPassword = isParanoidFlagSet() ? getVaultSecrets()?.syncPassword : local?.encryptionPassword;

  // Check cached key
  if (hasEncryptionKey()) {
    const cachedSalt = getCachedSalt();
    if (remoteSalt && cachedSalt === remoteSalt) {
      return getCachedEncryptionKey()!;
    }
    if (!remoteSalt && localPassword) {
      // First-time encryption, cached key from previous setup still valid
      return getCachedEncryptionKey()!;
    }
    // Salt changed (password changed on another device) — clear cache
    clearEncryptionKey();
  }

  // No password available — prompt user
  if (!localPassword) {
    if (remoteSalt) {
      notifyPasswordNeeded(remoteSalt);
    } else {
      // No remote salt and no local password — user needs to set a password
      notifyPasswordNeeded('');
    }
    return 'needs-password';
  }

  // Derive key from password
  if (remoteSalt) {
    const key = await deriveKey(localPassword, remoteSalt);
    cacheEncryptionKey(key, remoteSalt);
    return key;
  }

  // No remote salt but local password set — first time encrypting. The salt this
  // page already used, if any (it outlives the key's idle expiry): a fresh one
  // here left whatever was pushed under the first unreadable to everyone. Else
  // the salt this repository last opened with: a remote that lost its snapshot
  // (Force Push, an import or a restore recreating it) keeps its key, and with
  // it its Shared Folder files and remote backups.
  const meta = await db.syncMeta.get('sync-meta');
  const knownSalt = meta?.encryptedRepo && meta.encryptedRepo === local?.githubRepo ? meta.encryptedSalt : undefined;
  const salt = getCachedSalt() ?? knownSalt ?? generateSyncSalt();
  const key = await deriveKey(localPassword, salt);
  cacheEncryptionKey(key, salt);
  return key;
}

async function migrateFromLegacy(pat: string, repo: string): Promise<{ data: SyncData; sha: string } | null> {
  // Check if legacy file exists and new files don't
  const [legacy, snapshot] = await Promise.all([
    getFile(pat, repo, LEGACY_FILE),
    getFile(pat, repo, SNAPSHOT_FILE),
  ]);

  if (!legacy || snapshot) return null;

  // Parse legacy data for the caller to encrypt and write
  const parsed = safeParseJson<SyncData>(legacy.data, 'legacy sync data');
  if (!parsed.ok) return null;
  // The caller deletes the legacy file once the new snapshot is written: deleted
  // here, first, a crash or a missing password in between lost it.
  return { data: parsed.value, sha: legacy.sha };
}

// --- Remote backup before migration ---
async function backupRemoteSnapshot(
  pat: string,
  repo: string,
  snapshotData: string,
  fromVersion: number,
) {
  try {
    const backupFile = `gtd25-snapshot-v${fromVersion}.backup.json`;
    // Replacing an existing backup needs its sha: without it every write after
    // the first was rejected (and swallowed below), so the "pre-overwrite"
    // backup kept whatever the FIRST force push / wipe had overwritten.
    const existing = await getFile(pat, repo, backupFile);
    await putFile(pat, repo, backupFile, snapshotData, existing?.sha);
    await pruneRemoteBackups(pat, repo);
  } catch (err) {
    console.warn('Failed to create remote backup:', err);
    recordError('sync.remoteBackup.create', err);
    // Non-critical — proceed with migration
  }
}

async function pruneRemoteBackups(pat: string, repo: string) {
  try {
    // Check for known backup files by trying versions 0..SYNC_VERSION
    const backupFiles: Array<{ path: string; version: number; sha: string }> = [];
    for (let v = 0; v <= SYNC_VERSION; v++) {
      const file = await getFile(pat, repo, `gtd25-snapshot-v${v}.backup.json`);
      if (file) {
        backupFiles.push({ path: `gtd25-snapshot-v${v}.backup.json`, version: v, sha: file.sha });
      }
    }

    // Sort by version descending, delete oldest beyond limit
    backupFiles.sort((a, b) => b.version - a.version);
    for (const old of backupFiles.slice(MAX_REMOTE_BACKUPS)) {
      try {
        await deleteFile(pat, repo, old.path, old.sha);
      } catch {
        // Non-critical
      }
    }
  } catch {
    // Non-critical — skip pruning
  }
}

/**
 * Linking a device that has never synced to a repository that already holds
 * data replaces this device's content with the repository's (the join path in
 * runSync). It must stay a replace, not a merge: a device can deliberately look
 * never-synced (Paranoid's secondary-passphrase re-init), and merging would
 * upload what was created there into the real repository. So the settings ask
 * before linking. Returns what would be replaced, or null when nothing would be.
 */
export async function contentReplacedByLinking(
  pat: string,
  repo: string,
  /** Moving a syncing device to another repository: it joins that one as a new link (see forgetRepositorySyncState). */
  movingRepo = false,
): Promise<{ lists: number; tasks: number; maps: number } | null> {
  if (!movingRepo && (await db.syncMeta.get('sync-meta'))?.lastPulledAt) return null;
  const [lists, tasks, maps] = await Promise.all([
    db.taskLists.filter((l) => !l.deletedAt).count(),
    db.tasks.filter((t) => !t.deletedAt).count(),
    db.mindmaps.filter((m) => !m.deletedAt).count(),
  ]);
  if (lists + tasks + maps === 0) return null;
  try {
    if (!(await getFile(pat, repo, SNAPSHOT_FILE))) return null; // empty repo: ours gets uploaded
  } catch {
    // Can't tell (offline, bad token): ask anyway rather than risk it.
  }
  return { lists, tasks, maps };
}

/**
 * The key a whole-snapshot replacement (wipe / import / backup restore) must
 * write with: the remote's current key, re-derived from the stored password when
 * the cache has expired (30 min idle / 5 min hidden) and checked against the
 * remote verifier. Null when it can't be had — the caller must then change
 * NOTHING, not even locally: these used to skip the remote write when the cache
 * was empty and still report success, leaving the other devices untouched.
 */
async function keyForRemoteReplace(
  creds: { pat: string; repo: string },
  signal: AbortSignal,
): Promise<{ encKey: CryptoKey; existing: { data: string; sha: string } | null } | null> {
  const existing = await getFile(creds.pat, creds.repo, SNAPSHOT_FILE, signal);
  const parsed = existing ? safeParseJson<SyncData>(existing.data, 'existing snapshot (replace key)') : null;
  const remote = parsed?.ok ? parsed.value : undefined;
  const encKey = await resolveEncryptionKey(remote?.encryptionSalt);
  if (encKey === 'needs-password') return null;
  if (remote?.encryptionVerifier && !(await checkVerifier(encKey, remote.encryptionVerifier))) return null;
  return { encKey, existing };
}

/**
 * After a wipe / import / backup restore has replaced the remote snapshot (stamped
 * with `wipedAt`), reset the changelog to empty — never delete it. Other devices
 * adopt the new snapshot through the wipedAt guard and then keep syncing through
 * this changelog. Deleting it (what older builds did) left a remote with a
 * snapshot and no changelog, which every device with data refuses to touch.
 */
async function resetRemoteChangelog(pat: string, repo: string, wipedAt: number, signal: AbortSignal): Promise<void> {
  // Never bytes the changelog has held before. GitHub's sha is the content's, so
  // a reset to "[]" got back the sha every compaction leaves, and a device that
  // had read "[]" before the reset could still append its pre-reset entries to it
  // (a push looks for a reset only on a 409) — applied over the reset everywhere.
  // Whitespace after the array keeps it valid JSON for every build; the reset's
  // own time, written in it as spaces and tabs, makes it unique.
  const content = `[]\n${wipedAt.toString(2).replace(/0/g, ' ').replace(/1/g, '\t')}`;
  for (let attempt = 1; ; attempt++) {
    const current = await getFile(pat, repo, CHANGELOG_FILE, signal);
    try {
      await putFile(pat, repo, CHANGELOG_FILE, content, current?.sha, signal);
      return;
    } catch (err) {
      // Another device pushed between our read and write: whatever it pushed
      // predates the reset, so read the new sha and reset again.
      if (!(err instanceof Error && err.message === 'CONFLICT') || attempt >= MAX_RETRIES) throw err;
    }
  }
}

const FORCE_PUSH_GUARD_MIN = 10;

/** Every row of an uploaded snapshot as a pushed change, for notePushedEntries. */
function snapshotAsPushed(snapshot: SyncData): ChangeEntry[] {
  const kinds: Array<[ChangeEntry['entityType'], Array<{ id: string; fieldTimestamps?: Record<string, number> }> | undefined]> = [
    ['taskList', snapshot.taskLists], ['task', snapshot.tasks], ['subtask', snapshot.subtasks],
    ['sharedItem', snapshot.sharedItems], ['mindmapFolder', snapshot.mindmapFolders],
    ['mindmap', snapshot.mindmaps], ['mindmapNode', snapshot.mindmapNodes],
  ];
  return kinds.flatMap(([entityType, rows]) => (rows ?? [])
    .filter((r) => r.fieldTimestamps)
    .map((r) => ({
      id: '', deviceId: '', timestamp: 0, entityType, entityId: r.id, operation: 'upsert' as const,
      data: { fieldTimestamps: r.fieldTimestamps } as Record<string, unknown>,
    })));
}

/**
 * First-time encryption of a changelog written in the clear: each entry still in
 * plaintext is encrypted — never one already carrying ciphertext. Encrypted again,
 * its `_enc` was replaced by the encryption of an empty record: the content gone.
 */
function encryptPlaintextEntries(key: CryptoKey, entries: ChangeEntry[]): Promise<ChangeEntry[]> {
  return Promise.all(entries.map(async (e) => (e.data?._enc !== undefined ? e : (await encryptChangeEntries(key, [e]))[0])));
}

/** Entries whose row predates `_base` get the implicit one (sync/conflicts.ts) before they leave. */
async function withWriterBase(entries: ChangeEntry[]): Promise<ChangeEntry[]> {
  const since = (await db.syncMeta.get('sync-meta'))?.conflictBaseSince ?? 0;
  return entries.map((e) => {
    if (!e.data) return e;
    // `_pushed` is this device's own; `_base` goes, filled in for an older row.
    const { _pushed: _mine, ...data } = e.data;
    return { ...e, data: data._base ? data : { ...data, _base: effectiveBase(data, since) } };
  });
}

/** Items that are not in the Trash — readable without decrypting (deletedAt is plaintext). */
function liveItemCount(data: SyncData): number {
  const live = (rows: Array<{ deletedAt?: number }> | undefined) => (rows ?? []).filter((r) => !r.deletedAt).length;
  return live(data.taskLists) + live(data.tasks) + live(data.subtasks) + live(data.sharedItems)
    + live(data.mindmapFolders) + live(data.mindmaps) + live(data.mindmapNodes);
}

/** The remote snapshot (decrypted) with its changelog folded in, minus what a reset superseded. */
async function remoteWithChangelog(
  creds: { pat: string; repo: string }, encKey: CryptoKey, encrypted: SyncData, signal?: AbortSignal,
): Promise<SyncData> {
  const plain = encrypted.encryptionSalt ? await decryptSyncData(encKey, encrypted) : { ...encrypted };
  const file = await getFile(creds.pat, creds.repo, CHANGELOG_FILE, signal);
  const parsed = file ? safeParseJson<ChangeEntry[]>(file.data, 'changelog (fold)') : null;
  const superseded = new Set(plain.supersededEntryIds ?? []);
  const entries = parsed?.ok && Array.isArray(parsed.value) ? parsed.value.filter((e) => !superseded.has(e.id)) : [];
  applyEntriesToSnapshot(plain, await decryptChangeEntries(encKey, entries, { allowPlaintext: !encrypted.encryptionSalt }));
  return plain;
}

/** This device's first upload, cut after its snapshot: marked, and the snapshot opens with our key. */
async function isOwnInterruptedUpload(snapshotJson: string, repo: string): Promise<boolean> {
  const meta = await db.syncMeta.get('sync-meta');
  if (!meta?.initialUploadAt || meta.initialUploadRepo !== repo) return false;
  const parsed = safeParseJson<SyncData>(snapshotJson, 'snapshot (own upload)');
  if (!parsed.ok || !parsed.value.encryptionSalt || !parsed.value.encryptionVerifier) return false;
  const key = await resolveEncryptionKey(parsed.value.encryptionSalt);
  return key !== 'needs-password' && checkVerifier(key, parsed.value.encryptionVerifier);
}

/** The file a sync-password change in progress leaves on the remote (see key-rotation). */
export const ROTATION_MARKER_FILE = 'gtd25-key-rotation.json';

/**
 * Whether what this device would encrypt now opens on the remote: no
 * sync-password change in progress, and the remote snapshot still under the
 * cached key. A device that has not noticed a change yet (its next sync would)
 * used to upload a shared file, or write a backup tier, under the old key —
 * unreadable to everyone once the change finished. A conditional GET against
 * the last sync's ETag (a free 304) in the usual case. Errors say yes: the
 * write that follows fails on its own if the network is down.
 */
// A password change takes seconds to minutes. A mark older than this was left by
// one that stopped (and whose device may never come back).
const ABANDONED_ROTATION_MS = 60 * 60_000;

/**
 * Whether the remote's rotation mark still stops new encrypted writes. Only the
 * device that started a change used to clear its mark, or show the Settings
 * banner that finishes or forgets it: when that device was gone, every other
 * device had its Shared Folder uploads and remote backups blocked for good. An
 * abandoned mark is now settled here — removed if its change committed (the key
 * in use is its key), else pinned on this device too, so the banner shows here.
 */
function parseRotationMark(data: string): { newSalt: string; newVerifier: string; startedAt: number } | null {
  try {
    const v = JSON.parse(data) as { newSalt?: unknown; newVerifier?: unknown; startedAt?: unknown } | null;
    return v && typeof v.newSalt === 'string' && typeof v.newVerifier === 'string' && typeof v.startedAt === 'number'
      ? { newSalt: v.newSalt, newVerifier: v.newVerifier, startedAt: v.startedAt }
      : null;
  } catch {
    return null;
  }
}

async function rotationMarkStillBlocks(creds: { pat: string; repo: string }, mark: { data: string; sha: string }): Promise<boolean> {
  const pin = parseRotationMark(mark.data);
  if (!pin) return true; // not ours to judge
  if (Date.now() - pin.startedAt < ABANDONED_ROTATION_MS) return true; // a change in progress somewhere
  const key = getCachedEncryptionKey();
  if (key && pin.newSalt === getCachedSalt() && await checkVerifier(key, pin.newVerifier)) {
    await deleteFile(creds.pat, creds.repo, ROTATION_MARKER_FILE, mark.sha)
      .catch((err) => recordError('sync.rotationMarkLeftover', err));
    return false;
  }
  const meta = await db.syncMeta.get('sync-meta');
  if (meta && meta.keyRotation?.newSalt !== pin.newSalt) {
    await db.syncMeta.update('sync-meta', { keyRotation: pin });
  }
  return true;
}

export async function remoteKeyIsCurrent(): Promise<boolean> {
  try {
    const creds = await getCredentials();
    if (!creds) return false;
    const mark = await getFile(creds.pat, creds.repo, ROTATION_MARKER_FILE);
    if (mark && await rotationMarkStillBlocks(creds, mark)) return false;
    const snap = await getFileConditional(creds.pat, creds.repo, SNAPSHOT_FILE, probeSnapshotEtag);
    if (snap.status !== 'ok') return true;
    const parsed = safeParseJson<SyncData>(snap.data, 'snapshot (key check)');
    return !parsed.ok || !parsed.value.encryptionSalt || parsed.value.encryptionSalt === getCachedSalt();
  } catch {
    return true;
  }
}

/**
 * Rewrite the remote changelog under `newKey`: entries already under it are
 * kept, entries under `oldKey` re-encrypted, any other dropped (nobody can read
 * them). A key rotation used to empty it at the commit point, discarding what
 * other devices pushed while the shared files were being re-encrypted — those
 * devices had already cleared the entries as pushed, so nobody else ever got
 * them. Re-applying an entry the snapshot already reflects is a no-op. Retried
 * on a concurrent write; idempotent, so a resumed rotation may run it again.
 */
export async function rekeyRemoteChangelog(
  pat: string, repo: string, oldKey: CryptoKey, newKey: CryptoKey, signal?: AbortSignal,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const file = await getFile(pat, repo, CHANGELOG_FILE, signal);
    const parsed = file ? safeParseJson<ChangeEntry[]>(file.data, 'changelog (re-key)') : null;
    const entries = parsed?.ok && Array.isArray(parsed.value) ? parsed.value : [];
    const underNew = await decryptChangeEntries(newKey, entries.filter((e) => e.operation !== 'delete'));
    const newIds = new Set(underNew.map((e) => e.id));
    const underOld = await decryptChangeEntries(oldKey, entries.filter((e) => e.operation !== 'delete' && !newIds.has(e.id)));
    const readable = new Map([...underNew, ...underOld].map((e) => [e.id, e]));
    const kept = entries.filter((e) => e.operation === 'delete' || readable.has(e.id)).map((e) => readable.get(e.id) ?? e);
    let content = JSON.stringify(await encryptChangeEntries(newKey, kept));
    // Never the bytes it had: GitHub's sha is the content's, so an empty "[]"
    // rewritten as "[]" kept its sha, and a device still on the old key could
    // PUT old-key entries onto it with the sha it had cached — unreadable to all.
    if (file && file.data.trim() === content) content += '\n';
    try {
      await putFile(pat, repo, CHANGELOG_FILE, content, file?.sha, signal);
      return;
    } catch (err) {
      if (!(err instanceof Error && err.message === 'CONFLICT') || attempt >= MAX_RETRIES) throw err;
    }
  }
}

/**
 * One sync at a time across the WHOLE app, not just this tab. Two tabs share one
 * IndexedDB, so both read the same pending changelog and would push the same
 * entries twice — the remote survives it (entries are id-keyed and applying them
 * is idempotent) but it burns API calls and can trip the 409 retry. Web Locks are
 * released by the browser when a tab crashes or closes, so a wedged tab can't
 * hold sync hostage; where they are unavailable this falls back to the per-tab
 * lock inside runSync, i.e. exactly the old behaviour.
 */
export { SYNC_LOCK_NAME };

export async function syncNow(manual = false, pushLimit?: number): Promise<number> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  const result = locks
    ? await locks.request(
        SYNC_LOCK_NAME,
        { ifAvailable: true },
        // null = another tab is mid-sync. Skip, same as a busy in-tab lock: our
        // changes are in the shared changelog, so that tab pushes them for us.
        async (lock) => (lock ? runSync(manual, pushLimit) : -1),
      )
    : await runSync(manual, pushLimit);
  // Any response we just made carried the server's clock; act on what it said.
  warnIfClockSkewed();
  return result;
}

async function runSync(manual = false, pushLimit?: number): Promise<number> {
  // Rate limited: automatic syncs wait for the reset (GitHub may block a client
  // that keeps calling while limited); a sync the user asked for still goes.
  if (!manual && Date.now() < pausedUntil) return -1;
  const signal = acquireSyncLock();
  if (!signal) return -1;

  // Skip network calls when offline
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    releaseSyncLock(signal);
    return -1;
  }


  try {
    const creds = await getCredentials();
    if (!creds) return -1;

    reportProgress('connecting', 'Connecting...', 0.1);

    // Legacy migration (checked until done, then never again)
    let legacy: { data: SyncData; sha: string } | null = null;
    if (!legacyChecked) {
      legacy = await migrateFromLegacy(creds.pat, creds.repo);
      if (!legacy) {
        legacyChecked = true;
        localStorage.setItem('gtd25-legacy-checked', '1');
      }
    }
    if (legacy) {
      const legacyData = legacy.data;
      const legacyPendingIds = await getPendingIds();
      // Encrypt and write as new snapshot
      const encKey = await resolveEncryptionKey();
      if (encKey === 'needs-password') return -1;
      const salt = getCachedSalt()!;
      legacyData.syncVersion = SYNC_VERSION;
      legacyData.encryptionSalt = salt;
      legacyData.encryptionVerifier = await createVerifier(encKey);
      const encrypted = await encryptSyncData(encKey, legacyData);
      await putFile(creds.pat, creds.repo, SNAPSHOT_FILE, JSON.stringify(encrypted), undefined, signal);
      await putFile(creds.pat, creds.repo, CHANGELOG_FILE, '[]', undefined, signal);
      try {
        await deleteFile(creds.pat, creds.repo, LEGACY_FILE, legacy.sha);
      } catch {
        // Non-critical, leave it: with a snapshot present it is never read again
      }
      legacyChecked = true;
      localStorage.setItem('gtd25-legacy-checked', '1');
      await clearEntriesByIds(legacyPendingIds);
      await db.syncMeta.update('sync-meta', {
        lastPulledAt: Date.now(),
        lastPushedAt: Date.now(),
        pendingChanges: (await pendingEntryCount()) > 0,
      });
      lastSyncCompletedAt = Date.now();
      reportProgress('done', 'Sync complete', 1.0);
      toast('Migrated sync data to new format', 'success');
      return 0;
    }

    // Fetch changelog and snapshot in parallel
    const [remoteChangelogFile, remoteSnapshotFile] = await Promise.all([
      getFile(creds.pat, creds.repo, CHANGELOG_FILE, signal),
      getFile(creds.pat, creds.repo, SNAPSHOT_FILE, signal),
    ]);
    let remoteEntries: ChangeEntry[] = [];
    let changelogSha = remoteChangelogFile?.sha;
    let hasRemoteChangelog = !!remoteChangelogFile;

    // Older builds DELETED the changelog after a wipe / import / backup restore,
    // leaving a snapshot stamped with wipedAt and no changelog — a state every
    // device with data then refused to sync from ("Remote data corrupted").
    // Recreate it empty; the wipedAt guard below decides who adopts the reset.
    if (remoteSnapshotFile && !remoteChangelogFile) {
      const resetCheck = safeParseJson<SyncData>(remoteSnapshotFile.data, 'remote snapshot (reset check)');
      if (resetCheck.ok && resetCheck.value.wipedAt) {
        changelogSha = await putFile(creds.pat, creds.repo, CHANGELOG_FILE, '[]', undefined, signal);
        hasRemoteChangelog = true;
      }
    }

    if (remoteChangelogFile) {
      const parsed = parseChangelog(remoteChangelogFile.data, 'remote changelog');
      if (!parsed) return refuseUnreadableChangelog(manual);
      remoteEntries = parsed;
    }

    // A changelog without its snapshot, in a repository that was encrypted: the
    // snapshot was deleted (by hand, or by whoever can write the repository), or
    // an older build's first sync from an empty device never got to upload one
    // and its entries' salt died with that page. Taken for a first encryption,
    // this device minted a new salt, re-encrypted those entries' ciphertext as
    // empty records and compacted the shells into a new snapshot — their content
    // gone on every device. Nothing is written; Force Push recreates it.
    if (!remoteSnapshotFile && hasRemoteChangelog) {
      const meta = await db.syncMeta.get('sync-meta');
      if (meta?.encryptedRepo === creds.repo || remoteEntries.some((e) => e.data?._enc !== undefined)) {
        recordSyncMessage('missingSnapshot', 'Remote has a changelog but no snapshot; refusing to touch it');
        reportError('Remote is incomplete', {
          category: 'corrupt-remote',
          message: 'The remote has no snapshot. Nothing was changed — use Force Push to recreate it from this device\'s data.',
        });
        if (manual) toast('Remote is missing its snapshot — nothing was changed', 'error');
        return -1;
      }
    }

    reportProgress('pulling', 'Fetching changes...', 0.4);

    // Force compaction when changelog is oversized
    if (remoteEntries.length > MAX_CHANGELOG_ENTRIES && Date.now() - compactionFailedAt >= COMPACTION_RETRY_MS) {
      const snapshotForKey = remoteSnapshotFile ? safeParseJson<SyncData>(remoteSnapshotFile.data, 'remote snapshot (compaction key)') : null;
      const encResult = await resolveEncryptionKey(snapshotForKey?.ok ? snapshotForKey.value.encryptionSalt : undefined);
      if (encResult !== 'needs-password') {
        reportProgress('compacting', 'Compacting oversized changelog...', 0.35);
        await compactSnapshot(creds.pat, creds.repo, encResult);
        // Re-fetch after compaction
        const freshChangelog = await getFile(creds.pat, creds.repo, CHANGELOG_FILE, signal);
        if (freshChangelog) {
          const freshEntries = parseChangelog(freshChangelog.data, 'remote changelog (post-compaction)');
          if (!freshEntries) return refuseUnreadableChangelog(manual);
          remoteEntries = freshEntries;
          changelogSha = freshChangelog.sha;
        } else {
          remoteEntries = [];
          changelogSha = undefined;
        }
      }
    }

    // Nothing on the remote yet — or only the empty changelog that a first sync
    // from a device with no data leaves: this device's state becomes the
    // snapshot. (That changelog used to be taken for an existing repository, and
    // the first edits were pushed as entries under a salt that lived only in the
    // page — if the compaction meant to upload it never ran, they were lost.)
    if (!remoteSnapshotFile && (!hasRemoteChangelog || remoteEntries.length === 0)) {
      const local = await getLocalSnapshotWithPendingIds();
      let localData = local.snapshot;
      // Any collection counts: a device holding only mind maps or shared items
      // cleared their pending entries below with nothing uploaded.
      const hasData = [localData.taskLists, localData.tasks, localData.subtasks, localData.sharedItems,
        localData.mindmapFolders, localData.mindmaps, localData.mindmapNodes].some((rows) => (rows?.length ?? 0) > 0);
      if (hasData) {
        // Encryption is always required
        const encKey = await resolveEncryptionKey();
        if (encKey === 'needs-password') return -1;
        const salt = getCachedSalt()!;
        localData.encryptionSalt = salt;
        localData.encryptionVerifier = await createVerifier(encKey);
        localData = await encryptSyncData(encKey, localData);
        const snapshotContent = JSON.stringify(localData);
        // Marked first: cut between the snapshot and the changelog, the next
        // sync recognises its own upload and finishes it (see below).
        await db.syncMeta.update('sync-meta', { initialUploadAt: Date.now(), initialUploadRepo: creds.repo });
        await putFile(creds.pat, creds.repo, SNAPSHOT_FILE, snapshotContent, undefined, signal);
      }
      if (!hasRemoteChangelog) await putFile(creds.pat, creds.repo, CHANGELOG_FILE, '[]', undefined, signal);
      await clearEntriesByIds(local.pendingIds);
      if (hasData) await notePushedEntries(snapshotAsPushed(local.snapshot));
      await db.syncMeta.update('sync-meta', {
        lastPulledAt: Date.now(),
        lastPushedAt: Date.now(),
        lastWipeSeenAt: 0,
        pendingChanges: (await pendingEntryCount()) > 0,
        initialUploadAt: undefined,
        initialUploadRepo: undefined,
      });
      noteSyncSucceeded();
      reportProgress('done', 'Sync complete', 1.0);
      if (manual) toast('Initial sync complete', 'success');
      return 0;
    }

    // Snapshot but no changelog: adopt the remote wholesale — ONLY when there is
    // nothing here to lose. This branch clears the local tables and drops the
    // pending changelog, so taking it with local data present (a deleted or
    // never-created gtd25-changelog.json, a repo restored from a snapshot, an
    // interrupted first setup) silently destroyed unpushed work. Refuse instead:
    // both sides keep everything and the user resolves it deliberately with
    // "Pull from remote" or a normal push.
    if (remoteSnapshotFile && !hasRemoteChangelog) {
      const local = await getLocalSnapshot();
      const hasLocalData = local.taskLists.length > 0 || local.tasks.length > 0 ||
        local.subtasks.length > 0 || (local.mindmaps?.length ?? 0) > 0 ||
        (local.sharedItems?.length ?? 0) > 0;
      if (hasLocalData && await isOwnInterruptedUpload(remoteSnapshotFile.data, creds.repo)) {
        // This device's first upload, cut after its snapshot: finish it. The
        // snapshot holds this device's data, so the normal sync below only
        // pushes what was edited since.
        changelogSha = await putFile(creds.pat, creds.repo, CHANGELOG_FILE, '[]', undefined, signal);
        hasRemoteChangelog = true;
        await db.syncMeta.update('sync-meta', { initialUploadAt: undefined, initialUploadRepo: undefined, lastPulledAt: Date.now() });
      } else if (hasLocalData) {
        recordSyncMessage(
          'missingChangelog',
          'Remote has a snapshot but no changelog; refusing to replace local data',
        );
        reportError('Remote is incomplete', {
          category: 'corrupt-remote',
          message: 'The remote has a snapshot but no changelog. Nothing was changed — ' +
            'use Force Push to replace it with this device\'s data, or Force Pull if the remote is the copy you want.',
        });
        if (manual) toast('Remote is missing its changelog — nothing was changed', 'error');
        return -1;
      }
    }
    if (remoteSnapshotFile && !hasRemoteChangelog) {
      // Snapshot exists but no changelog — apply snapshot then create empty changelog
      const snapshotParsed = safeParseJson<SyncData>(remoteSnapshotFile.data, 'remote snapshot (bootstrap)');
      if (!snapshotParsed.ok) {
        reportError('Remote data corrupted', { category: 'corrupt-remote', message: 'Remote data corrupted' });
        toast('Remote data corrupted — cannot sync', 'error');
        return -1;
      }
      let snapshot = snapshotParsed.value;

      // Decrypt (encryption is always required for sync)
      const encKey = await resolveEncryptionKey(snapshot.encryptionSalt);
      if (encKey === 'needs-password') return -1;
      if (snapshot.encryptionSalt) {
        const ok = await checkVerifier(encKey, snapshot.encryptionVerifier ?? '');
        if (!ok) {
          clearEncryptionKey();
          notifyPasswordNeeded(snapshot.encryptionSalt, { keyChanged: true });
          return -1;
        }
        snapshot = await decryptSyncData(encKey, snapshot);
      }

      // The changelog first: created after the local tables were replaced, a
      // failure in between left a device with data and a remote it refused.
      // (Not once the session has ended — a lock — mid-fetch.)
      signal.throwIfAborted();
      await putFile(creds.pat, creds.repo, CHANGELOG_FILE, '[]', undefined, signal);
      await replaceLocalEntitiesFromSnapshot(snapshot, {
        clearPendingIds: await getPendingIds(),
        pomodoroSettings: snapshot.pomodoroSettings,
        soundPresets: snapshot.soundPresets,
        syncMeta: { lastPulledAt: Date.now(), lastWipeSeenAt: snapshot.wipedAt ?? 0 },
      });
      noteSyncSucceeded();
      reportProgress('done', 'Sync complete', 1.0);
      if (manual) toast('Synced from remote', 'success');
      return 0;
    }

    // Both files exist but this device has never synced — delegate to forcePull
    if (remoteSnapshotFile && hasRemoteChangelog) {
      const syncMeta = await db.syncMeta.get('sync-meta');
      if (!syncMeta?.lastPulledAt && await isOwnInterruptedUpload(remoteSnapshotFile.data, creds.repo)) {
        // This device's own first upload, whose changelog write landed with its
        // reply lost: the remote is what it uploaded, so it carries on syncing. A
        // pull here replaced what was edited since with the uploaded state, and
        // dropped those changes before they were ever pushed.
        await db.syncMeta.update('sync-meta', { initialUploadAt: undefined, initialUploadRepo: undefined, lastPulledAt: Date.now() });
      } else if (!syncMeta?.lastPulledAt) {
        releaseSyncLock(signal);
        // This sync already holds the cross-tab lock. Its failure is the sync's:
        // backoff, one toast per failure streak, a rate limit's pause.
        await forcePullHoldingLock(1, { fromSync: true });
        const afterPull = await db.syncMeta.get('sync-meta');
        if (!afterPull?.lastPulledAt) return -1;
        if (manual) toast('Synced from remote', 'success');
        return 0;
      }
    }

    // --- Version check on remote snapshot ---
    const superseded = new Set<string>();
    const compacted = new Set<string>();
    let remoteSalt: string | undefined;
    let remoteVersion: number | undefined;
    let remoteWipedAt: number | undefined;
    let remoteVersionWentBack = false;
    if (remoteSnapshotFile) {
      const versionParsed = safeParseJson<SyncData>(remoteSnapshotFile.data, 'remote snapshot (version check)');
      if (!versionParsed.ok) {
        reportError('Remote data corrupted', { category: 'corrupt-remote', message: 'Remote data corrupted' });
        toast('Remote data corrupted — cannot sync', 'error');
        return -1;
      }
      const snapshotData = versionParsed.value;
      remoteVersion = snapshotData.syncVersion;
      remoteSalt = snapshotData.encryptionSalt;
      remoteWipedAt = snapshotData.wipedAt;
      for (const id of compactedIdsOf(snapshotData)) compacted.add(id);
      // Entries a reset replaced are never applied, pushed back or cached.
      for (const id of snapshotData.supersededEntryIds ?? []) superseded.add(id);
      remoteEntries = remoteEntries.filter((e) => !superseded.has(e.id));

      if (!isCompatibleVersion(remoteVersion)) {
        // Remote is ahead — block sync, notify UI
        recordSyncMessage('versionIncompatible', `Remote sync version ${remoteVersion ?? 'unknown'} requires a newer app version`);
        notifyVersionIncompatible();
        reportError('Update required', { category: 'update-required', message: 'Remote data requires a newer app version' });
        if (manual) toast('Remote data requires a newer app version', 'error');
        return -1;
      }

      const meta = await db.syncMeta.get('sync-meta');
      // This repository was encrypted when this device last opened it. Without a
      // salt now, it was stripped by whoever can write it: taken for a first
      // encryption, this device used to re-encrypt the ciphertext shells as empty
      // records and push them — the content gone on every device.
      if (!remoteSalt && meta?.encryptedRepo === creds.repo) {
        recordSyncMessage('encryptionMissing', 'The repository no longer carries its encryption salt');
        reportError('Repository encryption missing', { category: 'corrupt-remote', message: 'The repository is no longer marked as encrypted — it may have been tampered with' });
        toast('Sync stopped: the repository is no longer marked as encrypted. It may have been tampered with.', 'error');
        return -1;
      }
      // syncVersion only ever goes up. Lower than seen before was set back by
      // hand — to let an older build in, which would write newer encrypted
      // fields in the clear. Its snapshot is migrated up again, but not kept as
      // a migration backup (it may hold what such a build wrote).
      remoteVersionWentBack = (remoteVersion ?? 0) < (meta?.maxSyncVersionSeen ?? 0);
      if (remoteVersionWentBack) {
        recordSyncMessage('versionWentBack', `Remote sync version went back to ${remoteVersion ?? 'none'}`);
        reportError('Repository version went back', { category: 'corrupt-remote', message: 'The repository\'s sync version was lowered — it may have been tampered with' });
      }
    }

    // --- wipedAt guard: adopt a wipe / import / backup restore made elsewhere ---
    // The reset replaced the remote snapshot; this device replaces its local data
    // with it once, then carries on with a normal sync below, which applies what
    // other devices pushed after the reset and pushes our own post-reset edits.
    if (remoteWipedAt && remoteSnapshotFile) {
      const syncMeta = await db.syncMeta.get('sync-meta');
      const lastPulledAt = syncMeta?.lastPulledAt;
      const seen = syncMeta?.lastWipeSeenAt;
      // By identity: every sync records the reset of the snapshot it read (0 for
      // none), so a reset not recorded here is news, whatever the clocks say.
      // Comparing wipedAt (the resetting device's clock, read before its upload)
      // with lastPulledAt (this device's, set when a sync ENDS) missed, for good, a
      // reset that landed while a sync was under way here — or one made within a
      // clock skew of the last sync. Only a device that never recorded one (an
      // older build's metadata) still falls back to the clocks, once.
      const unseen = seen === undefined ? (!lastPulledAt || remoteWipedAt > lastPulledAt) : seen !== remoteWipedAt;
      if (unseen) {
        const encResult = await resolveEncryptionKey(remoteSalt);
        if (encResult === 'needs-password') return -1;
        const encKey = encResult;

        // Verify password
        if (remoteSalt) {
          const snapshotData = safeParseJson<SyncData>(remoteSnapshotFile.data, 'remote snapshot (wipedAt verifier)');
          if (snapshotData.ok && snapshotData.value.encryptionVerifier) {
            const ok = await checkVerifier(encKey, snapshotData.value.encryptionVerifier);
            if (!ok) {
              clearEncryptionKey();
              notifyPasswordNeeded(remoteSalt, { keyChanged: true });
              return -1;
            }
          }
        }

        const wipeParsed = safeParseJson<SyncData>(remoteSnapshotFile.data, 'remote snapshot (wipedAt bootstrap)');
        if (!wipeParsed.ok) {
          reportError('Remote data corrupted', { category: 'corrupt-remote', message: 'Remote data corrupted' });
          return -1;
        }
        const remoteState = remoteSalt ? await decryptSyncData(encKey, wipeParsed.value) : wipeParsed.value;

        // Edits this device made after the reset survive it (folded into the
        // adopted state, and still pending); older pending changes are what the
        // reset replaced. One transaction: cut short, nothing is half-adopted.
        // A local safety copy first, since everything here is replaced wholesale.
        // The pending changes are read after it, and the replace refuses if one
        // was recorded since: an edit made while the copy was taken was
        // overwritten here, though still pushed.
        await createLocalBackup();
        let adopted = false;
        for (let attempt = 1; attempt <= 3 && !adopted; attempt++) {
          const pending = await getPendingEntries();
          const postReset = pending.filter((e) => e.timestamp > remoteWipedAt);
          // The remote state, before this device's own edits go on top.
          const snapshot = withOwnBase(withoutBase(structuredClone(remoteState)));
          applyEntriesToSnapshot(snapshot, postReset);
          try {
            await replaceLocalEntitiesFromSnapshot(snapshot, {
              keepBase: true,
              pendingBefore: new Set(pending.map((e) => e.id)),
              clearPendingIds: pending.filter((e) => e.timestamp <= remoteWipedAt).map((e) => e.id),
              pomodoroSettings: snapshot.pomodoroSettings,
              soundPresets: snapshot.soundPresets,
              syncMeta: { lastWipeSeenAt: remoteWipedAt },
            });
            adopted = true;
          } catch (err) {
            if (!(err instanceof ReplaceRacedError)) throw err;
          }
        }
        if (!adopted) {
          recordSyncMessage('adoptReset.raced', 'Local edits kept landing while adopting a reset; the next sync tries again');
          return -1;
        }
      }
    }

    // Resolve encryption key (always required)
    const encResult = await resolveEncryptionKey(remoteSalt);
    if (encResult === 'needs-password') return -1;
    const encKey = encResult;

    // Verify password against remote verifier
    if (remoteSalt && remoteSnapshotFile) {
      const verifierParsed = safeParseJson<SyncData>(remoteSnapshotFile.data, 'remote snapshot (verifier)');
      if (verifierParsed.ok && verifierParsed.value.encryptionVerifier) {
        const ok = await checkVerifier(encKey, verifierParsed.value.encryptionVerifier);
        if (!ok) {
          // The saved password no longer opens the repository: prompt, and keep it
          // (a forged verifier used to make every device delete its own).
          clearEncryptionKey();
          notifyPasswordNeeded(remoteSalt, { keyChanged: true });
          return -1;
        }
        await rememberEncryptedRepo(creds.repo, remoteSalt);
      }
    }

    // Migrate remote snapshot if needed (after encryption is resolved)
    if (remoteSnapshotFile && needsMigration(remoteVersion)) {
      reportProgress('applying', 'Migrating data...', 0.45);
      if (!remoteVersionWentBack) await backupRemoteSnapshot(creds.pat, creds.repo, remoteSnapshotFile.data, remoteVersion ?? 0);
      // Decrypt → migrate → re-encrypt → write
      const migParsed = safeParseJson<SyncData>(remoteSnapshotFile.data, 'remote snapshot (migration)');
      if (!migParsed.ok) {
        reportError('Remote data corrupted', { category: 'corrupt-remote', message: 'Remote data corrupted' });
        return -1;
      }
      let snapshotData = migParsed.value;
      if (remoteSalt) {
        snapshotData = await decryptSyncData(encKey, snapshotData);
      }
      const migrated = runRemoteMigrations(snapshotData, remoteVersion ?? 0, SYNC_VERSION);
      migrated.encryptionSalt = getCachedSalt()!;
      migrated.encryptionVerifier = await createVerifier(encKey);
      const encrypted = await encryptSyncData(encKey, migrated);
      await putFile(creds.pat, creds.repo, SNAPSHOT_FILE, JSON.stringify(encrypted), remoteSnapshotFile.sha, signal);
    }
    if (remoteSnapshotFile) await rememberSyncVersion();

    reportProgress('applying', 'Applying changes...', 0.6);

    // Filter out our own entries and apply remote ones (decrypt encrypted entries)
    let foreignEntries = remoteEntries.filter((e) => e.deviceId !== creds.deviceId);
    foreignEntries = await decryptChangeEntries(encKey, foreignEntries, { allowPlaintext: !remoteSalt });
    // Count only entries not seen in the previous sync cycle
    const previousForeignIds = new Set(
      cachedRemoteEntries.filter((e) => e.deviceId !== creds.deviceId).map((e) => e.id),
    );
    const newlyPulledCount = foreignEntries.filter((e) => !previousForeignIds.has(e.id)).length;

    // Pending changes the remote already has: a keepalive flush, or a push whose
    // reply was lost, left them pending here. Recognised before anything is
    // merged, so the conflict check knows what the remote has from this device
    // (`_pushed`) — recognised after the snapshot's merge, they raised a conflict
    // against this device's own earlier value. Found in the changelog (only a copy
    // that opens under the repository's key counts: a keepalive PUT that landed
    // across a key rotation left old-key copies nobody can read, and clearing the
    // originals lost those edits), or folded into the snapshot by a compaction
    // (compactedEntryIds): pushed again, such an old change also brought back the
    // discussion notes deleted since.
    const pendingIdSet = new Set(await getPendingIds()); // keys only: nothing decrypted
    if (pendingIdSet.size > 0) {
      const remoteCopies = remoteEntries.filter((e) => pendingIdSet.has(e.id));
      const readable = remoteCopies.length > 0
        ? await decryptChangeEntries(encKey, remoteCopies, { allowPlaintext: !remoteSalt })
        : [];
      const delivered = [...new Set([...readable.map((e) => e.id), ...[...compacted].filter((id) => pendingIdSet.has(id))])];
      if (delivered.length > 0) {
        const dupes = (await db.changeLog.bulkGet(delivered)).filter((e): e is ChangeEntry => !!e);
        await clearEntriesByIds(delivered);
        await notePushedEntries(dupes);
      }
    }

    // False when a merge gave up (local edits kept landing): the entries are
    // applied again by the next sync, which the idle probe must then not skip.
    let allApplied = true;
    if (foreignEntries.length > 0) {
      allApplied = await applyRemoteEntries(foreignEntries);
    }

    // Reconcile with snapshot whenever its SHA changes to catch entities
    // absorbed by compaction while this device was offline or between syncs.
    // What it brings in counts as pulled too (the indicator showed only "↑").
    let pulledFromSnapshot = 0;
    // The snapshot this run has fully reconciled (null: not yet — see below).
    const metaBefore = await db.syncMeta.get('sync-meta');
    let reconciledSnapshotSha = metaBefore?.lastSnapshotSha ?? null;
    // Away longer than tombstones last (see trashRowsDeletedWhileAway): noted
    // before anything else, so the sweep is retried until it is done even though
    // this sync moves lastPulledAt on.
    let awaySweepFrom = metaBefore?.awaySweepFrom;
    if (!awaySweepFrom && metaBefore?.lastPulledAt && Date.now() - metaBefore.lastPulledAt > TOMBSTONE_RETENTION_MS) {
      awaySweepFrom = metaBefore.lastPulledAt;
      await db.syncMeta.update('sync-meta', { awaySweepFrom });
    }
    let reconcileSnapshot: SyncData | null = null;
    const decryptedRemoteSnapshot = async (): Promise<SyncData | null> => {
      if (!reconcileSnapshot && remoteSnapshotFile) {
        const parsedSnapshot = safeParseJson<SyncData>(remoteSnapshotFile.data, 'snapshot (reconcile)');
        if (parsedSnapshot.ok) {
          reconcileSnapshot = remoteSalt ? await decryptSyncData(encKey, parsedSnapshot.value) : parsedSnapshot.value;
        }
      }
      return reconcileSnapshot;
    };
    if (remoteSnapshotFile && remoteSnapshotFile.sha !== reconciledSnapshotSha) {
      const snapshotData = await decryptedRemoteSnapshot();
      const reconciled = snapshotData ? await reconcileFromSnapshot(snapshotData) : 0;
      // Local edits kept landing under the merge: leave the snapshot unseen so
      // the next sync reconciles it again.
      if (reconciled !== null) {
        pulledFromSnapshot = reconciled;
        reconciledSnapshotSha = remoteSnapshotFile.sha;
        await db.syncMeta.update('sync-meta', { lastSnapshotSha: remoteSnapshotFile.sha });
      } else {
        allApplied = false;
      }
      // A delete in the changelog of an item only the snapshot brought here (made
      // and compacted while this device was away): applied above, it found nothing
      // to delete, and the snapshot then brought the item in alive — until a later
      // full sync, which the idle probe skips while nothing changes remotely.
      const deletes = foreignEntries.filter((e) => e.operation === 'delete');
      if (pulledFromSnapshot > 0 && deletes.length > 0 && !(await applyRemoteEntries(deletes))) allApplied = false;
    }
    if (awaySweepFrom && allApplied) {
      const snapshotData = await decryptedRemoteSnapshot();
      const trashed = snapshotData ? await trashRowsDeletedWhileAway(snapshotData, remoteEntries, awaySweepFrom) : null;
      if (trashed !== null) {
        await db.syncMeta.update('sync-meta', { awaySweepFrom: undefined });
        if (trashed > 0) {
          recordSyncMessage('awayTrash', `${trashed} item(s) deleted elsewhere while this device was away moved to its Trash`);
          toast(`This device was away for a while: ${trashed} item(s) deleted on other devices meanwhile are now in its Trash.`, 'info');
        }
      }
    }

    // Get our pending local changes (optionally limited for batch pushes) — those
    // already on the remote were recognised above.
    const pendingEntries = await getPendingEntries(pushLimit ?? MAX_PUSH_ENTRIES);

    // Track final changelog state for flushOnHide cache
    let finalChangelogSha = changelogSha;
    let finalRemoteEntries = remoteEntries;

    if (pendingEntries.length > 0) {
      reportProgress('pushing', 'Pushing updates...', 0.8);

      // Encrypt pending entries before pushing — each carrying its writer's base,
      // filled in for a row older than `_base` (sync/conflicts.ts).
      const entriesToPush = await encryptChangeEntries(encKey, await withWriterBase(pendingEntries));

      // Re-encrypt existing remote entries if first-time encryption
      // (they are plaintext from before encryption was enabled). An unreadable
      // remote copy of an entry pushed again here is replaced by this one.
      const pushIds = new Set(entriesToPush.map((e) => e.id));
      let remoteToWrite = remoteEntries.filter((e) => !pushIds.has(e.id));
      if (!remoteSalt && remoteToWrite.length > 0) {
        remoteToWrite = await encryptPlaintextEntries(encKey, remoteToWrite);
      }

      // Append our entries to the remote changelog
      let content = JSON.stringify([...remoteToWrite, ...entriesToPush]);

      let retries = 0;
      let pushed = false;
      let currentSha = changelogSha;
      const appliedForeignIds = new Set(remoteEntries.map((e) => e.id));

      // Every attempt writes the content rebuilt from the changelog it last read,
      // paired with that read's sha. On a 409 both are refreshed together; any
      // other failure aborts the sync (entries stay pending for the next run).
      // Re-sending the original content with a fresher sha — what a failed
      // retry used to fall back to — overwrote other devices' entries.
      while (!pushed && retries < MAX_RETRIES) {
        try {
          currentSha = await putFile(creds.pat, creds.repo, CHANGELOG_FILE, content, currentSha, signal);
          pushed = true;
        } catch (err) {
          if (!(err instanceof Error && err.message === 'CONFLICT')) throw err;
          retries++;
          if (retries >= MAX_RETRIES) {
            recordSyncMessage('conflict', `Exceeded ${MAX_RETRIES} retries while pushing changelog`);
            toast('Sync conflict — will retry later', 'error');
            reportError('Sync conflict', { category: 'conflict', message: `Exceeded ${MAX_RETRIES} retries while pushing changelog` }, 0.8);
            return -1;
          }
          // Someone else wrote the changelog. If they also reset the repository
          // or changed its key, these entries belong to the state before: pushed
          // onto the new changelog they would be applied over the reset (or be
          // unreadable to everyone). Stop; the next sync adopts or asks.
          const snapNow = await getFile(creds.pat, creds.repo, SNAPSHOT_FILE, signal);
          const snapParsed = snapNow ? safeParseJson<SyncData>(snapNow.data, 'snapshot (conflict retry)') : null;
          if (snapParsed?.ok && (snapParsed.value.wipedAt !== remoteWipedAt || snapParsed.value.encryptionSalt !== remoteSalt)) {
            recordSyncMessage('conflict', 'The repository was reset or re-keyed during this sync; trying again');
            return -1;
          }
          // Re-fetch changelog and merge
          const fresh = await getFile(creds.pat, creds.repo, CHANGELOG_FILE, signal);
          const freshParsed = fresh ? parseChangelog(fresh.data, 'remote changelog (conflict retry)') : [];
          if (!freshParsed) return refuseUnreadableChangelog(manual);
          const freshEntries = freshParsed.filter((e) => !superseded.has(e.id));
          currentSha = fresh?.sha;
          // Apply any new foreign entries (decrypt them)
          let newForeign = freshEntries.filter((e) => e.deviceId !== creds.deviceId && !appliedForeignIds.has(e.id));
          newForeign = await decryptChangeEntries(encKey, newForeign, { allowPlaintext: !remoteSalt });
          if (newForeign.length > 0) {
            if (!(await applyRemoteEntries(newForeign))) allApplied = false;
            for (const e of newForeign) appliedForeignIds.add(e.id);
          }
          // Rebuild: fresh remote + our pending encrypted (deduplicated)
          const pendingIds = new Set(entriesToPush.map((e) => e.id));
          let freshToWrite = freshEntries.filter((e) => !pendingIds.has(e.id));
          // Re-encrypt plaintext entries during first-time encryption
          if (!remoteSalt) {
            freshToWrite = await encryptPlaintextEntries(encKey, freshToWrite);
          }
          remoteToWrite = freshToWrite;
          content = JSON.stringify([...freshToWrite, ...entriesToPush]);
          // Backoff with jitter to avoid thundering herd
          await new Promise((r) => setTimeout(r, 500 * retries + Math.random() * 500));
        }
      }

      if (pushed) {
        finalChangelogSha = currentSha;
        finalRemoteEntries = [...remoteToWrite, ...entriesToPush];
        // Only the entries just pushed: an edit recorded while the PUT was on
        // the wire is still pending (a wholesale clear used to drop it here).
        await clearEntriesByIds(pendingEntries.map((e) => e.id));
        await notePushedEntries(pendingEntries);
      }
    }

    // Count remaining entries after push
    const remaining = await pendingEntryCount();

    // Update sync meta
    const syncMeta = await db.syncMeta.get('sync-meta');
    await db.syncMeta.update('sync-meta', {
      lastPulledAt: Date.now(),
      lastPushedAt: pendingEntries.length > 0 ? Date.now() : undefined,
      lastSnapshotSha: reconciledSnapshotSha ?? undefined,
      // The reset of the snapshot this run read (see the wipedAt guard): one that
      // landed since is then news to the next sync, however the clocks compare.
      lastWipeSeenAt: remoteWipedAt ?? 0,
      pendingChanges: remaining > 0,
      initialUploadAt: undefined,
      initialUploadRepo: undefined,
    });

    // Lightweight pomodoro push: sync pomodoro data to snapshot without waiting for compaction.
    // Pomodoro settings/presets are stored as plaintext fields on the snapshot JSON,
    // so we can update them without decrypting/re-encrypting the full snapshot.
    const willCompact = !remoteSalt || compactionDue(
      remoteEntries.length + pendingEntries.length,
      (remoteChangelogFile?.data.length ?? 0) + JSON.stringify(pendingEntries).length,
      remoteSnapshotFile?.data.length ?? 0,
    );
    if (!willCompact) {
      try {
        const localPomSettings = await db.pomodoroSettings.get('pomodoro');
        const localSoundPresets = await db.soundPresets.toArray();
        const pomSyncedAt = syncMeta?.pomodoroSyncedAt ?? 0;
        const pomChanged = (localPomSettings && localPomSettings.updatedAt > pomSyncedAt)
          || localSoundPresets.some(p => p.updatedAt > pomSyncedAt);

        if (pomChanged) {
          const snapFile = await getFile(creds.pat, creds.repo, SNAPSHOT_FILE);
          if (snapFile) {
            const snapJson = JSON.parse(snapFile.data);
            if (localPomSettings) snapJson.pomodoroSettings = localPomSettings;
            snapJson.soundPresets = localSoundPresets;
            try {
              await putFile(creds.pat, creds.repo, SNAPSHOT_FILE, JSON.stringify(snapJson), snapFile.sha);
              await db.syncMeta.update('sync-meta', { pomodoroSyncedAt: Date.now() });
            } catch (putErr) {
              // CONFLICT (409) is expected if another device updated snapshot concurrently — next sync retries.
              // (putFile throws 'CONFLICT'; this looked for '409', so the race was logged as an error.)
              if (!(putErr instanceof Error && putErr.message === 'CONFLICT')) throw putErr;
            }
          }
        }
      } catch (pomErr) {
        // Non-critical — next sync or compaction will push pomodoro data
        console.warn('Pomodoro snapshot push failed:', pomErr);
        recordError('sync.pomodoroSnapshotPush', pomErr);
      }
    }

    // First-time encryption: compact immediately to absorb all plaintext
    // changelog entries into the encrypted snapshot and clear the changelog.
    // Without this, pre-existing plaintext entries would remain on the remote.
    if (!remoteSalt) {
      reportProgress('compacting', 'Encrypting data...', 0.9);
      await compactSnapshot(creds.pat, creds.repo, encKey);
    } else if (willCompact) {
      reportProgress('compacting', 'Finalizing...', 0.95);
      await compactSnapshot(creds.pat, creds.repo, encKey);
    }

    // Update flushOnHide cache with current sync state
    cachedCreds = creds;
    cachedChangelogSha = finalChangelogSha;
    // The idle probe asks "changed since this sync?" against what this run read
    // and applied — set only here, on success, so what a failed run read never
    // passes for applied.
    probeChangelogEtag = remoteChangelogFile?.etag ?? null;
    probeSnapshotEtag = remoteSnapshotFile?.etag ?? null;
    remoteLeftUnapplied = !allApplied;
    cachedRemoteEntries = finalRemoteEntries;
    cachedChangelogTimestamp = Date.now();

    // Reset error backoff on success — and a rate-limit pause a manual sync outlived.
    noteSyncSucceeded();
    // Accumulate counts across batch cycle so the final done report includes totals
    if (batchAccum) {
      batchAccum.pulled += newlyPulledCount + pulledFromSnapshot;
      batchAccum.pushed += pendingEntries.length;
      reportProgress('done', 'Sync complete', 1.0, batchAccum.pulled, batchAccum.pushed);
    } else {
      reportProgress('done', 'Sync complete', 1.0, newlyPulledCount + pulledFromSnapshot, pendingEntries.length);
    }
    notifySyncSuccess();
    if (manual) toast('Sync complete', 'success');

    // Conflicts another device resolved (or a later edit superseded) close here.
    sweepConflictsSafely();

    // Fire-and-forget: attempt backup creation (15-min gate makes this instant 99% of the time)
    maybeCreateBackups(creds.pat, creds.repo, encKey).catch((err) => {
      recordError('sync.remoteBackups', err);
    });

    // Fire-and-forget: reclaim repo space by purging deleted shared-folder blobs
    // from git history (gated: only when there are pending deletes or periodically).
    maybeCompactBlobBranch(creds.pat, creds.repo).catch((err) => {
      recordError('sync.blobCompaction', err);
    });

    // Fire-and-forget: periodically squash the default branch's history (~monthly)
    // to bound the sync repo's growth from per-sync JSON commits.
    maybeSquashDefaultBranch(creds.pat, creds.repo).catch((err) => {
      recordError('sync.historyCompaction', err);
    });

    // Fire-and-forget: a repository still on a legacy sync salt is moved to the
    // current format (crypto-migration.ts) — after this sync has released its
    // lock, since the move syncs and takes the lock itself.
    setTimeout(() => {
      import('./crypto-migration').then((m) => m.maybeMigrateRepository()).catch((err) => {
        recordError('sync.cryptoMigration', err);
      });
    }, 0);

    // Fire-and-forget, once per device: seal device names / Paranoid flags the
    // registry still holds in the clear, and squash the history that held them.
    // (Imported lazily: a static import would close more module cycles through db/vault.)
    import('./remote-unlock').then((m) => m.maybeSealRegistry(creds.pat, creds.repo)).catch((err) => {
      recordError('sync.registrySeal', err);
    });

    return remaining;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return -1;

    // Rate limit handling — pause scheduler until reset
    if (err instanceof RateLimitError) {
      recordError('sync.rateLimit', err);
      const waitMs = Math.max(0, err.resetAtMs - Date.now());
      const waitMin = Math.ceil(waitMs / 60_000);
      reportError(`Rate limited — retrying in ${waitMin}m`, { category: 'rate-limited', message: err.message, retryAtMs: err.resetAtMs });
      const alreadyPaused = Date.now() < pausedUntil;
      // resetAtMs is on this device's clock (github-api corrects the one reset
      // given on the server's): adding the skew here too paused a device hours
      // ahead for hours, or one behind not at all.
      pausedUntil = Math.max(pausedUntil, err.resetAtMs + 1000); // 1s buffer
      if (!alreadyPaused || manual) toast(`Rate limited — retrying in ${waitMin}m`, 'error');
      clearSchedulerTimer(); // the poll that hit the limit does not re-arm
      schedulerState = 'idle';
      if (rateLimitTimer) clearTimeout(rateLimitTimer);
      rateLimitTimer = setTimeout(() => {
        rateLimitTimer = null;
        if (schedulerState !== 'stopped') {
          const generation = pollGeneration;
          syncNow().then(() => { if (generation === pollGeneration) startIdlePoll(); });
        }
      }, Math.max(0, pausedUntil - Date.now()));
      return -1;
    }

    consecutiveErrors++;
    console.error('Sync failed:', err);
    recordError('sync.syncNow', err);

    // Server error backoff (5xx) — double interval, cap at 5min, throttle toasts
    const msg = err instanceof Error ? err.message : 'Sync failed';
    const errorInfo = classifySyncError(err);
    const isServerError = errorInfo.category === 'server';
    if (isServerError && consecutiveErrors > 1) {
      // Throttle error toasts: only show once per outage window
      if (Date.now() - lastErrorToastAt > 120_000) {
        toast('GitHub unavailable — will keep retrying', 'error');
        lastErrorToastAt = Date.now();
      }
    } else if (manual || consecutiveErrors === 1) {
      // Once per failure streak (the sync indicator keeps showing the error):
      // a lasting failure — a revoked token — used to toast on every retry and
      // every return to the app.
      toast('Sync failed', 'error');
    }

    reportError(msg, errorInfo);
    return -1;
  } finally {
    releaseSyncLock(signal);
  }
}

/**
 * Fold changelog entries into a decrypted snapshot, in place — the merge rules of
 * applyRemoteEntries, on data held in memory. Compaction writes the result back;
 * a force pull and a reset's adoption replace the local tables with it in one
 * transaction (nothing is half-applied if they are cut short).
 */
function applyEntriesToSnapshot(snapshot: SyncData, entries: ChangeEntry[]): void {
  const entityMaps = {
    taskList: new Map(snapshot.taskLists.map((e) => [e.id, e])),
    task: new Map(snapshot.tasks.map((e) => [e.id, e])),
    subtask: new Map(snapshot.subtasks.map((e) => [e.id, e])),
    sharedItem: new Map((snapshot.sharedItems ?? []).map((e) => [e.id, e])),
    mindmapFolder: new Map((snapshot.mindmapFolders ?? []).map((e) => [e.id, e])),
    mindmap: new Map((snapshot.mindmaps ?? []).map((e) => [e.id, e])),
    mindmapNode: new Map((snapshot.mindmapNodes ?? []).map((e) => [e.id, e])),
  };

  // Same rules as applyRemoteEntries: unknown kinds skipped (one used to throw
  // here and stop every compaction), timestamps from the far future capped.
  const now = Date.now();
  for (const map of Object.values(entityMaps)) {
    for (const [id, row] of map) map.set(id, capFutureTimestamps(row as unknown as Record<string, unknown>, now) as never);
  }
  const sorted = entries
    .filter((e) => isKnownEntityType(e.entityType) && Number.isFinite(e.timestamp))
    .map((e) => ({ ...e, timestamp: Math.min(e.timestamp, now + MAX_FUTURE_SKEW_MS), data: e.data ? capFutureTimestamps(e.data, now) : e.data }))
    .sort((a, b) => a.timestamp - b.timestamp);
  const applyDelete = (entry: ChangeEntry, existing: object) => {
    const rec = existing as Record<string, unknown>;
    const existingFT = rec.fieldTimestamps as Record<string, number> | undefined;
    // Same rule as applyRemoteEntries: only a newer restore beats a delete.
    if ((existingFT?.deletedAt ?? 0) > entry.timestamp) return;
    rec.deletedAt = entry.timestamp;
    rec.updatedAt = Math.max((rec.updatedAt as number) ?? 0, entry.timestamp);
    rec.fieldTimestamps = stampUpdatedFields(existingFT, ['deletedAt'], entry.timestamp);
  };
  // Deletes of items not there (yet) go after the rest, as in applyRemoteEntries:
  // the delete of an item created on a device whose clock runs ahead sorts first.
  const deferredDeletes: ChangeEntry[] = [];
  for (const entry of sorted) {
    const map = entityMaps[entry.entityType];
    if (entry.operation === 'delete') {
      const existing = map.get(entry.entityId);
      if (existing) applyDelete(entry, existing);
      else deferredDeletes.push(entry);
    } else {
      // As applyRemoteEntries does: an entry from an older version is brought up
      // to date, and one missing what its kind requires is skipped — folded in
      // here, it reached every device through the snapshot unchecked.
      const data = entry.data ? migrateEntryData(entry.data, entry.entityType, entry.v) : entry.data;
      if (!validateEntityShape(data, entry.entityType)) continue;
      const existing = map.get(entry.entityId);
      if (existing) {
        const merged = mergeEntity(
          existing as unknown as Record<string, unknown>,
          data as Record<string, unknown>,
          entry.timestamp,
        );
        if (merged) {
          map.set(entry.entityId, merged as never);
        }
      } else {
        const { _base: _theirs, ...row } = data!; // the writer's base is its own
        map.set(entry.entityId, row as never);
      }
    }
  }
  for (const entry of deferredDeletes) {
    const existing = entityMaps[entry.entityType].get(entry.entityId);
    if (existing) applyDelete(entry, existing);
  }

  snapshot.taskLists = Array.from(entityMaps.taskList.values());
  snapshot.tasks = Array.from(entityMaps.task.values());
  snapshot.subtasks = Array.from(entityMaps.subtask.values());
  snapshot.sharedItems = Array.from(entityMaps.sharedItem.values());
  snapshot.mindmapFolders = Array.from(entityMaps.mindmapFolder.values());
  snapshot.mindmaps = Array.from(entityMaps.mindmap.values());
  snapshot.mindmapNodes = Array.from(entityMaps.mindmapNode.values());
}

async function compactSnapshot(pat: string, repo: string, encKey: CryptoKey) {
  try {
    // Get current snapshot
    const snapshotFile = await getFile(pat, repo, SNAPSHOT_FILE);
    let snapshot: SyncData;
    const snapshotSha = snapshotFile?.sha;
    let savedSalt: string | undefined;
    let savedVerifier: string | undefined;
    let savedWipedAt: number | undefined;

    if (snapshotFile) {
      const parsed = safeParseJson<SyncData>(snapshotFile.data, 'snapshot (compaction)');
      if (!parsed.ok) return; // Abort compaction on corrupted snapshot
      // Compaction runs BEFORE the pull's version check, and it rewrites the
      // whole snapshot under this device's rules and clears the changelog. On a
      // remote written by a newer app version that is an uncontrolled downgrade
      // (and then a rewrite war with the updated devices), so it stops here and
      // lets the pull report "update required" as usual.
      if (!isCompatibleVersion(parsed.value.syncVersion)) {
        recordSyncMessage('compaction.versionIncompatible',
          `Remote sync version ${parsed.value.syncVersion ?? 'unknown'} requires a newer app version`);
        return;
      }
      snapshot = parsed.value;
      savedSalt = snapshot.encryptionSalt;
      savedVerifier = snapshot.encryptionVerifier;
      savedWipedAt = snapshot.wipedAt;
      // Decrypt snapshot for merging
      if (savedSalt) {
        snapshot = await decryptSyncData(encKey, snapshot);
      }
    } else {
      snapshot = { taskLists: [], tasks: [], subtasks: [], sharedItems: [], mindmapFolders: [], mindmaps: [], mindmapNodes: [], settings: { theme: 'system' } };
    }

    // Get fresh changelog
    const changelogFile = await getFile(pat, repo, CHANGELOG_FILE);
    if (!changelogFile) return;

    const parsedEntries = parseChangelog(changelogFile.data, 'changelog (compaction)');
    if (!parsedEntries) return; // Abort compaction on corrupted changelog
    let entries = parsedEntries;
    if (entries.length === 0) return;
    // No snapshot to fold into, and entries under some key: never a snapshot built
    // from what a new key can read of them — nothing (see runSync's missing-snapshot guard).
    if (!snapshotFile && entries.some((e) => e.data?._enc !== undefined)) return;
    const initialChangelogSha = changelogFile.sha;

    // Decrypt changelog entries for merging
    const encryptedIds = entries.filter((e) => e.data?._enc !== undefined).map((e) => e.id);
    entries = await decryptChangeEntries(encKey, entries, { allowPlaintext: !savedSalt });
    const opened = new Set(entries.map((e) => e.id));
    // Entries this key cannot open while a key change is under way are another
    // device's, pushed under the old key and not re-keyed yet (the change was cut
    // short after its commit point): folding without them would clear them from
    // the changelog for good. Wait for the change to finish (it re-keys them).
    if (encryptedIds.some((id) => !opened.has(id)) && await getFile(pat, repo, ROTATION_MARKER_FILE)) {
      recordSyncMessage('compaction.rotationPending', 'Compaction waits: a sync-key change has not re-keyed every change yet');
      return;
    }

    // Apply all changelog entries to snapshot — except those a reset superseded
    // (a failed changelog reset must not fold them back in for good).
    const superseded = new Set(snapshot.supersededEntryIds ?? []);
    const folded = entries.filter((e) => !superseded.has(e.id));
    applyEntriesToSnapshot(snapshot, folded);
    // Their ids, for the devices that pushed them without knowing it landed (see
    // SyncData.compactedEntryIds). Only entries that opened under this key: one
    // pushed under an old key was dropped above, and must be pushed again.
    const foldedIds = new Set(folded.map((e) => e.id).filter((id): id is string => typeof id === 'string'));
    snapshot.compactedEntryIds = [...compactedIdsOf(snapshot).filter((id) => !foldedIds.has(id)), ...foldedIds]
      .slice(-MAX_COMPACTED_IDS);
    // Still needed only while the changelog still holds them.
    const stillThere = snapshot.supersededEntryIds?.filter((id) => entries.some((e) => e.id === id));
    snapshot.supersededEntryIds = stillThere?.length ? stillThere : undefined;

    // Cleanup soft-deletes older than 30 days
    snapshot = cleanupSoftDeletes(snapshot);

    // Auto-archive completed tasks older than 90 days
    snapshot = archiveOldCompleted(snapshot);

    // Merge local pomodoro data into snapshot (pomodoro uses snapshot-only sync)
    const localPomSettings = await db.pomodoroSettings.get('pomodoro');
    if (localPomSettings) {
      if (!snapshot.pomodoroSettings || localPomSettings.updatedAt >= (snapshot.pomodoroSettings.updatedAt ?? 0)) {
        snapshot.pomodoroSettings = localPomSettings;
      }
    }
    const localPresets = await db.soundPresets.toArray();
    if (localPresets.length > 0 || (snapshot.soundPresets && snapshot.soundPresets.length > 0)) {
      const merged = new Map<string, import('../db/models').SoundPreset>();
      // Start with remote presets
      for (const p of snapshot.soundPresets ?? []) {
        merged.set(p.id, p);
      }
      // Overlay local presets (keep whichever has newer updatedAt)
      for (const p of localPresets) {
        const existing = merged.get(p.id);
        if (!existing || p.updatedAt >= existing.updatedAt) {
          merged.set(p.id, p);
        }
      }
      snapshot.soundPresets = Array.from(merged.values());
    }

    // Stamp version and re-encrypt
    snapshot.syncVersion = SYNC_VERSION;
    // Keep wipedAt: a device that was offline through the reset still has to
    // adopt it when it comes back, however many syncs happened in between.
    // (Each device adopts a given reset once — see SyncMeta.lastWipeSeenAt.)
    if (savedWipedAt) snapshot.wipedAt = savedWipedAt;
    snapshot.encryptionSalt = savedSalt ?? getCachedSalt()!;
    snapshot.encryptionVerifier = savedVerifier ?? await createVerifier(encKey);
    snapshot = await encryptSyncData(encKey, snapshot);

    // Write updated snapshot
    const snapshotContent = JSON.stringify(snapshot);
    await putFile(pat, repo, SNAPSHOT_FILE, snapshotContent, snapshotSha);

    // Mark pomodoro data as synced (compaction includes local pomodoro data)
    await db.syncMeta.update('sync-meta', { pomodoroSyncedAt: Date.now() });

    // Compaction lock: re-fetch changelog SHA before clearing.
    // If another device pushed entries between our read and write,
    // skip the clear to avoid losing those entries.
    // NOTE: If two devices compact simultaneously, both may write snapshots
    // with overlapping data. This is harmless — entities are keyed by ID,
    // so duplicates are idempotent. The SHA check below ensures at most one
    // device clears the changelog; the other skips, and the next compaction
    // cycle absorbs any remaining entries.
    try {
      const freshChangelog = await getFile(pat, repo, CHANGELOG_FILE);
      if (!freshChangelog || freshChangelog.sha !== initialChangelogSha) {
        // SHA changed — another device pushed entries. Skip clear; next compaction absorbs them.
        return;
      }
      await putFile(pat, repo, CHANGELOG_FILE, '[]', freshChangelog.sha);
    } catch {
      // Non-critical, next compaction will handle it
    }
  } catch (err) {
    console.error('Compaction failed:', err);
    recordError('sync.compactSnapshot', err);
    compactionFailedAt = Date.now(); // not again at the next sync (see COMPACTION_RETRY_MS)
    // Non-critical, sync still works
  }
}

/**
 * Overwrite the remote with this device's data under the current key. Returns
 * the encrypted snapshot it wrote, or null when it did not write (no
 * credentials, a refusal, a failure). `backupExisting` (default on) first copies
 * the remote snapshot to the migration backup file; a key rotation turns it off,
 * since that copy would be old-key ciphertext.
 */
interface ForcePushOptions {
  backupExisting?: boolean;
  /** The commit point of a key rotation: write under the new (cached) key, and
   *  carry the remote changelog over re-encrypted from this old key instead of
   *  emptying it — what other devices pushed meanwhile is kept. */
  rekeyChangelogFrom?: CryptoKey;
  /** No "Force push complete" toast (the automatic move to the current format). */
  quiet?: boolean;
}

/**
 * Force push under the cross-tab sync lock (a sync in another tab used to run
 * alongside it) and as a critical section (an update applied in another tab
 * used to reload this one half-way). The critical section is always taken
 * first, everywhere: taken in both orders, a queued update could deadlock them.
 */
export function forcePush(options: ForcePushOptions = {}): Promise<SyncData | null> {
  return inCriticalSection(() => withSyncLock(() => forcePushHoldingLock(options)));
}

/** forcePush for a caller that already holds the sync lock (the key rotation). */
export async function forcePushHoldingLock(options: ForcePushOptions = {}): Promise<SyncData | null> {
  const { backupExisting = true, rekeyChangelogFrom } = options;
  const replacingKey = !!rekeyChangelogFrom;
  const signal = await waitForSyncLock();

  try {
    const creds = await getCredentials();
    if (!creds) return null;

    reportProgress('connecting', 'Connecting...', 0.1);

    // Check existing remote for encryption state
    const existing = await getFile(creds.pat, creds.repo, SNAPSHOT_FILE, signal);

    if (refuseWriteOverNewerRemote(existing?.data, 'forcePush')) return null;

    // If key is already cached (e.g. password was just changed), use it directly.
    // Otherwise resolve from remote salt + saved password.
    const existingParsed = existing ? safeParseJson<SyncData>(existing.data, 'existing snapshot (force push)') : null;
    const existingSnapshot = existingParsed?.ok ? existingParsed.value : undefined;
    let encKey: CryptoKey;
    if (hasEncryptionKey()) {
      encKey = getCachedEncryptionKey()!;
    } else {
      const encResult = await resolveEncryptionKey(existingSnapshot?.encryptionSalt);
      if (encResult === 'needs-password') return null;
      encKey = encResult;
    }
    // Only under the key the repository is encrypted with — unless this push is
    // the commit point of a key rotation. A device still on an old password (or
    // a mistyped one) used to re-key the whole repository here, leaving the
    // Shared Folder and the backups under a key no device held any more.
    if (!replacingKey && existingSnapshot?.encryptionVerifier
      && !(await checkVerifier(encKey, existingSnapshot.encryptionVerifier))) {
      recordSyncMessage('forcePush.wrongKey', "This device's sync key does not open the repository");
      reportError('Force push refused', { category: 'wrong-password', message: "This device's sync password does not open the repository" });
      toast("Force push refused: this device's sync password doesn't open the repository. Enter the current password first.", 'error');
      return null;
    }

    // Backup current remote snapshot before overwriting
    if (existing && backupExisting && existingSnapshot) {
      await backupRemoteSnapshot(creds.pat, creds.repo, existing.data, existingSnapshot.syncVersion ?? SYNC_VERSION);
    }

    // A key rotation's commit point: what other devices wrote while its files
    // were being re-encrypted (a compaction folds their entries into the
    // snapshot) is merged in, not overwritten; a reset made meanwhile stops it
    // before anything changes (its retry adopts the reset first).
    if (rekeyChangelogFrom && existingSnapshot && existingSnapshot.encryptionSalt !== getCachedSalt()) {
      const meta = await db.syncMeta.get('sync-meta');
      if (existingSnapshot.wipedAt && existingSnapshot.wipedAt !== meta?.lastWipeSeenAt) {
        recordSyncMessage('forcePush.resetDuringRotation', 'The repository was reset while the password was changing');
        return null;
      }
      // Local edits kept landing under the merge: pushing now would overwrite
      // what was compacted in. Nothing is written; the change reverts and retries.
      if ((await reconcileFromSnapshot(await decryptSyncData(rekeyChangelogFrom, existingSnapshot))) === null) {
        recordSyncMessage('forcePush.rotationMergeRaced', 'Local edits kept landing while the password change merged the remote');
        return null;
      }
    }

    const local = await getLocalSnapshotWithPendingIds();
    let localData = local.snapshot;

    // Data-loss guard: refuse to overwrite a populated remote with a local
    // database holding far less (a mis-click right after a wipe, a device that
    // never pulled, one with a single auto-created Inbox). Force push is
    // destructive and propagates to every device — never let it silently shrink
    // the remote. (Only an exactly-empty device used to be caught.)
    // Not at a key rotation's commit point: it synced first and checked nothing
    // was pending, and refusing there strands the shared files it already moved.
    if (existingSnapshot && !replacingKey) {
      // The remote as devices see it: its snapshot with its changelog on top —
      // deletes wait there until compaction, and counting the bare snapshot
      // refused a push right after deleting a project.
      const remoteView = await remoteWithChangelog(creds, encKey, existingSnapshot, signal);
      // A row this device could not read keeps the remote's copy (left out of
      // the local snapshot, it would vanish from the remote — see dropUnreadableRows).
      for (const { collection, id } of local.unreadable) {
        const remoteRow = (remoteView[collection] as Array<{ id: string }> | undefined)?.find((r) => r.id === id);
        if (remoteRow) (localData[collection] as unknown as Array<{ id: string }>).push(remoteRow);
      }
      const localCount = liveItemCount(localData);
      const remoteCount = liveItemCount(remoteView);
      if (remoteCount > 0 && (localCount === 0 || (remoteCount >= FORCE_PUSH_GUARD_MIN && localCount < remoteCount / 2))) {
        reportProgress('error', 'Force push refused', 0);
        toast(`Force push refused: this device holds ${localCount} item(s), the remote ${remoteCount}. Pull first, or delete on the device that has them.`, 'error');
        return null;
      }
    }

    const pushedRows = snapshotAsPushed(localData);
    // Always encrypt before pushing
    const salt = getCachedSalt()!;
    localData.encryptionSalt = salt;
    localData.encryptionVerifier = await createVerifier(encKey);
    // Keep wipedAt (as compaction does): a device offline through a reset must
    // still adopt it when it comes back, force push or not. And the entries that
    // reset superseded, should its changelog reset not have happened.
    if (existingSnapshot?.wipedAt) localData.wipedAt = existingSnapshot.wipedAt;
    if (existingSnapshot?.supersededEntryIds?.length) localData.supersededEntryIds = existingSnapshot.supersededEntryIds;
    localData = await encryptSyncData(encKey, localData);

    const content = JSON.stringify(localData);

    // The changelog this push replaces, read before the snapshot is: it is
    // cleared against this read (clearChangelogRead). Read afresh after the
    // snapshot write, it took along entries another device pushed in between —
    // whose writer had cleared them as pushed, and kept them, alone.
    const changelogBefore = rekeyChangelogFrom ? null : await getFile(creds.pat, creds.repo, CHANGELOG_FILE, signal);

    reportProgress('pushing', 'Pushing all data...', 0.4);

    // Overwrite snapshot with full local state
    await putFile(creds.pat, creds.repo, SNAPSHOT_FILE, content, existing?.sha, signal);

    reportProgress('pushing', 'Clearing changelog...', 0.8);

    if (rekeyChangelogFrom) {
      await rekeyRemoteChangelog(creds.pat, creds.repo, rekeyChangelogFrom, encKey, signal);
    } else {
      await clearChangelogRead(creds, changelogBefore, signal);
    }

    // Clear the pending changes the snapshot carried — not one made since.
    await clearEntriesByIds(local.pendingIds);
    await notePushedEntries(pushedRows);

    await db.syncMeta.update('sync-meta', {
      lastPushedAt: Date.now(),
      pendingChanges: (await pendingEntryCount()) > 0,
      pomodoroSyncedAt: Date.now(),
    });
    lastSyncCompletedAt = Date.now();
    reportProgress('done', 'Sync complete', 1.0);
    notifySyncSuccess();
    if (!options.quiet) toast('Force push complete', 'success');
    return localData;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return null;
    console.error('Force push failed:', err);
    recordError('sync.forcePush', err);
    reportError('Force push failed', classifySyncError(err));
    toast('Force push failed', 'error');
    return null;
  } finally {
    releaseSyncLock(signal);
  }
}

/**
 * Empty the changelog of the entries `read` held (a force push replaced them),
 * keeping any pushed since: those were written by devices that saw the
 * changelog unchanged and cleared them as pushed — they are applied over the new
 * snapshot like any later edit.
 */
async function clearChangelogRead(
  creds: { pat: string; repo: string },
  read: { data: string; sha: string } | null,
  signal: AbortSignal,
): Promise<void> {
  const replaced = new Set((read ? parseChangelog(read.data, 'changelog (force push)') ?? [] : []).map((e) => e.id));
  let current = read;
  for (let attempt = 1; ; attempt++) {
    const kept = current === read ? [] : (current ? parseChangelog(current.data, 'changelog (force push)') ?? [] : [])
      .filter((e) => !replaced.has(e.id));
    try {
      await putFile(creds.pat, creds.repo, CHANGELOG_FILE, JSON.stringify(kept), current?.sha, signal);
      return;
    } catch (err) {
      if (!(err instanceof Error && err.message === 'CONFLICT') || attempt >= MAX_RETRIES) throw err;
      current = await getFile(creds.pat, creds.repo, CHANGELOG_FILE, signal);
    }
  }
}

/** Force pull under the cross-tab sync lock, as a critical section (see forcePush). */
export function forcePull(): Promise<void> {
  return inCriticalSection(() => withSyncLock(() => forcePullHoldingLock()));
}

/**
 * Enrolment by QR (sync/device-enroll.ts): adopt these credentials and replace
 * this device's data with the repository's — all or nothing.
 *
 * Checked before anything changes, and before taking any lock (a download of a
 * large repository on a phone takes a while, and nothing else needs to wait for
 * it): the repository holds data, this app version reads it, and the password
 * opens it. A repository without a snapshot would otherwise get this device's
 * data uploaded by the next sync (its first-device path) — into whatever
 * repository the QR named. Then, under the sync lock (no ordinary sync in
 * between, which would merge instead of replace): the credentials, a fresh sync
 * state (nothing of the repository synced before carries over: an unfinished
 * password change, a pending blob purge, the session caches) and the pull, from
 * the snapshot already downloaded. A pull that does not complete puts back the
 * settings and the sync state as they were. `onStep` tells the dialog where it is.
 */
export type JoinStep = 'downloading' | 'checking' | 'waiting' | 'replacing';

export async function joinRepository(
  creds: { pat: string; repo: string; password: string },
  onStep: (step: JoinStep) => void = () => {},
): Promise<{ joined: true } | { joined: false; reason: string }> {
  if (isParanoidFlagSet()) throw new Error('Not available in Paranoid Mode');
  onStep('downloading');
  const snapshotFile = await getFile(creds.pat, creds.repo, SNAPSHOT_FILE);
  if (!snapshotFile) {
    return { joined: false, reason: 'The other device has not synced any data to this repository yet. Sync it first, then show a new code.' };
  }
  const parsed = safeParseJson<SyncData>(snapshotFile.data, 'remote snapshot (join)');
  if (!parsed.ok || !parsed.value.encryptionSalt) {
    return { joined: false, reason: 'The repository\'s data cannot be read.' };
  }
  if (!isCompatibleVersion(parsed.value.syncVersion)) {
    return { joined: false, reason: 'The repository needs a newer version of the app: update this device first.' };
  }
  onStep('checking');
  const salt = parsed.value.encryptionSalt;
  const key = await deriveKey(creds.password, salt);
  if (!(await checkVerifier(key, parsed.value.encryptionVerifier ?? ''))) {
    return { joined: false, reason: 'The password received does not open this repository (was it just changed?). Nothing was changed here.' };
  }

  onStep('waiting');
  return inCriticalSection(() => withSyncLock(async () => {
    onStep('replacing');
    const settingsBefore = await db.localSettings.get('local');
    const metaBefore = await db.syncMeta.get('sync-meta');
    endSyncSession();
    clearEncryptionKey();
    await db.transaction('rw', db.localSettings, db.syncMeta, async () => {
      await db.localSettings.update('local', {
        githubPat: creds.pat,
        githubRepo: creds.repo,
        encryptionPassword: creds.password,
        previousEncryptionPassword: undefined,
        previousEncryptionSalt: undefined,
        syncEnabled: true,
      });
      // Kept: only when this device started recording conflict bases (device-local).
      await db.syncMeta.put({ id: 'sync-meta', pendingChanges: false, conflictBaseSince: metaBefore?.conflictBaseSince });
    });
    cacheEncryptionKey(key, salt);
    await forcePullHoldingLock(1, { prefetchedSnapshot: snapshotFile });
    if ((await db.syncMeta.get('sync-meta'))?.lastPulledAt) return { joined: true as const };

    endSyncSession();
    clearEncryptionKey();
    await db.transaction('rw', db.localSettings, db.syncMeta, async () => {
      if (settingsBefore) await db.localSettings.put(settingsBefore);
      if (metaBefore) await db.syncMeta.put(metaBefore);
      else await db.syncMeta.delete('sync-meta');
    });
    return { joined: false as const, reason: 'The repository\'s data could not be downloaded. Nothing was changed on this device.' };
  }));
}

/**
 * Replace local data with the remote snapshot plus its changelog. Everything is
 * fetched and merged in memory first, then written in ONE transaction with the
 * discarded pending changes and the sync bookkeeping: cut short or failing, it
 * changes nothing here. It used to replace the tables, then fetch the changelog
 * — a failure there left the bare snapshot with the old pending changes, which
 * the next sync pushed over every device.
 */
async function forcePullHoldingLock(
  attempt = 1,
  { fromSync = false, prefetchedSnapshot }: { fromSync?: boolean; prefetchedSnapshot?: { data: string; sha: string } } = {},
): Promise<void> {
  const signal = await waitForSyncLock();
  let raced = false;

  try {
    // Everything below replaces local state wholesale. Take a device-local safety
    // copy first so a mis-click is recoverable (Settings → Backups).
    if (attempt === 1) await createLocalBackupOrWarn();
    // The pending changes this pull discards: those made before it started. One
    // made while it runs would keep its pending entry over a replaced row: the
    // replace then refuses, and the pull starts again with it included.
    const discardedPendingIds = await getPendingIds();

    const creds = await getCredentials();
    if (!creds) return;

    reportProgress('connecting', 'Connecting...', 0.1);

    // Bootstrap: load snapshot + apply changelog on top. A join hands over the
    // snapshot it has just downloaded (once: a retry fetches it afresh). If it
    // has moved on meanwhile, the next sync sees another sha and reconciles.
    const snapshotFile = (attempt === 1 ? prefetchedSnapshot : undefined)
      ?? await getFile(creds.pat, creds.repo, SNAPSHOT_FILE, signal);
    if (!snapshotFile) {
      toast('No remote data found', 'error');
      reportProgress('error', 'No remote data', 0);
      return;
    }

    reportProgress('pulling', 'Fetching data...', 0.4);

    const pullParsed = safeParseJson<SyncData>(snapshotFile.data, 'remote snapshot (force pull)');
    if (!pullParsed.ok) {
      toast('Remote data corrupted', 'error');
      reportError('Remote data corrupted', { category: 'corrupt-remote', message: 'Remote data corrupted' });
      return;
    }
    let snapshot = pullParsed.value;

    if (!isCompatibleVersion(snapshot.syncVersion)) {
      recordSyncMessage('forcePull.versionIncompatible', `Remote sync version ${snapshot.syncVersion ?? 'unknown'} requires a newer app version`);
      notifyVersionIncompatible();
      reportError('Update required', { category: 'update-required', message: 'Remote data requires a newer app version' });
      // A sync's join says so in the indicator (and the update prompt), as a sync would — not every 30 s.
      if (!fromSync) toast('Remote data requires a newer app version', 'error');
      return;
    }

    // Resolve encryption (always required)
    const encResult = await resolveEncryptionKey(snapshot.encryptionSalt);
    if (encResult === 'needs-password') return;
    const encKey = encResult;
    if (snapshot.encryptionSalt) {
      const salt = snapshot.encryptionSalt;
      const ok = await checkVerifier(encKey, snapshot.encryptionVerifier ?? '');
      if (!ok) {
        clearEncryptionKey();
        notifyPasswordNeeded(salt, { keyChanged: true });
        return;
      }
      snapshot = await decryptSyncData(encKey, snapshot);
      await rememberEncryptedRepo(creds.repo, salt);
    }

    // The changelog on top, merged in memory (all of it, this device's own
    // entries included, minus what a reset superseded). A missing changelog is
    // recreated: without one every later sync refused ("Remote is incomplete"),
    // and pulling was the way out it suggested.
    const changelogFile = await getFile(creds.pat, creds.repo, CHANGELOG_FILE, signal);
    if (changelogFile) {
      const superseded = new Set(snapshot.supersededEntryIds ?? []);
      let entries = (parseChangelog(changelogFile.data, 'changelog (force pull)') ?? []).filter((e) => !superseded.has(e.id));
      entries = await decryptChangeEntries(encKey, entries, { allowPlaintext: !snapshot.encryptionSalt });
      applyEntriesToSnapshot(snapshot, entries);
    } else {
      await putFile(creds.pat, creds.repo, CHANGELOG_FILE, '[]', undefined, signal);
    }

    reportProgress('applying', 'Applying data...', 0.6);
    await replaceLocalEntitiesFromSnapshot(snapshot, {
      pendingBefore: new Set(discardedPendingIds),
      clearPendingIds: discardedPendingIds,
      pomodoroSettings: snapshot.pomodoroSettings,
      soundPresets: snapshot.soundPresets,
      // The reset of the snapshot it read, 0 for none (see runSync's wipedAt guard).
      syncMeta: { lastPulledAt: Date.now(), lastSnapshotSha: snapshotFile.sha, lastWipeSeenAt: snapshot.wipedAt ?? 0 },
    });

    if (snapshot.settings?.theme) {
      storeTheme(snapshot.settings.theme);
    }
    noteSyncSucceeded();
    reportProgress('done', 'Sync complete', 1.0);
    notifySyncSuccess();
    if (!fromSync) toast('Force pull complete', 'success');
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return;
    if (err instanceof ReplaceRacedError && attempt < 3) {
      raced = true;
      return;
    }
    // A new device joining from a sync: runSync handles it like any sync failure
    // (it used to toast "Force pull failed" every 30 s, with no backoff, and kept
    // calling through a rate limit).
    if (fromSync) throw err;
    console.error('Force pull failed:', err);
    recordError('sync.forcePull', err);
    reportError('Force pull failed', classifySyncError(err));
    toast('Force pull failed', 'error');
  } finally {
    releaseSyncLock(signal);
    if (raced) await forcePullHoldingLock(attempt + 1, { fromSync });
  }
}

/** Wipe all data, here and (with sync) everywhere — under the cross-tab sync lock, as a critical section. */
export function wipeAllData(): Promise<void> {
  return inCriticalSection(() => withSyncLock(() => wipeAllDataHoldingLock()));
}

async function wipeAllDataHoldingLock(): Promise<void> {
  const signal = await waitForSyncLock();
  let remoteDone = false;

  try {
    // Sync configured: settle the key before touching anything, so the wipe
    // happens on every device or on none.
    const creds = await getCredentials();
    const remoteKey = creds ? await keyForRemoteReplace(creds, signal) : null;
    if (creds && !remoteKey) {
      toast('Sync password needed — nothing was wiped. Sync once, then try again.', 'error');
      return;
    }

    const pendingIds = await getPendingIds();
    const empty: SyncData = {
      syncVersion: SYNC_VERSION,
      taskLists: [], tasks: [], subtasks: [], sharedItems: [], mindmapFolders: [], mindmaps: [], mindmapNodes: [],
      settings: { theme: (localStorage.getItem('gtd25-theme') as Settings['theme']) ?? 'system' },
      pomodoroSettings: await db.pomodoroSettings.get('pomodoro') ?? undefined,
      soundPresets: await db.soundPresets.toArray(),
    };

    // The remote first: a wipe that fails there changes nothing here (it used to
    // clear this device and then fail, the others untouched).
    let wipedAt: number | undefined;
    if (creds && remoteKey) {
      // Recoverability: back up the remote snapshot before replacing it with the
      // empty one, so a "Wipe All Data" can be undone (this propagates to every
      // device). Mirrors forcePush's pre-overwrite backup.
      if (remoteKey.existing) {
        const p = safeParseJson<SyncData>(remoteKey.existing.data, 'existing snapshot (wipe backup)');
        if (p.ok) await backupRemoteSnapshot(creds.pat, creds.repo, remoteKey.existing.data, p.value.syncVersion ?? SYNC_VERSION);
      }
      // Flagged before the first remote write: however this is cut short, the
      // next sync's compaction still purges the shared files' bytes — every one,
      // without the grace it gives files it does not know (with no items left,
      // each file would look like another device's fresh upload).
      const beforeFlag = await db.syncMeta.get('sync-meta');
      await db.syncMeta.update('sync-meta', { pendingBlobDeletes: 1, blobPurgeAll: true });
      try {
        wipedAt = await replaceRemoteSnapshot(creds, signal, remoteKey, empty);
      } catch (err) {
        // Not wiped after all: armed, the next compaction dropped every file
        // this device does not list — another device's fresh uploads included.
        await db.syncMeta.update('sync-meta', {
          pendingBlobDeletes: beforeFlag?.pendingBlobDeletes ?? 0,
          blobPurgeAll: beforeFlag?.blobPurgeAll,
        });
        throw err;
      }
      remoteDone = true;
    }

    // This device, in one transaction (eight separate clears used to leave, cut
    // short, lists gone and their tasks kept).
    await replaceLocalEntitiesFromSnapshot(empty, {
      clearPendingIds: pendingIds,
      dropPendingUpTo: wipedAt,
      clearSharedBlobs: true,
      syncMeta: { lastPushedAt: Date.now(), ...(wipedAt ? { lastWipeSeenAt: wipedAt } : {}) },
    });
    localStorage.removeItem('gtd25-mindmap-ui');

    if (creds && remoteKey) {
      // Purge all shared-folder blob bytes: history-squash the blob branch down to
      // only its placeholder. Best-effort — the flag set above retries it.
      try {
        if ((await withBlobBranchLock(() => compactBlobBranch(creds, new Set<string>()))) !== null) {
          await db.syncMeta.update('sync-meta', { pendingBlobDeletes: 0, blobPurgeAll: undefined });
        }
      } catch (err) {
        recordError('sync.wipeBlobBranch', err);
      }
    }

    toast('All data wiped', 'success');
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return;
    console.error('Wipe failed:', err);
    recordError('sync.wipeAllData', err);
    toast(remoteDone
      ? 'Synced data was wiped, but this device could not finish — it does on its next sync.'
      : 'Wipe failed — nothing was wiped.', 'error');
  } finally {
    releaseSyncLock(signal);
  }
}

/**
 * Replace the remote snapshot with `plain` (decrypted) as a reset every device
 * adopts: stamped with `wipedAt` and with the ids of the changelog entries it
 * supersedes, then the changelog reset. The snapshot write is the commit point:
 * a changelog reset that fails after it costs nothing — those entries are
 * ignored wherever they are still found, and the next push drops them (they used
 * to be replayed over the reset on every device). Returns the reset's wipedAt.
 */
async function replaceRemoteSnapshot(
  creds: { pat: string; repo: string },
  signal: AbortSignal,
  { encKey, existing }: { encKey: CryptoKey; existing: { data: string; sha: string } | null },
  plain: SyncData,
): Promise<number> {
  const changelog = await getFile(creds.pat, creds.repo, CHANGELOG_FILE, signal);
  const parsed = changelog ? safeParseJson<ChangeEntry[]>(changelog.data, 'changelog (reset)') : null;
  const supersededEntryIds = parsed?.ok && Array.isArray(parsed.value)
    ? parsed.value.map((e) => e?.id).filter((id): id is string => typeof id === 'string')
    : [];
  const wipedAt = Date.now();
  const snapshot = await encryptSyncData(encKey, {
    ...withoutBase(plain), // a device's own bookkeeping never goes up (an import of an export carried it)
    syncVersion: SYNC_VERSION,
    wipedAt,
    supersededEntryIds: supersededEntryIds.length > 0 ? supersededEntryIds : undefined,
    encryptionSalt: getCachedSalt()!,
    encryptionVerifier: await createVerifier(encKey),
  });
  try {
    await putFile(creds.pat, creds.repo, SNAPSHOT_FILE, JSON.stringify(snapshot), existing?.sha, signal);
  } catch (err) {
    // A reply lost on the way back (a timeout on a large body) after the write
    // landed: the remote is reset, so this is the commit point all the same —
    // reporting "nothing was changed" was false, and the next sync adopted it.
    if ((err instanceof DOMException && err.name === 'AbortError') || (err instanceof Error && err.message === 'CONFLICT')) throw err;
    const now = await getFile(creds.pat, creds.repo, SNAPSHOT_FILE, signal).catch(() => null);
    const landed = now ? safeParseJson<SyncData>(now.data, 'snapshot (reset check)') : null;
    if (!landed?.ok || landed.value.wipedAt !== wipedAt) throw err;
  }
  try {
    await resetRemoteChangelog(creds.pat, creds.repo, wipedAt, signal);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    recordError('sync.resetChangelog', err);
  }
  return wipedAt;
}

/**
 * The remote a replace is about to overwrite, decrypted, with its changelog
 * folded in (recent edits of the collections it carries over have not reached
 * the snapshot yet, and the reset supersedes the changelog) — or null when there
 * is none, or it is corrupt. Throws when it cannot be read.
 */
async function decryptedRemote(
  creds: { pat: string; repo: string },
  remoteKey: { encKey: CryptoKey; existing: { data: string } | null },
  signal?: AbortSignal,
): Promise<SyncData | null> {
  if (!remoteKey.existing) return null;
  const parsed = safeParseJson<SyncData>(remoteKey.existing.data, 'existing snapshot (carry over)');
  if (!parsed.ok) return null; // nothing to carry over from a corrupt remote (a replace is the way out)
  // A read that fails (offline, a timeout) stops the replace: carrying over
  // nothing dropped the Shared Folder items this device had not pulled — on
  // every device. The caller then reports that nothing was changed.
  return remoteWithChangelog(creds, remoteKey.encKey, parsed.value, signal);
}

/** Rows of a collection a replace does not bring itself, from several copies by id — the newer one winning. */
function mergeById<T extends { id: string; updatedAt: number }>(...copies: Array<T[] | undefined>): T[] {
  const byId = new Map<string, T>();
  for (const rows of copies) {
    for (const row of rows ?? []) {
      // A row this device could not read is a placeholder, not a version.
      if ((row as { _decryptError?: boolean })._decryptError) continue;
      const current = byId.get(row.id);
      if (!current || (row.updatedAt ?? 0) >= (current.updatedAt ?? 0)) byId.set(row.id, row);
    }
  }
  return [...byId.values()];
}

/** Import a backup, here and (with sync) everywhere — under the cross-tab sync lock, as a critical section. */
export function importData(data: ImportData): Promise<void> {
  return inCriticalSection(() => withSyncLock(() => importDataHoldingLock(data)));
}

async function importDataHoldingLock(data: ImportData): Promise<void> {
  const signal = await waitForSyncLock();
  let remoteDone = false;

  try {
    // Sync configured: settle the key before touching anything, so the import
    // lands on every device or on none.
    const creds = await getCredentials();
    const remoteKey = creds ? await keyForRemoteReplace(creds, signal) : null;
    if (creds && !remoteKey) {
      toast('Sync password needed — nothing was changed. Sync once, then try again.', 'error');
      return;
    }
    const existing = remoteKey?.existing;
    if (refuseWriteOverNewerRemote(existing?.data, 'importData')) return;

    // Everything below replaces local state wholesale. Take a device-local safety
    // copy first so a mis-click is recoverable (Settings → Backups).
    await createLocalBackupOrWarn();

    // FK validation: skip orphaned records
    const validListIds = new Set(data.taskLists.map((l) => l.id));
    const validTasks = data.tasks.filter((t) => validListIds.has(t.listId));
    const validTaskIds = new Set(validTasks.map((t) => t.id));
    const validSubtasks = data.subtasks.filter((s) => validTaskIds.has(s.taskId));

    const skippedTasks = data.tasks.length - validTasks.length;
    const skippedSubtasks = data.subtasks.length - validSubtasks.length;
    if (skippedTasks > 0 || skippedSubtasks > 0) {
      console.warn(`Import FK validation: skipped ${skippedTasks} task(s), ${skippedSubtasks} subtask(s) with broken references`);
    }

    // Mindmaps (present only in v3+ backups): nodes must reference an imported
    // map; dangling folder refs are cleared (moved to top level) rather than
    // dropped. Absent fields ⇒ the maps already here and on the remote are kept.
    const hasMindmaps = data.mindmaps !== undefined;
    const importedFolderIds = new Set((data.mindmapFolders ?? []).map((f) => f.id));
    const validMindmapFolders = (data.mindmapFolders ?? []).map((f) =>
      f.parentId && !importedFolderIds.has(f.parentId) ? { ...f, parentId: undefined } : f);
    const validMindmaps = (data.mindmaps ?? []).map((m) =>
      m.folderId && !importedFolderIds.has(m.folderId) ? { ...m, folderId: undefined } : m);
    const validMapIds = new Set(validMindmaps.map((m) => m.id));
    const validMindmapNodes = (data.mindmapNodes ?? []).filter((n) => validMapIds.has(n.mapId));
    const skippedNodes = (data.mindmapNodes ?? []).length - validMindmapNodes.length;
    if (skippedNodes > 0) {
      console.warn(`Import FK validation: skipped ${skippedNodes} mindmap node(s) with broken references`);
    }

    // What the backup does not carry is kept — in the remote snapshot too, or
    // compaction dropped it there and the devices drifted apart: the Shared
    // Folder (a backup can't hold file bytes; its links are ADDED) and, from
    // pre-v3 backups, the mind maps.
    const pendingIds = await getPendingIds();
    const local = await getLocalSnapshot();
    const remotePlain = creds && remoteKey ? await decryptedRemote(creds, remoteKey, signal) : null;
    const theme = data.settings?.theme ?? (localStorage.getItem('gtd25-theme') as Settings['theme']) ?? 'system';
    const replacement: SyncData = {
      syncVersion: SYNC_VERSION,
      taskLists: data.taskLists,
      tasks: validTasks,
      subtasks: validSubtasks,
      sharedItems: mergeById(remotePlain?.sharedItems, local.sharedItems, data.sharedLinks),
      ...(hasMindmaps
        ? { mindmapFolders: validMindmapFolders, mindmaps: validMindmaps, mindmapNodes: validMindmapNodes }
        : {
            mindmapFolders: mergeById(remotePlain?.mindmapFolders, local.mindmapFolders),
            mindmaps: mergeById(remotePlain?.mindmaps, local.mindmaps),
            mindmapNodes: mergeById(remotePlain?.mindmapNodes, local.mindmapNodes),
          }),
      settings: { theme },
      // A backup without them keeps this device's: they would be gone from the
      // remote snapshot, so from every device set up after it.
      pomodoroSettings: data.pomodoroSettings ?? local.pomodoroSettings,
      soundPresets: data.soundPresets ?? local.soundPresets,
    };

    // The remote first (see wipeAllData), then this device in one transaction.
    let wipedAt: number | undefined;
    if (creds && remoteKey) {
      wipedAt = await replaceRemoteSnapshot(creds, signal, remoteKey, replacement);
      remoteDone = true;
    }
    await replaceLocalEntitiesFromSnapshot(replacement, {
      clearPendingIds: pendingIds,
      dropPendingUpTo: wipedAt,
      pomodoroSettings: data.pomodoroSettings,
      soundPresets: data.soundPresets,
      // Without sync, this device is left as never synced: its content no longer
      // has anything to do with what a repository last gave it. Marked synced, a
      // later link skipped the "this replaces what is here" question and the
      // join, merged silently, and never uploaded the import (no pending
      // entries) — and a link a month on sent every imported row to the Trash
      // as "deleted on other devices". Linking now asks, then joins.
      syncMeta: creds
        ? { lastPulledAt: Date.now(), lastPushedAt: Date.now(), ...(wipedAt ? { lastWipeSeenAt: wipedAt } : {}) }
        : { lastPulledAt: undefined, lastPushedAt: undefined },
    });

    // Apply theme from imported settings
    if (data.settings?.theme) {
      storeTheme(data.settings.theme);
    }

    toast('Backup imported successfully', 'success');
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return;
    console.error('Import failed:', err);
    recordError('sync.importData', err);
    toast(remoteDone
      ? 'The backup reached sync, but this device could not finish — it does on its next sync.'
      : 'Import failed — nothing was changed.', 'error');
  } finally {
    releaseSyncLock(signal);
  }
}

export function __resetForTesting() {
  stopScheduler();
  syncStartedAt = null;
  syncAbort = null;
  legacyChecked = false;
  cachedChangelogSha = undefined;
  cachedRemoteEntries = [];
  cachedCreds = null;
  cachedChangelogTimestamp = 0;
  probeChangelogEtag = null;
  probeSnapshotEtag = null;
  remoteLeftUnapplied = false;
  compactionFailedAt = 0;
  consecutiveErrors = 0;
  pausedUntil = 0;
  pollGeneration = 0;
  if (rateLimitTimer) { clearTimeout(rateLimitTimer); rateLimitTimer = null; }
  lastErrorToastAt = 0;
  lastSyncCompletedAt = 0;
  lastActivityAt = Date.now();
  batchDeadline = null;
  versionIncompatibleListeners.clear();
  syncSuccessListeners.clear();
  passwordNeededListeners.clear();
  onSyncProgress = null;
}

/** Restore a remote tier backup everywhere — under the cross-tab sync lock, as a critical section. */
export function restoreFromBackup(tier: BackupTier): Promise<void> {
  return inCriticalSection(() => withSyncLock(() => restoreFromBackupHoldingLock(tier)));
}

async function restoreFromBackupHoldingLock(tier: BackupTier): Promise<void> {
  const signal = await waitForSyncLock();
  let remoteDone = false;

  try {
    const creds = await getCredentials();
    if (!creds) {
      toast('Sync not configured', 'error');
      return;
    }

    // The remote's current key (re-derived if the cache expired). Without a
    // remote salt this used to mint a fresh one — a key no backup opens.
    const remoteKey = await keyForRemoteReplace(creds, signal);
    if (!remoteKey) {
      toast('Encryption password required', 'error');
      return;
    }
    const { encKey, existing } = remoteKey;
    if (refuseWriteOverNewerRemote(existing?.data, 'restoreFromBackup')) return;

    // Fetch backup file
    const backupFile = await getFile(creds.pat, creds.repo, BACKUP_FILES[tier], signal);
    if (!backupFile) {
      toast('Backup file not found', 'error');
      return;
    }

    // Decrypt backup
    const backupParsed = safeParseJson<SyncData>(backupFile.data, 'backup file');
    if (!backupParsed.ok) {
      toast('Backup data corrupted', 'error');
      return;
    }
    let backupData = backupParsed.value;
    if (backupData.encryptionSalt) {
      const ok = await checkVerifier(encKey, backupData.encryptionVerifier ?? '');
      if (!ok) {
        toast('Wrong encryption password for this backup', 'error');
        return;
      }
      backupData = await decryptSyncData(encKey, backupData);
    }

    // Everything below replaces local state wholesale. Take a device-local safety
    // copy first so a mis-click is recoverable (Settings → Backups) — only now,
    // with the backup read and opened: taken before, a backup that turned out
    // missing or unreadable still cost a held copy (see pruneOldBackups).
    await createLocalBackupOrWarn();

    // The restored state, every collection included. The Shared Folder is
    // carried over rather than replaced, as by importData: an item added after
    // the backup was taken was deleted everywhere (and its file a week later),
    // and no safety copy holds the Shared Folder to bring it back. A backup
    // older than the mind maps keeps what is here and on the remote for them.
    const pendingIds = await getPendingIds();
    const local = await getLocalSnapshot();
    const remotePlain = await decryptedRemote(creds, remoteKey, signal);
    const restored: SyncData = {
      syncVersion: SYNC_VERSION,
      taskLists: backupData.taskLists,
      tasks: backupData.tasks,
      subtasks: backupData.subtasks,
      sharedItems: mergeById(backupData.sharedItems, remotePlain?.sharedItems, local.sharedItems),
      mindmapFolders: backupData.mindmaps ? backupData.mindmapFolders ?? [] : mergeById(remotePlain?.mindmapFolders, local.mindmapFolders),
      mindmaps: backupData.mindmaps ?? mergeById(remotePlain?.mindmaps, local.mindmaps),
      mindmapNodes: backupData.mindmaps ? backupData.mindmapNodes ?? [] : mergeById(remotePlain?.mindmapNodes, local.mindmapNodes),
      settings: backupData.settings ?? {
        theme: (localStorage.getItem('gtd25-theme') as Settings['theme']) ?? 'system',
      },
      // As in importData: what the backup lacks, this device's.
      pomodoroSettings: backupData.pomodoroSettings ?? (await db.pomodoroSettings.get('pomodoro')) ?? undefined,
      soundPresets: backupData.soundPresets ?? await db.soundPresets.toArray(),
    };

    // The remote first (see wipeAllData), then this device in one transaction.
    const wipedAt = await replaceRemoteSnapshot(creds, signal, { encKey, existing }, restored);
    remoteDone = true;
    await replaceLocalEntitiesFromSnapshot(restored, {
      clearPendingIds: pendingIds,
      dropPendingUpTo: wipedAt,
      pomodoroSettings: backupData.pomodoroSettings,
      soundPresets: backupData.soundPresets,
      syncMeta: { lastPulledAt: Date.now(), lastPushedAt: Date.now(), lastWipeSeenAt: wipedAt },
    });

    // Apply theme from backup settings
    if (backupData.settings?.theme) {
      storeTheme(backupData.settings.theme);
    }

    toast('Backup restored successfully', 'success');
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return;
    console.error('Restore failed:', err);
    recordError('sync.restoreFromBackup', err);
    toast(remoteDone
      ? 'The backup was restored to sync, but this device could not finish — it does on its next sync.'
      : 'Restore failed — nothing was changed.', 'error');
  } finally {
    releaseSyncLock(signal);
  }
}
