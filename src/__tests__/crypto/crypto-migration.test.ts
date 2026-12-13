import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
// Real Argon2id (64 MiB) and PBKDF2 (600k), real sync engine, fake GitHub.
vi.setConfig({ testTimeout: 300_000 });
vi.mock('../../sync/github-api', async () => (await import('../helpers/fake-repo')).fakeGitHubApi);
vi.mock('../../components/ui/Toast', () => ({ toast: vi.fn() }));

import { db } from '../../db';
import { fakeRepo } from '../helpers/fake-repo';
import { resetSyncState } from '../helpers/sync-helpers';
import { installWebAuthnMock, uninstallWebAuthnMock } from '../helpers/webauthn-mock';
import { loadLegacyRepo, loadLegacyLaptop, legacyPhoneLocal, legacyExpected as X } from '../helpers/legacy-fixtures';
import * as vault from '../../db/vault';
import { syncNow, onEncryptionPasswordNeeded, offEncryptionPasswordNeeded, SNAPSHOT_FILE, CHANGELOG_FILE } from '../../sync/sync-engine';
import { maybeMigrateRepository, __enableCryptoMigrationForTests, __resetCryptoMigrationForTests } from '../../sync/crypto-migration';
import { getCryptoMigrationProgress, subscribeCryptoMigration } from '../../crypto/migration-progress';
import { auditRepository } from '../../sync/repo-audit';
import { auditDevice } from '../../crypto/audit';
import { isKeyringSalt } from '../../crypto/keys';
import { getCachedSalt, clearEncryptionKey, getCachedEncryptionKey, decryptChangeEntries, decryptSyncData } from '../../sync/crypto';
import { BLOB_BRANCH } from '../../sync/shared-blobs';
import { SYNC_VERSION } from '../../sync/version';
import type { SyncData, ChangeEntry } from '../../db/models';

// The whole move on the repository the bae7227 build left behind: the first
// device that opens with this build re-encrypts it under an Argon2id keyring
// salt (same password), and a Paranoid laptop that opens later follows with the
// password its vault already stores — no prompt, nothing lost.

const allText = async () => JSON.stringify({
  lists: await db.taskLists.toArray(), tasks: await db.tasks.toArray(), subtasks: await db.subtasks.toArray(),
  items: await db.sharedItems.toArray(), folders: await db.mindmapFolders.toArray(),
  maps: await db.mindmaps.toArray(), nodes: await db.mindmapNodes.toArray(),
});

async function becomePhone(): Promise<void> {
  await resetSyncState();
  vault.__resetVaultStateForTests();
  localStorage.clear();
  const phone = legacyPhoneLocal();
  await db.localSettings.put({ ...phone, syncEnabled: true, githubPat: X.pat, githubRepo: X.repo, encryptionPassword: X.syncPassword });
}

async function becomeLaptop(): Promise<void> {
  await resetSyncState();
  vault.__resetVaultStateForTests();
  clearEncryptionKey();
  localStorage.clear();
  await loadLegacyLaptop();
}

let prompts: string[] = [];
const onPrompt = (salt: string) => { prompts.push(salt); };

/** The repository move, run explicitly (the automatic trigger stays off). */
async function move(now?: number, opts?: { manual?: boolean }): Promise<boolean> {
  __enableCryptoMigrationForTests(true);
  try {
    return await maybeMigrateRepository(now, opts);
  } finally {
    __enableCryptoMigrationForTests(false);
  }
}

beforeEach(async () => {
  fakeRepo.reset();
  loadLegacyRepo();
  installWebAuthnMock();
  __resetCryptoMigrationForTests();
  // Off: a sync would otherwise run moves (and the remote-unlock upgrade) in the
  // background (afterSync); each test runs them explicitly, through `move()`.
  __enableCryptoMigrationForTests(false);
  prompts = [];
  onEncryptionPasswordNeeded(onPrompt);
});

afterEach(() => {
  offEncryptionPasswordNeeded(onPrompt);
  __enableCryptoMigrationForTests(false);
  uninstallWebAuthnMock();
  vault.__resetVaultStateForTests();
  localStorage.clear();
});

describe('moving the bae7227 repository to the current format', () => {
  it('the phone moves it; the Paranoid laptop follows without a prompt; nothing is lost', async () => {
    // --- the phone opens with this build ---
    await becomePhone();
    expect(await syncNow()).toBeGreaterThanOrEqual(0);
    for (const m of X.markers) expect(await allText()).toContain(m);
    expect(isKeyringSalt(getCachedSalt()!)).toBe(false);

    const kinds: string[] = [];
    const off = subscribeCryptoMigration(() => { const p = getCryptoMigrationProgress(); if (p) kinds.push(p.kind === 'repository' ? p.rotation.phase : p.kind); });
    expect(await move()).toBe(true);
    off();
    expect(kinds).toEqual(expect.arrayContaining(['syncing', 'files', 'snapshot', 'backups', 'registry', 'history']));
    expect(getCryptoMigrationProgress()).toBeNull();

    const snapshot = JSON.parse(fakeRepo.readText(SNAPSHOT_FILE)!) as SyncData;
    expect(isKeyringSalt(snapshot.encryptionSalt!)).toBe(true);
    expect(snapshot.syncVersion).toBe(SYNC_VERSION); // a bae7227 build (12) refuses it
    expect(SYNC_VERSION).toBe(13);
    expect(fakeRepo.historyLength()).toBe(1);
    expect(fakeRepo.historyLength(BLOB_BRANCH)).toBe(1);
    for (const m of X.markers) expect(await allText()).toContain(m);

    const repo = await auditRepository(X.pat, X.repo);
    const legacy = repo.lines.filter((l) => l.legacy > 0).map((l) => l.what);
    // Left for the remote-unlock update: the request the laptop posted (ECIES).
    expect(legacy).toEqual(['remote unlock exchanges']);
    expect(repo.lines.find((l) => l.what === 'shared files')).toMatchObject({ v2: 3, legacy: 0 });
    expect(repo.lines.find((l) => l.what === 'device registry: entries')).toMatchObject({ legacy: 0 });

    // Running again is a no-op.
    __resetCryptoMigrationForTests();
    expect(await move()).toBe(false);

    // For the cross-version check run from a bae7227 worktree (see that test).
    if (process.env.MIGRATED_REPO_OUT) (await import('node:fs')).writeFileSync(process.env.MIGRATED_REPO_OUT, fakeRepo.dump());

    // --- the Paranoid laptop opens later ---
    await becomeLaptop();
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    expect((await auditDevice()).lines.filter((l) => l.legacy > 0).map((l) => l.what).sort())
      .toEqual(['sync key derivation (last repository)', 'vault: remote-unlock wraps', 'vault: security key wraps']);
    expect(await db.changeLog.count()).toBeGreaterThan(0); // its edit from the old build, not synced yet
    expect(await syncNow()).toBeGreaterThanOrEqual(0);
    expect(await db.changeLog.count()).toBe(0);
    expect(prompts).toEqual([]);
    expect(isKeyringSalt(getCachedSalt()!)).toBe(true);
    expect((await auditDevice()).lines.filter((l) => l.legacy > 0).map((l) => l.what).sort())
      .toEqual(['vault: remote-unlock wraps', 'vault: security key wraps']); // rewritten when their key is used
    const text = await allText();
    for (const m of X.markers) expect(text).toContain(m);
    expect(text).toContain(X.changelog);
    // The laptop's pending edit reached the repository, in the new format.
    const after = JSON.parse(fakeRepo.readText(SNAPSHOT_FILE)!) as SyncData;
    expect(after.encryptionSalt).toBe(snapshot.encryptionSalt);
    const key = getCachedEncryptionKey()!;
    const remoteChanges = await decryptChangeEntries(key, JSON.parse(fakeRepo.readText(CHANGELOG_FILE)!) as ChangeEntry[]);
    const remoteSnapshot = await decryptSyncData(key, after);
    expect(JSON.stringify([remoteChanges, remoteSnapshot])).toContain(X.pending);
    expect(fakeRepo.readText(CHANGELOG_FILE)).not.toMatch(/"_enc":"(?!g\.)/); // every ciphertext in it is v2
    const repo2 = await auditRepository(X.pat, X.repo);
    expect(repo2.lines.filter((l) => l.legacy > 0).map((l) => l.what)).toEqual(['remote unlock exchanges']);
  });

  it('does not run while the Paranoid vault is locked, nor without the stored password', async () => {
    await becomeLaptop();
    expect(await move()).toBe(false);
    await becomePhone();
    await db.localSettings.update('local', { encryptionPassword: undefined });
    expect(await move()).toBe(false);
    expect(isKeyringSalt((JSON.parse(fakeRepo.readText(SNAPSHOT_FILE)!) as SyncData).encryptionSalt!)).toBe(false);
  });
});
