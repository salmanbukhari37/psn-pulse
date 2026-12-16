/**
 * Encrypted on-disk token cache for local smoke tests (.local/ is gitignored),
 * one file per account. Lets repeated local runs reuse the refresh token
 * instead of re-exchanging the NPSSO, mirroring production behaviour.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { openTokens, sealTokens } from "../../src/auth/token-codec";
import type { TokenSet, TokenStore } from "../../src/auth/types";
import { LOCAL_DIR } from "./local-env";

export const tokenFile = (accountKey: string) => resolve(LOCAL_DIR, `psn-tokens.${accountKey}.enc`);

export class FileTokenStore implements TokenStore {
  constructor(
    private readonly key: CryptoKey,
    private readonly accountKey: string,
  ) {}

  async load(): Promise<TokenSet | null> {
    const file = tokenFile(this.accountKey);
    if (!existsSync(file)) return null;
    try {
      return await openTokens(this.key, this.accountKey, readFileSync(file, "utf8").trim());
    } catch {
      // Wrong key, wrong account, or corrupted file: discard and re-authenticate.
      return null;
    }
  }

  async save(tokens: TokenSet): Promise<void> {
    mkdirSync(LOCAL_DIR, { recursive: true });
    writeFileSync(tokenFile(this.accountKey), await sealTokens(this.key, this.accountKey, tokens), {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  clear(): void {
    rmSync(tokenFile(this.accountKey), { force: true });
  }
}
