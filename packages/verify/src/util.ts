// Small shared helpers for the ledger modules. Not part of the public API.

export function bytesToHex(b: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < b.length; i++) hex += b[i].toString(16).padStart(2, "0");
  return hex;
}

export async function sha256Bytes(input: Uint8Array): Promise<Uint8Array> {
  // A fresh, exactly-sized buffer: some runtimes reject a view with a
  // non-zero byteOffset.
  const copy = new Uint8Array(input.length);
  copy.set(input);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", copy));
}

export async function sha256Hex(input: string): Promise<string> {
  return bytesToHex(await sha256Bytes(new TextEncoder().encode(input)));
}
