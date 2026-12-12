import { describe, it, expect, beforeAll } from 'vitest';
import {
  ctx, sealBytes, openBytes, sealText, openText, isEnvelopeBytes, isEnvelopeText,
  envelopeSuite, textToEnvelopeBytes, envelopeBytesToText,
} from '../../crypto/envelope';
import { SUITE_AES256GCM } from '../../crypto/suites';

// The v2 envelope: suite byte, mandatory purpose + binding, no unbound variant.

let key: CryptoKey;
let other: CryptoKey;
const te = new TextEncoder();

beforeAll(async () => {
  key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  other = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
});

describe('envelope', () => {
  it('round-trips bytes and text, and names its suite', async () => {
    const env = await sealBytes(key, te.encode('hello'), ctx('entity', 'task:t1'));
    expect(isEnvelopeBytes(env)).toBe(true);
    expect(envelopeSuite(env)).toBe(SUITE_AES256GCM);
    expect(env.length).toBe(4 + 12 + 5 + 16);
    expect(new TextDecoder().decode(await openBytes(key, env, ctx('entity', 'task:t1')))).toBe('hello');

    const text = await sealText(key, 'héllo ✓', ctx('vault-secrets'));
    expect(isEnvelopeText(text)).toBe(true);
    expect(text.startsWith('g.')).toBe(true);
    expect(await openText(key, text, ctx('vault-secrets'))).toBe('héllo ✓');
  });

  it('opens only for its own purpose and binding', async () => {
    const env = await sealBytes(key, te.encode('x'), ctx('wrap', 'slot1'));
    await expect(openBytes(key, env, ctx('wrap', 'slot2'))).rejects.toBeTruthy();
    await expect(openBytes(key, env, ctx('verifier', 'slot1'))).rejects.toBeTruthy();
    await expect(openBytes(key, env, ctx('wrap'))).rejects.toBeTruthy();
    await expect(openBytes(other, env, ctx('wrap', 'slot1'))).rejects.toBeTruthy();
  });

  it('does not confuse purpose and binding boundaries', async () => {
    // "entity" + "" must not authenticate as "entit" + "y"-style splits: the NUL separator.
    const env = await sealBytes(key, te.encode('x'), ctx('entity', 'a\u0000b'));
    await expect(openBytes(key, env, ctx('entity', 'a'))).rejects.toBeTruthy();
  });

  it('rejects a tampered header, suite, nonce, body or tag', async () => {
    const env = await sealBytes(key, te.encode('payload'), ctx('export'));
    for (const at of [0, 3, 4, 16, env.length - 1]) {
      const bad = env.slice();
      bad[at] ^= 0x01;
      await expect(openBytes(key, bad, ctx('export'))).rejects.toBeTruthy();
    }
  });

  it('rejects an unknown suite and a truncated envelope', async () => {
    const env = await sealBytes(key, te.encode('payload'), ctx('export'));
    const unknown = env.slice();
    unknown[3] = 0x7f;
    await expect(openBytes(key, unknown, ctx('export'))).rejects.toThrow(/Unknown cipher suite/);
    await expect(openBytes(key, env.slice(0, 20), ctx('export'))).rejects.toThrow(/too short/);
  });

  it('never mistakes legacy base64 text for an envelope', () => {
    // base64 has no '.', so no legacy blob can start with "g.".
    const legacy = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(40))));
    expect(isEnvelopeText(legacy)).toBe(false);
    expect(() => textToEnvelopeBytes(legacy)).toThrow();
  });

  it('text and bytes forms convert both ways', async () => {
    const env = await sealBytes(key, te.encode('x'), ctx('approvers'));
    expect(textToEnvelopeBytes(envelopeBytesToText(env))).toEqual(env);
  });
});
