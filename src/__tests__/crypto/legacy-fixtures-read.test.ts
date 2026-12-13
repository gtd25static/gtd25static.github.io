import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
// PBKDF2 (600k) per legacy export key.
vi.setConfig({ testTimeout: 120_000 });
vi.mock('../../sync/github-api', async () => (await import('../helpers/fake-repo')).fakeGitHubApi);

import { db } from '../../db';
import { resetDb } from '../helpers/db-helpers';
import { fakeRepo } from '../helpers/fake-repo';
import { loadLegacyRepo, loadLegacyLaptop, legacyExportZip, legacyExpected as X } from '../helpers/legacy-fixtures';
import { parseImportZip } from '../../db/export-import';
import { deriveKey, generateSyncSalt, decryptSyncData, decryptBytes, createVerifier, encryptBlob } from '../../sync/crypto';
import { deriveRegistryMacKey } from '../../sync/remote-unlock-crypto';
import { SNAPSHOT_FILE } from '../../sync/sync-engine';
import { BLOB_BRANCH, blobPath, decryptSharedBlob } from '../../sync/shared-blobs';
import * as vault from '../../db/vault';
import { deriveVaultKek } from '../../db/vault-kdf';
import { unwrapDek } from '../../db/vault-crypto';
import { auditDevice } from '../../crypto/audit';
import { auditRepository } from '../../sync/repo-audit';
import { ctx } from '../../crypto/envelope';
import type { SyncData } from '../../db/models';

// What the last pre-envelope build (bae7227) wrote, against a build that no
// longer reads it (2026-12, once every device had moved): the repository's
// formats are refused, not misread; what outlives the move — DEK wraps and
// export ZIPs the user keeps — still opens; the audit still names the old formats.

function allText(data: unknown): string {
  return JSON.stringify(data);
}

beforeEach(async () => {
  await resetDb();
  vault.__resetVaultStateForTests();
  localStorage.clear();
  fakeRepo.reset();
});

afterEach(() => {
  vault.__resetVaultStateForTests();
  localStorage.clear();
});

describe('the legacy repository', () => {
  it('is refused: its PBKDF2 salt derives no key, and no ciphertext of it opens under a current key', async () => {
    loadLegacyRepo();
    await expect(deriveKey(X.syncPassword, X.salt)).rejects.toThrow(/no longer supports/);
    await expect(deriveRegistryMacKey(X.syncPassword, X.salt)).rejects.toThrow(/no longer supports/);

    const current = await deriveKey(X.syncPassword, generateSyncSalt());
    const snapshot = JSON.parse(fakeRepo.readText(SNAPSHOT_FILE)!) as SyncData;
    await expect(decryptSyncData(current, snapshot)).rejects.toThrow(/retired format/);

    for (const blobId of Object.keys(X.files)) {
      const bytes = fakeRepo.readBytes(blobPath(blobId), BLOB_BRANCH) ?? fakeRepo.readBytes(blobPath(blobId))!;
      await expect(decryptSharedBlob(current, bytes, blobId)).rejects.toThrow();
    }
  });

  it('still audits as entirely legacy', async () => {
    loadLegacyRepo();
    const report = await auditRepository(X.pat, X.repo);
    expect(report.legacy).toBeGreaterThan(20);
    expect(report.lines.every((l) => l.v2 === 0)).toBe(true);
  });
});

describe('legacy encrypted exports (a file the user keeps: still imported)', () => {
  it('import with the sync password, and with their own password', async () => {
    const viaSync = await parseImportZip(legacyExportZip('sync'), { syncPassword: X.syncPassword });
    for (const m of ['LIST_ALPHA', 'TASK_ONE_TITLE', 'SUBTASK_ONE', 'NODE_ROOT_LABEL']) expect(allText(viaSync)).toContain(m);
    const viaOwn = await parseImportZip(legacyExportZip('own'), { getPassword: async () => X.exportPassword });
    expect(allText(viaOwn)).toContain('TASK_ONE_TITLE');
    await expect(parseImportZip(legacyExportZip('own'), { getPassword: async () => 'not it at all' })).rejects.toThrow(/wrong password/);
  });
});

describe('an export ZIP is read in the format its salt names, and only in that one', () => {
  async function zipOf(manifest: Record<string, unknown>, dataEnc: string): Promise<File> {
    const JSZip = (await import('jszip')).default;
    const zip = new JSZip();
    zip.file('manifest.json', JSON.stringify({ format: 'gtd25-export', encrypted: true, exportVersion: 3, exportedAt: 1, keySource: 'passphrase', ...manifest }));
    zip.file('data.enc', dataEnc);
    return (await zip.generateAsync({ type: 'uint8array' })) as unknown as File;
  }
  const PW = 'an export password 42';
  const oldStyle = async (key: CryptoKey, text: string) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    return btoa(String.fromCharCode(...iv, ...new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text)))));
  };

  it('a current salt with a header-less payload does not open', async () => {
    const salt = generateSyncSalt();
    const key = await deriveKey(PW, salt);
    const file = await zipOf({ salt, verifier: await createVerifier(key, 'export') }, await oldStyle(key, JSON.stringify({ exportVersion: 3 })));
    await expect(parseImportZip(file, { getPassword: async () => PW })).rejects.toThrow(/could not decrypt/);
  });

  it('an old (bare) salt with an envelope payload does not open', async () => {
    const salt = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
    const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(PW), 'PBKDF2', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: Uint8Array.from(atob(salt), (c) => c.charCodeAt(0)), iterations: 600_000, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const file = await zipOf({ salt, verifier: await oldStyle(key, 'gtd25-encryption-check') }, await encryptBlob(key, JSON.stringify({ exportVersion: 3 }), ctx('export')));
    await expect(parseImportZip(file, { getPassword: async () => PW })).rejects.toThrow(/could not decrypt/);
  });
});

describe('the legacy Paranoid laptop', () => {
  it('its DEK wraps still open — slot 1 (bound) and slot 2 (from before slot binding) — to the same DEK', async () => {
    await loadLegacyLaptop();
    const row = (await db.vault.get('vault'))!;
    expect(atob(row.wrappedDek2!).length).toBe(72); // the unbound format
    const raw = async (k: CryptoKey) => new Uint8Array(await crypto.subtle.exportKey('raw', k));
    const fromSlot1 = await unwrapDek(await deriveVaultKek(X.passphrase, row.passSalt, row.kdf), row.dekWrappedByPass, 'slot1');
    const fromSlot2 = await unwrapDek(await deriveVaultKek(X.secondary, row.passSalt, row.kdf), row.wrappedDek2!, 'slot2');
    expect(await raw(fromSlot2)).toEqual(await raw(fromSlot1));
  });

  it('the right passphrase on its old-format vault is "unreadable", never a wrong passphrase counted toward the wipe', async () => {
    await loadLegacyLaptop();
    expect(await vault.unlockWithPassphrase(X.passphrase)).toBe(false);
    expect(vault.getLastUnlockFailure()).toBe('corrupt-vault');
    expect((await db.vault.get('vault'))?.failedUnlockAttempts ?? 0).toBe(0);
  });

  it('its at-rest ciphertext does not open any more', async () => {
    await loadLegacyLaptop();
    const row = (await db.vault.get('vault'))!;
    const dek = await unwrapDek(await deriveVaultKek(X.passphrase, row.passSalt, row.kdf), row.dekWrappedByPass, 'slot1');
    const cached = (await db.sharedBlobs.get('b-v2'))!;
    await expect(decryptBytes(dek, cached.data as Uint8Array, ctx('blob-cache', 'b-v2'))).rejects.toThrow(/retired format/);
  });

  it('a vault with no recorded KDF (PBKDF2) is refused with a message, not opened', async () => {
    await expect(deriveVaultKek(X.passphrase, 'AAAAAAAAAAAAAAAAAAAAAA==', undefined)).rejects.toThrow(/no longer supports/);
  });

  it('still audits as legacy, and says nothing about slot 2', async () => {
    await loadLegacyLaptop();
    const report = await auditDevice();
    expect(report.legacy).toBeGreaterThan(10);
    expect(JSON.stringify(report)).not.toMatch(/slot ?2|secondary|wrappedDek2/i);
  });
});
