import { vi } from 'vitest';
vi.setConfig({ testTimeout: 20_000 });
import {
  generateDek, wrapDek, unwrapDek, importKekFromBytes, generateGarbageSlot, isLegacyWrap,
} from '../../db/vault-crypto';
import { deriveKey, generateSyncSalt, createVerifier, checkVerifier } from '../../sync/crypto';
import { wrapDekUnbound } from '../helpers/legacy-wraps';

/** The DEK's raw bytes, base64 — to compare two keys. */
const exportDekRaw = async (k: CryptoKey) => btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('raw', k))));

describe('vault-crypto: DEK wrap/unwrap', () => {
  it('wraps with a passphrase KEK and unwraps to the same DEK', async () => {
    const dek = await generateDek();
    const salt = generateSyncSalt();
    const kek = await deriveKey('correct horse', salt);

    const wrapped = await wrapDek(kek, dek, 'slot1');
    const unwrapped = await unwrapDek(kek, wrapped, 'slot1');

    expect(await exportDekRaw(unwrapped)).toBe(await exportDekRaw(dek));
  });

  it('fails to unwrap with the wrong passphrase', async () => {
    const dek = await generateDek();
    const salt = generateSyncSalt();
    const wrapped = await wrapDek(await deriveKey('right', salt), dek, 'slot1');

    const wrongKek = await deriveKey('wrong', salt);
    await expect(unwrapDek(wrongKek, wrapped, 'slot1')).rejects.toBeTruthy();
  });

  it('lets two different KEKs both unwrap the SAME DEK', async () => {
    const dek = await generateDek();
    const rawDek = await exportDekRaw(dek);

    const passKek = await deriveKey('passphrase', generateSyncSalt());
    const prfKek = await importKekFromBytes(crypto.getRandomValues(new Uint8Array(32)));

    const wrappedByPass = await wrapDek(passKek, dek, 'slot1');
    const wrappedByPrf = await wrapDek(prfKek, dek, 'prf:a');

    expect(await exportDekRaw(await unwrapDek(passKek, wrappedByPass, 'slot1'))).toBe(rawDek);
    expect(await exportDekRaw(await unwrapDek(prfKek, wrappedByPrf, 'prf:a'))).toBe(rawDek);
  });

  it('verifier round-trips with the DEK and rejects a different key', async () => {
    const dek = await generateDek();
    const other = await generateDek();
    const verifier = await createVerifier(dek);

    expect(await checkVerifier(dek, verifier)).toBe(true);
    expect(await checkVerifier(other, verifier)).toBe(false);
  });
});

describe('vault-crypto: slot-bound wraps', () => {
  it('opens only from the slot it was written for', async () => {
    const dek = await generateDek();
    const kek = await deriveKey('passphrase', generateSyncSalt());
    const wrapped = await wrapDek(kek, dek, 'slot1');

    expect(await exportDekRaw(await unwrapDek(kek, wrapped, 'slot1'))).toBe(await exportDekRaw(dek));
    await expect(unwrapDek(kek, wrapped, 'slot2')).rejects.toBeTruthy();
    await expect(unwrapDek(kek, wrapped, 'ruk')).rejects.toBeTruthy();
    expect(isLegacyWrap(wrapped)).toBe(false);
  });

  it('still opens a wrap written before binding, from any slot', async () => {
    const dek = await generateDek();
    const kek = await deriveKey('passphrase', generateSyncSalt());
    const legacy = await wrapDekUnbound(kek, dek);

    expect(isLegacyWrap(legacy)).toBe(true);
    expect(await exportDekRaw(await unwrapDek(kek, legacy, 'slot1'))).toBe(await exportDekRaw(dek));
    expect(await exportDekRaw(await unwrapDek(kek, legacy, 'slot2'))).toBe(await exportDekRaw(dek));
  });

  it('a garbage slot is shaped like a real bound wrap and opens with nothing', async () => {
    const dek = await generateDek();
    // A vault KEK as this build derives it (Argon2id: not a legacy-writing key).
    const kek = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const real = await wrapDek(kek, dek, 'slot2');
    const garbage = await generateGarbageSlot();

    expect(garbage.length).toBe(real.length);
    expect(isLegacyWrap(garbage)).toBe(false);
    await expect(unwrapDek(kek, garbage, 'slot2')).rejects.toBeTruthy();
  });
});
