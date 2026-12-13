// DEK wraps in the formats builds before envelopes wrote. The app no longer
// writes them, but still reads them (db/vault-crypto.ts: slot 2 and unused
// security keys are rewritten only when used), so tests seed vaults with them.

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

async function seal(kek: CryptoKey, plain: Uint8Array, aad?: Uint8Array): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, ...(aad ? { additionalData: aad as BufferSource } : {}) }, kek, plain as BufferSource,
  ));
  return b64(new Uint8Array([...iv, ...ct]));
}

/** A wrap from before slot binding: base64(iv ‖ AES-GCM(base64 text of the DEK)); opens from any slot. */
export async function wrapDekUnbound(kek: CryptoKey, dek: CryptoKey): Promise<string> {
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', dek));
  return seal(kek, new TextEncoder().encode(b64(raw)));
}

/** A slot-bound wrap from before envelopes: base64(iv ‖ AES-GCM(raw DEK, aad = "gtd25-vault:<slot>")). */
export async function wrapDekBoundPreEnvelope(kek: CryptoKey, dek: CryptoKey, slot: string): Promise<string> {
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', dek));
  return seal(kek, raw, new TextEncoder().encode(`gtd25-vault:${slot}`));
}
