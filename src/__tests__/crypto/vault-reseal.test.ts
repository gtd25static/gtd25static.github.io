import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
vi.setConfig({ testTimeout: 120_000 });
vi.mock('../../sync/github-api', async () => (await import('../helpers/fake-repo')).fakeGitHubApi);

import { db } from '../../db';
import { resetDb } from '../helpers/db-helpers';
import { installWebAuthnMock, uninstallWebAuthnMock } from '../helpers/webauthn-mock';
import { loadLegacyLaptop, legacyPhoneLocal, legacyExpected as X } from '../helpers/legacy-fixtures';
import * as vault from '../../db/vault';
import { resealAtRest, countLegacyAtRest } from '../../db/vault-reseal';
import { auditDevice } from '../../crypto/audit';
import { __setWriteV2ForTests } from '../../crypto/suites';
import { deriveVaultKek, LEGACY_KDF } from '../../db/vault-kdf';
import { unwrapDek } from '../../db/vault-crypto';
import { getLocalBackups, readLocalBackup } from '../../db/backup';

// The Paranoid laptop recorded by bae7227, re-sealed in place: everything the
// DEK encrypts moves to the v2 envelope, and every way in still works — the
// passphrase, the secondary passphrase's slot, the security key, the phone's
// remote-unlock key.

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const text = async () => JSON.stringify({
  lists: await db.taskLists.toArray(), tasks: await db.tasks.toArray(), subtasks: await db.subtasks.toArray(),
  items: await db.sharedItems.toArray(), maps: await db.mindmaps.toArray(), nodes: await db.mindmapNodes.toArray(),
  folders: await db.mindmapFolders.toArray(), changes: await db.changeLog.toArray(),
});

beforeEach(async () => {
  await resetDb();
  vault.__resetVaultStateForTests();
  localStorage.clear();
  installWebAuthnMock();
  __setWriteV2ForTests(true);
  await loadLegacyLaptop();
});

afterEach(() => {
  __setWriteV2ForTests(false);
  uninstallWebAuthnMock();
  vault.__resetVaultStateForTests();
  localStorage.clear();
});

describe('re-seal at rest', () => {
  it('rewrites every DEK ciphertext as v2; content, backups and cache intact; idempotent', async () => {
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    const before = await text();
    expect(await countLegacyAtRest()).toBeGreaterThan(10);

    const progress: Array<{ done: number; total: number }> = [];
    const res = await resealAtRest(vault.getDEK()!, (p) => progress.push(p));
    expect(res.unreadable).toBe(0);
    expect(res.rewritten).toBeGreaterThan(10);
    expect(progress.at(-1)!.done).toBe(progress.at(-1)!.total);
    expect(await countLegacyAtRest()).toBe(0);

    expect(await text()).toBe(before);
    for (const m of X.markers) expect(before).toContain(m);
    expect(before).toContain(X.pending);
    const [backup] = await getLocalBackups();
    expect(JSON.stringify(await readLocalBackup(backup.key))).toContain('TASK_ONE_TITLE');
    expect(vault.getVaultSecrets()?.syncPassword).toBe(X.syncPassword);

    // Nothing left to do the second time.
    expect((await resealAtRest(vault.getDEK()!)).rewritten).toBe(0);
  });

  it('every way in still opens the re-sealed vault', async () => {
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    await resealAtRest(vault.getDEK()!);
    vault.lock();

    expect(await vault.unlockWithSecurityKey()).toBe(true);
    expect(await text()).toContain('TASK_ONE_TITLE');
    vault.lock();

    const ruk = b64((legacyPhoneLocal().remoteApproverFor as Record<string, { ruk: string }>)[X.laptop].ruk);
    expect(await vault.unlockWithRemoteKey(ruk)).toBe(true);
    expect(await text()).toContain('TASK_ONE_TITLE');
    const dek = vault.getDEK()!;
    vault.lock();

    const row = (await db.vault.get('vault'))!;
    const k2 = await deriveVaultKek(X.secondary, row.passSalt, row.kdf ?? LEGACY_KDF);
    const raw = async (k: CryptoKey) => new Uint8Array(await crypto.subtle.exportKey('raw', k));
    expect(await raw(await unwrapDek(k2, row.wrappedDek2!, 'slot2'))).toEqual(await raw(dek));

    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    expect(await text()).toContain('TASK_ONE_TITLE');
  });

  it('never overwrites a row another tab changed between read and write', async () => {
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    // Simulate a concurrent edit: the moment the re-seal reads, the task is edited.
    const realAll = db.backendDB.bind(db);
    let edited = false;
    vi.spyOn(db, 'backendDB').mockImplementation(() => {
      const idb = realAll();
      if (!edited) {
        edited = true;
        void db.tasks.update('t1', { title: 'EDITED_MEANWHILE' });
      }
      return idb;
    });
    await resealAtRest(vault.getDEK()!);
    vi.restoreAllMocks();
    await new Promise((r) => setTimeout(r, 50));
    expect((await db.tasks.get('t1'))?.title).toBe('EDITED_MEANWHILE');
  });

  it('the device audit is clean afterwards (wraps aside: rewritten when their key is used)', async () => {
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    await resealAtRest(vault.getDEK()!);
    const report = await auditDevice();
    const legacy = report.lines.filter((l) => l.legacy > 0).map((l) => l.what);
    // Only wraps whose KEK this unlock did not hold remain (and slot 1 until the unlock rewrites it).
    for (const w of legacy) expect(w).toMatch(/^vault: (passphrase|security key|remote-unlock) wraps?$/);
  });
});
