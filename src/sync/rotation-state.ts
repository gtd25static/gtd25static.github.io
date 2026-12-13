// Whether a sync-key rotation runs in this tab (sync/key-rotation.ts). A module of
// its own: the writers that must not run beside one (remote backups, the
// automatic move) are imported BY the rotation, and must not import it back.

let rotationsInFlight = 0;

export function isRotationInFlight(): boolean {
  return rotationsInFlight > 0;
}

export function rotationStarted(): void {
  rotationsInFlight++;
}

export function rotationEnded(): void {
  rotationsInFlight = Math.max(0, rotationsInFlight - 1);
}
