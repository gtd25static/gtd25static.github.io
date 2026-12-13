import { db } from './index';
import { portableRows } from './portable-rows';
import type { TaskList, Task, Subtask, Settings, PomodoroSettings, SoundPreset, MindmapFolder, Mindmap, MindmapNode, SharedItem } from './models';
import type JSZip from 'jszip';
import { generateSyncSalt, deriveKey, encryptBlob, decryptBlob, createVerifier, checkVerifier } from '../sync/crypto';
import { ctx } from '../crypto/envelope';
import { isKeyringSalt } from '../crypto/keys';
import { MAX_MINDMAP_LABEL_LENGTH } from '../lib/constants';
import { isValidUrl } from '../lib/link-utils';
import { inflateWithin } from '../lib/zip-limits';
import { isHexColor } from '../lib/mindmap-style';

export interface ImportData {
  taskLists: TaskList[];
  tasks: Task[];
  subtasks: Subtask[];
  // Mindmaps (export v3+). Absent on older backups ⇒ local mindmaps are preserved.
  mindmapFolders?: MindmapFolder[];
  mindmaps?: Mindmap[];
  mindmapNodes?: MindmapNode[];
  // Shared Folder LINKS (optional, additive in v3). Files and snippets are left
  // out: their bytes live in the sync repository, and without sync the folder
  // can't hold them. Importing adds these; this device's files are untouched.
  sharedLinks?: SharedItem[];
  settings?: Settings;
  pomodoroSettings?: PomodoroSettings;
  soundPresets?: SoundPreset[];
}

const CURRENT_EXPORT_VERSION = 3;
const EXPORT_FORMAT = 'gtd25-export';

// Resource limits for import — reject malicious/accidental oversized archives before
// they can exhaust memory/CPU (ACR-011). Generous enough for any real backup.
const MAX_IMPORT_ZIP_BYTES = 50 * 1024 * 1024;   // the .zip on disk
const MAX_DECODED_BYTES = 80 * 1024 * 1024;      // data.json / decrypted payload string
const MAX_MANIFEST_BYTES = 64 * 1024;             // manifest.json (a few fields)
const MAX_RECORDS_PER_ARRAY = 200_000;           // tasks / subtasks / lists / presets

export type ExportKeySource = 'passphrase' | 'sync';

// Plaintext manifest for an encrypted export. Holds only non-sensitive metadata
// needed to derive the key and validate the password; the actual data is in the
// `data.enc` blob.
export interface EncryptedManifest {
  format: typeof EXPORT_FORMAT;
  encrypted: true;
  exportVersion: number;
  exportedAt: number;
  // Informational: the salt itself names its derivation (crypto/keys.ts); a bare
  // base64 salt is a ZIP from before 2026-12 (PBKDF2, see legacyExport below).
  kdf: { name: 'PBKDF2'; hash: 'SHA-256'; iterations: number } | { name: 'Argon2id' };
  salt: string;
  verifier: string;
  keySource: ExportKeySource;
}

interface ExportPayload {
  exportVersion: number;
  exportedAt: number;
  taskLists: TaskList[];
  tasks: Task[];
  subtasks: Subtask[];
  mindmapFolders?: MindmapFolder[];
  mindmaps?: Mindmap[];
  mindmapNodes?: MindmapNode[];
  sharedLinks?: SharedItem[];
  settings: Settings;
  pomodoroSettings?: PomodoroSettings;
  soundPresets?: SoundPreset[];
}

export interface ExportOptions {
  encrypt?: { password: string; keySource: ExportKeySource };
}

export interface ImportOptions {
  // Sync password to try automatically (used when keySource === 'sync').
  syncPassword?: string;
  // Prompt the user for a passphrase. Called only when the encrypted backup
  // can't be opened with `syncPassword`. Return null to cancel.
  getPassword?: (manifest: EncryptedManifest) => Promise<string | null>;
}

async function buildPayload(): Promise<ExportPayload> {
  const [taskLists, tasks, subtasks, mindmapFolders, mindmaps, mindmapNodes, sharedItems, pomodoroSettings, soundPresets] = await Promise.all([
    db.taskLists.toArray(),
    db.tasks.toArray(),
    db.subtasks.toArray(),
    db.mindmapFolders.toArray(),
    db.mindmaps.toArray(),
    db.mindmapNodes.toArray(),
    db.sharedItems.toArray(),
    db.pomodoroSettings.get('pomodoro'),
    db.soundPresets.toArray(),
  ]);
  const sharedLinks = sharedItems.filter((i) => i.type === 'link' && !i.deletedAt);
  // Rows this device can't read stay out (see portableRows) — and the user is told.
  const out = {
    taskLists: portableRows(taskLists), tasks: portableRows(tasks), subtasks: portableRows(subtasks),
    mindmapFolders: portableRows(mindmapFolders), mindmaps: portableRows(mindmaps), mindmapNodes: portableRows(mindmapNodes),
  };
  const unreadable = Object.values(out).reduce((n, c) => n + c.unreadable, 0);
  if (unreadable > 0) {
    const { toast } = await import('../components/ui/Toast');
    toast(`${unreadable} item(s) this device can't read were left out of the backup.`, 'error');
  }

  const settings: Settings = {
    theme: (localStorage.getItem('gtd25-theme') as Settings['theme']) ?? 'system',
  };

  return {
    exportVersion: CURRENT_EXPORT_VERSION,
    exportedAt: Date.now(),
    taskLists: out.taskLists.rows,
    tasks: out.tasks.rows,
    subtasks: out.subtasks.rows,
    mindmapFolders: out.mindmapFolders.rows,
    mindmaps: out.mindmaps.rows,
    mindmapNodes: out.mindmapNodes.rows,
    ...(sharedLinks.length > 0 ? { sharedLinks } : {}),
    settings,
    pomodoroSettings: pomodoroSettings ?? undefined,
    soundPresets: soundPresets.length > 0 ? soundPresets : undefined,
  };
}

export async function exportToZip(opts?: ExportOptions): Promise<Blob> {
  return packageZip(await buildPayload(), opts);
}

/**
 * Package arbitrary ImportData as a backup zip — same container the exporter
 * writes, so the file can be imported anywhere the app runs. Used to make the
 * device-local safety backups portable; fields the source doesn't carry are
 * left absent, which the importer reads as "keep what this device already has".
 */
export async function zipImportData(data: ImportData, exportedAt: number, opts?: ExportOptions): Promise<Blob> {
  return packageZip({
    ...data,
    exportVersion: CURRENT_EXPORT_VERSION,
    exportedAt,
    settings: data.settings ?? { theme: 'system' },
  }, opts);
}

async function packageZip(payload: ExportPayload, opts?: ExportOptions): Promise<Blob> {
  const JSZip = (await import('jszip')).default;
  const zip = new JSZip();

  if (opts?.encrypt) {
    const { password, keySource } = opts.encrypt;
    if (!password) throw new Error('A password is required to encrypt the backup');
    const salt = generateSyncSalt();
    const key = await deriveKey(password, salt);
    const manifest: EncryptedManifest = {
      format: EXPORT_FORMAT,
      encrypted: true,
      exportVersion: CURRENT_EXPORT_VERSION,
      exportedAt: payload.exportedAt,
      kdf: { name: 'Argon2id' },
      salt,
      verifier: await createVerifier(key, 'export'),
      keySource,
    };
    zip.file('manifest.json', JSON.stringify(manifest, null, 2));
    zip.file('data.enc', await encryptBlob(key, JSON.stringify(payload), ctx('export')));
  } else {
    zip.file('data.json', JSON.stringify(payload, null, 2));
  }

  return zip.generateAsync({ type: 'blob' });
}

export async function parseImportZip(file: File, opts?: ImportOptions): Promise<ImportData> {
  if (file.size > MAX_IMPORT_ZIP_BYTES) {
    throw new Error('Invalid backup: file is too large');
  }
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(file);

  const dataFile = zip.file('data.json');
  if (dataFile) {
    const raw = new TextDecoder().decode(await inflateWithin(dataFile, MAX_DECODED_BYTES, 'Invalid backup: data.json is too large'));
    let parsed: ExportPayload;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('Invalid backup: data.json is not valid JSON');
    }
    return validatePayload(parsed);
  }

  // Encrypted container
  const manifestFile = zip.file('manifest.json');
  if (manifestFile) {
    const manifest = new TextDecoder().decode(await inflateWithin(manifestFile, MAX_MANIFEST_BYTES, 'Invalid backup: manifest.json is too large'));
    const parsed = await decryptPayload(zip, manifest, opts);
    return validatePayload(parsed);
  }

  throw new Error('Invalid backup: missing data.json');
}

async function decryptPayload(
  zip: JSZip,
  manifestRaw: string,
  opts?: ImportOptions,
): Promise<ExportPayload> {
  let manifest: EncryptedManifest;
  try {
    manifest = JSON.parse(manifestRaw);
  } catch {
    throw new Error('Invalid backup: manifest.json is not valid JSON');
  }
  if (manifest.format !== EXPORT_FORMAT || !manifest.encrypted || !manifest.salt || !manifest.verifier) {
    throw new Error('Invalid backup: unrecognized encrypted backup');
  }

  const encFile = zip.file('data.enc');
  if (!encFile) throw new Error('Invalid backup: missing data.enc');
  const cipher = new TextDecoder().decode(await inflateWithin(encFile, MAX_DECODED_BYTES, 'Invalid backup: encrypted data is too large'));

  // A ZIP from before 2026-12 is read in its own format: a file the user keeps
  // is outside anything the app could have moved to the current one.
  const format = isKeyringSalt(manifest.salt) ? currentExport : legacyExport;

  // Resolve a key: try the sync password first when the backup was encrypted
  // with it, otherwise prompt. A wrong password is caught by the verifier.
  let key: CryptoKey | null = null;
  if (manifest.keySource === 'sync' && opts?.syncPassword) {
    const candidate = await format.deriveKey(opts.syncPassword, manifest.salt);
    if (await format.checkVerifier(candidate, manifest.verifier)) key = candidate;
  }
  if (!key) {
    if (!opts?.getPassword) {
      throw new Error('Invalid backup: this backup is encrypted; a password is required');
    }
    const entered = await opts.getPassword(manifest);
    if (entered == null) throw new Error('Import cancelled');
    const candidate = await format.deriveKey(entered, manifest.salt);
    if (!(await format.checkVerifier(candidate, manifest.verifier))) {
      throw new Error('Invalid backup: wrong password');
    }
    key = candidate;
  }

  let decoded: string;
  try {
    decoded = await format.decrypt(key, cipher);
  } catch {
    throw new Error('Invalid backup: could not decrypt data');
  }
  if (decoded.length > MAX_DECODED_BYTES) throw new Error('Invalid backup: decrypted data is too large');
  let parsed: ExportPayload;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    throw new Error('Invalid backup: could not decrypt data');
  }
  return parsed;
}

interface ExportFormat {
  deriveKey(password: string, salt: string): Promise<CryptoKey>;
  checkVerifier(key: CryptoKey, verifier: string): Promise<boolean>;
  decrypt(key: CryptoKey, cipher: string): Promise<string>;
}

const currentExport: ExportFormat = {
  deriveKey,
  checkVerifier: (key, verifier) => checkVerifier(key, verifier, 'export'),
  decrypt: (key, cipher) => decryptBlob(key, cipher, ctx('export')),
};

// An export ZIP written before 2026-12: key = PBKDF2-SHA256 (600k) of the
// password and a bare base64 salt; data.enc and the verifier = base64(iv ‖
// AES-256-GCM ciphertext), no additional data. Read only — nothing writes it.
const LEGACY_VERIFIER_PLAINTEXT = 'gtd25-encryption-check';

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function legacyDecrypt(key: CryptoKey, cipher: string): Promise<string> {
  const bytes = base64ToBytes(cipher);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12));
  return new TextDecoder().decode(plain);
}

const legacyExport: ExportFormat = {
  async deriveKey(password, salt) {
    const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: base64ToBytes(salt) as BufferSource, iterations: 600_000, hash: 'SHA-256' },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt'],
    );
  },
  async checkVerifier(key, verifier) {
    try {
      return (await legacyDecrypt(key, verifier)) === LEGACY_VERIFIER_PLAINTEXT;
    } catch {
      return false;
    }
  },
  decrypt: legacyDecrypt,
};

function validatePayload(parsed: ExportPayload): ImportData {
  if (!parsed.exportVersion) {
    throw new Error('Invalid backup: missing exportVersion');
  }

  if (parsed.exportVersion > CURRENT_EXPORT_VERSION) {
    throw new Error('This backup was created by a newer version of the app');
  }

  if (!Array.isArray(parsed.taskLists) || !Array.isArray(parsed.tasks) || !Array.isArray(parsed.subtasks)) {
    throw new Error('Invalid backup: missing taskLists, tasks, or subtasks arrays');
  }

  // Bound record counts so a crafted backup can't pin the CPU validating millions of
  // entries or blow up IndexedDB (ACR-011).
  if (parsed.taskLists.length > MAX_RECORDS_PER_ARRAY
    || parsed.tasks.length > MAX_RECORDS_PER_ARRAY
    || parsed.subtasks.length > MAX_RECORDS_PER_ARRAY
    || (Array.isArray(parsed.mindmapFolders) && parsed.mindmapFolders.length > MAX_RECORDS_PER_ARRAY)
    || (Array.isArray(parsed.mindmaps) && parsed.mindmaps.length > MAX_RECORDS_PER_ARRAY)
    || (Array.isArray(parsed.mindmapNodes) && parsed.mindmapNodes.length > MAX_RECORDS_PER_ARRAY)
    || (Array.isArray(parsed.soundPresets) && parsed.soundPresets.length > MAX_RECORDS_PER_ARRAY)
    || (Array.isArray(parsed.sharedLinks) && parsed.sharedLinks.length > MAX_RECORDS_PER_ARRAY)) {
    throw new Error('Invalid backup: too many records');
  }

  // Encryption bookkeeping is never something a backup may set: a row carrying a
  // bogus `_enc` was stored beside it in plaintext on a Paranoid device. A row
  // marked `_decryptError` is the placeholder for one the exporting device could
  // not read: it is left out — imported with the mark stripped, it became a real
  // row titled "⚠︎ unreadable" and replaced the intact copies everywhere.
  const withoutBookkeeping = <T,>(rows: T[]): T[] => rows
    .filter((row) => !(row as { _decryptError?: unknown })._decryptError)
    .map((row) => {
      const { _enc: _ciphertext, _decryptError: _quarantined, ...rest } = row as Record<string, unknown>;
      return rest as T;
    });
  parsed.taskLists = withoutBookkeeping(parsed.taskLists);
  parsed.tasks = withoutBookkeeping(parsed.tasks);
  parsed.subtasks = withoutBookkeeping(parsed.subtasks);
  if (Array.isArray(parsed.mindmapFolders)) parsed.mindmapFolders = withoutBookkeeping(parsed.mindmapFolders);
  if (Array.isArray(parsed.mindmaps)) parsed.mindmaps = withoutBookkeeping(parsed.mindmaps);
  if (Array.isArray(parsed.mindmapNodes)) parsed.mindmapNodes = withoutBookkeeping(parsed.mindmapNodes);

  const VALID_TASK_STATUSES = new Set(['todo', 'done', 'blocked']);
  const VALID_LIST_TYPES = new Set(['tasks', 'follow-ups']);
  const warnings: string[] = [];

  // Old backups may carry the removed legacy 'working' status — import them as
  // 'todo' rather than skipping the rows (genuinely garbage statuses still skip).
  parsed.tasks = parsed.tasks.map((t) => ((t.status as string) === 'working' ? { ...t, status: 'todo' as const } : t));
  parsed.subtasks = parsed.subtasks.map((s) => ((s.status as string) === 'working' ? { ...s, status: 'todo' as const } : s));

  function isValidNumber(v: unknown): v is number {
    return typeof v === 'number' && !isNaN(v);
  }

  // Validate task lists
  const validLists = parsed.taskLists.filter((l) => {
    if (!l.id || typeof l.id !== 'string') { warnings.push(`Skipped list without valid id`); return false; }
    if (!l.name || typeof l.name !== 'string') { warnings.push(`Skipped list ${l.id}: missing name`); return false; }
    if (!isValidNumber(l.createdAt) || !isValidNumber(l.updatedAt)) { warnings.push(`Skipped list ${l.id}: invalid timestamps`); return false; }
    if (l.type && !VALID_LIST_TYPES.has(l.type)) { warnings.push(`Skipped list ${l.id}: invalid type "${l.type}"`); return false; }
    return true;
  });

  // Validate tasks
  const validTasks = parsed.tasks.filter((t) => {
    if (!t.id || typeof t.id !== 'string') { warnings.push(`Skipped task without valid id`); return false; }
    if (!t.title || typeof t.title !== 'string') { warnings.push(`Skipped task ${t.id}: missing title`); return false; }
    if (!isValidNumber(t.createdAt) || !isValidNumber(t.updatedAt)) { warnings.push(`Skipped task ${t.id}: invalid timestamps`); return false; }
    if (t.status && !VALID_TASK_STATUSES.has(t.status)) { warnings.push(`Skipped task ${t.id}: invalid status "${t.status}"`); return false; }
    return true;
  });

  // Validate subtasks
  const validSubtasks = parsed.subtasks.filter((s) => {
    if (!s.id || typeof s.id !== 'string') { warnings.push(`Skipped subtask without valid id`); return false; }
    if (!s.title || typeof s.title !== 'string') { warnings.push(`Skipped subtask ${s.id}: missing title`); return false; }
    if (!isValidNumber(s.createdAt) || !isValidNumber(s.updatedAt)) { warnings.push(`Skipped subtask ${s.id}: invalid timestamps`); return false; }
    if (s.status && !VALID_TASK_STATUSES.has(s.status)) { warnings.push(`Skipped subtask ${s.id}: invalid status "${s.status}"`); return false; }
    return true;
  });

  // FK validation: tasks must reference existing lists, subtasks must reference existing tasks
  const validListIds = new Set(validLists.map((l) => l.id));
  const fkValidTasks = validTasks.filter((t) => {
    if (!validListIds.has(t.listId)) {
      warnings.push(`Skipped task ${t.id}: references non-existent list ${t.listId}`);
      return false;
    }
    return true;
  });

  const validTaskIds = new Set(fkValidTasks.map((t) => t.id));
  const fkValidSubtasks = validSubtasks.filter((s) => {
    if (!validTaskIds.has(s.taskId)) {
      warnings.push(`Skipped subtask ${s.id}: references non-existent task ${s.taskId}`);
      return false;
    }
    return true;
  });

  // Validate mindmaps (optional; export v3+). Only distinguish "fields absent"
  // (preserve local mindmaps) from "fields present" (replace) via hasMindmaps.
  const hasMindmaps = parsed.mindmaps !== undefined;
  let validMindmapFolders: MindmapFolder[] | undefined;
  let validMindmaps: Mindmap[] | undefined;
  let validMindmapNodes: MindmapNode[] | undefined;
  if (hasMindmaps) {
    if (!Array.isArray(parsed.mindmaps)
      || (parsed.mindmapFolders !== undefined && !Array.isArray(parsed.mindmapFolders))
      || (parsed.mindmapNodes !== undefined && !Array.isArray(parsed.mindmapNodes))) {
      throw new Error('Invalid backup: malformed mindmap arrays');
    }
    validMindmapFolders = (parsed.mindmapFolders ?? []).filter((f) => {
      if (!f.id || typeof f.id !== 'string') { warnings.push('Skipped mindmap folder without valid id'); return false; }
      if (!f.name || typeof f.name !== 'string') { warnings.push(`Skipped mindmap folder ${f.id}: missing name`); return false; }
      if (!isValidNumber(f.createdAt) || !isValidNumber(f.updatedAt)) { warnings.push(`Skipped mindmap folder ${f.id}: invalid timestamps`); return false; }
      return true;
    });
    validMindmaps = parsed.mindmaps.filter((m) => {
      if (!m.id || typeof m.id !== 'string') { warnings.push('Skipped mindmap without valid id'); return false; }
      if (!m.name || typeof m.name !== 'string') { warnings.push(`Skipped mindmap ${m.id}: missing name`); return false; }
      if (!isValidNumber(m.createdAt) || !isValidNumber(m.updatedAt)) { warnings.push(`Skipped mindmap ${m.id}: invalid timestamps`); return false; }
      return true;
    }).map((m) => {
      // The canvas colour reaches a style attribute: only a '#rrggbb' gets in.
      if (m.background === undefined || isHexColor(m.background)) return m;
      const { background: _invalid, ...rest } = m;
      return rest;
    });
    const validMapIds = new Set(validMindmaps.map((m) => m.id));
    validMindmapNodes = (parsed.mindmapNodes ?? []).filter((n) => {
      if (!n.id || typeof n.id !== 'string') { warnings.push('Skipped mindmap node without valid id'); return false; }
      if (typeof n.label !== 'string' || n.label.length === 0) { warnings.push(`Skipped mindmap node ${n.id}: missing label`); return false; }
      if (!isValidNumber(n.createdAt) || !isValidNumber(n.updatedAt)) { warnings.push(`Skipped mindmap node ${n.id}: invalid timestamps`); return false; }
      if (!n.mapId || typeof n.mapId !== 'string' || !validMapIds.has(n.mapId)) { warnings.push(`Skipped mindmap node ${n.id}: references non-existent map`); return false; }
      return true;
    }).map((n) => (n.label.length > MAX_MINDMAP_LABEL_LENGTH
      ? { ...n, label: n.label.slice(0, MAX_MINDMAP_LABEL_LENGTH) }
      : n));
  }

  // Validate pomodoro settings (optional)
  let validPomodoroSettings: PomodoroSettings | undefined;
  if (parsed.pomodoroSettings) {
    const ps = parsed.pomodoroSettings;
    if (ps.id === 'pomodoro' && isValidNumber(ps.updatedAt) && typeof ps.masterVolume === 'number') {
      validPomodoroSettings = ps;
    } else {
      warnings.push('Skipped pomodoroSettings: invalid shape');
    }
  }

  // Validate sound presets (optional)
  let validSoundPresets: SoundPreset[] | undefined;
  if (Array.isArray(parsed.soundPresets) && parsed.soundPresets.length > 0) {
    validSoundPresets = parsed.soundPresets.filter((sp) => {
      if (!sp.id || typeof sp.id !== 'string') { warnings.push('Skipped sound preset without valid id'); return false; }
      if (!sp.name || typeof sp.name !== 'string') { warnings.push(`Skipped sound preset ${sp.id}: missing name`); return false; }
      if (!isValidNumber(sp.createdAt) || !isValidNumber(sp.updatedAt)) { warnings.push(`Skipped sound preset ${sp.id}: invalid timestamps`); return false; }
      return true;
    });
    if (validSoundPresets.length === 0) validSoundPresets = undefined;
  }

  // Shared Folder links (optional). Rebuilt field by field, so a crafted backup
  // can't smuggle a file/blob reference or a javascript: URL in through here.
  let validSharedLinks: SharedItem[] | undefined;
  if (Array.isArray(parsed.sharedLinks)) {
    validSharedLinks = parsed.sharedLinks.flatMap((raw): SharedItem[] => {
      const i = raw as Partial<SharedItem> | null;
      if (!i || typeof i.id !== 'string' || !i.id) { warnings.push('Skipped shared link without valid id'); return []; }
      if (i.type !== 'link' || typeof i.url !== 'string' || !isValidUrl(i.url)) { warnings.push(`Skipped shared item ${i.id}: not an http(s) link`); return []; }
      if (!isValidNumber(i.createdAt) || !isValidNumber(i.updatedAt)) { warnings.push(`Skipped shared link ${i.id}: invalid timestamps`); return []; }
      return [{
        id: i.id,
        type: 'link',
        name: typeof i.name === 'string' && i.name ? i.name : i.url,
        size: isValidNumber(i.size) ? i.size : i.url.length,
        url: i.url,
        order: isValidNumber(i.order) ? i.order : 0,
        createdAt: i.createdAt,
        updatedAt: i.updatedAt,
      }];
    });
  }

  if (warnings.length > 0) {
    console.warn('Import validation warnings:', warnings);
  }

  return {
    taskLists: validLists,
    tasks: fkValidTasks,
    subtasks: fkValidSubtasks,
    mindmapFolders: validMindmapFolders,
    mindmaps: validMindmaps,
    mindmapNodes: validMindmapNodes,
    ...(validSharedLinks ? { sharedLinks: validSharedLinks } : {}),
    settings: parsed.settings,
    pomodoroSettings: validPomodoroSettings,
    soundPresets: validSoundPresets,
  };
}
