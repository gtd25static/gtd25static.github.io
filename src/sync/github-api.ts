import { isParanoidFlagSet } from '../db/paranoid-flag';
import { recordServerDate, getClockSkewMs } from '../lib/clock-skew';

export class RateLimitError extends Error {
  /** When the limit lifts, on this device's clock. */
  resetAtMs: number;
  constructor(resetAtMs: number) {
    super('GitHub API rate limit exceeded');
    this.name = 'RateLimitError';
    this.resetAtMs = resetAtMs;
  }
}

// In Paranoid Mode, strip the app-identifying commit message ("gtd25 sync: …")
// so a TLS-intercepting proxy doesn't see the app branded in the request body.
// Commit messages are write-only (never read back by the app), so neutralizing
// them is purely a wire-fingerprint reduction with no functional effect. The
// URL path still carries the filename — renaming those is a separate migration.
const GENERIC_COMMIT_MESSAGE = 'update';
function commitMessage(branded: string): string {
  return isParanoidFlagSet() ? GENERIC_COMMIT_MESSAGE : branded;
}

const BASE_TIMEOUT_MS = 15_000;

/**
 * Time budget for a request moving `bytes` over the wire: 15 s, plus a second per
 * 256 KiB (a ~2 Mbit/s floor) — a shared file of tens of MB used to be aborted at
 * 15 s on slower links, and every retry sent it whole again. Below 256 KiB this
 * is the plain 15 s.
 */
export function transferTimeoutMs(bytes: number): number {
  return BASE_TIMEOUT_MS + Math.floor(bytes / 262_144) * 1000;
}

// A Contents API GET inlines files up to 1 MB as base64 (~1.4 MB of JSON); its
// size is unknown until it arrives, so it gets the budget of the largest one.
const CONTENTS_DOWNLOAD_TIMEOUT_MS = transferTimeoutMs(1_400_000);

// GitHub asks clients that hit a secondary rate limit without a Retry-After to
// wait at least a minute.
const SECONDARY_LIMIT_WAIT_MS = 60_000;

// Low-level fetch against a full api.github.com URL, with auth, timeout and
// rate-limit detection. Used by both the Contents helpers and the Git Data API
// helpers (which live under /git/... rather than /contents/...). The timeout
// scales with the request body unless the caller sets one (a download's size is
// only known to the caller).
// --- Transient failures ---
//
// GitHub answers a request now and then with a 502/503/504 (or a 500), or the
// connection drops or stalls: errors that a second try, a moment later, does
// not get. Each used to fail the whole operation it was part of — a sync, a
// key change, the move to the current encryption format, a remote-unlock
// hand-out — which then waited minutes to start over. Every request is now
// tried up to RETRY_DELAYS_MS.length + 1 times, after a short, jittered wait.
//
// Writes too, because every write here is safe to repeat: Contents writes name
// the sha they replace (a repeat of one that did land meets a 409, the
// "CONFLICT" every caller already re-reads and resolves; a delete that did
// land meets a 404, accepted), and Git Data writes are content-addressed (the
// same blob, tree or commit again) or fast-forward a ref (a forced ref move is
// the exception: see updateRef). Not
// retried: 4xx (the request itself is the problem), rate limits (their own
// handling, below), a caller's abort, keepalive requests (the page is going).
const RETRY_DELAYS_MS = [400, 1500];
const TRANSIENT_STATUS = new Set([500, 502, 503, 504]);
const LARGE_BODY = 1024 * 1024;

function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms * (1 + Math.random() * 0.5));
    const onAbort = () => { clearTimeout(timer); reject(signal!.reason); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function apiFetch(
  pat: string,
  url: string,
  options?: RequestInit,
  signal?: AbortSignal,
  keepalive?: boolean,
  timeoutMs?: number,
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const last = keepalive || attempt >= RETRY_DELAYS_MS.length;
    try {
      const resp = await apiFetchOnce(pat, url, options, signal, keepalive, timeoutMs);
      if (last || !TRANSIENT_STATUS.has(resp.status)) return resp;
    } catch (err) {
      // A caller's abort, a rate limit, or out of tries: as it was.
      if (last || signal?.aborted || err instanceof RateLimitError) throw err;
      // A large upload that ran out of time would only run out again: sent once
      // (three times was ~3× the mobile data and minutes holding the blob lock).
      if (err instanceof Error && err.name === 'TimeoutError' && typeof options?.body === 'string' && options.body.length > LARGE_BODY) throw err;
      // Otherwise a network failure (TypeError) or this request's own timeout.
    }
    await sleepUnlessAborted(RETRY_DELAYS_MS[attempt], signal);
  }
}

async function apiFetchOnce(
  pat: string,
  url: string,
  options?: RequestInit,
  signal?: AbortSignal,
  keepalive?: boolean,
  timeoutMs?: number,
): Promise<Response> {
  const budget = timeoutMs ?? transferTimeoutMs(typeof options?.body === 'string' ? options.body.length : 0);
  // keepalive requests outlive the page — skip timeout/abort signal
  const fetchSignal = keepalive
    ? undefined
    : signal
      ? AbortSignal.any([AbortSignal.timeout(budget), signal])
      : AbortSignal.timeout(budget);
  const resp = await fetch(url, {
    ...options,
    cache: 'no-store',
    signal: fetchSignal,
    keepalive,
    headers: {
      Authorization: `Bearer ${pat}`,
      Accept: 'application/vnd.github.v3+json',
      'Content-Type': 'application/json',
      ...options?.headers,
    },
  });

  // Every response carries the server's clock — free skew detection for the
  // LWW merge, which is only as trustworthy as the writing device's Date.now().
  const skewMs = recordServerDate(resp.headers.get('Date'));

  // Rate limits: a 403 with no requests left (primary), a 429, a 403 with
  // Retry-After, or a 403 whose message says so (secondary). A secondary limit
  // used to read as "Token rejected — check PAT", nudging the user to replace a
  // token that worked.
  if (resp.status === 403 || resp.status === 429) {
    const remaining = resp.headers.get('X-RateLimit-Remaining');
    const resetHeader = resp.headers.get('X-RateLimit-Reset');
    const retryAfter = parseInt(resp.headers.get('Retry-After') ?? '', 10);
    if (Number.isFinite(retryAfter)) throw new RateLimitError(Date.now() + retryAfter * 1000);
    if (remaining === '0' && resetHeader) {
      // The only reset on the server's clock: on this device's it is the skew
      // later (positive: this device is ahead). Every other case is counted
      // from this device's Date.now() already.
      const resetAtMs = parseInt(resetHeader, 10) * 1000 + (skewMs ?? getClockSkewMs() ?? 0);
      throw new RateLimitError(resetAtMs);
    }
    if (resp.status === 429) throw new RateLimitError(Date.now() + SECONDARY_LIMIT_WAIT_MS);
    const message = await resp.clone().text().catch(() => '');
    if (/rate limit/i.test(message)) throw new RateLimitError(Date.now() + SECONDARY_LIMIT_WAIT_MS);
  }

  return resp;
}

/**
 * The server's clock, from the commit a Contents write created. api.github.com
 * does not expose its Date header to browsers (it is not in
 * Access-Control-Expose-Headers), so the skew check apiFetch feeds was blind in
 * the app; the committer date of a write is set by the server.
 */
function recordCommitDate(json: unknown): void {
  const date = (json as { commit?: { committer?: { date?: unknown } } } | null)?.commit?.committer?.date;
  if (typeof date === 'string') recordServerDate(date);
}

async function githubFetch(
  pat: string,
  repo: string,
  path: string,
  options?: RequestInit,
  signal?: AbortSignal,
  keepalive?: boolean,
  timeoutMs?: number,
) {
  return apiFetch(pat, `https://api.github.com/repos/${repo}/contents/${path}`, options, signal, keepalive, timeoutMs);
}

function utf8ToBase64(str: string): string {
  // In chunks: one character per byte through an array held ~20× the file in
  // memory (12 MB → ~250 MB), enough to crash a phone.
  return bytesToBase64(new TextEncoder().encode(str));
}

function base64ToUtf8(base64: string): string {
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

// Chunked base64 of raw bytes — avoids the call-stack/string-length limits that
// String.fromCharCode(...bytes) or a per-byte loop hit on multi-MB blobs.
function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export async function testConnection(pat: string, repo: string): Promise<boolean> {
  try {
    const resp = await fetch(`https://api.github.com/repos/${repo}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${pat}`, Accept: 'application/vnd.github.v3+json' },
    });
    return resp.ok;
  } catch {
    return false;
  }
}

export interface TokenReach {
  /** A classic token's scopes (X-OAuth-Scopes); null for a fine-grained token, or when unknown. */
  classicScopes: string[] | null;
  /** Whether the token can push to the repository that serves this app. */
  canPushAppSite: boolean;
}

/**
 * How far the sync token reaches beyond the sync repository. A classic token with
 * `repo` scope opens every repository of its account — on the account that hosts
 * this app, its own site too: one push there runs on every device at the next
 * update, so a PAT leaked to a TLS proxy, a keylogger or a disk image (Scenarios
 * 4, 5, 8) would become code execution everywhere. Best-effort; never throws.
 */
export async function tokenReach(pat: string): Promise<TokenReach> {
  const headers = { Authorization: `Bearer ${pat}`, Accept: 'application/vnd.github.v3+json' };
  const get = (url: string) => fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15_000), headers });
  let classicScopes: string[] | null = null;
  try {
    const resp = await get('https://api.github.com/user');
    const raw = resp.headers.get('X-OAuth-Scopes');
    if (resp.ok && raw !== null) classicScopes = raw.split(',').map((scope) => scope.trim()).filter(Boolean);
  } catch { /* unknown */ }
  let canPushAppSite = false;
  const host = typeof location === 'undefined' ? '' : location.hostname;
  if (host.endsWith('.github.io')) {
    const owner = host.slice(0, -'.github.io'.length);
    try {
      const resp = await get(`https://api.github.com/repos/${owner}/${host}`);
      if (resp.ok) canPushAppSite = !!((await resp.json()) as { permissions?: { push?: boolean } }).permissions?.push;
    } catch { /* unknown */ }
  }
  return { classicScopes, canPushAppSite };
}

/** What to tell the user about a token that reaches too far, or null. */
export function tokenReachWarning(reach: TokenReach): string | null {
  if (reach.canPushAppSite) {
    return 'This token can push to the repository that hosts this app: whoever obtains it could change the app on every device. Use a fine-grained token limited to your sync repository.';
  }
  if (reach.classicScopes?.some((scope) => scope === 'repo' || scope === 'public_repo' || scope === 'workflow')) {
    return 'This classic token opens all your repositories. A fine-grained token limited to the sync repository (Contents: read and write) is safer.';
  }
  return null;
}

export async function getFile(
  pat: string,
  repo: string,
  path: string,
  signal?: AbortSignal,
  ref?: string,
): Promise<{ data: string; sha: string; etag?: string } | null> {
  const resp = await githubFetch(
    pat, repo, ref ? `${path}?ref=${encodeURIComponent(ref)}` : path, undefined, signal, false, CONTENTS_DOWNLOAD_TIMEOUT_MS,
  );
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`GitHub API error: ${resp.status}`);
  // The ETag lets a later conditional GET (the Paranoid idle probe) ask whether
  // the file changed since this read.
  const etag = resp.headers.get('ETag') ?? undefined;
  return { ...(await decodeContentsResponse(pat, repo, path, await resp.json(), signal)), etag };
}

// The snapshot and changelog are written by whoever holds the PAT, and parsed
// whole: past this a file is refused rather than downloaded and parsed until the
// tab runs out of memory (the same bound as a backup import's decoded data).
export const MAX_REMOTE_FILE_BYTES = 80 * 1024 * 1024;

// The Contents API only inlines files up to 1 MB. Above that it answers with
// `content: ""` and `encoding: "none"` — decoding that as base64 silently yields
// an empty file, which the sync engine then read as an empty/corrupt snapshot
// (~900 tasks is enough to get there). The bytes come from the git blob of the
// SAME sha, so content and sha can't drift apart between the two requests.
async function decodeContentsResponse(
  pat: string,
  repo: string,
  path: string,
  json: unknown,
  signal?: AbortSignal,
): Promise<{ data: string; sha: string }> {
  const file = json as { content?: unknown; sha?: unknown; encoding?: unknown; size?: unknown } | null;
  // Validate response shape — GitHub may return HTML error pages or malformed JSON
  if (!file || typeof file.content !== 'string' || typeof file.sha !== 'string') {
    throw new Error(`Malformed GitHub response for ${path}: missing content or sha`);
  }
  if (typeof file.size === 'number' && file.size > MAX_REMOTE_FILE_BYTES) {
    throw new Error(`${path} is too large to sync (${file.size} bytes)`);
  }
  const notInlined = file.encoding === 'none' || (file.content === '' && typeof file.size === 'number' && file.size > 0);
  if (notInlined) {
    // Sized by the file: a fixed 15 s never finished a few-MB snapshot on a slow
    // mobile link, so a device there could not sync (nor push) at all.
    const resp = await apiFetch(pat, gitUrl(repo, `git/blobs/${file.sha}`), {
      headers: { Accept: 'application/vnd.github.raw' },
    }, signal, false, transferTimeoutMs(typeof file.size === 'number' ? file.size : MAX_REMOTE_FILE_BYTES));
    if (!resp.ok) throw new Error(`GitHub API error: ${resp.status} (blob for ${path})`);
    const declared = Number(resp.headers.get('Content-Length'));
    if (declared > MAX_REMOTE_FILE_BYTES) throw new Error(`${path} is too large to sync (${declared} bytes)`);
    const bytes = await resp.arrayBuffer();
    if (bytes.byteLength > MAX_REMOTE_FILE_BYTES) throw new Error(`${path} is too large to sync (${bytes.byteLength} bytes)`);
    return { data: new TextDecoder().decode(bytes), sha: file.sha };
  }
  let data: string;
  try {
    data = base64ToUtf8(file.content);
  } catch (err) {
    throw new Error(`Failed to decode base64 content for ${path}: ${err instanceof Error ? err.message : err}`);
  }
  return { data, sha: file.sha };
}

// Conditional GET for cheap polling: pass the previous ETag as `If-None-Match`.
// A 304 ("unchanged") does NOT count against the GitHub rate limit, so the lock
// screen can poll the mailbox tightly. Distinct from getFile() so existing
// callers and their return shape are untouched.
export type ConditionalFile =
  | { status: 'unchanged'; etag: string }
  | { status: 'ok'; data: string; sha: string; etag: string | null }
  | { status: 'absent' };

export async function getFileConditional(
  pat: string,
  repo: string,
  path: string,
  etag?: string | null,
  signal?: AbortSignal,
): Promise<ConditionalFile> {
  const options = etag ? { headers: { 'If-None-Match': etag } } : undefined;
  const resp = await githubFetch(pat, repo, path, options, signal);
  if (resp.status === 304) return { status: 'unchanged', etag: etag as string };
  if (resp.status === 404) return { status: 'absent' };
  if (!resp.ok) throw new Error(`GitHub API error: ${resp.status}`);

  const newEtag = resp.headers.get('ETag');
  const { data, sha } = await decodeContentsResponse(pat, repo, path, await resp.json(), signal);
  return { status: 'ok', data, sha, etag: newEtag };
}

export async function putFile(
  pat: string,
  repo: string,
  path: string,
  content: string,
  sha?: string,
  signal?: AbortSignal,
  options?: { keepalive?: boolean; branch?: string },
): Promise<string> {
  const body: Record<string, string> = {
    message: commitMessage(`gtd25 sync: ${path}`),
    content: utf8ToBase64(content),
  };
  if (sha) body.sha = sha;
  if (options?.branch) body.branch = options.branch;

  const resp = await githubFetch(pat, repo, path, {
    method: 'PUT',
    body: JSON.stringify(body),
  }, signal, options?.keepalive);

  if (resp.status === 409) throw new Error('CONFLICT');
  // A create (no sha) that finds the file there is a 422 — e.g. the retry of a
  // create whose reply was lost. It is the same race as a 409: re-read, retry.
  if (resp.status === 422 && !sha) throw new Error('CONFLICT');
  if (!resp.ok) throw new Error(`GitHub API error: ${resp.status}`);

  const json = await resp.json();
  recordCommitDate(json);
  return json.content.sha;
}

export async function deleteFile(
  pat: string,
  repo: string,
  path: string,
  sha: string,
  signal?: AbortSignal,
  branch?: string,
): Promise<void> {
  const body: Record<string, string> = { message: commitMessage(`gtd25: remove ${path}`), sha };
  if (branch) body.branch = branch;
  const resp = await githubFetch(pat, repo, path, {
    method: 'DELETE',
    body: JSON.stringify(body),
  }, signal);
  if (!resp.ok && resp.status !== 404) {
    throw new Error(`GitHub API error deleting ${path}: ${resp.status}`);
  }
}

// --- Binary blobs (Shared Folder) ---
// The text helpers above assume UTF-8 and the Contents API JSON `content` field,
// which is empty for files >1 MB. These handle raw bytes and large files:
// upload via base64 in the Contents PUT (auto-commits), download via the raw
// media type (returns full content regardless of the 1 MB JSON limit).

export async function putBinaryFile(
  pat: string,
  repo: string,
  path: string,
  bytes: Uint8Array,
  sha?: string,
  signal?: AbortSignal,
  branch?: string,
): Promise<string> {
  const body: Record<string, string> = {
    message: commitMessage(`gtd25 sync: ${path}`),
    content: bytesToBase64(bytes),
  };
  if (sha) body.sha = sha;
  if (branch) body.branch = branch;

  const resp = await githubFetch(pat, repo, path, {
    method: 'PUT',
    body: JSON.stringify(body),
  }, signal);

  if (resp.status === 409) throw new Error('CONFLICT');
  if (resp.status === 422 && !sha) throw new Error('CONFLICT');
  if (!resp.ok) throw new Error(`GitHub API error: ${resp.status}`);

  const json = await resp.json();
  recordCommitDate(json);
  return json.content.sha;
}

export async function getBinaryFile(
  pat: string,
  repo: string,
  path: string,
  signal?: AbortSignal,
  ref?: string,
  timeoutMs?: number,
): Promise<Uint8Array | null> {
  const resp = await githubFetch(
    pat,
    repo,
    ref ? `${path}?ref=${encodeURIComponent(ref)}` : path,
    { headers: { Accept: 'application/vnd.github.raw' } },
    signal,
    false,
    timeoutMs,
  );
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`GitHub API error: ${resp.status}`);
  return new Uint8Array(await resp.arrayBuffer());
}

// Fetch just the blob SHA (needed to delete a >1 MB file when we don't hold it).
export async function getFileSha(
  pat: string,
  repo: string,
  path: string,
  signal?: AbortSignal,
  ref?: string,
): Promise<string | null> {
  const resp = await githubFetch(pat, repo, ref ? `${path}?ref=${encodeURIComponent(ref)}` : path, undefined, signal);
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`GitHub API error: ${resp.status}`);
  const json = await resp.json();
  if (!json || typeof json.sha !== 'string') {
    throw new Error(`Malformed GitHub response for ${path}: missing sha`);
  }
  return json.sha;
}

// --- Git Data API (branch/tree/commit plumbing for blob history compaction) ---
// These hit /repos/{repo}/git/... rather than /contents/..., so they bypass
// githubFetch and use apiFetch directly.

const gitUrl = (repo: string, sub: string) => `https://api.github.com/repos/${repo}/${sub}`;

export interface GitTreeEntry {
  path: string;
  mode: string;     // e.g. '100644'
  type: 'blob' | 'tree' | 'commit';
  sha: string | null;
}

/** Resolve a branch to its head commit SHA, or null if the branch doesn't exist. */
export async function getRef(pat: string, repo: string, branch: string, signal?: AbortSignal): Promise<string | null> {
  const resp = await apiFetch(pat, gitUrl(repo, `git/ref/heads/${encodeURIComponent(branch)}`), undefined, signal);
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`GitHub API error (getRef ${branch}): ${resp.status}`);
  const json = await resp.json();
  return json?.object?.sha ?? null;
}

export async function createRef(pat: string, repo: string, branch: string, sha: string, signal?: AbortSignal): Promise<void> {
  const resp = await apiFetch(pat, gitUrl(repo, 'git/refs'), {
    method: 'POST',
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha }),
  }, signal);
  if (!resp.ok) throw new Error(`GitHub API error (createRef ${branch}): ${resp.status}`);
}

/** The branches whose names start with `prefix`. */
export async function listBranches(pat: string, repo: string, prefix: string, signal?: AbortSignal): Promise<string[]> {
  const resp = await apiFetch(pat, gitUrl(repo, `git/matching-refs/heads/${encodeURIComponent(prefix)}`), undefined, signal);
  if (!resp.ok) throw new Error(`GitHub API error (listBranches): ${resp.status}`);
  const json = await resp.json();
  if (!Array.isArray(json)) return [];
  return json
    .map((r: { ref?: unknown }) => (typeof r?.ref === 'string' ? r.ref : ''))
    .filter((ref: string) => ref.startsWith('refs/heads/'))
    .map((ref: string) => ref.slice('refs/heads/'.length));
}

/** Delete a branch. One already gone is not an error. */
export async function deleteRef(pat: string, repo: string, branch: string, signal?: AbortSignal): Promise<void> {
  const resp = await apiFetch(pat, gitUrl(repo, `git/refs/heads/${encodeURIComponent(branch)}`), { method: 'DELETE' }, signal);
  // 422 "Reference does not exist" is GitHub's answer for a branch already deleted.
  if (!resp.ok && resp.status !== 404 && resp.status !== 422) {
    throw new Error(`GitHub API error (deleteRef ${branch}): ${resp.status}`);
  }
}

export async function updateRef(pat: string, repo: string, branch: string, sha: string, force: boolean, signal?: AbortSignal): Promise<void> {
  const url = gitUrl(repo, `git/refs/heads/${encodeURIComponent(branch)}`);
  const init: RequestInit = { method: 'PATCH', body: JSON.stringify({ sha, force }) };
  if (!force) {
    // A fast-forward: repeating one that landed moves nothing, so the usual retry is safe.
    const resp = await apiFetch(pat, url, init, signal);
    if (!resp.ok) throw new Error(`GitHub API error (updateRef ${branch}): ${resp.status}`);
    return;
  }
  // A FORCED move is never sent twice. If the first one landed with its reply
  // lost, another device may have pushed on top of it since, and a repeat would
  // move the branch back over that push — losing it. After an unclear failure the
  // branch is read instead: on `sha`, the move happened; anything else, it failed
  // (the caller's next attempt starts from a fresh read).
  let status: number | string = 'network';
  try {
    const resp = await apiFetchOnce(pat, url, init, signal);
    if (resp.ok) return;
    if (!TRANSIENT_STATUS.has(resp.status)) throw new Error(`GitHub API error (updateRef ${branch}): ${resp.status}`);
    status = resp.status;
  } catch (err) {
    if (signal?.aborted || err instanceof RateLimitError || (err instanceof Error && err.message.startsWith('GitHub API error (updateRef'))) throw err;
  }
  if ((await getRef(pat, repo, branch, signal)) === sha) return;
  throw new Error(`GitHub API error (updateRef ${branch}): ${status}`);
}

export async function getCommit(pat: string, repo: string, sha: string, signal?: AbortSignal): Promise<{ treeSha: string; parents: string[] }> {
  const resp = await apiFetch(pat, gitUrl(repo, `git/commits/${sha}`), undefined, signal);
  if (!resp.ok) throw new Error(`GitHub API error (getCommit): ${resp.status}`);
  const json = await resp.json();
  if (!json?.tree?.sha) throw new Error('Malformed commit response: missing tree');
  const parents = Array.isArray(json.parents) ? json.parents.map((p: { sha: string }) => p.sha) : [];
  return { treeSha: json.tree.sha, parents };
}

/**
 * How many commits `branch` has and which is its first (root) — two requests
 * whatever the length (the commits list, one per page, and its last page).
 * Null when the branch has none. History is linear here (every write is a
 * fast-forward or a squash), so the last commit listed is the root.
 */
export async function getHistoryEnds(pat: string, repo: string, branch: string, signal?: AbortSignal): Promise<{ commits: number; root: string } | null> {
  const page = (n: number) => gitUrl(repo, `commits?sha=${encodeURIComponent(branch)}&per_page=1&page=${n}`);
  const first = await apiFetch(pat, page(1), undefined, signal);
  if (first.status === 404 || first.status === 409) return null; // no such branch / empty repository
  if (!first.ok) throw new Error(`GitHub API error (listCommits): ${first.status}`);
  const last = /[?&]page=(\d+)>;\s*rel="last"/.exec(first.headers.get('Link') ?? '');
  if (!last) {
    const json = await first.json();
    return Array.isArray(json) && json[0]?.sha ? { commits: 1, root: String(json[0].sha) } : null;
  }
  const resp = await apiFetch(pat, page(Number(last[1])), undefined, signal);
  if (!resp.ok) throw new Error(`GitHub API error (listCommits): ${resp.status}`);
  const json = await resp.json();
  if (!Array.isArray(json) || !json[0]?.sha) throw new Error('Malformed commits response');
  return { commits: Number(last[1]), root: String(json[0].sha) };
}

/** The repo's default branch name (e.g. 'main' / 'master'). */
export async function getDefaultBranch(pat: string, repo: string, signal?: AbortSignal): Promise<string> {
  const resp = await apiFetch(pat, `https://api.github.com/repos/${repo}`, undefined, signal);
  if (!resp.ok) throw new Error(`GitHub API error (getDefaultBranch): ${resp.status}`);
  const json = await resp.json();
  if (typeof json?.default_branch !== 'string') throw new Error('Malformed repo response: missing default_branch');
  return json.default_branch;
}

export async function getTree(pat: string, repo: string, treeSha: string, recursive: boolean, signal?: AbortSignal): Promise<{ entries: GitTreeEntry[]; truncated: boolean }> {
  const resp = await apiFetch(pat, gitUrl(repo, `git/trees/${treeSha}${recursive ? '?recursive=1' : ''}`), undefined, signal);
  if (!resp.ok) throw new Error(`GitHub API error (getTree): ${resp.status}`);
  const json = await resp.json();
  return { entries: (json?.tree ?? []) as GitTreeEntry[], truncated: !!json?.truncated };
}

export async function createTree(pat: string, repo: string, entries: GitTreeEntry[], signal?: AbortSignal): Promise<string> {
  const resp = await apiFetch(pat, gitUrl(repo, 'git/trees'), {
    method: 'POST',
    body: JSON.stringify({ tree: entries }),
  }, signal);
  if (!resp.ok) throw new Error(`GitHub API error (createTree): ${resp.status}`);
  const json = await resp.json();
  if (!json?.sha) throw new Error('Malformed createTree response: missing sha');
  return json.sha;
}

export async function createCommit(
  pat: string,
  repo: string,
  params: { message: string; tree: string; parents: string[] },
  signal?: AbortSignal,
): Promise<string> {
  const resp = await apiFetch(pat, gitUrl(repo, 'git/commits'), {
    method: 'POST',
    body: JSON.stringify({ ...params, message: commitMessage(params.message) }),
  }, signal);
  if (!resp.ok) throw new Error(`GitHub API error (createCommit): ${resp.status}`);
  const json = await resp.json();
  if (!json?.sha) throw new Error('Malformed createCommit response: missing sha');
  return json.sha;
}

export async function createBlobBase64(pat: string, repo: string, base64: string, signal?: AbortSignal): Promise<string> {
  const resp = await apiFetch(pat, gitUrl(repo, 'git/blobs'), {
    method: 'POST',
    body: JSON.stringify({ content: base64, encoding: 'base64' }),
  }, signal);
  if (!resp.ok) throw new Error(`GitHub API error (createBlob): ${resp.status}`);
  const json = await resp.json();
  if (!json?.sha) throw new Error('Malformed createBlob response: missing sha');
  return json.sha;
}

