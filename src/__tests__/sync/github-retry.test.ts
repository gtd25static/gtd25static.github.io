import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getFile, putFile, deleteFile, getRef, RateLimitError } from '../../sync/github-api';

// GitHub's occasional 5xx or dropped connection is retried inside each request
// (github-api apiFetch); what is not transient is not.

const fetchMock = vi.fn();

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}
const fileBody = { content: btoa('hello'), sha: 'sha-1', encoding: 'base64' };

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Run a call while letting the retry waits elapse. */
async function settle<T>(p: Promise<T>): Promise<T> {
  const done = p.then((v) => ({ v }), (e) => ({ e }));
  for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(3000);
  const r = await done;
  if ('e' in r) throw r.e;
  return r.v;
}

describe('transient GitHub failures are retried', () => {
  it('a 503, then a 200: the read succeeds', async () => {
    fetchMock.mockResolvedValueOnce(json(503, {})).mockResolvedValueOnce(json(200, fileBody));
    expect(await settle(getFile('pat', 'o/r', 'f.json'))).toEqual({ data: 'hello', sha: 'sha-1' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a dropped connection, then a 200', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(json(200, fileBody));
    expect((await settle(getFile('pat', 'o/r', 'f.json')))?.data).toBe('hello');
  });

  it('a write is retried too (it names its sha: a repeat of one that landed is a conflict, re-read by the caller)', async () => {
    fetchMock.mockResolvedValueOnce(json(502, {})).mockResolvedValueOnce(json(201, { content: { sha: 'new' } }));
    expect(await settle(putFile('pat', 'o/r', 'f.json', 'x', 'sha-1'))).toBe('new');
    fetchMock.mockResolvedValueOnce(json(504, {})).mockResolvedValueOnce(json(409, {}));
    await expect(settle(putFile('pat', 'o/r', 'f.json', 'x', 'sha-1'))).rejects.toThrow('CONFLICT');
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(json(404, {}));
    await settle(deleteFile('pat', 'o/r', 'f.json', 'sha-1')); // landed the first time: fine
  });

  it('gives up after three tries, with the last answer', async () => {
    fetchMock.mockResolvedValue(json(503, {}));
    await expect(settle(getRef('pat', 'o/r', 'main'))).rejects.toThrow(/503/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not retry a 4xx, a rate limit, or a caller abort', async () => {
    fetchMock.mockResolvedValue(json(404, {}));
    expect(await settle(getFile('pat', 'o/r', 'missing.json'))).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json(429, {}));
    await expect(settle(getFile('pat', 'o/r', 'f.json'))).rejects.toBeInstanceOf(RateLimitError);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockReset();
    const ctl = new AbortController();
    fetchMock.mockImplementation(() => { ctl.abort(); return Promise.reject(new DOMException('aborted', 'AbortError')); });
    await expect(settle(getFile('pat', 'o/r', 'f.json', ctl.signal))).rejects.toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
