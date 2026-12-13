import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../db';
import { resetDb } from '../helpers/db-helpers';
import { auditDevice } from '../../crypto/audit';

// Without Paranoid Mode the shared-file cache holds plaintext: nothing there is
// ciphertext, in any format (it used to be counted as "older").

beforeEach(async () => {
  await resetDb();
});

describe('auditDevice', () => {
  it('does not count a plaintext file cache (no vault) as ciphertext', async () => {
    await db.sharedBlobs.put({ id: 'b1', data: new TextEncoder().encode('plain bytes'), cachedAt: 1 } as never);
    const report = await auditDevice();
    expect(report.lines.find((l) => l.what === 'shared file cache')).toBeUndefined();
    expect(report.legacy).toBe(0);
  });
});
