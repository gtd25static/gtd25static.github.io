// Argon2id, in a dedicated worker when the platform allows it.
//
// hash-wasm runs the whole derivation inside one synchronous WebAssembly call:
// on the main thread the page does not paint or take input until it ends. The
// worker keeps it responsive. If the worker cannot start (an old WebView, a
// policy) or fails, the derivation runs here instead — slower to the eye, never
// a different result: both paths call the same hash-wasm function.

import { argon2id } from 'hash-wasm';
import { recordError } from '../lib/diagnostics';

export interface Argon2Params {
  password: string;
  salt: Uint8Array;
  memKiB: number;
  iterations: number;
  parallelism: number;
  hashLength: number;
}

// A phone on its slowest day still finishes 64 MiB well inside this.
const WORKER_TIMEOUT_MS = 60_000;

let worker: Worker | null | undefined;
let nextId = 0;
const pending = new Map<number, { resolve: (out: Uint8Array) => void; reject: (err: Error) => void }>();

function failAll(err: Error): void {
  for (const p of pending.values()) p.reject(err);
  pending.clear();
}

/**
 * Drop the worker: what it was computing is abandoned, every caller falls back.
 * For good when it could not run at all; after a timeout a fresh one is tried
 * next time (one stuck derivation should not freeze every later one on the page).
 */
function retireWorker(w: Worker, why: string, forGood = true): void {
  if (worker === w) worker = forGood ? null : undefined;
  w.terminate();
  failAll(new Error(why));
}

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  worker = null;
  // Unit tests run without workers; the production build runs with one.
  if (typeof Worker === 'undefined' || import.meta.env?.MODE === 'test') return worker;
  try {
    const w = new Worker(new URL('./argon2.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (event: MessageEvent<{ id: number; out?: Uint8Array; error?: string }>) => {
      const p = pending.get(event.data.id);
      if (!p) return;
      pending.delete(event.data.id);
      if (event.data.out) p.resolve(event.data.out);
      else p.reject(new Error(event.data.error ?? 'Argon2 worker failed'));
    };
    w.onerror = (event) => {
      event.preventDefault();
      // A worker that cannot load or crashed: drop it for good; callers fall back.
      retireWorker(w, 'Argon2 worker error');
    };
    worker = w;
  } catch {
    worker = null;
  }
  return worker;
}

function viaWorker(w: Worker, p: Argon2Params): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    // A worker that has not answered in this long is stuck: terminated, so it
    // does not keep computing (and holding its memory) beside the fallback.
    // The worker runs one derivation at a time: the ones queued ahead count too.
    const timer = setTimeout(() => {
      if (pending.has(id)) retireWorker(w, 'Argon2 worker timed out', false);
    }, WORKER_TIMEOUT_MS * (pending.size + 1));
    pending.set(id, {
      resolve: (out) => { clearTimeout(timer); resolve(out); },
      reject: (err) => { clearTimeout(timer); reject(err); },
    });
    // The salt is copied, not transferred: the caller keeps its own.
    w.postMessage({ id, ...p, salt: p.salt.slice() });
  });
}

function onMainThread(p: Argon2Params): Promise<Uint8Array> {
  return argon2id({
    password: p.password,
    salt: p.salt,
    memorySize: p.memKiB, // hash-wasm takes KiB
    iterations: p.iterations,
    parallelism: p.parallelism,
    hashLength: p.hashLength,
    outputType: 'binary',
  });
}

/** Raw Argon2id output. The caller zeroes it once imported. */
export async function argon2idBytes(p: Argon2Params): Promise<Uint8Array> {
  const w = getWorker();
  if (w) {
    try {
      return await viaWorker(w, p);
    } catch (err) {
      // Same function, same result, on this thread. Recorded: a build whose
      // worker never works would otherwise freeze every unlock unnoticed.
      recordError('argon2.worker', err);
    }
  }
  return onMainThread(p);
}
