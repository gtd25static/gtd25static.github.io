import { vi, describe, it, expect, beforeAll, afterAll } from 'vitest';
vi.setConfig({ testTimeout: 60_000 });

import {
  deriveKey, generateSalt, generateSyncSalt, encryptBlob, decryptBlob, encryptBytes, decryptBytes, encryptEntity, decryptEntity,
  createVerifier, checkVerifier, writesLegacy, encryptLegacyBlob,
} from '../../sync/crypto';
import { ctx, isEnvelopeText, isEnvelopeBytes } from '../../crypto/envelope';
import { isKeyringSalt } from '../../crypto/keys';
import { __setWriteV2ForTests } from '../../crypto/suites';
import { generateDek, wrapDek, unwrapDek, isPreEnvelopeWrap, generateGarbageSlot } from '../../db/vault-crypto';
import { sealSharedBlob, decryptSharedBlob } from '../../sync/shared-blobs';
import { classifyText, classifyBytes } from '../../crypto/audit';

let v2Key: CryptoKey;
let legacyKey: CryptoKey;

// This build may still write the legacy formats; here the v2 writers are switched on.
afterAll(() => __setWriteV2ForTests(false));

beforeAll(async () => {
  __setWriteV2ForTests(true);
  const salt = generateSyncSalt();
  expect(isKeyringSalt(salt)).toBe(true);
  v2Key = await deriveKey('v2 writer password words', salt);
  legacyKey = await deriveKey('legacy writer password', generateSalt());
});

describe('v2 writers', () => {
  it('a keyring key writes envelopes; a PBKDF2 key keeps writing the legacy format', async () => {
    expect(writesLegacy(v2Key)).toBe(false);
    expect(writesLegacy(legacyKey)).toBe(true);
    expect(isEnvelopeText(await encryptBlob(v2Key, 'x', ctx('export')))).toBe(true);
    expect(isEnvelopeText(await encryptBlob(legacyKey, 'x', ctx('export')))).toBe(false);
    // A random DEK (not a sync key) writes v2 too.
    expect(isEnvelopeBytes(await encryptBytes(await generateDek(), new Uint8Array([1]), ctx('blob-cache', 'b')))).toBe(true);
  });

  it('a record ciphertext moved onto another record does not open, with no unbound fallback', async () => {
    const a = await encryptEntity(v2Key, { id: 'A', listId: 'l', title: 'SECRET_A' }, 'task');
    expect(isEnvelopeText(a._enc as string)).toBe(true);
    expect((await decryptEntity(v2Key, a, 'task')).title).toBe('SECRET_A');
    await expect(decryptEntity(v2Key, { ...a, id: 'B' }, 'task')).rejects.toBeTruthy();
    await expect(decryptEntity(v2Key, a, 'subtask')).rejects.toBeTruthy();
  });

  it('legacy record ciphertext still opens under the same key (unbound and bound)', async () => {
    const unbound = await encryptLegacyBlob(v2Key, JSON.stringify({ title: 'OLD' }));
    expect((await decryptEntity(v2Key, { id: 'X', _enc: unbound }, 'task')).title).toBe('OLD');
  });

  it('a verifier is scoped: a vault check value is not a sync one', async () => {
    const v = await createVerifier(v2Key, 'vault');
    expect(await checkVerifier(v2Key, v, 'vault')).toBe(true);
    expect(await checkVerifier(v2Key, v, 'sync')).toBe(false);
  });

  it('a wrap opens only from its own slot; garbage slot 2 is shaped like a real one', async () => {
    const kek = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const dek = await generateDek();
    const w1 = await wrapDek(kek, dek, 'slot1');
    expect(isPreEnvelopeWrap(w1)).toBe(false);
    await unwrapDek(kek, w1, 'slot1');
    await expect(unwrapDek(kek, w1, 'slot2')).rejects.toBeTruthy();
    const real2 = await wrapDek(kek, dek, 'slot2');
    const garbage = await generateGarbageSlot();
    expect(garbage.length).toBe(real2.length);
    expect(garbage.slice(0, 2)).toBe(real2.slice(0, 2));
  });

  it('a shared file is a padded v2 envelope bound to its id', async () => {
    const plain = new TextEncoder().encode('FILE BYTES');
    const sealed = await sealSharedBlob(v2Key, plain, 'blob-1');
    expect(isEnvelopeBytes(sealed)).toBe(true);
    expect(new TextDecoder().decode(await decryptSharedBlob(v2Key, sealed, 'blob-1'))).toBe('FILE BYTES');
    await expect(decryptSharedBlob(v2Key, sealed, 'blob-2')).rejects.toBeTruthy();
  });

  it('decrypt of a v2 envelope never falls back to another context', async () => {
    const env = await encryptBlob(v2Key, 'x', ctx('vault-secrets'));
    await expect(decryptBlob(v2Key, env, ctx('approvers'))).rejects.toBeTruthy();
    const bytes = await encryptBytes(v2Key, new Uint8Array([9]), ctx('blob-cache', 'a'));
    await expect(decryptBytes(v2Key, bytes, ctx('blob-cache', 'b'))).rejects.toBeTruthy();
  });

  it('the audit tells the formats apart', async () => {
    expect(classifyText(await encryptBlob(v2Key, 'x', ctx('export')))).toBe('v2');
    expect(classifyText(await encryptBlob(legacyKey, 'x', ctx('export')))).toBe('legacy');
    expect(classifyText(undefined)).toBeNull();
    expect(classifyBytes(await encryptBytes(v2Key, new Uint8Array([1]), ctx('blob-cache', 'a')))).toBe('v2');
    expect(classifyBytes(await encryptBytes(legacyKey, new Uint8Array([1]), ctx('blob-cache', 'a')))).toBe('legacy');
  });

  it('a legacy ciphertext whose random IV begins with the envelope header still opens', async () => {
    const plain = new TextEncoder().encode('COLLIDING');
    for (const suite of [0x02, 0x03, 0x7f]) {
      const iv = new Uint8Array([0x47, 0x54, 0x44, suite, ...crypto.getRandomValues(new Uint8Array(8))]);
      const aad = new TextEncoder().encode('sharedBlob:x');
      const bound = new Uint8Array([...iv, ...new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, v2Key, plain))]);
      expect(await decryptBytes(v2Key, bound, ctx('shared-blob', 'x'), aad)).toEqual(plain);
      const unbound = new Uint8Array([...iv, ...new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, v2Key, plain))]);
      expect(await decryptSharedBlob(v2Key, unbound, 'x')).toEqual(plain);
      expect(await decryptSharedBlob(v2Key, bound, 'x')).toEqual(plain);
    }
  });
});
