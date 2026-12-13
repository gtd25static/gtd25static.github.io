import {
  generateSyncSalt, deriveKey, encryptBlob, decryptBlob, encryptBytes, decryptBytes, encryptEntity, decryptEntity, encryptSyncData, decryptSyncData, encryptChangeEntries, decryptChangeEntries, createVerifier, checkVerifier,
} from '../../sync/crypto';
import { ctx } from '../../crypto/envelope';

const T = ctx('local-backup', 'test');
import type { SyncData, ChangeEntry } from '../../db/models';

// Use low iterations for fast tests
const TEST_PASSWORD = 'test-password-123';
let testKey: CryptoKey;
let testSalt: string;

beforeAll(async () => {
  testSalt = generateSyncSalt();
  testKey = await deriveKey(TEST_PASSWORD, testSalt);
});

describe('encryptBlob / decryptBlob', () => {
  it('roundtrips a string', async () => {
    const original = 'Hello, World!';
    const encrypted = await encryptBlob(testKey, original, T);
    const decrypted = await decryptBlob(testKey, encrypted, T);
    expect(decrypted).toBe(original);
  });

  it('roundtrips empty string', async () => {
    const encrypted = await encryptBlob(testKey, '', T);
    const decrypted = await decryptBlob(testKey, encrypted, T);
    expect(decrypted).toBe('');
  });

  it('roundtrips unicode', async () => {
    const original = 'Ångström — 日本語 — 🔒';
    const encrypted = await encryptBlob(testKey, original, T);
    const decrypted = await decryptBlob(testKey, encrypted, T);
    expect(decrypted).toBe(original);
  });

  it('produces different ciphertext each call (random IV)', async () => {
    const plaintext = 'same input';
    const a = await encryptBlob(testKey, plaintext, T);
    const b = await encryptBlob(testKey, plaintext, T);
    expect(a).not.toBe(b);
  });

  it('throws with wrong key', async () => {
    const wrongSalt = generateSyncSalt();
    const wrongKey = await deriveKey('wrong-password', wrongSalt);
    const encrypted = await encryptBlob(testKey, 'secret', T);
    await expect(decryptBlob(wrongKey, encrypted, T)).rejects.toThrow();
  });
});

describe('encryptEntity / decryptEntity', () => {
  it('strips sensitive fields and adds _enc for task', async () => {
    const task = {
      id: 'task1',
      listId: 'list1',
      title: 'My Task',
      description: 'Some desc',
      link: 'https://example.com',
      linkTitle: 'Example',
      status: 'todo',
      order: 0,
      createdAt: 1000,
      updatedAt: 1001,
    };

    const encrypted = await encryptEntity(testKey, task, 'task');

    // Should have _enc
    expect(encrypted._enc).toBeDefined();
    expect(typeof encrypted._enc).toBe('string');

    // Sensitive fields should be removed
    expect(encrypted.title).toBeUndefined();
    expect(encrypted.description).toBeUndefined();
    expect(encrypted.link).toBeUndefined();
    expect(encrypted.linkTitle).toBeUndefined();

    // Metadata should remain
    expect(encrypted.id).toBe('task1');
    expect(encrypted.listId).toBe('list1');
    expect(encrypted.status).toBe('todo');
    expect(encrypted.order).toBe(0);
    expect(encrypted.createdAt).toBe(1000);
    expect(encrypted.updatedAt).toBe(1001);
  });

  it('roundtrips a task with all fields', async () => {
    const task = {
      id: 'task1',
      listId: 'list1',
      title: 'My Task',
      description: 'Details here',
      link: 'https://example.com',
      linkTitle: 'Example',
      status: 'todo',
      order: 0,
      createdAt: 1000,
      updatedAt: 1001,
    };

    const encrypted = await encryptEntity(testKey, task, 'task');
    const decrypted = await decryptEntity(testKey, encrypted, 'task');
    expect(decrypted).toEqual(task);
  });

  it('encrypts the discussionLog (follow-up history) and round-trips it', async () => {
    const task = {
      id: 'task1',
      listId: 'list1',
      title: 'Topic',
      status: 'todo',
      order: 0,
      createdAt: 1000,
      updatedAt: 1001,
      discussionLog: [{ id: 'd1', at: 5, note: 'sensitive outcome' }],
    };

    const encrypted = await encryptEntity(testKey, task, 'task');
    // discussionLog must be moved into the encrypted blob, not left in plaintext.
    expect(encrypted.discussionLog).toBeUndefined();
    expect(encrypted._enc).toBeDefined();
    expect(JSON.stringify(encrypted)).not.toContain('sensitive outcome');

    const decrypted = await decryptEntity(testKey, encrypted, 'task');
    expect(decrypted).toEqual(task);
  });

  it('roundtrips a taskList', async () => {
    const list = {
      id: 'list1',
      name: 'My List',
      type: 'tasks',
      order: 0,
      createdAt: 1000,
      updatedAt: 1001,
    };

    const encrypted = await encryptEntity(testKey, list, 'taskList');
    expect(encrypted.name).toBeUndefined();
    expect(encrypted._enc).toBeDefined();

    const decrypted = await decryptEntity(testKey, encrypted, 'taskList');
    expect(decrypted).toEqual(list);
  });

  it('roundtrips a subtask', async () => {
    const subtask = {
      id: 'sub1',
      taskId: 'task1',
      title: 'Sub Item',
      link: 'https://link.com',
      linkTitle: 'Link',
      status: 'todo',
      order: 0,
      createdAt: 1000,
      updatedAt: 1001,
    };

    const encrypted = await encryptEntity(testKey, subtask, 'subtask');
    expect(encrypted.title).toBeUndefined();

    const decrypted = await decryptEntity(testKey, encrypted, 'subtask');
    expect(decrypted).toEqual(subtask);
  });

  it('handles entity with undefined optional sensitive fields', async () => {
    const task = {
      id: 'task1',
      listId: 'list1',
      title: 'Minimal Task',
      status: 'todo',
      order: 0,
      createdAt: 1000,
      updatedAt: 1001,
    };

    const encrypted = await encryptEntity(testKey, task, 'task');
    const decrypted = await decryptEntity(testKey, encrypted, 'task');
    expect(decrypted).toEqual(task);
  });

  it('passes through entity without _enc unchanged', async () => {
    const entity = { id: 'x', name: 'test' };
    const result = await decryptEntity(testKey, entity, 'taskList');
    expect(result).toEqual(entity);
  });

  it('encrypts the links array on tasks', async () => {
    const task = {
      id: 'task1',
      listId: 'list1',
      title: 'Task with links',
      links: [{ url: 'https://secret.com', title: 'Secret' }],
      status: 'todo',
      order: 0,
      createdAt: 1000,
      updatedAt: 1001,
    };

    const encrypted = await encryptEntity(testKey, task, 'task');
    expect(encrypted.links).toBeUndefined();
    expect(encrypted._enc).toBeDefined();

    const decrypted = await decryptEntity(testKey, encrypted, 'task');
    expect(decrypted.links).toEqual(task.links);
  });

  it('encrypts the links array on subtasks', async () => {
    const subtask = {
      id: 'sub1',
      taskId: 'task1',
      title: 'Sub with links',
      links: [{ url: 'https://private.com', title: 'Private' }],
      status: 'todo',
      order: 0,
      createdAt: 1000,
      updatedAt: 1001,
    };

    const encrypted = await encryptEntity(testKey, subtask, 'subtask');
    expect(encrypted.links).toBeUndefined();
    expect(encrypted._enc).toBeDefined();

    const decrypted = await decryptEntity(testKey, encrypted, 'subtask');
    expect(decrypted.links).toEqual(subtask.links);
  });
});

describe('encryptSyncData / decryptSyncData', () => {
  it('roundtrips mixed entity types', async () => {
    const data: SyncData = {
      syncVersion: 2,
      taskLists: [
        { id: 'l1', name: 'Work', type: 'tasks', order: 0, createdAt: 1000, updatedAt: 1001 },
      ],
      tasks: [
        { id: 't1', listId: 'l1', title: 'Do stuff', status: 'todo', order: 0, createdAt: 1000, updatedAt: 1001 },
        { id: 't2', listId: 'l1', title: 'Other', description: 'Details', link: 'https://x.com', linkTitle: 'X', status: 'done', order: 1, createdAt: 1000, updatedAt: 1001 },
      ],
      subtasks: [
        { id: 's1', taskId: 't1', title: 'Sub', status: 'todo', order: 0, createdAt: 1000, updatedAt: 1001 },
      ],
      settings: { theme: 'dark' },
    };

    const encrypted = await encryptSyncData(testKey, data);

    // Verify encryption happened
    const encTask = encrypted.tasks[0] as unknown as Record<string, unknown>;
    expect(encTask._enc).toBeDefined();
    expect(encTask.title).toBeUndefined();

    const decrypted = await decryptSyncData(testKey, encrypted);
    expect(decrypted.taskLists).toEqual(data.taskLists);
    expect(decrypted.tasks).toEqual(data.tasks);
    expect(decrypted.subtasks).toEqual(data.subtasks);
    expect(decrypted.settings).toEqual(data.settings);
    expect(decrypted.syncVersion).toBe(2);
  });
});

describe('encryptChangeEntries / decryptChangeEntries', () => {
  it('encrypts upsert entries and skips delete entries', async () => {
    const entries: ChangeEntry[] = [
      {
        id: 'e1',
        deviceId: 'd1',
        timestamp: 1000,
        entityType: 'task',
        entityId: 't1',
        operation: 'upsert',
        data: { id: 't1', listId: 'l1', title: 'Secret Task', status: 'todo', order: 0, createdAt: 1000, updatedAt: 1001 },
      },
      {
        id: 'e2',
        deviceId: 'd1',
        timestamp: 1001,
        entityType: 'task',
        entityId: 't2',
        operation: 'delete',
      },
    ];

    const encrypted = await encryptChangeEntries(testKey, entries);

    // Upsert entry should be encrypted
    expect(encrypted[0].data!._enc).toBeDefined();
    expect(encrypted[0].data!.title).toBeUndefined();
    expect(encrypted[0].data!.id).toBe('t1'); // metadata preserved

    // Delete entry should be unchanged
    expect(encrypted[1]).toEqual(entries[1]);

    // Roundtrip
    const decrypted = await decryptChangeEntries(testKey, encrypted);
    expect(decrypted[0].data).toEqual(entries[0].data);
    expect(decrypted[1]).toEqual(entries[1]);
  });

  it('skips entries with no data', async () => {
    const entries: ChangeEntry[] = [
      { id: 'e1', deviceId: 'd1', timestamp: 1000, entityType: 'task', entityId: 't1', operation: 'upsert' },
    ];
    const encrypted = await encryptChangeEntries(testKey, entries);
    expect(encrypted[0]).toEqual(entries[0]);
  });

  it('skips corrupted entries without throwing', async () => {
    const goodEntry: ChangeEntry = {
      id: 'e1', deviceId: 'd1', timestamp: 1000,
      entityType: 'task', entityId: 't1', operation: 'upsert',
      data: { id: 't1', listId: 'l1', title: 'Good', status: 'todo', order: 0, createdAt: 1000, updatedAt: 1000 },
    };
    const encrypted = await encryptChangeEntries(testKey, [goodEntry]);

    // Corrupt the _enc blob
    const corruptedEntry: ChangeEntry = {
      id: 'e2', deviceId: 'd1', timestamp: 1001,
      entityType: 'task', entityId: 't2', operation: 'upsert',
      data: { id: 't2', listId: 'l1', _enc: 'not-valid-base64-encrypted-data!!' },
    };

    const deleteEntry: ChangeEntry = {
      id: 'e3', deviceId: 'd1', timestamp: 1002,
      entityType: 'task', entityId: 't3', operation: 'delete',
    };

    // Should not throw — and the corrupted entry is dropped: passed on as-is it
    // could still be applied, or merged over the snapshot by compaction (forged-enc.test.ts).
    const result = await decryptChangeEntries(testKey, [encrypted[0], corruptedEntry, deleteEntry]);
    expect(result).toHaveLength(2);
    // Good entry decrypted successfully
    expect(result[0].data!.title).toBe('Good');
    // Delete entry unchanged
    expect(result[1]).toEqual(deleteEntry);
  });
});

describe('createVerifier / checkVerifier', () => {
  it('returns true with correct key', async () => {
    const verifier = await createVerifier(testKey);
    const ok = await checkVerifier(testKey, verifier);
    expect(ok).toBe(true);
  });

  it('returns false with wrong key', async () => {
    const verifier = await createVerifier(testKey);
    const wrongKey = await deriveKey('wrong', generateSyncSalt());
    const ok = await checkVerifier(wrongKey, verifier);
    expect(ok).toBe(false);
  });
});

describe('encryptBytes / decryptBytes (binary)', () => {
  it('roundtrips a small buffer', async () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 255]);
    const enc = await encryptBytes(testKey, bytes, T);
    const dec = await decryptBytes(testKey, enc, T);
    expect(Array.from(dec)).toEqual(Array.from(bytes));
  });

  it('prepends a 12-byte IV (ciphertext differs from plaintext)', async () => {
    const bytes = new Uint8Array(64).fill(7);
    const enc = await encryptBytes(testKey, bytes, T);
    // IV(12) + ciphertext(>= plaintext + 16 GCM tag)
    expect(enc.length).toBeGreaterThan(bytes.length + 12);
    expect(Array.from(enc.slice(12, 12 + bytes.length))).not.toEqual(Array.from(bytes));
  });

  it('roundtrips a multi-megabyte buffer', async () => {
    const bytes = new Uint8Array(3 * 1024 * 1024);
    for (let i = 0; i < bytes.length; i += 4096) bytes[i] = i & 0xff;
    const enc = await encryptBytes(testKey, bytes, T);
    const dec = await decryptBytes(testKey, enc, T);
    expect(dec.length).toBe(bytes.length);
    expect(dec[0]).toBe(bytes[0]);
    expect(dec[4096]).toBe(bytes[4096]);
    expect(dec[bytes.length - 1]).toBe(bytes[bytes.length - 1]);
  });

  it('fails to decrypt with the wrong key', async () => {
    const wrongKey = await deriveKey('nope', generateSyncSalt());
    const enc = await encryptBytes(testKey, new Uint8Array([1, 2, 3]), T);
    await expect(decryptBytes(wrongKey, enc, T)).rejects.toThrow();
  });
});

describe('encryptEntity / decryptEntity — sharedItem', () => {
  it('encrypts all metadata except opaque id/order/timestamps', async () => {
    const item = {
      id: 'item1',
      type: 'file',
      name: 'secret-plans.pdf',
      size: 12345,
      blobId: 'blob-abc',
      mimeType: 'application/pdf',
      order: 2,
      createdAt: 1000,
      updatedAt: 1001,
    };

    const encrypted = await encryptEntity(testKey, item, 'sharedItem');

    expect(encrypted._enc).toBeDefined();
    // Sensitive fields removed from plaintext
    expect(encrypted.type).toBeUndefined();
    expect(encrypted.name).toBeUndefined();
    expect(encrypted.size).toBeUndefined();
    expect(encrypted.blobId).toBeUndefined();
    expect(encrypted.mimeType).toBeUndefined();
    // No filename / blob ref leak anywhere in the serialized row
    expect(JSON.stringify(encrypted)).not.toContain('secret-plans.pdf');
    expect(JSON.stringify(encrypted)).not.toContain('blob-abc');
    // Opaque metadata preserved
    expect(encrypted.id).toBe('item1');
    expect(encrypted.order).toBe(2);
    expect(encrypted.createdAt).toBe(1000);
    expect(encrypted.updatedAt).toBe(1001);

    const decrypted = await decryptEntity(testKey, encrypted, 'sharedItem');
    expect(decrypted).toEqual(item);
  });

  it('round-trips a link item through encryptSyncData/decryptSyncData', async () => {
    const data: SyncData = {
      syncVersion: 4,
      taskLists: [],
      tasks: [],
      subtasks: [],
      sharedItems: [
        { id: 'l1', type: 'link', name: 'GH', size: 20, url: 'https://github.com', order: 0, createdAt: 1, updatedAt: 2 },
      ],
      settings: { theme: 'system' },
    };
    const enc = await encryptSyncData(testKey, data);
    const encItem = enc.sharedItems![0] as unknown as Record<string, unknown>;
    expect(encItem._enc).toBeDefined();
    expect(encItem.url).toBeUndefined();
    expect(JSON.stringify(enc.sharedItems)).not.toContain('github.com');

    const dec = await decryptSyncData(testKey, enc);
    expect(dec.sharedItems).toEqual(data.sharedItems);
  });
});

describe('encryptEntity AAD record binding (ACR-005)', () => {
  it('round-trips when the record id is unchanged', async () => {
    const enc = await encryptEntity(testKey, { id: 'task-A', listId: 'l1', title: 'hello' }, 'task');
    const dec = await decryptEntity(testKey, enc, 'task');
    expect(dec.title).toBe('hello');
  });

  it('rejects a sensitive blob relocated onto a different record id', async () => {
    const a = await encryptEntity(testKey, { id: 'task-A', listId: 'l1', title: 'secret A' }, 'task');
    // Move A's encrypted payload onto a row carrying a DIFFERENT id (B). The AAD
    // (type:id) no longer matches, so decryption fails instead of impersonating B.
    const swapped = { id: 'task-B', listId: 'l1', _enc: a._enc as string };
    await expect(decryptEntity(testKey, swapped, 'task')).rejects.toThrow();
  });

  it('rejects a blob moved across entity types', async () => {
    const list = await encryptEntity(testKey, { id: 'shared-x', name: 'List' }, 'taskList');
    const asSharedItem = { id: 'shared-x', _enc: list._enc as string };
    await expect(decryptEntity(testKey, asSharedItem, 'sharedItem')).rejects.toThrow();
  });

  it('refuses a blob from before envelopes (no header, no additional data), under the very key that wrote it', async () => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, testKey, new TextEncoder().encode(JSON.stringify({ title: 'legacy' }))));
    const legacyBlob = btoa(String.fromCharCode(...iv, ...ct));
    const row = { id: 'task-L', listId: 'l1', _enc: legacyBlob };
    await expect(decryptEntity(testKey, row, 'task')).rejects.toThrow(/retired format/);
  });
});
