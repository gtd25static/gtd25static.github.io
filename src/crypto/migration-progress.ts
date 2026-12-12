// What the move to the current encryption format is doing right now, for the
// dialog that asks to keep the window open (components/banners/CryptoMigrationDialog).
// No dependencies: the vault and the sync code both publish here.

import type { RotationProgress } from '../sync/key-rotation';

export type CryptoMigrationProgress =
  | { kind: 'repository'; rotation: RotationProgress }
  | { kind: 'device'; done: number; total: number };

let progress: CryptoMigrationProgress | null = null;
const listeners = new Set<() => void>();

export function publishCryptoMigration(next: CryptoMigrationProgress | null): void {
  progress = next;
  for (const l of listeners) l();
}

export function subscribeCryptoMigration(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function getCryptoMigrationProgress(): CryptoMigrationProgress | null {
  return progress;
}
