/**
 * Writes .dev.vars (read by `wrangler dev`) from .env so local Worker runs see
 * the same configuration, for every account. Both files are gitignored.
 * Prints key names only.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ENV_PATH, ROOT, fail, ok } from "./lib/local-env";

const ALLOWED = [
  /^PSN_[A-Z][A-Z0-9]{1,9}_(NPSSO|REGION|LOCALE|CURRENCY|ENABLED)$/,
  /^SLACK_[A-Z][A-Z0-9]{1,9}_WEBHOOK_URL$/,
  /^STEAM_[A-Z0-9_]+$/,
  /^EPIC_[A-Z0-9_]+$/,
  /^(TOKEN_ENCRYPTION_KEY|TIMEZONE|POLL_INTERVAL_MINUTES|LOG_LEVEL|LOCAL_CURRENCY|DEALS_DIGEST_HOUR|STORE_QUERY_HASH)$/,
];

if (!existsSync(ENV_PATH)) fail("No .env found. Run `pnpm env:init` first.");

const lines: string[] = ["# Generated from .env by `pnpm env:sync`. Do not edit or commit."];
const written: string[] = [];
for (const m of readFileSync(ENV_PATH, "utf8").matchAll(/^\s*([A-Z0-9_]+)\s*=(.*)$/gm)) {
  const key = m[1] ?? "";
  const value = (m[2] ?? "").trim().replace(/^["']|["']$/g, "");
  if (!value || !ALLOWED.some((re) => re.test(key))) continue;
  lines.push(`${key}=${JSON.stringify(value)}`);
  written.push(key);
}
writeFileSync(resolve(ROOT, ".dev.vars"), lines.join("\n") + "\n", {
  encoding: "utf8",
  mode: 0o600,
});
ok(`.dev.vars written with: ${written.join(", ") || "(nothing)"}`);
