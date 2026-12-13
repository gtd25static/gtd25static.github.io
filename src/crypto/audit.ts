// Encryption audit: which format every ciphertext this device and its sync
// repository hold is in — the v2 envelope (crypto/envelope.ts) or a legacy,
// header-less one. The migration is done when nothing legacy is left; the
// release that drops the legacy readers waits for a clean report from every
// device (see suites.ts, ACCEPT_LEGACY).
//
// Read-only. Local rows are read straight from IndexedDB (no middleware: the
// point is the bytes on disk, and no decryption happens). It reports counts
// and names of kinds, never content.
//
// Slot 2 of a Paranoid vault is not reported: it is always present, its KEK is
// only at hand when that passphrase is used, and a line about it would describe
// it. It keeps whatever format it was written in until then.

import { db } from '../db';
import { envelopeSuite, isEnvelopeText, textToEnvelopeBytes } from './envelope';
import { KNOWN_SUITES } from './suites';
import { isKeyringSalt } from './keys';

export type Format = 'v2' | 'legacy';

export interface AuditLine {
  where: 'device' | 'repository';
  what: string;
  v2: number;
  legacy: number;
}

export interface AuditReport {
  lines: AuditLine[];
  /** Ciphertext still in a legacy format, everywhere checked. */
  legacy: number;
  /** Things that could not be checked or are worth a look (no content). */
  notes: string[];
}

/** Format of a stored ciphertext string; null when there is none. */
export function classifyText(value: unknown): Format | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (isEnvelopeText(value)) {
    try {
      return isV2(textToEnvelopeBytes(value)) ? 'v2' : 'legacy';
    } catch {
      return 'legacy';
    }
  }
  return 'legacy';
}

function isV2(bytes: Uint8Array): boolean {
  const suite = envelopeSuite(bytes);
  return suite !== null && KNOWN_SUITES.has(suite);
}

/**
 * Format of stored ciphertext bytes. A legacy blob whose random IV happens to
 * begin with the envelope header (about 1 in 2^31 with a known suite byte) is
 * counted as v2 — and still opens, through the legacy fallback.
 */
export function classifyBytes(value: unknown): Format | null {
  if (!(value instanceof Uint8Array) && !(value instanceof ArrayBuffer)) return null;
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  if (bytes.length === 0) return null;
  return isV2(bytes) ? 'v2' : 'legacy';
}

/** A tally that ignores the nulls (nothing encrypted there). */
export class Tally {
  private lines = new Map<string, AuditLine>();
  private where: AuditLine['where'];
  constructor(where: AuditLine['where']) {
    this.where = where;
  }

  add(what: string, format: Format | null): void {
    if (!format) return;
    const line = this.lines.get(what) ?? { where: this.where, what, v2: 0, legacy: 0 };
    line[format]++;
    this.lines.set(what, line);
  }

  all(): AuditLine[] {
    return [...this.lines.values()];
  }
}

// --- This device ---

/** Visit raw rows one at a time (a store of large values, like cached files, is never loaded whole). */
export async function eachRawRow(table: string, visit: (row: Record<string, unknown>) => void): Promise<void> {
  const idb = db.backendDB();
  if (!idb.objectStoreNames.contains(table)) return;
  await new Promise<void>((resolve, reject) => {
    const req = idb.transaction(table, 'readonly').objectStore(table).openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) { resolve(); return; }
      visit(cursor.value as Record<string, unknown>);
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

/** Raw rows of an object store, straight from IndexedDB (no middleware, no decryption). */
async function rawRows(table: string): Promise<Record<string, unknown>[]> {
  const idb = db.backendDB();
  if (!idb.objectStoreNames.contains(table)) return [];
  return new Promise((resolve, reject) => {
    const req = idb.transaction(table, 'readonly').objectStore(table).getAll();
    req.onsuccess = () => resolve(req.result as Record<string, unknown>[]);
    req.onerror = () => reject(req.error);
  });
}

const ENCRYPTED_CONTENT_TABLES = ['taskLists', 'tasks', 'subtasks', 'sharedItems', 'mindmapFolders', 'mindmaps', 'mindmapNodes', 'syncConflicts'];

export async function auditDevice(): Promise<AuditReport> {
  if (!db.isOpen()) await db.open();
  const t = new Tally('device');
  const notes: string[] = [];

  for (const table of ENCRYPTED_CONTENT_TABLES) {
    for (const row of await rawRows(table)) t.add(`records (${table})`, classifyText(row._enc));
  }
  for (const entry of await rawRows('changeLog')) {
    t.add('pending changes', classifyText((entry.data as Record<string, unknown> | undefined)?._enc));
  }
  const [vault] = await rawRows('vault');
  // Without Paranoid Mode the file cache holds plaintext (nothing to classify):
  // its bytes are counted only on a device with a vault.
  if (vault) await eachRawRow('sharedBlobs', (blob) => t.add('shared file cache', classifyBytes(blob.data)));
  for (const backup of await rawRows('localBackups')) t.add('safety backups', classifyText(backup.encrypted));

  if (vault) {
    t.add('vault: passphrase wrap', classifyText(vault.dekWrappedByPass));
    for (const k of (vault.securityKeys as Array<{ dekWrappedByPrf?: unknown }> | undefined) ?? []) {
      t.add('vault: security key wraps', classifyText(k.dekWrappedByPrf));
    }
    t.add('vault: security key wraps', classifyText(vault.dekWrappedByPrf));
    t.add('vault: remote-unlock wraps', classifyText(vault.dekWrappedByRuk));
    t.add('vault: remote-unlock wraps', classifyText(vault.dekWrappedByRukNext));
    t.add('vault: check value', classifyText(vault.verifier));
    t.add('vault: stored credentials', classifyText(vault.secrets));
    t.add('vault: remote-unlock keys', classifyText(vault.rukWrappedByDek));
    t.add('vault: remote-unlock keys', classifyText(vault.rukNextWrappedByDek));
    t.add('vault: approver list seal', classifyText((vault.remoteUnlock as { seal?: unknown } | undefined)?.seal));
  }

  const [meta] = await rawRows('syncMeta');
  const salt = meta?.encryptedSalt;
  if (typeof salt === 'string') t.add('sync key derivation (last repository)', isKeyringSalt(salt) ? 'v2' : 'legacy');
  const pin = meta?.keyRotation as { newVerifier?: unknown } | undefined;
  if (pin) {
    t.add('unfinished key change', classifyText(pin.newVerifier));
    notes.push('A sync key change is pinned on this device and not finished yet.');
  }

  const [local] = await rawRows('localSettings');
  if (local?.deviceIdentity) notes.push('This device\'s remote-unlock identity keys are P-256 (kept until browsers offer post-quantum ones; not counted above).');

  return finish(t.all(), notes);
}

export function finish(lines: AuditLine[], notes: string[]): AuditReport {
  return { lines, legacy: lines.reduce((n, l) => n + l.legacy, 0), notes };
}

export function mergeReports(...reports: AuditReport[]): AuditReport {
  return finish(reports.flatMap((r) => r.lines), reports.flatMap((r) => r.notes));
}
