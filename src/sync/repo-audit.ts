// The repository half of the encryption audit (crypto/audit.ts): every file at
// the tip of every branch, plus the files of each branch's FIRST commit that
// differ from its tip. A key change squashes the history to one commit written
// under the new key, so after it the root is clean; commits between the root
// and the tip are NOT read (the note says how many there are) — a build that
// writes the legacy format could have added some, which the app itself never
// reads back (it only reads tips).
//
// Read-only: it downloads, never writes. Shared files are downloaded whole (the
// GitHub contents API has no range reads), so it costs what a full sync of the
// Shared Folder costs.

import { getBinaryFile, getCommit, getDefaultBranch, getFile, getHistoryEnds, getRef, getTree, listBranches } from './github-api';
import { Tally, finish, classifyBytes, classifyText, type AuditReport } from '../crypto/audit';
import { isKeyringSalt } from '../crypto/keys';
import { BLOB_BRANCH, KEEP_PATH, sharedBlobDownloadTimeoutMs } from './shared-blobs';

interface Branch { name: string; tip: Map<string, string>; root: Map<string, string>; rootSha: string; commits: number; truncated: boolean }

async function treeOf(pat: string, repo: string, commitSha: string): Promise<{ files: Map<string, string>; truncated: boolean }> {
  const { treeSha } = await getCommit(pat, repo, commitSha);
  const { entries, truncated } = await getTree(pat, repo, treeSha, true);
  return { files: new Map(entries.filter((e) => e.type === 'blob' && e.sha).map((e) => [e.path, e.sha!])), truncated };
}

async function readBranch(pat: string, repo: string, name: string): Promise<Branch | null> {
  const head = await getRef(pat, repo, name);
  if (!head) return null;
  const ends = await getHistoryEnds(pat, repo, name);
  const tip = await treeOf(pat, repo, head);
  const rootSha = ends?.root ?? head;
  const root = rootSha === head ? tip : await treeOf(pat, repo, rootSha);
  return { name, tip: tip.files, root: root.files, rootSha, commits: ends?.commits ?? 1, truncated: tip.truncated || root.truncated };
}

function auditSnapshotLike(t: Tally, label: string, json: string): void {
  let data: Record<string, unknown>;
  try { data = JSON.parse(json) as Record<string, unknown>; } catch { return; }
  if (typeof data.encryptionSalt === 'string') t.add(`${label}: key derivation`, isKeyringSalt(data.encryptionSalt) ? 'v2' : 'legacy');
  t.add(`${label}: check value`, classifyText(data.encryptionVerifier));
  for (const rows of Object.values(data)) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) t.add(`${label}: records`, classifyText((row as Record<string, unknown> | null)?._enc));
  }
}

function auditChangelog(t: Tally, label: string, json: string): void {
  let entries: unknown;
  try { entries = JSON.parse(json); } catch { return; }
  if (!Array.isArray(entries)) return;
  for (const e of entries) t.add(`${label}: changes`, classifyText((e as { data?: { _enc?: unknown } } | null)?.data?._enc));
}

function auditRegistry(t: Tally, json: string, where: string): void {
  let reg: Record<string, unknown>;
  try { reg = JSON.parse(json) as Record<string, unknown>; } catch { return; }
  for (const e of Object.values(reg ?? {})) {
    if (!e || typeof e !== 'object' || !('name' in e)) continue; // a tombstone holds no ciphertext
    const name = typeof e.name === 'string' ? e.name : '';
    // Sealed entries carry "sealed:v1:" + ciphertext; an unsealed one names the device in the clear.
    t.add(`device registry${where}: entries`, name.startsWith('sealed:v1:') ? classifyText(name.slice('sealed:v1:'.length)) : 'legacy');
  }
}

/**
 * Remote-unlock files: an ECIES blob (P-256, older builds) is legacy, an HPKE
 * blob (RFC 9180 suite named in it) current; an answer's sealed key is judged
 * as any ciphertext.
 */
function auditRemoteUnlockFile(t: Tally, json: string, where: string): void {
  const epk = (json.match(/"epk"/g) ?? []).length;
  const hpke = (json.match(/"suite":"p256-sha256-aes128gcm"/g) ?? []).length;
  for (let i = 0; i < epk; i++) t.add(`remote unlock exchanges${where}`, 'legacy');
  for (let i = 0; i < hpke; i++) t.add(`remote unlock exchanges${where}`, 'v2');
  try { t.add(`remote unlock exchanges${where}`, classifyText((JSON.parse(json) as { respBlob?: unknown }).respBlob)); } catch { /* not ours */ }
}

async function auditFile(t: Tally, pat: string, repo: string, path: string, ref: string, branch: string, where: string): Promise<void> {
  if (branch === BLOB_BRANCH || path.startsWith('gtd25-shared/')) {
    if (path === KEEP_PATH) return;
    t.add(`shared files${where}`, classifyBytes(await getBinaryFile(pat, repo, path, undefined, ref, sharedBlobDownloadTimeoutMs())));
    return;
  }
  if (!path.endsWith('.json')) return;
  const file = await getFile(pat, repo, path, undefined, ref);
  if (!file) return;
  if (path === 'gtd25-snapshot.json') auditSnapshotLike(t, `snapshot${where}`, file.data);
  else if (/^gtd25-backup-(hourly|daily|weekly)\.json$/.test(path)) auditSnapshotLike(t, `backups${where}`, file.data);
  else if (/^gtd25-snapshot-v\d+\.backup\.json$/.test(path)) auditSnapshotLike(t, `migration backups${where}`, file.data);
  else if (path === 'gtd25-changelog.json') auditChangelog(t, `changelog${where}`, file.data);
  else if (path === 'gtd25-devices.json') auditRegistry(t, file.data, where);
  else if (path === 'gtd25-key-rotation.json') {
    try { t.add(`unfinished key change${where}`, classifyText((JSON.parse(file.data) as { newVerifier?: unknown }).newVerifier)); } catch { /* not ours */ }
  }
  else if (/^gtd25-(unlock-req|unlock-resp|approver|cmd|wipe-status)-/.test(path)) auditRemoteUnlockFile(t, file.data, where);
}

export async function auditRepository(pat: string, repo: string): Promise<AuditReport> {
  const t = new Tally('repository');
  const notes: string[] = [];
  const main = await getDefaultBranch(pat, repo);
  const names = new Set([main, BLOB_BRANCH, ...await listBranches(pat, repo, 'gtd25-')]);
  for (const name of names) {
    const branch = await readBranch(pat, repo, name);
    if (!branch) continue;
    if (name !== main && name !== BLOB_BRANCH) notes.push(`Branch "${name}" exists (an unfinished device enrolment leaves one).`);
    if (branch.truncated) notes.push(`GitHub listed "${name}" only in part: some of its files were not checked.`);
    for (const [path] of branch.tip) await auditFile(t, pat, repo, path, name, name, '');
    if (branch.commits > 1) {
      for (const [path, sha] of branch.root) {
        if (branch.tip.get(path) === sha) continue; // the same bytes, counted above
        await auditFile(t, pat, repo, path, branch.rootSha, name, ' (history)');
      }
      notes.push(`"${name}" has ${branch.commits} commits: its first and latest were checked, not the ones between.`);
    }
  }
  return finish(t.all(), notes);
}
