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
import * as ru from '../../sync/remote-unlock';
import { syncNow } from '../../sync/sync-engine';
import { maybeMigrateRepository, __enableCryptoMigrationForTests, __resetCryptoMigrationForTests } from '../../sync/crypto-migration';
import { auditRepository } from '../../sync/repo-audit';
import { auditDevice } from '../../crypto/audit';
import { clearEncryptionKey } from '../../sync/crypto';

// Remote unlock as the bae7227 build left it (ECIES invite and request, P-256),
// moved to HPKE by the protected laptop once the repository has its keyring and
// the phone (its approver) runs this build — then a real remote unlock, end to end.

type Dump = { stores: Record<string, unknown[]>; storage: Record<string, string> };

async function dumpDevice(): Promise<Dump> {
  const idb = db.backendDB();
  const stores: Record<string, unknown[]> = {};
  for (const name of Array.from(idb.objectStoreNames)) {
    stores[name] = await new Promise((resolve, reject) => {
      const req = idb.transaction(name, 'readonly').objectStore(name).getAll();
      req.onsuccess = () => resolve(req.result as unknown[]);
      req.onerror = () => reject(req.error);
    });
  }
  const storage: Record<string, string> = {};
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i)!; storage[k] = localStorage.getItem(k)!; }
  return { stores, storage };
}

async function restoreDevice(d: Dump): Promise<void> {
  await resetSyncState();
  vault.__resetVaultStateForTests();
  clearEncryptionKey();
  localStorage.clear();
  const idb = db.backendDB();
  const names = Object.keys(d.stores);
  await new Promise<void>((resolve, reject) => {
    const tx = idb.transaction(names, 'readwrite');
    for (const n of names) { const st = tx.objectStore(n); st.clear(); for (const r of d.stores[n]) st.put(r); }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  for (const [k, v] of Object.entries(d.storage)) localStorage.setItem(k, v);
}

beforeEach(() => {
  fakeRepo.reset();
  loadLegacyRepo();
  installWebAuthnMock();
  __resetCryptoMigrationForTests();
  // Off: a sync would otherwise run the very steps under test in the background
  // (afterSync). Each test runs them explicitly, through `move()`.
  __enableCryptoMigrationForTests(false);
});

/** The repository move, run explicitly (the automatic trigger stays off). */
async function move(opts?: { manual?: boolean }): Promise<boolean> {
  __enableCryptoMigrationForTests(true);
  try {
    return await maybeMigrateRepository(Date.now(), opts);
  } finally {
    __enableCryptoMigrationForTests(false);
  }
}

afterEach(() => {
  __enableCryptoMigrationForTests(false);
  uninstallWebAuthnMock();
  vault.__resetVaultStateForTests();
  localStorage.clear();
});

describe('remote unlock moves to HPKE', () => {
  it('after the repository moved and the approver updated: new key in HPKE, old files gone, a real unlock works', async () => {
    // --- the phone opens with this build: moves the repository, publishes "hpke1" ---
    await resetSyncState();
    vault.__resetVaultStateForTests();
    localStorage.clear();
    await db.localSettings.put({ ...legacyPhoneLocal(), syncEnabled: true, githubPat: X.pat, githubRepo: X.repo, encryptionPassword: X.syncPassword });
    expect(await syncNow()).toBeGreaterThanOrEqual(0);
    expect(await move()).toBe(true);
    const oldRukB64 = (await db.localSettings.get('local'))!.remoteApproverFor![X.laptop].ruk;
    let phone = await dumpDevice();

    // --- the laptop opens: follows the repository, then moves its remote unlock ---
    await loadLegacyLaptopFresh();
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    expect(await syncNow()).toBeGreaterThanOrEqual(0);
    expect(await ru.maybeUpgradeRemoteUnlock()).toBe(true);
    expect(await ru.maybeUpgradeRemoteUnlock()).toBe(false); // once
    const v = (await db.vault.get('vault'))!;
    expect(v.remoteUnlock!.approvers.map((a) => a.caps)).toEqual([['hpke1']]);
    expect((await db.localSettings.get('local'))!.remoteUnlockRequestPsk?.current).toBeTruthy();
    expect(fakeRepo.readText(ru.unlockReqPath(X.laptop))).toBeNull(); // the ECIES request it had left
    const inbox = fakeRepo.readText(ru.approverInboxPath(X.phone))!;
    expect(inbox).toContain('"rukHpke"');
    expect(inbox).not.toContain('"epk"');
    // The old key opens nothing any more.
    vault.lock();
    expect(await vault.unlockWithRemoteKey(Uint8Array.from(atob(oldRukB64), (c) => c.charCodeAt(0)))).toBe(false);
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    vault.lock();
    let laptop = await dumpDevice();

    // --- the phone picks up the new key (HPKE, psk under its keyring) ---
    await restoreDevice(phone);
    expect(await syncNow()).toBeGreaterThanOrEqual(0); // its keyring key, for the invite's psk
    await ru.pollApproverInbox(X.pat, X.repo, X.phone);
    expect((await db.localSettings.get('local'))!.remoteApproverFor![X.laptop].ruk).not.toBe(oldRukB64);
    phone = await dumpDevice();

    // --- the locked laptop asks; the phone approves; the laptop opens ---
    await restoreDevice(laptop);
    const { code } = await ru.requestRemoteUnlock(X.pat, X.repo, X.laptop);
    expect(fakeRepo.readText(ru.unlockReqPath(X.laptop))).toContain('"hpke"');
    laptop = await dumpDevice();
    await restoreDevice(phone);
    const pending = await ru.readPendingApproval(X.pat, X.repo, X.laptop);
    expect(pending?.code).toBe(code);
    await ru.approveRemoteUnlock(X.pat, X.repo, X.laptop, pending!.requestDigest);
    await restoreDeviceKeepingPending(laptop);
    expect((await ru.pollRemoteUnlock(X.pat, X.repo, X.laptop)).status).toBe('unlocked');
    expect(vault.isUnlocked()).toBe(true);

    // --- its next sync squashes the history the move asked to drop (the old ECIES request) ---
    expect(await syncNow()).toBeGreaterThanOrEqual(0);
    await vi.waitFor(() => expect(fakeRepo.historyLength()).toBe(1), { timeout: 10_000 });

    // --- nothing older than the current formats left in the repository ---
    const repo = await auditRepository(X.pat, X.repo);
    expect(repo.lines.filter((l) => l.legacy > 0)).toEqual([]);
    // (the request and its answer were cleaned up after the unlock: none left to count)
    // ...nor on the laptop, but the security key's wrap (rewritten at its next use).
    expect((await auditDevice()).lines.filter((l) => l.legacy > 0).map((l) => l.what)).toEqual(['vault: security key wraps']);
  });

  it('never finishes a key another hand-out staged; hands the key out again after a password change', async () => {
    // The repository moves on the phone (which then speaks HPKE).
    await resetSyncState();
    vault.__resetVaultStateForTests();
    localStorage.clear();
    await db.localSettings.put({ ...legacyPhoneLocal(), syncEnabled: true, githubPat: X.pat, githubRepo: X.repo, encryptionPassword: X.syncPassword });
    expect(await syncNow()).toBeGreaterThanOrEqual(0);
    expect(await move()).toBe(true);

    await loadLegacyLaptopFresh();
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    expect(await syncNow()).toBeGreaterThanOrEqual(0);
    // An interrupted removal left a key staged: not the upgrade's to hand out.
    await vault.stageNextRuk(crypto.getRandomValues(new Uint8Array(32)));
    expect(await ru.maybeUpgradeRemoteUnlock()).toBe(false);
    await vault.discardNextRuk();
    expect(await ru.maybeUpgradeRemoteUnlock()).toBe(true);
    const firstInvite = fakeRepo.readText(ru.approverInboxPath(X.phone))!;

    // Done: nothing more on the next sync...
    expect(await ru.maybeUpgradeRemoteUnlock()).toBe(false);
    // ...unless the invites were sealed for another repository key (a password change since).
    localStorage.setItem('gtd25-ruk-handout-salt', 'another salt');
    expect(await ru.maybeUpgradeRemoteUnlock()).toBe(true);
    expect(fakeRepo.readText(ru.approverInboxPath(X.phone))).not.toBe(firstInvite);
    expect(await ru.maybeUpgradeRemoteUnlock()).toBe(false);
  });

  it('a request is HPKE only when every approver speaks it', async () => {
    await loadLegacyLaptopFresh();
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    const v = (await db.vault.get('vault'))!;
    // One approver on the new build, one still on the old one; request psks in place.
    const other = { ...v.remoteUnlock!.approvers[0], deviceId: 'phone-old', name: 'Old Phone' };
    await vault.setRemoteApprovers([{ ...v.remoteUnlock!.approvers[0], caps: ['hpke1'] }, other]);
    await db.localSettings.update('local', { remoteUnlockRequestPsk: { current: btoa(String.fromCharCode(...new Uint8Array(32).fill(1))) } });
    vault.lock();
    await ru.requestRemoteUnlock(X.pat, X.repo, X.laptop);
    const req = JSON.parse(fakeRepo.readText(ru.unlockReqPath(X.laptop))!) as { kForApprover: Record<string, unknown> };
    for (const k of Object.values(req.kForApprover)) expect(k).toHaveProperty('epk'); // all ECIES
    ru.cancelRemoteUnlock();
  });

  it('waits while the approver still runs an older build (no "hpke1" in its entry)', async () => {
    await loadLegacyLaptopFresh();
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(true);
    // The repository moves (from Settings on this Paranoid device), the phone has not updated.
    expect(await syncNow()).toBeGreaterThanOrEqual(0);
    expect(await move({ manual: true })).toBe(true);
    expect(await ru.maybeUpgradeRemoteUnlock()).toBe(false);
    expect((await db.vault.get('vault'))!.remoteUnlock!.approvers[0].caps).toBeUndefined();
  });
});

/** The bae7227 laptop, on a fresh database (its remote unlock still ECIES). */
async function loadLegacyLaptopFresh(): Promise<void> {
  await resetSyncState();
  vault.__resetVaultStateForTests();
  clearEncryptionKey();
  localStorage.clear();
  await loadLegacyLaptop();
}

/** Back to the requesting laptop without dropping its in-memory pending request (same page). */
async function restoreDeviceKeepingPending(d: Dump): Promise<void> {
  const idb = db.backendDB();
  const names = Object.keys(d.stores);
  await new Promise<void>((resolve, reject) => {
    const tx = idb.transaction(names, 'readwrite');
    for (const n of names) { const st = tx.objectStore(n); st.clear(); for (const r of d.stores[n]) st.put(r); }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  localStorage.clear();
  for (const [k, v] of Object.entries(d.storage)) localStorage.setItem(k, v);
}
