/**
 * Uploads the STEAM_* secrets to the steam-pulse Worker (never the PSN Worker).
 *   pnpm steam:secrets:push             dry run: lists secret NAMES only
 *   pnpm steam:secrets:push --confirm   `wrangler secret bulk -c wrangler.steam.jsonc` (stdin)
 * Only the three webhooks, STEAM_ID64 and the optional API keys are sent. PSN
 * credentials and TOKEN_ENCRYPTION_KEY are never read or uploaded here.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { redact } from "../../src/security/redact";
import { fail, hasFlag, info, ok, ROOT, warn } from "../lib/local-env";
import { loadSteamLocal, STEAM_WORKER_NAME, STEAM_WRANGLER_CONFIG } from "./lib";

const cfg = loadSteamLocal();
if (
  readFileSync(resolve(ROOT, STEAM_WRANGLER_CONFIG), "utf8").includes(
    "00000000-0000-0000-0000-000000000000",
  )
) {
  fail(
    `${STEAM_WRANGLER_CONFIG} still has the placeholder D1 id. Create the database first (see the deploy script).`,
  );
}
const secrets: Record<string, string> = {};
const add = (k: string, v: string | undefined) => {
  if (v) secrets[k] = v;
  else warn(`${k} is empty in .env; not uploaded`);
};
add("STEAM_ID64", cfg.steamId);
add("STEAM_SLACK_WISHLIST_WEBHOOK_URL", cfg.webhooks.wishlist);
add("STEAM_SLACK_DEALS_WEBHOOK_URL", cfg.webhooks.deals);
add("STEAM_SLACK_FREE_GAMES_WEBHOOK_URL", cfg.webhooks.free);
if (cfg.webApiKey) secrets.STEAM_WEB_API_KEY = cfg.webApiKey;
if (cfg.itadApiKey) secrets.STEAM_ITAD_API_KEY = cfg.itadApiKey;

info(`Would set on ${STEAM_WORKER_NAME}: ${Object.keys(secrets).join(", ")}`);
if (!hasFlag("confirm")) {
  info("Dry run. Re-run with --confirm to upload.");
  process.exit(0);
}
const r = spawnSync("pnpm", ["exec", "wrangler", "secret", "bulk", "-c", STEAM_WRANGLER_CONFIG], {
  cwd: ROOT,
  input: JSON.stringify(secrets),
  encoding: "utf8",
  env: { ...process.env, WRANGLER_HIDE_BANNER: "true", CI: "true" },
});
if (r.status !== 0) fail(`Upload failed: ${redact(r.stderr).slice(0, 300)}`);
ok(`Uploaded ${String(Object.keys(secrets).length)} secret(s) to ${STEAM_WORKER_NAME}`);
