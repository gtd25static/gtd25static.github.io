// Argon2id off the main thread: hash-wasm computes synchronously inside its
// WebAssembly call, which froze the page for the whole derivation (~0.5 s on a
// laptop, seconds on a phone). See argon2.ts for the caller and its fallback.

import { argon2id } from 'hash-wasm';

interface Request { id: number; password: string; salt: Uint8Array; memKiB: number; iterations: number; parallelism: number; hashLength: number }

self.onmessage = async (event: MessageEvent<Request>) => {
  const { id, password, salt, memKiB, iterations, parallelism, hashLength } = event.data;
  try {
    const out = await argon2id({ password, salt, memorySize: memKiB, iterations, parallelism, hashLength, outputType: 'binary' });
    (self as unknown as Worker).postMessage({ id, out }, [out.buffer]);
  } catch (err) {
    (self as unknown as Worker).postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  }
};
