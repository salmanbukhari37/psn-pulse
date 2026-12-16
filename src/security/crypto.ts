/**
 * AES-256-GCM envelope for persisted authentication state.
 * Format: "v1.<base64 iv>.<base64 ciphertext+tag>". Uses only Web Crypto, so it
 * runs unchanged in Cloudflare Workers and Node.js >= 20.
 */
import { SafeError } from "./redact";

const VERSION = "v1";
const IV_BYTES = 12;

export function base64Encode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function base64Decode(value: string): Uint8Array<ArrayBuffer> {
  const bin = atob(value);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function generateKeyBase64(): string {
  return base64Encode(crypto.getRandomValues(new Uint8Array(32)));
}

export async function importKey(keyBase64: string): Promise<CryptoKey> {
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = base64Decode(keyBase64.trim());
  } catch {
    throw new SafeError("TOKEN_ENCRYPTION_KEY is not valid base64");
  }
  if (raw.length !== 32) throw new SafeError("TOKEN_ENCRYPTION_KEY must decode to 32 bytes");
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptString(key: CryptoKey, plaintext: string, aad = ""): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(aad) },
    key,
    new TextEncoder().encode(plaintext),
  );
  return `${VERSION}.${base64Encode(iv)}.${base64Encode(new Uint8Array(ct))}`;
}

export async function decryptString(key: CryptoKey, envelope: string, aad = ""): Promise<string> {
  const [version, ivB64, ctB64] = envelope.split(".");
  if (version !== VERSION || !ivB64 || !ctB64) throw new SafeError("Unsupported ciphertext format");
  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64Decode(ivB64), additionalData: new TextEncoder().encode(aad) },
      key,
      base64Decode(ctB64),
    );
    return new TextDecoder().decode(pt);
  } catch {
    throw new SafeError("Decryption failed (wrong key or tampered data)");
  }
}

/** Short, non-reversible fingerprint for comparing secrets without revealing them. */
export async function fingerprint(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return base64Encode(new Uint8Array(digest)).slice(0, 10);
}
