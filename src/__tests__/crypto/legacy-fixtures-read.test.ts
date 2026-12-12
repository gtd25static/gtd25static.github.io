import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
// Argon2id (64 MiB) per unlock, PBKDF2 (600k) per repository key.
vi.setConfig({ testTimeout: 120_000 });
vi.mock('../../sync/github-api', async () => (await import('../helpers/fake-repo')).fakeGitHubApi);

import { db } from '../../db';
import { resetDb } from '../helpers/db-helpers';
import { fakeRepo } from '../helpers/fake-repo';
import { installWebAuthnMock, uninstallWebAuthnMock } from '../helpers/webauthn-mock';
import { loadLegacyRepo, loadLegacyLaptop, legacyPhoneLocal, legacyExportZip, legacyExpected as X } from '../helpers/legacy-fixtures';
import { parseImportZip } from '../../db/export-import';
import { deriveKey, decryptSyncData, decryptChangeEntries, decryptBytes } from '../../sync/crypto';
import { deriveRegistryMacKey } from '../../sync/remote-unlock-crypto';
import { readAuthenticRegistry } from '../../sync/remote-unlock';
import { SNAPSHOT_FILE, CHANGELOG_FILE } from '../../sync/sync-engine';
import { BLOB_BRANCH, blobPath, decryptSharedBlob } from '../../sync/shared-blobs';
import { BACKUP_FILES } from '../../sync/remote-backups';
import * as vault from '../../db/vault';
import { deriveVaultKek, LEGACY_KDF } from '../../db/vault-kdf';
import { unwrapDek } from '../../db/vault-crypto';
import { getLocalBackups, readLocalBackup } from '../../db/backup';
import { auditDevice } from '../../crypto/audit';
import { auditRepository } from '../../sync/repo-audit';
import { ctx } from '../../crypto/envelope';
import type { SyncData, ChangeEntry } from '../../db/models';

// Everything the last pre-envelope build (bae7227) wrote — repository and a
// Paranoid laptop with every extra — still opens in this build, with every key
// that opened it then. Recorded by that build's own code (helpers/legacy-fixtures).

const te = new TextDecoder();
const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function allText(data: unknown): string {
  return JSON.stringify(data);
}

beforeEach(async () => {
  await resetDb();
  vault.__resetVaultStateForTests();
  localStorage.clear();
  fakeRepo.reset();
  installWebAuthnMock();
});

afterEach(() => {
  uninstallWebAuthnMock();
  vault.__resetVaultStateForTests();
  localStorage.clear();
});

describe('the legacy repository', () => {
  it('opens: snapshot (bound and unbound rows), changelog, every file format, backups, registry', async () => {
    loadLegacyRepo();
    const key = await deriveKey(X.syncPassword, X.salt);

    const snapshot = JSON.parse(fakeRepo.readText(SNAPSHOT_FILE)!) as SyncData;
    const plain = await decryptSyncData(key, snapshot);
    for (const m of X.markers) expect(allText(plain)).toContain(m);
    expect(plain.tasks.find((t) => t.id === 't-unbound')?.title).toBe(X.unbound);

    const changes = await decryptChangeEntries(key, JSON.parse(fakeRepo.readText(CHANGELOG_FILE)!) as ChangeEntry[]);
    expect(allText(changes)).toContain(X.changelog);
    expect(changes).toHaveLength(2);

    for (const [blobId, content] of Object.entries(X.files)) {
      const bytes = fakeRepo.readBytes(blobPath(blobId), BLOB_BRANCH) ?? fakeRepo.readBytes(blobPath(blobId))!;
      expect(te.decode(await decryptSharedBlob(key, bytes, blobId))).toBe(content);
    }

    for (const tier of Object.values(BACKUP_FILES)) {
      const backup = await decryptSyncData(key, JSON.parse(fakeRepo.readText(tier)!) as SyncData);
      expect(allText(backup)).toContain('TASK_ONE_TITLE');
    }

    const entries = await readAuthenticRegistry(X.pat, X.repo, await deriveRegistryMacKey(X.syncPassword, X.salt));
    expect(entries.map((e) => e.name).sort()).toEqual(['My Phone', 'Work Laptop']);
  });

  it('audits as entirely legacy', async () => {
    loadLegacyRepo();
    const report = await auditRepository(X.pat, X.repo);
    expect(report.legacy).toBeGreaterThan(20);
    expect(report.lines.every((l) => l.v2 === 0)).toBe(true);
    const what = report.lines.map((l) => l.what);
    for (const w of ['snapshot: records', 'changelog: changes', 'shared files', 'backups: records', 'device registry: entries', 'remote unlock exchanges']) {
      expect(what).toContain(w);
    }
  });
});

describe('legacy encrypted exports', () => {
  it('import with the sync password, and with their own password', async () => {
    const viaSync = await parseImportZip(legacyExportZip('sync'), { syncPassword: X.syncPassword });
    for (const m of ['LIST_ALPHA', 'TASK_ONE_TITLE', 'SUBTASK_ONE', 'NODE_ROOT_LABEL']) expect(allText(viaSync)).toContain(m);
    const viaOwn = await parseImportZip(legacyExportZip('own'), { getPassword: async () => X.exportPassword });
    expect(allText(viaOwn)).toContain('TASK_ONE_TITLE');
    await expect(parseImportZip(legacyExportZip('own'), { getPassword: async () => 'not it at all' })).rejects.toThrow(/wrong password/);
  });
});

describe('the legacy Paranoid laptop', () => {
  it('unlocks with the passphrase: content, pending change, backup, file cache, credentials', async () => {
    await loadLegacyLaptop();
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    const text = allText({
      lists: await db.taskLists.toArray(), tasks: await db.tasks.toArray(), subtasks: await db.subtasks.toArray(),
      items: await db.sharedItems.toArray(), folders: await db.mindmapFolders.toArray(),
      maps: await db.mindmaps.toArray(), nodes: await db.mindmapNodes.toArray(),
    });
    for (const m of X.markers) expect(text).toContain(m);
    expect(allText(await db.changeLog.toArray())).toContain(X.pending);
    const [backup] = await getLocalBackups();
    expect(allText(await readLocalBackup(backup.key))).toContain('TASK_ONE_TITLE');
    const cached = (await db.sharedBlobs.get('b-v2'))!;
    expect(te.decode(await decryptBytes(vault.getDEK()!, cached.data as Uint8Array, ctx('blob-cache', 'b-v2')))).toBe(X.files['b-v2']);
    expect(vault.getVaultSecrets()?.syncPassword).toBe(X.syncPassword);
  });

  it('unlocks with the security key', async () => {
    await loadLegacyLaptop();
    expect(await vault.unlockWithSecurityKey()).toBe(true);
    expect(allText(await db.tasks.toArray())).toContain('TASK_ONE_TITLE');
  });

  it("unlocks with the remote-unlock key the phone holds", async () => {
    await loadLegacyLaptop();
    const ruk = b64((legacyPhoneLocal().remoteApproverFor as Record<string, { ruk: string }>)[X.laptop].ruk);
    expect(await vault.unlockWithRemoteKey(ruk)).toBe(true);
    expect(allText(await db.tasks.toArray())).toContain('TASK_ONE_TITLE');
  });

  it('slot 2 (written before slot binding) still opens with the secondary passphrase (checked without using it)', async () => {
    await loadLegacyLaptop();
    const row = (await db.vault.get('vault'))!;
    expect(atob(row.wrappedDek2!).length).toBe(72);
    const kek = await deriveVaultKek(X.secondary, row.passSalt, row.kdf ?? LEGACY_KDF);
    const fromSlot2 = await unwrapDek(kek, row.wrappedDek2!, 'slot2');
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    const raw = async (k: CryptoKey) => new Uint8Array(await crypto.subtle.exportKey('raw', k));
    expect(await raw(fromSlot2)).toEqual(await raw(vault.getDEK()!));
  });

  it('audits as legacy everywhere, and says nothing about slot 2', async () => {
    await loadLegacyLaptop();
    const report = await auditDevice();
    expect(report.legacy).toBeGreaterThan(10);
    expect(report.lines.every((l) => l.v2 === 0)).toBe(true);
    expect(JSON.stringify(report)).not.toMatch(/slot ?2|secondary|wrappedDek2/i);
    const what = report.lines.map((l) => l.what);
    for (const w of ['records (tasks)', 'pending changes', 'shared file cache', 'safety backups', 'vault: passphrase wrap', 'vault: security key wraps', 'vault: remote-unlock wraps', 'vault: stored credentials']) {
      expect(what).toContain(w);
    }
  });
});
