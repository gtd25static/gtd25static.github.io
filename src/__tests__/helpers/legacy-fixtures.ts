// Golden fixtures recorded by the bae7227 build (the last one before the v2
// envelope): a sync repository and a Paranoid laptop exactly as that build
// wrote them, plus the phone that approves the laptop's remote unlocks.
// Recorded by a throwaway test run in a worktree of that commit; see
// fixtures/legacy-bae7227/expected.json for the passwords and the markers.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { db } from '../../db';
import { fakeRepo } from './fake-repo';
import type { LocalSettings } from '../../db/models';

const DIR = join(__dirname, '..', 'fixtures', 'legacy-bae7227');

export interface LegacyExpected {
  recordedWith: string;
  syncPassword: string;
  passphrase: string;
  secondary: string;
  pat: string;
  repo: string;
  laptop: string;
  phone: string;
  salt: string;
  files: Record<string, string>;
  markers: string[];
  unbound: string;
  changelog: string;
  pending: string;
  exportPassword: string;
}

export const legacyExpected: LegacyExpected = JSON.parse(readFileSync(join(DIR, 'expected.json'), 'utf8'));

function dec(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(dec);
  if (v && typeof v === 'object') {
    if ('__u8' in v && Object.keys(v).length === 1) {
      const bin = atob((v as { __u8: string }).__u8);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, dec(x)]));
  }
  return v;
}

/** The legacy repository, as the fake GitHub's whole state. */
export function loadLegacyRepo(): void {
  fakeRepo.load(readFileSync(join(DIR, 'repo.json'), 'utf8'));
}

/** Put the Paranoid laptop's IndexedDB on disk as recorded (raw: no middleware). */
export async function loadLegacyLaptop(): Promise<void> {
  if (!db.isOpen()) await db.open();
  const dump = dec(JSON.parse(readFileSync(join(DIR, 'laptop-idb.json'), 'utf8'))) as Record<string, unknown[]>;
  const idb = db.backendDB();
  const stores = Object.keys(dump).filter((s) => idb.objectStoreNames.contains(s));
  await new Promise<void>((resolve, reject) => {
    const tx = idb.transaction(stores, 'readwrite');
    for (const s of stores) {
      const store = tx.objectStore(s);
      store.clear();
      for (const row of dump[s]) store.put(row);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  const storage = JSON.parse(readFileSync(join(DIR, 'laptop-localstorage.json'), 'utf8')) as Record<string, string>;
  for (const [k, v] of Object.entries(storage)) localStorage.setItem(k, v);
}

/** An encrypted export ZIP the bae7227 build made ('sync': under the sync password; 'own': its own password). */
// jsdom's File is not something JSZip reads; a Uint8Array is (as the existing export tests do).
export function legacyExportZip(which: 'sync' | 'own'): File {
  return new Uint8Array(readFileSync(join(DIR, `export-${which}.zip`))) as unknown as File;
}

/** The phone's local settings after it accepted the laptop's invite (holds the RUK). */
export function legacyPhoneLocal(): LocalSettings {
  return dec(JSON.parse(readFileSync(join(DIR, 'phone-local.json'), 'utf8'))) as LocalSettings;
}
