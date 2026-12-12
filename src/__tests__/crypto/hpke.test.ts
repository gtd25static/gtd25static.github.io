import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hpkeSeal, hpkeOpen, serializePublicJwk, __hpkeSealSeqForTests, MODE_BASE, MODE_PSK, type HpkeOptions } from '../../crypto/hpke';

// RFC 9180 test vectors for DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, AES-128-GCM,
// modes base and psk (fixtures/rfc9180-p256-sha256-aes128gcm.json: the cfrg
// test-vectors.json entries for this suite, first four encryptions each).

interface Vector {
  mode: number; info: string; psk?: string; psk_id?: string;
  skRm: string; pkRm: string; skEm: string; pkEm: string; enc: string;
  encryptions: Array<{ aad: string; ct: string; nonce: string; pt: string }>;
}
const vectors = JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'rfc9180-p256-sha256-aes128gcm.json'), 'utf8')) as Vector[];

const hex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function importPrivate(sk: string, pk: string): Promise<CryptoKey> {
  const point = hex(pk);
  const jwk: JsonWebKey = { kty: 'EC', crv: 'P-256', d: b64url(hex(sk)), x: b64url(point.slice(1, 33)), y: b64url(point.slice(33)), ext: true };
  return crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
}

function options(v: Vector, aad: string): HpkeOptions {
  return {
    mode: v.mode === 1 ? MODE_PSK : MODE_BASE,
    info: hex(v.info),
    aad: hex(aad),
    ...(v.mode === 1 ? { psk: hex(v.psk!), pskId: hex(v.psk_id!) } : {}),
  };
}

describe('HPKE (RFC 9180 vectors)', () => {
  it('has a base and a psk vector', () => {
    expect(vectors.map((v) => v.mode).sort()).toEqual([0, 1]);
  });

  for (const v of vectors) {
    it(`mode ${v.mode}: seals exactly the vector's ciphertexts and opens them`, async () => {
      const skR = await importPrivate(v.skRm, v.pkRm);
      const ephemeral = { privateKey: await importPrivate(v.skEm, v.pkEm), publicBytes: hex(v.pkEm) };
      const first = await hpkeSeal(hex(v.pkRm), hex(v.encryptions[0].pt), options(v, v.encryptions[0].aad), ephemeral);
      expect(toHex(first.enc)).toBe(v.enc);
      expect(toHex(first.ct)).toBe(v.encryptions[0].ct);
      for (const [seq, e] of v.encryptions.entries()) {
        expect(toHex(await __hpkeSealSeqForTests(hex(v.pkRm), hex(e.pt), options(v, e.aad), ephemeral, seq))).toBe(e.ct);
        expect(toHex(await hpkeOpen(skR, hex(v.pkRm), hex(v.enc), hex(e.ct), options(v, e.aad), seq))).toBe(e.pt);
      }
    });
  }
});

describe('HPKE round trips', () => {
  it('psk mode: opens only with the same psk, info and aad', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
    const pub = serializePublicJwk(await crypto.subtle.exportKey('jwk', pair.publicKey));
    const psk = crypto.getRandomValues(new Uint8Array(32));
    const opts: HpkeOptions = { mode: MODE_PSK, info: new TextEncoder().encode('info'), aad: new TextEncoder().encode('aad'), psk, pskId: new TextEncoder().encode('id') };
    const { enc, ct } = await hpkeSeal(pub, new TextEncoder().encode('secret'), opts);
    expect(new TextDecoder().decode(await hpkeOpen(pair.privateKey, pub, enc, ct, opts))).toBe('secret');
    await expect(hpkeOpen(pair.privateKey, pub, enc, ct, { ...opts, psk: crypto.getRandomValues(new Uint8Array(32)) })).rejects.toBeTruthy();
    await expect(hpkeOpen(pair.privateKey, pub, enc, ct, { ...opts, info: new TextEncoder().encode('other') })).rejects.toBeTruthy();
    await expect(hpkeOpen(pair.privateKey, pub, enc, ct, { ...opts, aad: new TextEncoder().encode('other') })).rejects.toBeTruthy();
    await expect(hpkeOpen(pair.privateKey, pub, enc, ct, { ...opts, mode: MODE_BASE, psk: undefined, pskId: undefined })).rejects.toBeTruthy();
  });

  it('refuses inconsistent or short PSK inputs', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
    const pub = serializePublicJwk(await crypto.subtle.exportKey('jwk', pair.publicKey));
    const base: HpkeOptions = { mode: MODE_PSK, info: new Uint8Array(0), aad: new Uint8Array(0) };
    await expect(hpkeSeal(pub, new Uint8Array(1), base)).rejects.toThrow(/missing required PSK/);
    await expect(hpkeSeal(pub, new Uint8Array(1), { ...base, psk: new Uint8Array(16), pskId: new Uint8Array(1) })).rejects.toThrow(/32 bytes/);
    await expect(hpkeSeal(pub, new Uint8Array(1), { ...base, mode: MODE_BASE, psk: new Uint8Array(32), pskId: new Uint8Array(1) })).rejects.toThrow(/not needed/);
  });
});
