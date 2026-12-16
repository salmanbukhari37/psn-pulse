import { z } from "zod";
import { decryptString, encryptString } from "../security/crypto";
import type { TokenSet } from "./types";

/**
 * The AAD binds a ciphertext to one account: a sealed US token set cannot be
 * decrypted as the IN account's tokens (or vice versa), even with the same key.
 */
const aadFor = (accountKey: string) => `psn-pulse:psn-tokens:v2:${accountKey}`;
/** Pre-multi-account format (single account). Used only by the local migration. */
export const LEGACY_SINGLE_ACCOUNT_AAD = "psn-pulse:psn-tokens:v1";

const TokenSetSchema = z.object({
  accessToken: z.string().min(1),
  accessTokenExpiresAt: z.number(),
  refreshToken: z.string().min(1),
  refreshTokenExpiresAt: z.number(),
  scope: z.string(),
  obtainedAt: z.number(),
  source: z.enum(["npsso", "refresh"]),
});

export function sealTokens(key: CryptoKey, accountKey: string, tokens: TokenSet): Promise<string> {
  return encryptString(key, JSON.stringify(tokens), aadFor(accountKey));
}

export async function openTokens(
  key: CryptoKey,
  accountKey: string,
  sealed: string,
  aadOverride?: string,
): Promise<TokenSet> {
  const json: unknown = JSON.parse(
    await decryptString(key, sealed, aadOverride ?? aadFor(accountKey)),
  );
  return TokenSetSchema.parse(json);
}
