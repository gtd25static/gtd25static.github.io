import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
vi.setConfig({ testTimeout: 300_000 });
vi.mock('../../sync/github-api', async () => (await import('../helpers/fake-repo')).fakeGitHubApi);
vi.mock('../../components/ui/Toast', () => ({ toast: vi.fn() }));

import { db } from '../../db';
import { fakeRepo } from '../helpers/fake-repo';
import { resetSyncState } from '../helpers/sync-helpers';
import { installWebAuthnMock, uninstallWebAuthnMock } from '../helpers/webauthn-mock';
import { loadLegacyRepo, loadLegacyLaptop, legacyPhoneLocal, legacyExpected as X } from '../helpers/legacy-fixtures';
import * as vault from '../../db/vault';
import { syncNow, SNAPSHOT_FILE, CHANGELOG_FILE, ROTATION_MARKER_FILE } from '../../sync/sync-engine';
import { maybeMigrateRepository, __enableCryptoMigrationForTests, __resetCryptoMigrationForTests } from '../../sync/crypto-migration';
import { isKeyringSalt } from '../../crypto/keys';
import { deriveKey, encryptChangeEntries, cacheEncryptionKey, clearEncryptionKey, getCachedEncryptionKey } from '../../sync/crypto';
import type { SyncData, ChangeEntry } from '../../db/models';

// The automatic move, when it does not run cleanly: cut after its commit point
// while another device's changes are still under the old key, a stale stored
// password, another device's fresh mark, a Paranoid device, repeated failures.

const snapshotSalt = () => (JSON.parse(fakeRepo.readText(SNAPSHOT_FILE)!) as SyncData).encryptionSalt!;

async function becomePhone(): Promise<void> {
  await resetSyncState();
  vault.__resetVaultStateForTests();
  localStorage.clear();
  await db.localSettings.put({ ...legacyPhoneLocal(), syncEnabled: true, githubPat: X.pat, githubRepo: X.repo, encryptionPassword: X.syncPassword });
}

async function becomeLaptop(): Promise<void> {
  await resetSyncState();
  vault.__resetVaultStateForTests();
  clearEncryptionKey();
  localStorage.clear();
  await loadLegacyLaptop();
}

/** Device C's edits, pushed under the old key while the move runs (between its mark and its files). */
async function otherDeviceEdits(): Promise<ChangeEntry[]> {
  const oldKey = await deriveKey(X.syncPassword, X.salt);
  const entries = Array.from({ length: 35 }, (_, i) => ({
    id: `c-edit-${i}`, deviceId: 'device-C', timestamp: Date.now() + i, entityType: 'task', entityId: `tc-${i}`, operation: 'upsert',
    data: { id: `tc-${i}`, listId: 'l1', title: `C_EDIT_${i}`, status: 'todo', order: 100 + i, createdAt: Date.now(), updatedAt: Date.now(), fieldTimestamps: { title: Date.now() } },
  })) as unknown as ChangeEntry[];
  return encryptChangeEntries(oldKey, entries);
}

/** The repository move, run explicitly (the automatic trigger stays off). */
async function move(now?: number, opts?: { manual?: boolean }): Promise<boolean> {
  __enableCryptoMigrationForTests(true);
  try {
    return await maybeMigrateRepository(now, opts);
  } finally {
    __enableCryptoMigrationForTests(false);
  }
}

beforeEach(() => {
  fakeRepo.reset();
  loadLegacyRepo();
  installWebAuthnMock();
  __resetCryptoMigrationForTests();
  // Off: a sync would otherwise run moves (and the remote-unlock upgrade) in the
  // background (afterSync); each test runs them explicitly, through `move()`.
  __enableCryptoMigrationForTests(false);
});

afterEach(() => {
  __enableCryptoMigrationForTests(false);
  uninstallWebAuthnMock();
  vault.__resetVaultStateForTests();
  localStorage.clear();
});

describe('the move, interrupted or refused', () => {
  it('cut after its commit point: nobody compacts away the old-key changes, and the device finishes it later', async () => {
    await becomePhone();
    expect(await syncNow()).toBeGreaterThanOrEqual(0);
    const cEdits = await otherDeviceEdits();
    let injected = false;
    let failedOnce = false;
    let networkDown = true; // every changelog write fails once the new snapshot landed
    fakeRepo.beforeWrite = (path) => {
      // Device C pushes while the mark is up (the move is under way, its key still old).
      if (path === ROTATION_MARKER_FILE && !injected) {
        injected = true;
        const current = JSON.parse(fakeRepo.readText(CHANGELOG_FILE) ?? '[]') as ChangeEntry[];
        fakeRepo.writeText(CHANGELOG_FILE, JSON.stringify([...current, ...cEdits]));
      }
      // The connection drops right after the snapshot landed under the new key.
      if (path === CHANGELOG_FILE && networkDown && isKeyringSalt(snapshotSalt())) {
        failedOnce = true;
        throw new Error('network down');
      }
    };
    expect(await move()).toBe(false);
    networkDown = false;
    fakeRepo.beforeWrite = null;
    expect(failedOnce).toBe(true);
    expect(isKeyringSalt(snapshotSalt())).toBe(true); // committed
    expect(fakeRepo.readText(ROTATION_MARKER_FILE)).toBeTruthy(); // not finished
    expect(localStorage.getItem('gtd25-crypto-move')).toBeTruthy(); // backed off

    // The laptop follows meanwhile, with enough changes waiting to compact: it must not drop C's.
    await becomeLaptop();
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    expect(await syncNow()).toBeGreaterThanOrEqual(0);
    expect(fakeRepo.readText(CHANGELOG_FILE)).toContain('c-edit-0');

    // The phone comes back: its own interrupted move is resumed (re-keying C's changes) and finished.
    await becomePhone();
    expect(await syncNow()).toBeGreaterThanOrEqual(0);
    __resetCryptoMigrationForTests(); // past the back-off
    // The phone's local pin and previous password survived its restart (they are on disk).
    await db.syncMeta.put({ ...(await db.syncMeta.get('sync-meta'))!, id: 'sync-meta' });
    expect(await move()).toBe(false); // a fresh device's pin is gone: nothing of its own to resume
  });

  it('the interrupted device itself resumes and finishes its move', async () => {
    await becomePhone();
    expect(await syncNow()).toBeGreaterThanOrEqual(0);
    const cEdits = await otherDeviceEdits();
    let injected = false;
    let networkDown = true; // every changelog write fails once the new snapshot landed
    fakeRepo.beforeWrite = (path) => {
      if (path === ROTATION_MARKER_FILE && !injected) {
        injected = true;
        const current = JSON.parse(fakeRepo.readText(CHANGELOG_FILE) ?? '[]') as ChangeEntry[];
        fakeRepo.writeText(CHANGELOG_FILE, JSON.stringify([...current, ...cEdits]));
      }
      if (path === CHANGELOG_FILE && networkDown && isKeyringSalt(snapshotSalt())) {
        throw new Error('network down');
      }
    };
    expect(await move()).toBe(false);
    networkDown = false;
    fakeRepo.beforeWrite = null;
    __resetCryptoMigrationForTests(); // past the back-off (the pin stays: it is this device's)
    expect(await move()).toBe(true);
    expect(fakeRepo.readText(ROTATION_MARKER_FILE)).toBeNull();
    expect((await db.syncMeta.get('sync-meta'))?.keyRotation).toBeUndefined();
    // C's changes now open under the new key.
    expect(await syncNow()).toBeGreaterThanOrEqual(0);
    expect((await db.tasks.get('tc-0'))?.title).toBe('C_EDIT_0');
    expect((await db.tasks.get('tc-34'))?.title).toBe('C_EDIT_34');
  });

  it('a stale stored password (the right key cached from a prompt) never re-keys the repository', async () => {
    await becomePhone();
    expect(await syncNow()).toBeGreaterThanOrEqual(0);
    const key = getCachedEncryptionKey()!;
    await db.localSettings.update('local', { encryptionPassword: 'an older password nobody uses now' });
    cacheEncryptionKey(key, X.salt);
    expect(await move()).toBe(false);
    expect(isKeyringSalt(snapshotSalt())).toBe(false);
  });

  it("another device's fresh mark: this one waits instead of joining", async () => {
    await becomePhone();
    expect(await syncNow()).toBeGreaterThanOrEqual(0);
    fakeRepo.writeText(ROTATION_MARKER_FILE, JSON.stringify({ newSalt: '$g2a$m=65536,t=3,p=1$AAAAAAAAAAAAAAAAAAAAAA==', newVerifier: 'g.x', startedAt: Date.now() - 60_000 }));
    expect(await move()).toBe(false);
    expect(isKeyringSalt(snapshotSalt())).toBe(false);
  });

  it('a Paranoid device moves it only when asked (Settings), never by itself', async () => {
    await becomeLaptop();
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    expect(await syncNow()).toBeGreaterThanOrEqual(0);
    expect(await move()).toBe(false);
    expect(isKeyringSalt(snapshotSalt())).toBe(false);
    expect(await move(Date.now(), { manual: true })).toBe(true);
    expect(isKeyringSalt(snapshotSalt())).toBe(true);
  });

  it('after a failure it backs off, longer each time, across restarts', async () => {
    await becomePhone();
    expect(await syncNow()).toBeGreaterThanOrEqual(0);
    fakeRepo.beforeWrite = (path) => { if (path === ROTATION_MARKER_FILE) throw new Error('network down'); };
    const t0 = Date.now();
    expect(await move(t0)).toBe(false);
    const first = JSON.parse(localStorage.getItem('gtd25-crypto-move')!) as { failures: number; nextAt: number };
    expect(first.failures).toBe(1);
    expect(first.nextAt - t0).toBe(15 * 60_000);
    expect(await move(t0 + 60_000)).toBe(false); // waits, does not even try
    expect(JSON.parse(localStorage.getItem('gtd25-crypto-move')!).failures).toBe(1);
    expect(await move(first.nextAt + 1)).toBe(false);
    const second = JSON.parse(localStorage.getItem('gtd25-crypto-move')!) as { failures: number; nextAt: number };
    expect(second.failures).toBe(2);
    expect(second.nextAt - (first.nextAt + 1)).toBe(30 * 60_000);
    fakeRepo.beforeWrite = null;
  });
});
