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

/** Unlock as a build without the v2 writers would (no re-seal inside the unlock), then switch them on. */
async function unlockWithoutReseal(): Promise<void> {
  __setWriteV2ForTests(false);
  expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
  __setWriteV2ForTests(true);
}

describe('re-seal at rest', () => {
  it('the first unlock of this build re-seals everything, with progress, and tells other tabs to reload once', async () => {
    const { publish, subscribe } = await import('../../crypto/migration-progress').then((m) => ({ publish: m.getCryptoMigrationProgress, subscribe: m.subscribeCryptoMigration }));
    const seen: string[] = [];
    const off = subscribe(() => { const p = publish(); if (p) seen.push(p.kind); });
    const channel = new BroadcastChannel('gtd25-tabs');
    const heard: unknown[] = [];
    channel.addEventListener('message', (e) => heard.push((e as MessageEvent).data));
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    off();
    await new Promise((r) => setTimeout(r, 20));
    channel.close();
    expect(await countLegacyAtRest()).toBe(0);
    expect(seen).toContain('device');
    expect(heard).toContainEqual({ type: 'reload' });
    for (const m of X.markers) expect(await text()).toContain(m);
  });

  it('rewrites every DEK ciphertext as v2; content, backups and cache intact; idempotent', async () => {
    await unlockWithoutReseal();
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
    await unlockWithoutReseal();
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
    await unlockWithoutReseal();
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

  it('after a passphrase unlock the device audit is clean but for the wraps whose key was not used', async () => {
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    const report = await auditDevice();
    const legacy = report.lines.filter((l) => l.legacy > 0).map((l) => l.what).sort();
    // (and the salt this device last synced with: legacy until the repository moves)
    expect(legacy).toEqual(['sync key derivation (last repository)', 'vault: remote-unlock wraps', 'vault: security key wraps']);
    // Each is rewritten when its key is used.
    vault.lock();
    expect(await vault.unlockWithSecurityKey()).toBe(true);
    vault.lock();
    const ruk = b64((legacyPhoneLocal().remoteApproverFor as Record<string, { ruk: string }>)[X.laptop].ruk);
    expect(await vault.unlockWithRemoteKey(ruk)).toBe(true);
    expect((await auditDevice()).lines.filter((l) => l.legacy > 0).map((l) => l.what)).toEqual(['sync key derivation (last repository)']);
  });

  it('later unlocks neither scan again nor show the dialog', async () => {
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    expect((await db.localSettings.get('local'))?.atRestFormat).toBe(2);
    vault.lock();
    const { getCryptoMigrationProgress, subscribeCryptoMigration } = await import('../../crypto/migration-progress');
    const seen: unknown[] = [];
    const off = subscribeCryptoMigration(() => { if (getCryptoMigrationProgress()) seen.push(getCryptoMigrationProgress()); });
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    off();
    expect(seen).toEqual([]);
  });
});

describe('the secondary passphrase on the first unlock after the update', () => {
  it('looks like a real first unlock: the same dialog, and slot 2 keeps the format it had', async () => {
    const before = (await db.vault.get('vault'))!.wrappedDek2!;
    expect(atob(before).length).toBe(72); // set before slot binding (fixtures)
    const { getCryptoMigrationProgress, subscribeCryptoMigration } = await import('../../crypto/migration-progress');
    const totals: number[] = [];
    const off = subscribeCryptoMigration(() => { const p = getCryptoMigrationProgress(); if (p?.kind === 'device') totals.push(p.total); });
    expect(await vault.unlockWithPassphrase(X.secondary)).toBe(true);
    off();
    expect(totals.length).toBeGreaterThan(0);
    expect(Math.max(...totals)).toBeGreaterThan(10);
    const after = (await db.vault.get('vault'))!.wrappedDek2!;
    expect(after).not.toBe(before); // fresh garbage
    expect(atob(after).length).toBe(72); // same shape as before: no format change to give it away
    expect((await db.localSettings.get('local'))?.atRestFormat).toBe(2);
  });

  it('leaves no request psk behind (it derives from the real remote-unlock key)', async () => {
    await db.localSettings.update('local', { remoteUnlockRequestPsk: { current: 'AAAA' } });
    expect(await vault.unlockWithPassphrase(X.secondary)).toBe(true);
    expect((await db.localSettings.get('local'))?.remoteUnlockRequestPsk).toBeUndefined();
  });

  it('a normal unlock leaves slot 2 exactly as it was', async () => {
    const before = (await db.vault.get('vault'))!.wrappedDek2!;
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    expect((await db.vault.get('vault'))!.wrappedDek2).toBe(before);
  });
});
