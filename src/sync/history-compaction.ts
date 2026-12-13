// Periodic squash of the sync repo's DEFAULT branch to bound git history growth.
//
// Every sync rewrites gtd25-changelog.json (and periodically gtd25-snapshot.json),
// so the default branch accumulates a commit per push forever. This periodically
// flattens it to a single orphan commit that keeps the EXACT current tree.
//
// Why it's safe: git blob SHAs are content-addressed, so the squash leaves every
// file's SHA unchanged. The app's optimistic concurrency keys off content SHA
// (getFile -> json.sha, putFile If-Match), not commit history, so this device and
// all other devices keep syncing transparently. Recovery relies on the remote
// gtd25-backup-{hourly,daily,weekly}.json files (kept in the tree), not git
// history. Only this branch's history is dropped; GitHub GCs it on its own
// schedule (we make it unreferenced; there is no API to force GC).

import { db } from '../db';
import { getDefaultBranch, getRef, getCommit, createCommit, updateRef } from './github-api';

const MAIN_SQUASH_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000; // ~monthly
const MAIN_SQUASH_RETRY_MS = 24 * 60 * 60 * 1000;

/**
 * Flatten the default branch to a single orphan commit holding the current tree.
 * Returns true if it force-updated the ref, false if it skipped (already squashed,
 * empty, or a concurrent push raced us).
 */
export async function squashDefaultBranch(pat: string, repo: string): Promise<boolean> {
  return (await squashDefaultBranchOutcome(pat, repo)) === 'squashed';
}

/**
 * squashDefaultBranch, saying why when it did not squash: 'single' (one root
 * commit already, or no branch: nothing to gain) or 'raced' (another device
 * pushed meanwhile: worth trying again).
 */
export async function squashDefaultBranchOutcome(pat: string, repo: string): Promise<'squashed' | 'single' | 'raced'> {
  const branch = await getDefaultBranch(pat, repo);
  const head = await getRef(pat, repo, branch);
  if (!head) return 'single';

  const { treeSha, parents } = await getCommit(pat, repo, head);
  if (parents.length === 0) return 'single'; // already a single root commit — nothing to gain

  const newCommit = await createCommit(pat, repo, {
    message: 'gtd25: compact history', tree: treeSha, parents: [],
  });

  // Concurrency guard: only force-update if no one pushed to the branch meanwhile.
  const head2 = await getRef(pat, repo, branch);
  if (head2 !== head) {
    console.warn('Default branch changed during history compaction — skipping force-update');
    return 'raced';
  }
  await updateRef(pat, repo, branch, newCommit, true);
  return 'squashed';
}

/**
 * Have the next successful sync squash the default branch (through the gated
 * path below: one squash mechanism, with its retry-once-a-day on failure),
 * rather than squashing right after a write of one's own.
 */
export async function requestDefaultBranchSquash(): Promise<void> {
  await db.syncMeta.update('sync-meta', { lastMainSquashAt: 0, mainSquashFailedAt: undefined });
}

/**
 * Gated entry point, called fire-and-forget at the end of a successful sync.
 * Squashes at most once per interval. The very first call only arms the clock so
 * a fresh repo isn't force-pushed immediately.
 */
export async function maybeSquashDefaultBranch(pat: string, repo: string): Promise<void> {
  const meta = await db.syncMeta.get('sync-meta');
  const now = Date.now();
  const last = meta?.lastMainSquashAt;
  if (last == null) {
    await db.syncMeta.update('sync-meta', { lastMainSquashAt: now });
    return;
  }
  if (now - last < MAIN_SQUASH_INTERVAL_MS) return;
  // A squash that keeps failing (the branch protected against force pushes, say)
  // was retried after every successful sync: ~6 API calls and a dangling commit
  // each time. Once a day is enough.
  if (meta?.mainSquashFailedAt && now - meta.mainSquashFailedAt < MAIN_SQUASH_RETRY_MS) return;

  let outcome: Awaited<ReturnType<typeof squashDefaultBranchOutcome>>;
  try {
    outcome = await squashDefaultBranchOutcome(pat, repo);
  } catch (err) {
    await db.syncMeta.update('sync-meta', { mainSquashFailedAt: now });
    throw err;
  }
  // Another device pushed meanwhile (likely with several syncing at once): not
  // done — the next sync tries again. It used to count as done, and a squash
  // asked for after a key change then waited a month.
  if (outcome === 'raced') return;
  await db.syncMeta.update('sync-meta', { lastMainSquashAt: now, mainSquashFailedAt: undefined });
}
