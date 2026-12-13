import { vi, describe, it, expect, beforeEach } from 'vitest';
vi.setConfig({ testTimeout: 120_000 });
vi.mock('../../sync/github-api', async () => (await import('../helpers/fake-repo')).fakeGitHubApi);

import { fakeRepo } from '../helpers/fake-repo';
import { resetSyncState } from '../helpers/sync-helpers';
import * as ru from '../../sync/remote-unlock';
import { generateIdentityKeys, publicIdentityOf, deriveRegistryMacKey, registryMac } from '../../sync/remote-unlock-crypto';
import { generateKeyringSalt } from '../../crypto/keys';
import { generateSyncSalt } from '../../sync/crypto';
import { auditRepository } from '../../sync/repo-audit';
import { db } from '../../db';
import { setupSyncCredentials } from '../helpers/sync-helpers';
import { deriveKey, cacheEncryptionKey } from '../../sync/crypto';
import { afterSync, __enableCryptoMigrationForTests } from '../../sync/crypto-migration';
import { ROTATION_MARKER_FILE } from '../../sync/sync-engine';

// The registry keeps what devices can use, and only that: entries a device
// could not authenticate or open (left by forgotten devices, or from before a
// key change) were ignored everywhere, and were the last older-format
// ciphertext in the repository.

const PAT = 'ghp_x';
const REPO = 'me/repo';

beforeEach(async () => {
  await resetSyncState();
  fakeRepo.reset();
});

describe('pruneUnreadableRegistryEntries', () => {
  it('drops entries that do not authenticate or open; keeps authentic ones and tombstones', async () => {
    const current = await deriveRegistryMacKey('the sync password here', generateKeyringSalt());
    const older = await deriveRegistryMacKey('the sync password here', generateSyncSalt()); // a key long gone
    const id = publicIdentityOf(await generateIdentityKeys());

    await ru.publishRegistryEntry(PAT, REPO, await ru.buildRegistryEntry('phone', 'Phone', id, false, current));
    await ru.publishRegistryEntry(PAT, REPO, await ru.buildRegistryEntry('laptop', 'Laptop', id, true, current));
    await ru.publishRegistryEntry(PAT, REPO, await ru.buildRegistryEntry('old-tablet', 'Tablet', id, false, older));
    const reg = JSON.parse(fakeRepo.readText(ru.REGISTRY_PATH)!) as Record<string, unknown>;
    reg['forgotten'] = { deviceId: 'forgotten', removed: true, removedAt: 5, mac: await registryMac(current, new TextEncoder().encode('registry-tombstone|forgotten|5')) };
    reg['garbage'] = { deviceId: 'garbage', name: 'x', ecdhPub: {}, ecdsaPub: {}, paranoid: false, updatedAt: 1, mac: 'AAAA' };
    fakeRepo.writeText(ru.REGISTRY_PATH, JSON.stringify(reg));

    const before = (await auditRepository(PAT, REPO)).lines.find((l) => l.what === 'device registry: entries');
    expect(before).toMatchObject({ v2: 3, legacy: 1 }); // old-tablet (sealed under another key) is current-format; garbage is not

    expect(await ru.pruneUnreadableRegistryEntries(PAT, REPO, current)).toBe(2);
    const after = JSON.parse(fakeRepo.readText(ru.REGISTRY_PATH)!) as Record<string, unknown>;
    expect(Object.keys(after).sort()).toEqual(['forgotten', 'laptop', 'phone']);
    expect((await ru.readAuthenticRegistry(PAT, REPO, current)).map((e) => e.name).sort()).toEqual(['Laptop', 'Phone']);
    expect((await auditRepository(PAT, REPO)).lines.find((l) => l.what === 'device registry: entries')).toMatchObject({ v2: 2, legacy: 0 });

    // Nothing left to drop.
    expect(await ru.pruneUnreadableRegistryEntries(PAT, REPO, current)).toBe(0);
  });

  it('refuses when the key is not the file\'s, when this device\'s own entry does not verify, and on a concurrent write', async () => {
    const current = await deriveRegistryMacKey('the sync password here', generateKeyringSalt());
    const wrong = await deriveRegistryMacKey('a stale stored password', generateKeyringSalt());
    const id = publicIdentityOf(await generateIdentityKeys());
    await ru.publishRegistryEntry(PAT, REPO, await ru.buildRegistryEntry('phone', 'Phone', id, false, current));
    await ru.publishRegistryEntry(PAT, REPO, await ru.buildRegistryEntry('laptop', 'Laptop', id, false, current));
    const before = fakeRepo.readText(ru.REGISTRY_PATH);
    expect(await ru.pruneUnreadableRegistryEntries(PAT, REPO, wrong)).toBe(-1); // nothing verifies: not touched
    expect(fakeRepo.readText(ru.REGISTRY_PATH)).toBe(before);
    // This device's own entry, written under another key: refused even if others verify.
    await ru.publishRegistryEntry(PAT, REPO, await ru.buildRegistryEntry('me', 'Me', id, false, wrong));
    expect(await ru.pruneUnreadableRegistryEntries(PAT, REPO, current, 'me')).toBe(-1);
    // A write landing between the read and the put: not re-judged, refused.
    fakeRepo.beforeWrite = (path) => { if (path === ru.REGISTRY_PATH) { fakeRepo.beforeWrite = null; throw new Error('CONFLICT'); } };
    expect(await ru.pruneUnreadableRegistryEntries(PAT, REPO, current)).toBe(-1);
    expect(Object.keys(JSON.parse(fakeRepo.readText(ru.REGISTRY_PATH)!))).toContain('me');
  });

  it('authentic entries stay even when their sealed name does not open here', async () => {
    const current = await deriveRegistryMacKey('the sync password here', generateKeyringSalt());
    const id = publicIdentityOf(await generateIdentityKeys());
    await ru.publishRegistryEntry(PAT, REPO, await ru.buildRegistryEntry('phone', 'Phone', id, false, current));
    const reg = JSON.parse(fakeRepo.readText(ru.REGISTRY_PATH)!) as Record<string, Record<string, unknown>>;
    const wire = { ...reg.phone, deviceId: 'newer', name: 'sealed:v1:g.AAAA' };
    const { registryEntryBytes } = await import('../../sync/remote-unlock-crypto');
    reg.newer = { ...wire, mac: await registryMac(current, registryEntryBytes(wire as never)) };
    fakeRepo.writeText(ru.REGISTRY_PATH, JSON.stringify(reg));
    expect(await ru.pruneUnreadableRegistryEntries(PAT, REPO, current)).toBe(0);
  });
});

describe('the prune after a sync', () => {
  const PW = 'the sync password here';
  async function device(storedPassword = PW) {
    await setupSyncCredentials({ encryptionPassword: storedPassword, githubPat: PAT, githubRepo: REPO, deviceId: 'phone' });
    const salt = generateKeyringSalt();
    cacheEncryptionKey(await deriveKey(PW, salt), salt);
    const mac = await deriveRegistryMacKey(PW, salt);
    const id = publicIdentityOf(await generateIdentityKeys());
    await ru.publishRegistryEntry(PAT, REPO, await ru.buildRegistryEntry('phone', 'Phone', id, false, mac));
    const reg = JSON.parse(fakeRepo.readText(ru.REGISTRY_PATH)!) as Record<string, unknown>;
    reg.garbage = { deviceId: 'garbage', name: 'x', ecdhPub: {}, ecdsaPub: {}, paranoid: false, updatedAt: 1, mac: 'AAAA' };
    fakeRepo.writeText(ru.REGISTRY_PATH, JSON.stringify(reg));
  }
  const keys = () => Object.keys(JSON.parse(fakeRepo.readText(ru.REGISTRY_PATH)!)).sort();
  const run = async () => { __enableCryptoMigrationForTests(true); try { await afterSync(); } finally { __enableCryptoMigrationForTests(false); } };

  beforeEach(() => localStorage.clear());

  it('drops the garbage once per repository key, then squashes the history that held it', async () => {
    await device();
    expect(fakeRepo.historyLength()).toBeGreaterThan(1);
    await run();
    expect(keys()).toEqual(['phone']);
    expect(localStorage.getItem('gtd25-registry-pruned')).toBeTruthy();
    expect(fakeRepo.historyLength()).toBe(1); // the old records are no longer reachable from the branch
    expect(localStorage.getItem('gtd25-history-squashed')).toBe(localStorage.getItem('gtd25-registry-pruned'));
    // Once: a later sync leaves the history alone.
    fakeRepo.writeText('other.json', '{}');
    await run();
    expect(fakeRepo.historyLength()).toBe(2);
  });

  it('does nothing with a stored password that is not the one in use (and backs off)', async () => {
    await device('an older password nobody uses now');
    await run();
    expect(keys()).toEqual(['garbage', 'phone']);
    expect(localStorage.getItem('gtd25-registry-prune-backoff')).toBeTruthy();
  });

  it('does nothing while a key change is marked on the remote or pinned here', async () => {
    await device();
    fakeRepo.writeText(ROTATION_MARKER_FILE, '{}');
    await run();
    expect(keys()).toEqual(['garbage', 'phone']);
    fakeRepo.remove(ROTATION_MARKER_FILE);
    await db.syncMeta.update('sync-meta', { keyRotation: { newSalt: 'x', newVerifier: 'y', startedAt: 1 } });
    await run();
    expect(keys()).toEqual(['garbage', 'phone']);
  });
});
