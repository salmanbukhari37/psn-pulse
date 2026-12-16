/**
 * PSN authentication smoke test, per account (read-only; no account changes).
 *
 *   pnpm test:psn                          all enabled accounts
 *   pnpm test:psn --account in             one account
 *   pnpm test:psn --fresh                  discard local token cache, bootstrap from NPSSO
 *   pnpm test:psn --refresh                also exercise the refresh-token grant
 *
 * Accounts are tested independently: a failure in one does not stop the others.
 * Prints timings, expiries and fingerprints only — never token values.
 */
import { checkAccountRegion } from "../../src/auth/jwt-claims";
import { TokenManager } from "../../src/auth/token-manager";
import { PsnAuthError, ReauthRequiredError } from "../../src/auth/types";
import type { AccountConfig } from "../../src/config/env";
import { fingerprint, importKey } from "../../src/security/crypto";
import { redact } from "../../src/security/redact";
import { FileTokenStore } from "../lib/file-token-store";
import {
  bad,
  hasFlag,
  heading,
  info,
  loadLocalConfig,
  ok,
  selectAccounts,
  warn,
} from "../lib/local-env";

const cfg = loadLocalConfig();
const key = await importKey(cfg.TOKEN_ENCRYPTION_KEY);
const days = (ms: number) => (ms / 86_400_000).toFixed(1);
console.log("\nPSN authentication smoke test");

async function testAccount(account: AccountConfig): Promise<boolean> {
  heading(
    `Account ${account.key.toUpperCase()} (${account.region}, ${account.locale}, ${account.currency})`,
  );
  const store = new FileTokenStore(key, account.key);
  if (hasFlag("fresh")) {
    store.clear();
    info("Local token cache cleared (--fresh)");
  }
  const cachedBefore = await store.load();
  if (!cachedBefore && !account.npsso) {
    bad(`PSN_${account.key.toUpperCase()}_NPSSO is empty and no cached tokens exist`);
    return false;
  }
  const manager = new TokenManager({ accountKey: account.key, store, npsso: account.npsso });

  try {
    const t0 = Date.now();
    const tokens = await manager.getTokens();
    const now = Date.now();
    const via =
      cachedBefore && tokens.obtainedAt === cachedBefore.obtainedAt
        ? "encrypted local cache (still valid)"
        : tokens.source === "npsso"
          ? "NPSSO → authorization code → token exchange"
          : "refresh-token grant";
    ok(`Access token obtained via ${via} in ${now - t0} ms`);
    info(`Access token expires in ${Math.round((tokens.accessTokenExpiresAt - now) / 60_000)} min`);
    info(`Refresh token expires in ${days(tokens.refreshTokenExpiresAt - now)} days`);
    info(`Scope: ${tokens.scope}`);
    info(`Access token fingerprint: ${await fingerprint(tokens.accessToken)}`);
    const region = checkAccountRegion(tokens.accessToken, account.region);
    if (region.status === "match")
      ok(
        `Token legal_country ${region.legalCountry} matches PSN_${account.key.toUpperCase()}_REGION`,
      );
    else if (region.status === "mismatch") {
      bad(
        `Token legal_country ${region.legalCountry} ≠ configured region ${region.configured} — is this NPSSO from the right account?`,
      );
      return false;
    } else warn("Token has no legal_country claim; region could not be verified");

    if (hasFlag("refresh")) {
      const t1 = Date.now();
      const refreshed = await manager.getTokens({ forceRefresh: true });
      ok(`Refresh grant succeeded in ${Date.now() - t1} ms`);
      info(
        `Refresh token rotated: ${refreshed.refreshToken !== tokens.refreshToken ? "YES" : "NO"}`,
      );
      info(
        `Refresh token expiry after refresh: ${days(refreshed.refreshTokenExpiresAt - Date.now())} days ` +
          `(before: ${days(tokens.refreshTokenExpiresAt - Date.now())} days)`,
      );
      if (refreshed.accessToken === tokens.accessToken)
        warn("Refresh returned the same access token");
    }
    ok(`Auth status: ${(await manager.status()).state}`);
    return true;
  } catch (err) {
    if (err instanceof ReauthRequiredError) bad(err.message);
    else if (err instanceof PsnAuthError) {
      bad(`Auth failed [${err.kind}${err.status ? `, HTTP ${err.status}` : ""}]: ${err.message}`);
    } else bad(`Unexpected error: ${redact(err instanceof Error ? err.message : String(err))}`);
    return false;
  }
}

const results: [string, boolean][] = [];
for (const account of selectAccounts(cfg)) {
  results.push([account.key, await testAccount(account)]);
}
console.log("\nResult:");
for (const [k, passed] of results)
  console.log(`  ${k.toUpperCase()}: ${passed ? "AUTHENTICATION OK" : "AUTHENTICATION FAILED"}`);
console.log("");
if (results.some(([, passed]) => !passed)) process.exit(1);
