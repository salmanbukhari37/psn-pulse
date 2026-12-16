import { describe, expect, it } from "vitest";
import {
  decryptString,
  encryptString,
  generateKeyBase64,
  importKey,
} from "../../src/security/crypto";
import { openTokens, sealTokens } from "../../src/auth/token-codec";
import type { TokenSet } from "../../src/auth/types";

describe("crypto", () => {
  it("round-trips with AES-GCM and a random IV", async () => {
    const key = await importKey(generateKeyBase64());
    const a = await encryptString(key, "hello", "aad");
    const b = await encryptString(key, "hello", "aad");
    expect(a).not.toBe(b);
    expect(await decryptString(key, a, "aad")).toBe("hello");
  });

  it("fails with the wrong key, wrong AAD, or tampering", async () => {
    const key = await importKey(generateKeyBase64());
    const other = await importKey(generateKeyBase64());
    const sealed = await encryptString(key, "hello", "aad");
    await expect(decryptString(other, sealed, "aad")).rejects.toThrow(/Decryption failed/);
    await expect(decryptString(key, sealed, "other")).rejects.toThrow(/Decryption failed/);
    const tampered = sealed.slice(0, -4) + (sealed.endsWith("AAAA") ? "BBBB" : "AAAA");
    await expect(decryptString(key, tampered, "aad")).rejects.toThrow();
  });

  it("rejects keys that are not 32 bytes", async () => {
    await expect(importKey(btoa("short"))).rejects.toThrow(/32 bytes/);
  });

  it("seals and opens token sets without plaintext leakage", async () => {
    const key = await importKey(generateKeyBase64());
    const tokens: TokenSet = {
      accessToken: "ACCESS-TOKEN-VALUE",
      accessTokenExpiresAt: 1,
      refreshToken: "REFRESH-TOKEN-VALUE",
      refreshTokenExpiresAt: 2,
      scope: "s",
      obtainedAt: 0,
      source: "npsso",
    };
    const sealed = await sealTokens(key, "us", tokens);
    expect(sealed).not.toContain("TOKEN-VALUE");
    expect(await openTokens(key, "us", sealed)).toEqual(tokens);
  });
});
