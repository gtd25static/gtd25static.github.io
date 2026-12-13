import { vi } from 'vitest';
vi.setConfig({ testTimeout: 20_000 });
import { db } from '../../db';
import { resetDb } from '../helpers/db-helpers';
import { deriveVaultKek, type KdfParams } from '../../db/vault-kdf';
import { wrapDek, unwrapDek, generateDek } from '../../db/vault-crypto';
import { generateSalt } from '../../sync/crypto';
import { enableParanoid, __resetVaultStateForTests } from '../../db/vault';

/** The DEK's raw bytes, base64 — to compare two keys. */
const exportDekRaw = async (k: CryptoKey) => btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('raw', k))));

const ARGON: { algo: 'argon2id'; memKiB: number; iterations: number; parallelism: number } =
  { algo: 'argon2id', memKiB: 1024, iterations: 1, parallelism: 1 };
const PASS = 'a genuinely complex passphrase 9!x';

beforeEach(async () => {
  await resetDb();
  __resetVaultStateForTests();
  localStorage.removeItem('gtd25-paranoid');
});
afterEach(() => {
  __resetVaultStateForTests();
  localStorage.removeItem('gtd25-paranoid');
});

describe('vault KDF (Argon2id)', () => {
  it('Argon2id-derived KEK wraps and unwraps the DEK; wrong passphrase fails', async () => {
    const dek = await generateDek();
    const salt = generateSalt();
    const kek = await deriveVaultKek(PASS, salt, ARGON);
    const wrapped = await wrapDek(kek, dek, 'slot1');
    expect(await exportDekRaw(await unwrapDek(kek, wrapped, 'slot1'))).toBe(await exportDekRaw(dek));

    const wrongKek = await deriveVaultKek('not it', salt, ARGON);
    await expect(unwrapDek(wrongKek, wrapped, 'slot1')).rejects.toBeTruthy();
  });

  it('the same passphrase+salt is deterministic', async () => {
    const salt = generateSalt();
    const a1 = await deriveVaultKek(PASS, salt, ARGON);
    const a2 = await deriveVaultKek(PASS, salt, ARGON);
    const dek = await generateDek();
    // Both KEKs unwrap a DEK wrapped by the other -> identical key material.
    const w = await wrapDek(a1, dek, 'slot1');
    expect(await exportDekRaw(await unwrapDek(a2, w, 'slot1'))).toBe(await exportDekRaw(dek));
  });

  it('a vault with no recorded KDF, or another one (PBKDF2, from before Argon2id), is refused', async () => {
    await expect(deriveVaultKek(PASS, generateSalt(), undefined)).rejects.toThrow(/no longer supports/);
    await expect(deriveVaultKek(PASS, generateSalt(), { algo: 'pbkdf2' } as unknown as KdfParams)).rejects.toThrow(/no longer supports/);
  });

  it('new vaults are stored with Argon2id', async () => {
    await enableParanoid(PASS);
    const vault = await db.vault.get('vault');
    expect(vault?.kdf?.algo).toBe('argon2id');
  });

});
