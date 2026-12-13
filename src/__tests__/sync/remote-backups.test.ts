import { vi, type Mock } from 'vitest';
import { makeSyncData, resetSyncState, setupSyncCredentials } from '../helpers/sync-helpers';
import {
  maybeCreateBackups,
  listRemoteBackups,
  BACKUP_FILES,
  __resetForTesting,
} from '../../sync/remote-backups';

// Mock github-api
vi.mock('../../sync/github-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../sync/github-api')>();
  return {
    ...actual,
    getFile: vi.fn(),
    putFile: vi.fn(),
    deleteFile: vi.fn(),
    testConnection: vi.fn(),
    // The key check before writing (remoteKeyIsCurrent): the snapshot unchanged.
    getFileConditional: vi.fn(async () => ({ status: 'unchanged', etag: 'e' })),
  };
});

// The key in use, and the one each backup is handed (the same, unless a test says otherwise).
const keys = vi.hoisted(() => ({ cached: {} as CryptoKey }));

// Mock crypto (partial)
vi.mock('../../sync/crypto', () => ({
  getCachedSalt: vi.fn(() => 'test-salt'),
  encryptSyncData: vi.fn((_, data) => Promise.resolve(data)),
  createVerifier: vi.fn(() => Promise.resolve('test-verifier')),
  deriveKey: vi.fn(),
  generateSalt: vi.fn(() => 'generated-salt'),
  decryptSyncData: vi.fn((_, data) => Promise.resolve(data)),
  encryptBlob: vi.fn(),
  decryptBlob: vi.fn(),
  encryptEntity: vi.fn(),
  decryptEntity: vi.fn(),
  encryptChangeEntries: vi.fn((_, entries) => Promise.resolve(entries)),
  decryptChangeEntries: vi.fn((_, entries) => Promise.resolve(entries)),
  hasEncryptionKey: vi.fn(() => true),
  getCachedEncryptionKey: vi.fn(() => keys.cached),
  cacheEncryptionKey: vi.fn(),
  clearEncryptionKey: vi.fn(),
  checkVerifier: vi.fn(() => Promise.resolve(true)),
}));

// Mock sync-engine (partial — just getLocalSnapshot)
vi.mock('../../sync/sync-engine', async () => {
  const actual = await vi.importActual('../../sync/sync-engine');
  return {
    ...actual,
    getLocalSnapshot: vi.fn(() => Promise.resolve(makeSyncData())),
  };
});

import { getFile, putFile } from '../../sync/github-api';

const mockGetFile = getFile as Mock;
const mockPutFile = putFile as Mock;

beforeEach(async () => {
  vi.clearAllMocks();
  // Sync set up, so the key check before writing a tier can pass.
  await resetSyncState();
  await setupSyncCredentials();
  __resetForTesting();
  localStorage.removeItem('gtd25-backup-hourly-at');
  localStorage.removeItem('gtd25-backup-daily-at');
  localStorage.removeItem('gtd25-backup-weekly-at');
  // Eliminate random jitter delay: Math.random() * 30_000 → 0ms
  vi.spyOn(Math, 'random').mockReturnValue(0);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function mockEncKey(): CryptoKey {
  return keys.cached;
}

describe('maybeCreateBackups — never under a key no longer in use', () => {
  it('writes nothing when the key it was handed is not the one in use any more (a key change started after the sync)', async () => {
    mockGetFile.mockResolvedValue(null);
    await maybeCreateBackups('pat', 'repo', {} as CryptoKey); // the old key, captured by the sync
    expect(mockPutFile).not.toHaveBeenCalled();
  });

  it('writes nothing while a key change runs in this tab', async () => {
    mockGetFile.mockResolvedValue(null);
    const { rotationStarted, rotationEnded } = await import('../../sync/rotation-state');
    rotationStarted();
    try {
      await maybeCreateBackups('pat', 'repo', mockEncKey());
    } finally {
      rotationEnded();
    }
    expect(mockPutFile).not.toHaveBeenCalled();
  });

  it('control: writes with the key in use', async () => {
    mockGetFile.mockResolvedValue(null);
    await maybeCreateBackups('pat', 'repo', mockEncKey());
    expect(mockPutFile).toHaveBeenCalled();
  });
});

describe('maybeCreateBackups — gate', () => {
  it('skips when checked < 15 min ago', async () => {
    const now = Date.now();
    localStorage.setItem('gtd25-backup-hourly-at', String(now));
    localStorage.setItem('gtd25-backup-daily-at', String(now));
    localStorage.setItem('gtd25-backup-weekly-at', String(now));

    // First call passes gate, all tiers fresh → returns quickly
    await maybeCreateBackups('pat', 'repo', mockEncKey());

    // Second call within 15 min should skip at the gate
    mockGetFile.mockClear();
    await maybeCreateBackups('pat', 'repo', mockEncKey());
    expect(mockGetFile).not.toHaveBeenCalled();
  });

  it('proceeds on first call', async () => {
    mockGetFile.mockResolvedValue(null);
    mockPutFile.mockResolvedValue('new-sha');

    await maybeCreateBackups('pat', 'repo', mockEncKey());
    expect(mockGetFile).toHaveBeenCalled();
  });

  it('proceeds after 15 min', async () => {
    // Control Date.now to simulate time passage
    const baseTime = Date.now();
    const dateNowSpy = vi.spyOn(Date, 'now');
    dateNowSpy.mockReturnValue(baseTime);

    localStorage.setItem('gtd25-backup-hourly-at', String(baseTime));
    localStorage.setItem('gtd25-backup-daily-at', String(baseTime));
    localStorage.setItem('gtd25-backup-weekly-at', String(baseTime));

    // First call — all tiers fresh
    await maybeCreateBackups('pat', 'repo', mockEncKey());

    // Advance time by 16 minutes
    dateNowSpy.mockReturnValue(baseTime + 16 * 60 * 1000);
    mockGetFile.mockClear();
    // Make hourly stale
    localStorage.setItem('gtd25-backup-hourly-at', String(baseTime - 2 * 3600_000));
    mockGetFile.mockResolvedValue(null);
    mockPutFile.mockResolvedValue('sha');

    await maybeCreateBackups('pat', 'repo', mockEncKey());
    expect(mockGetFile).toHaveBeenCalled();

    dateNowSpy.mockRestore();
  });
});

describe('maybeCreateBackups — localStorage staleness', () => {
  it('skips fresh tiers', async () => {
    const now = Date.now();
    localStorage.setItem('gtd25-backup-hourly-at', String(now));
    localStorage.setItem('gtd25-backup-daily-at', String(now));
    localStorage.setItem('gtd25-backup-weekly-at', String(now));

    await maybeCreateBackups('pat', 'repo', mockEncKey());
    expect(mockGetFile).not.toHaveBeenCalled();
    expect(mockPutFile).not.toHaveBeenCalled();
  });

  it('includes stale tiers', async () => {
    const now = Date.now();
    localStorage.setItem('gtd25-backup-hourly-at', String(now - 2 * 3600_000));
    localStorage.setItem('gtd25-backup-daily-at', String(now));
    localStorage.setItem('gtd25-backup-weekly-at', String(now));

    mockGetFile.mockResolvedValue(null);
    mockPutFile.mockResolvedValue('sha');

    await maybeCreateBackups('pat', 'repo', mockEncKey());
    expect(mockGetFile).toHaveBeenCalledWith('pat', 'repo', BACKUP_FILES.hourly);
  });

  it('for a week after a reset only the hourly tier follows: daily and weekly keep the state before it', async () => {
    const { db } = await import('../../db');
    await db.syncMeta.update('sync-meta', { lastWipeSeenAt: Date.now() - 2 * 24 * 3600_000 });
    mockGetFile.mockResolvedValue(null);
    mockPutFile.mockResolvedValue('sha');

    await maybeCreateBackups('pat', 'repo', mockEncKey());

    const written = mockPutFile.mock.calls.map((c) => c[2]);
    expect(written).toEqual([BACKUP_FILES.hourly]);
  });

  it('a reset over a week old holds nothing back', async () => {
    const { db } = await import('../../db');
    await db.syncMeta.update('sync-meta', { lastWipeSeenAt: Date.now() - 8 * 24 * 3600_000 });
    mockGetFile.mockResolvedValue(null);
    mockPutFile.mockResolvedValue('sha');

    await maybeCreateBackups('pat', 'repo', mockEncKey());

    expect(mockPutFile.mock.calls.map((c) => c[2]).sort()).toEqual(Object.values(BACKUP_FILES).sort());
  });

  it('includes missing-timestamp tiers', async () => {
    mockGetFile.mockResolvedValue(null);
    mockPutFile.mockResolvedValue('sha');

    await maybeCreateBackups('pat', 'repo', mockEncKey());
    const tierReads = mockGetFile.mock.calls.filter((c) => Object.values(BACKUP_FILES).includes(c[2]));
    expect(tierReads).toHaveLength(3); // (plus the key check's read of the rotation mark)
  });
});

describe('maybeCreateBackups — remote freshness', () => {
  it('skips when remote backedUpAt is fresh', async () => {
    const now = Date.now();
    localStorage.setItem('gtd25-backup-hourly-at', String(now - 2 * 3600_000));
    localStorage.setItem('gtd25-backup-daily-at', String(now));
    localStorage.setItem('gtd25-backup-weekly-at', String(now));

    mockGetFile.mockResolvedValue({
      data: JSON.stringify({ backedUpAt: now - 30 * 60_000 }),
      sha: 'remote-sha',
    });

    await maybeCreateBackups('pat', 'repo', mockEncKey());
    expect(mockPutFile).not.toHaveBeenCalled();
  });

  it('updates local timestamp when skipping due to remote freshness', async () => {
    const now = Date.now();
    const remoteBackedUpAt = now - 30 * 60_000;
    localStorage.setItem('gtd25-backup-hourly-at', String(now - 2 * 3600_000));
    localStorage.setItem('gtd25-backup-daily-at', String(now));
    localStorage.setItem('gtd25-backup-weekly-at', String(now));

    mockGetFile.mockResolvedValue({
      data: JSON.stringify({ backedUpAt: remoteBackedUpAt }),
      sha: 'remote-sha',
    });

    await maybeCreateBackups('pat', 'repo', mockEncKey());
    expect(localStorage.getItem('gtd25-backup-hourly-at')).toBe(String(remoteBackedUpAt));
  });

  it('creates when remote is 404', async () => {
    const now = Date.now();
    localStorage.setItem('gtd25-backup-hourly-at', String(now - 2 * 3600_000));
    localStorage.setItem('gtd25-backup-daily-at', String(now));
    localStorage.setItem('gtd25-backup-weekly-at', String(now));

    mockGetFile.mockResolvedValue(null);
    mockPutFile.mockResolvedValue('new-sha');

    await maybeCreateBackups('pat', 'repo', mockEncKey());
    expect(mockPutFile).toHaveBeenCalledTimes(1);
    expect(mockPutFile).toHaveBeenCalledWith(
      'pat', 'repo', BACKUP_FILES.hourly,
      expect.any(String),
      undefined,
    );
  });
});

describe('maybeCreateBackups — write', () => {
  it('calls putFile with encrypted data', async () => {
    mockGetFile.mockResolvedValue(null);
    mockPutFile.mockResolvedValue('sha');

    await maybeCreateBackups('pat', 'repo', mockEncKey());
    expect(mockPutFile).toHaveBeenCalled();
    const putCall = mockPutFile.mock.calls[0];
    const content = JSON.parse(putCall[3]);
    expect(content.backedUpAt).toBeGreaterThan(0);
  });

  it('updates localStorage on success', async () => {
    mockGetFile.mockResolvedValue(null);
    mockPutFile.mockResolvedValue('sha');

    await maybeCreateBackups('pat', 'repo', mockEncKey());
    const hourlyAt = localStorage.getItem('gtd25-backup-hourly-at');
    expect(hourlyAt).toBeTruthy();
    expect(parseInt(hourlyAt!, 10)).toBeGreaterThan(0);
  });

  it('does NOT update localStorage on putFile failure', async () => {
    mockGetFile.mockResolvedValue(null);
    mockPutFile.mockRejectedValue(new Error('CONFLICT'));

    await maybeCreateBackups('pat', 'repo', mockEncKey());
    const hourlyAt = localStorage.getItem('gtd25-backup-hourly-at');
    expect(hourlyAt).toBeFalsy();
  });
});

describe('listRemoteBackups', () => {
  it('returns backedUpAt for existing tiers', async () => {
    const now = Date.now();
    mockGetFile.mockImplementation((_pat: string, _repo: string, path: string) => {
      if (path === BACKUP_FILES.hourly) {
        return Promise.resolve({ data: JSON.stringify({ backedUpAt: now - 1000 }), sha: 'sha1' });
      }
      if (path === BACKUP_FILES.daily) {
        return Promise.resolve({ data: JSON.stringify({ backedUpAt: now - 86400_000 }), sha: 'sha2' });
      }
      return Promise.resolve(null);
    });

    const backups = await listRemoteBackups('pat', 'repo');
    expect(backups).toHaveLength(2);
    expect(backups[0].tier).toBe('hourly');
    expect(backups[0].backedUpAt).toBe(now - 1000);
    expect(backups[1].tier).toBe('daily');
  });

  it('skips 404 tiers', async () => {
    mockGetFile.mockResolvedValue(null);
    const backups = await listRemoteBackups('pat', 'repo');
    expect(backups).toEqual([]);
  });

  it('skips corrupted JSON', async () => {
    mockGetFile.mockResolvedValue({ data: 'not json {{{', sha: 'sha' });
    const backups = await listRemoteBackups('pat', 'repo');
    expect(backups).toEqual([]);
  });

  it('returns empty when none exist', async () => {
    mockGetFile.mockResolvedValue(null);
    const backups = await listRemoteBackups('pat', 'repo');
    expect(backups).toEqual([]);
  });
});

describe('maybeCreateBackups — Paranoid Mode', () => {
  afterEach(() => {
    localStorage.removeItem('gtd25-paranoid');
  });

  it('a device that turns Paranoid during the jitter writes nothing', async () => {
    // The flag used to be checked only before the jitter, so a backup still waiting
    // when Paranoid Mode was enabled — or the vault locked, or was re-keyed by the
    // secondary passphrase — went on to read and push whatever the device held then.
    mockGetFile.mockResolvedValue(null);
    mockPutFile.mockResolvedValue('sha');

    const pending = maybeCreateBackups('pat', 'repo', mockEncKey());
    localStorage.setItem('gtd25-paranoid', '1'); // lands while the jitter timer is pending
    await pending;

    expect(mockGetFile).not.toHaveBeenCalled();
    expect(mockPutFile).not.toHaveBeenCalled();
  });
});

describe('a key the remote no longer uses (reliability review)', () => {
  it('writes no tier while a sync-password change is in progress or done elsewhere', async () => {
    vi.useFakeTimers();
    // A sync-password change in progress: its mark is on the remote.
    mockGetFile.mockImplementation(async (_p: string, _r: string, path: string) =>
      (path === 'gtd25-key-rotation.json' ? { data: '{}', sha: 'm' } : null));
    const run = maybeCreateBackups('pat', 'u/r', {} as CryptoKey);
    await vi.advanceTimersByTimeAsync(31_000);
    await run;
    vi.useRealTimers();
    expect(mockPutFile).not.toHaveBeenCalled();
  });
});

// Reliability review 2026-10-06 (M17): every stale tier was re-encrypted and
// uploaded even when nothing had changed — an hourly copy of the same data,
// each one a new snapshot-sized object in the repository's history.
describe('maybeCreateBackups — nothing changed since a tier was written', () => {
  const HOUR = 3_600_000;
  beforeEach(() => {
    for (const tier of ['hourly', 'daily', 'weekly']) localStorage.removeItem(`gtd25-backup-${tier}-fp`);
  });

  async function firstRunThenLater(changeData?: () => Promise<unknown>) {
    const start = Date.now();
    mockGetFile.mockResolvedValue(null);
    mockPutFile.mockResolvedValue('sha-1');
    await maybeCreateBackups('pat', 'owner/repo', mockEncKey());
    const written = mockPutFile.mock.calls.length;

    // Two hours on: the hourly tier is due; its file still holds what was written.
    vi.spyOn(Date, 'now').mockReturnValue(start + 2 * HOUR);
    __resetForTesting();
    const tierFiles = new Set<string>(Object.values(BACKUP_FILES));
    mockGetFile.mockImplementation(async (_p: string, _r: string, path: string) =>
      (tierFiles.has(path) ? { data: JSON.stringify({ backedUpAt: start }), sha: 'sha-1' } : null));
    // (A real change: the mock of getLocalSnapshot does not reach this module — an import cycle.)
    if (changeData) await changeData();
    await maybeCreateBackups('pat', 'owner/repo', mockEncKey());
    return { written, after: mockPutFile.mock.calls.length };
  }

  it('does not upload the same content again', async () => {
    const { written, after } = await firstRunThenLater();
    expect(written).toBe(3);
    expect(after).toBe(written);
  });

  it('uploads once the data changed', async () => {
    const { db } = await import('../../db');
    const { written, after } = await firstRunThenLater(() =>
      db.taskLists.add({ id: 'new', name: 'New', type: 'tasks', order: 9, createdAt: 1, updatedAt: 1 }));
    expect(after).toBeGreaterThan(written);
  });
});
