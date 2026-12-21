/**
 * Deploys a Steam Worker. Refuses to run until its D1 database exists and its id is
 * in the Wrangler config, and only with --confirm.
 *   pnpm steam:deploy              checks only      (India: steam-pulse)
 *   pnpm steam:deploy --confirm    wrangler deploy -c wrangler.steam.jsonc
 *   pnpm steam-pk:deploy [--confirm]  the same for the Pakistan Worker (steam-pulse-pk)
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fail, hasFlag, info, ok, ROOT } from "../lib/local-env";
import { PROFILE, STEAM_D1_NAME, STEAM_WORKER_NAME, STEAM_WRANGLER_CONFIG } from "./lib";

const script = PROFILE ? `steam-${PROFILE}` : "steam";
const cfg = readFileSync(resolve(ROOT, STEAM_WRANGLER_CONFIG), "utf8");
if (cfg.includes("00000000-0000-0000-0000-000000000000")) {
  fail(
    `${STEAM_WRANGLER_CONFIG} still has the placeholder D1 database id.\n` +
      `  1. wrangler d1 create ${STEAM_D1_NAME}   (creates remote infrastructure: do it deliberately;\n` +
      `     answer "no" when Wrangler offers to edit your config)\n` +
      `  2. paste the printed id into ${STEAM_WRANGLER_CONFIG} → d1_databases[0].database_id\n` +
      `  3. pnpm ${script}:db:migrate:remote\n  4. pnpm ${script}:secrets:push --confirm\n  5. pnpm ${script}:deploy --confirm`,
  );
}
ok("D1 database id is set");
if (!hasFlag("confirm")) {
  info(
    `Checks passed. Re-run with --confirm to deploy the ${STEAM_WORKER_NAME} Worker to Cloudflare.`,
  );
  process.exit(0);
}
const r = spawnSync("pnpm", ["exec", "wrangler", "deploy", "-c", STEAM_WRANGLER_CONFIG], {
  cwd: ROOT,
  stdio: "inherit",
});
process.exit(r.status ?? 1);
