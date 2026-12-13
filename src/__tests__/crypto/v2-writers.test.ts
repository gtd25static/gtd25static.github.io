import { vi, describe, it, expect, beforeAll } from 'vitest';
vi.setConfig({ testTimeout: 60_000 });

import {
  deriveKey, generateSyncSalt, encryptBlob, decryptBlob, encryptBytes, decryptBytes, encryptEntity, decryptEntity,
  createVerifier, checkVerifier,
} from '../../sync/crypto';
import { ctx, isEnvelopeText, isEnvelopeBytes } from '../../crypto/envelope';
import { isKeyringSalt } from '../../crypto/keys';
import { generateDek, wrapDek, unwrapDek, isPreEnvelopeWrap, generateGarbageSlot } from '../../db/vault-crypto';
import { sealSharedBlob, decryptSharedBlob } from '../../sync/shared-blobs';
import { classifyText, classifyBytes } from '../../crypto/audit';

let v2Key: CryptoKey;

/** A ciphertext as builds before envelopes wrote it: iv ‖ AES-GCM, no header, no additional data. */
async function preEnvelope(key: CryptoKey, plain: Uint8Array): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return new Uint8Array([...iv, ...new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain as BufferSource))]);
}
const toB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));

beforeAll(async () => {
  const salt = generateSyncSalt();
  expect(isKeyringSalt(salt)).toBe(true);
  v2Key = await deriveKey('v2 writer password words', salt);
});

describe('v2 writers', () => {
  it('every key writes envelopes', async () => {
    expect(isEnvelopeText(await encryptBlob(v2Key, 'x', ctx('export')))).toBe(true);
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

  it('a record ciphertext from before envelopes is refused, even under the key that made it', async () => {
    const old = toB64(await preEnvelope(v2Key, new TextEncoder().encode(JSON.stringify({ title: 'OLD' }))));
    await expect(decryptEntity(v2Key, { id: 'X', _enc: old }, 'task')).rejects.toThrow(/retired format/);
    await expect(decryptBlob(v2Key, old, ctx('export'))).rejects.toThrow(/retired format/);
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
    expect(classifyText(toB64(await preEnvelope(v2Key, new Uint8Array([1]))))).toBe('legacy');
    expect(classifyText(undefined)).toBeNull();
    expect(classifyBytes(await encryptBytes(v2Key, new Uint8Array([1]), ctx('blob-cache', 'a')))).toBe('v2');
    expect(classifyBytes(await preEnvelope(v2Key, new Uint8Array([1])))).toBe('legacy');
  });

  it('a pre-envelope ciphertext whose random IV begins with the envelope header is refused, not misread', async () => {
    const plain = new TextEncoder().encode('COLLIDING');
    for (const suite of [0x02, 0x03, 0x7f]) {
      const iv = new Uint8Array([0x47, 0x54, 0x44, suite, ...crypto.getRandomValues(new Uint8Array(8))]);
      const old = new Uint8Array([...iv, ...new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, v2Key, plain))]);
      await expect(decryptSharedBlob(v2Key, old, 'x')).rejects.toBeTruthy();
      await expect(decryptBytes(v2Key, old, ctx('shared-blob', 'x'))).rejects.toBeTruthy();
    }
  });
});
