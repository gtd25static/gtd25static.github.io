// Re-seal: every at-rest ciphertext of a Paranoid device rewritten in the
// current format (crypto/envelope.ts) under the SAME DEK.
//
// Not a re-key (vault-rekey.ts): a fresh DEK would orphan every wrap whose KEK
// is not at hand — slot 2, enrolled security keys, the remote-unlock key — and
// a re-key drops them. Here the DEK and its wraps stay; only the format of what
// the DEK encrypts changes, so every way into the vault keeps working.
//
// Safe to interrupt and to run again: it only touches ciphertext still in a
// legacy format, all crypto happens before any write, and each row is replaced
// only if it still holds exactly the ciphertext that was read (compare-and-swap
// in one native IndexedDB transaction per batch), so a row another tab wrote
// meanwhile is never overwritten with an older version of itself. A row the DEK
// cannot open is left as it is (it is already shown as unreadable).
//
// Native IndexedDB, not Dexie: no middleware runs (the rows are already
// encrypted) and no hook records these writes as user changes — the content is
// identical, only its encoding changes.

import { db } from './index';
import type { Vault } from './models';
import { decryptRow, encryptRow, type Row } from './vault-middleware';
import { classifyBytes, classifyText, eachRawRow } from '../crypto/audit';
import { ctx } from '../crypto/envelope';
import { createVerifier, decryptBlob, decryptBytes, encryptBlob, encryptBytes } from '../sync/crypto';

export interface ResealProgress { done: number; total: number }
export interface ResealResult { rewritten: number; unreadable: number }

const ROW_TABLES = ['taskLists', 'tasks', 'subtasks', 'sharedItems', 'mindmapFolders', 'mindmaps', 'mindmapNodes', 'syncConflicts', 'changeLog'];
const BATCH = 200;

type Swap = { table: string; id: string; same: (current: Row) => boolean; next: Row };

function rawAll(table: string): Promise<Row[]> {
  const idb = db.backendDB();
  return new Promise((resolve, reject) => {
    const req = idb.transaction(table, 'readonly').objectStore(table).getAll();
    req.onsuccess = () => resolve(req.result as Row[]);
    req.onerror = () => reject(req.error);
  });
}

function rawGet(table: string, id: string): Promise<Row | undefined> {
  return new Promise((resolve, reject) => {
    const req = db.backendDB().transaction(table, 'readonly').objectStore(table).get(id);
    req.onsuccess = () => resolve(req.result as Row | undefined);
    req.onerror = () => reject(req.error);
  });
}

function ciphertextOf(table: string, row: Row): unknown {
  return table === 'changeLog' ? (row.data as Row | undefined)?._enc : row._enc;
}

function sameBytes(a: unknown, b: unknown): boolean {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Apply swaps, compare-and-swap, in one readwrite transaction. Resolves with how many landed. */
function applySwaps(swaps: Swap[]): Promise<number> {
  if (swaps.length === 0) return Promise.resolve(0);
  const stores = [...new Set(swaps.map((s) => s.table))];
  return new Promise((resolve, reject) => {
    const tx = db.backendDB().transaction(stores, 'readwrite');
    let landed = 0;
    for (const s of swaps) {
      const store = tx.objectStore(s.table);
      const get = store.get(s.id);
      get.onsuccess = () => {
        const current = get.result as Row | undefined;
        if (current && s.same(current)) {
          store.put(s.next);
          landed++;
        }
      };
    }
    tx.oncomplete = () => resolve(landed);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('Re-seal transaction aborted'));
  });
}

/** How many at-rest ciphertexts are still in a legacy format (0 = nothing to do). */
export async function countLegacyAtRest(): Promise<number> {
  let n = 0;
  for (const table of ROW_TABLES) for (const row of await rawAll(table)) if (classifyText(ciphertextOf(table, row)) === 'legacy') n++;
  await eachRawRow('sharedBlobs', (b) => { if (classifyBytes(b.data) === 'legacy') n++; });
  for (const b of await rawAll('localBackups')) if (classifyText(b.encrypted) === 'legacy') n++;
  const vault = await db.vault.get('vault');
  if (vault) {
    for (const v of [vault.verifier, vault.secrets, vault.rukWrappedByDek, vault.rukNextWrappedByDek, vault.remoteUnlock?.seal]) {
      if (classifyText(v) === 'legacy') n++;
    }
  }
  return n;
}

/**
 * Rewrite every legacy at-rest ciphertext under `dek` in the current format.
 * The caller holds the vault unlocked with this DEK.
 */
export async function resealAtRest(dek: CryptoKey, onProgress: (p: ResealProgress) => void = () => {}): Promise<ResealResult> {
  const total = await countLegacyAtRest();
  let done = 0;
  let rewritten = 0;
  let unreadable = 0;
  onProgress({ done, total });
  const flush = async (swaps: Swap[]) => {
    rewritten += await applySwaps(swaps);
    done += swaps.length;
    onProgress({ done: Math.min(done, total), total });
  };

  // Records, conflicts and pending changes.
  for (const table of ROW_TABLES) {
    let swaps: Swap[] = [];
    for (const raw of await rawAll(table)) {
      const old = ciphertextOf(table, raw);
      if (classifyText(old) !== 'legacy') continue;
      try {
        const plain = await decryptRow(table, dek, raw);
        const next = await encryptRow(table, dek, plain) as Row;
        swaps.push({ table, id: String(raw.id), same: (cur) => ciphertextOf(table, cur) === old, next });
      } catch {
        unreadable++;
        done++;
      }
      if (swaps.length >= BATCH) { await flush(swaps); swaps = []; }
    }
    await flush(swaps);
  }

  // The shared-file cache (a mirror of the repository: one that does not open is
  // just re-downloaded later). One file at a time: each may be tens of MB.
  const legacyBlobIds: string[] = [];
  await eachRawRow('sharedBlobs', (b) => { if (classifyBytes(b.data) === 'legacy') legacyBlobIds.push(String(b.id)); });
  for (const id of legacyBlobIds) {
    const raw = await rawGet('sharedBlobs', id);
    if (!raw || classifyBytes(raw.data) !== 'legacy') { done++; continue; }
    try {
      const plain = await decryptBytes(dek, raw.data as Uint8Array, ctx('blob-cache', id));
      const data = await encryptBytes(dek, plain, ctx('blob-cache', id));
      await flush([{ table: 'sharedBlobs', id, same: (cur) => sameBytes(cur.data, raw.data), next: { ...raw, data } }]);
    } catch {
      unreadable++;
      done++;
    }
  }

  const swaps: Swap[] = [];
  // Safety backups.
  for (const raw of await rawAll('localBackups')) {
    const old = raw.encrypted;
    if (classifyText(old) !== 'legacy') continue;
    const id = String(raw.id);
    try {
      const body = await decryptBlob(dek, old as string, ctx('local-backup', id));
      swaps.push({ table: 'localBackups', id, same: (cur) => cur.encrypted === old, next: { ...raw, encrypted: await encryptBlob(dek, body, ctx('local-backup', id)) } });
    } catch {
      unreadable++;
      done++;
    }
  }
  await flush(swaps);

  // The vault row's own ciphertext under the DEK (its wraps are rewritten where their KEK is used).
  const vault = await db.vault.get('vault');
  if (vault) {
    const patch: Record<string, unknown> = {};
    const reseal = async (field: string, value: string | undefined, c: ReturnType<typeof ctx>) => {
      if (classifyText(value) !== 'legacy') return;
      try {
        patch[field] = await encryptBlob(dek, await decryptBlob(dek, value!, c), c);
      } catch {
        unreadable++;
      }
    };
    if (classifyText(vault.verifier) === 'legacy') patch.verifier = await createVerifier(dek, 'vault');
    await reseal('secrets', vault.secrets, ctx('vault-secrets'));
    await reseal('rukWrappedByDek', vault.rukWrappedByDek, ctx('ruk-by-dek', 'current'));
    await reseal('rukNextWrappedByDek', vault.rukNextWrappedByDek, ctx('ruk-by-dek', 'next'));
    let seal: string | undefined;
    if (vault.remoteUnlock?.seal && classifyText(vault.remoteUnlock.seal) === 'legacy') {
      try {
        seal = await encryptBlob(dek, await decryptBlob(dek, vault.remoteUnlock.seal, ctx('approvers')), ctx('approvers'));
      } catch {
        unreadable++;
      }
    }
    const fields = Object.keys(patch);
    if (fields.length || seal) {
      await db.transaction('rw', db.vault, async () => {
        const current = await db.vault.get('vault');
        if (!current) return;
        // Only what still holds what was read (a concurrent change wins).
        const update: Record<string, unknown> = {};
        for (const f of fields) if ((current as unknown as Record<string, unknown>)[f] === (vault as unknown as Record<string, unknown>)[f]) update[f] = patch[f];
        if (seal && current.remoteUnlock?.seal === vault.remoteUnlock?.seal) update.remoteUnlock = { ...current.remoteUnlock, seal };
        if (Object.keys(update).length) {
          await db.vault.update('vault', update as Partial<Vault>);
          rewritten += Object.keys(update).length;
        }
      });
    }
    done += fields.length + (seal ? 1 : 0);
    onProgress({ done: Math.min(done, total), total });
  }
  return { rewritten, unreadable };
}
