import { describe, it, expect, vi } from 'vitest';
import { argon2id } from 'hash-wasm';
import {
  generateKeyringSalt, parseSalt, isKeyringSalt, deriveSyncKeyring, keyringOf, keyringBits, forgetKeyrings,
  SYNC_ARGON2, HPKE_PSK_LABEL,
} from '../../crypto/keys';
import { argon2idBytes } from '../../crypto/argon2';
import { deriveKey, generateSalt, generateSyncSalt, writesLegacy } from '../../sync/crypto';
import { deriveRegistryMacKey, deriveRegistrySealKey } from '../../sync/remote-unlock-crypto';

// Argon2id at 64 MiB, a few times per test.
vi.setConfig({ testTimeout: 60_000 });

describe('sync salts', () => {
  it('a v2 salt names Argon2id and its cost; a bare one is legacy PBKDF2', () => {
    const salt = generateKeyringSalt();
    expect(salt).toMatch(/^\$g2a\$m=65536,t=3,p=1\$[A-Za-z0-9+/]{22}==$/);
    expect(isKeyringSalt(salt)).toBe(true);
    const parsed = parseSalt(salt);
    expect(parsed.kind).toBe('argon2id');
    if (parsed.kind === 'argon2id') {
      expect(parsed.cost).toEqual(SYNC_ARGON2);
      expect(parsed.salt.length).toBe(16);
    }
    const legacy = generateSalt();
    expect(isKeyringSalt(legacy)).toBe(false);
    expect(parseSalt(legacy).kind).toBe('legacy-pbkdf2');
  });

  it('refuses parameters below the floor or above the ceiling (a repository writer chooses them)', () => {
    const b64 = 'AAAAAAAAAAAAAAAAAAAAAA==';
    expect(() => parseSalt(`$g2a$m=1024,t=3,p=1$${b64}`)).toThrow(/weaker/);
    expect(() => parseSalt(`$g2a$m=65536,t=1,p=1$${b64}`)).toThrow(/weaker/);
    expect(() => parseSalt(`$g2a$m=4194304,t=3,p=1$${b64}`)).toThrow(/heavier/);
    expect(() => parseSalt(`$g2a$m=65536,t=99,p=1$${b64}`)).toThrow(/heavier/);
    expect(() => parseSalt(`$g2a$m=65536,t=3,p=1$short`)).toThrow(/Unrecognised/);
    expect(() => parseSalt(`$zzz$m=65536,t=3,p=1$${b64}`)).toThrow(/Unrecognised/);
    expect(parseSalt(`$g2a$m=65536,t=2,p=1$${b64}`).kind).toBe('argon2id');
  });

  it('this build still mints legacy sync salts (readers first)', () => {
    expect(isKeyringSalt(generateSyncSalt())).toBe(false);
  });
});

describe('Argon2id', () => {
  it('gives exactly what hash-wasm computes directly', async () => {
    // Our runner and hash-wasm agree byte for byte (the worker calls the same function).
    const p = { password: 'password', salt: new TextEncoder().encode('somesalt'), memKiB: 1024, iterations: 2, parallelism: 1, hashLength: 32 };
    const ours = await argon2idBytes(p);
    const ref = await argon2id({ password: p.password, salt: p.salt, memorySize: 1024, iterations: 2, parallelism: 1, hashLength: 32, outputType: 'hex' });
    expect(Array.from(ours, (b) => b.toString(16).padStart(2, '0')).join('')).toBe(ref);
  });
});

describe('sync keyring', () => {
  it('derives once per password and salt; content and registry keys are siblings', async () => {
    forgetKeyrings();
    const salt = generateKeyringSalt();
    const ring = await deriveSyncKeyring('correct horse battery staple', salt);
    expect(await deriveSyncKeyring('correct horse battery staple', salt)).toBe(ring); // memoised
    expect(await deriveKey('correct horse battery staple', salt)).toBe(ring.content);
    expect(await deriveRegistryMacKey('correct horse battery staple', salt)).toBe(ring.registryMac);
    expect(await deriveRegistrySealKey(ring.registryMac)).toBe(ring.registrySeal);
    expect(keyringOf(ring.content)).toBe(ring);
    // A keyring key writes envelopes (once this build writes them at all).
    expect(writesLegacy(ring.content)).toBe(true); // WRITE_V2 is off in this build
    expect(ring.content.extractable).toBe(false);
    expect(ring.registryMac.algorithm.name).toBe('HMAC');
  });

  it('the same password and salt give the same keys after the cache is dropped', async () => {
    const salt = generateKeyringSalt();
    const a = await deriveSyncKeyring('pw one two three four', salt);
    const iv = new Uint8Array(12);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, a.content, new TextEncoder().encode('x'));
    forgetKeyrings();
    const b = await deriveSyncKeyring('pw one two three four', salt);
    expect(b).not.toBe(a);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, b.content, ct);
    expect(new TextDecoder().decode(pt)).toBe('x');
    expect(await keyringBits(a, HPKE_PSK_LABEL)).toEqual(await keyringBits(b, HPKE_PSK_LABEL));
  });

  it('different labels give independent keys', async () => {
    const ring = await deriveSyncKeyring('another password here', generateKeyringSalt());
    const iv = new Uint8Array(12);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, ring.content, new TextEncoder().encode('x'));
    await expect(crypto.subtle.decrypt({ name: 'AES-GCM', iv }, ring.registrySeal, ct)).rejects.toBeTruthy();
    expect(await keyringBits(ring, 'a')).not.toEqual(await keyringBits(ring, 'b'));
  });

  it('a different password gives a different key', async () => {
    const salt = generateKeyringSalt();
    const a = await deriveSyncKeyring('first password here', salt);
    const b = await deriveSyncKeyring('second password here', salt);
    const iv = new Uint8Array(12);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, a.content, new TextEncoder().encode('x'));
    await expect(crypto.subtle.decrypt({ name: 'AES-GCM', iv }, b.content, ct)).rejects.toBeTruthy();
  });

  it('a legacy salt still derives the PBKDF2 key, which writes the legacy format', async () => {
    const key = await deriveKey('pw', generateSalt());
    expect(writesLegacy(key)).toBe(true);
    expect(keyringOf(key)).toBeUndefined();
  });
});
