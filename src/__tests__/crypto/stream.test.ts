import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { cobblestoneEncrypt, cobblestoneDecrypt } from '../../crypto/stream';

// C2SP chunked encryption (Cobblestone), checked against every Project
// Wycheproof vector for both instantiations (fixtures/wycheproof/README.md).

interface Vector { tcId: string; comment: string; key: string; ctx: string; ct: string; msgLength: string | null; msgSha512: string | null; result: 'valid' | 'invalid' }
interface VectorFile { testGroups: Array<{ tests: Vector[] }> }

const hex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));
const toHex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');

for (const size of [128, 256]) {
  const file = JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'wycheproof', `c2sp_chunked_encryption_aes_${size}_gcm_test.json`), 'utf8')) as VectorFile;
  const vectors = file.testGroups.flatMap((g) => g.tests);

  describe(`Cobblestone-${size} (Wycheproof)`, () => {
    it('has the vectors', () => expect(vectors.length).toBe(35));

    for (const v of vectors) {
      it(`#${v.tcId} ${v.result}: ${v.comment}`, async () => {
        const ct = new Uint8Array(inflateSync(hex(v.ct)));
        const run = cobblestoneDecrypt(hex(v.key), ct, hex(v.ctx));
        if (v.result === 'invalid') {
          await expect(run).rejects.toBeTruthy();
          return;
        }
        const pt = await run;
        expect(pt.length).toBe(Number(v.msgLength));
        expect(toHex(await crypto.subtle.digest('SHA-512', pt as BufferSource))).toBe(v.msgSha512);
      }, 60_000);
    }
  });
}

describe('Cobblestone round trips', () => {
  for (const len of [0, 1, 16383, 16384, 16385, 3 * 16384, 100_000]) {
    it(`${len} bytes, both key sizes, bound to its context`, async () => {
      const pt = crypto.getRandomValues(new Uint8Array(Math.min(len, 65536)));
      const msg = new Uint8Array(len);
      for (let i = 0; i < len; i += pt.length) msg.set(pt.subarray(0, Math.min(pt.length, len - i)), i);
      for (const k of [16, 32]) {
        const key = crypto.getRandomValues(new Uint8Array(k));
        const ctxA = new TextEncoder().encode('gtd25|shared-blob|a');
        const ct = await cobblestoneEncrypt(key, msg, ctxA);
        expect(ct.length).toBe(56 + len + 16 * (Math.floor(len / 16384) + 1));
        expect(await cobblestoneDecrypt(key, ct, ctxA)).toEqual(msg);
        await expect(cobblestoneDecrypt(key, ct, new TextEncoder().encode('gtd25|shared-blob|b'))).rejects.toBeTruthy();
      }
    });
  }
});
