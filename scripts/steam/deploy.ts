/**
 * Deploys the Steam Worker. Refuses to run until the Steam D1 database exists
 * and its id is in wrangler.steam.jsonc, and only with --confirm.
 *   pnpm steam:deploy             checks only
 *   pnpm steam:deploy --confirm   wrangler deploy -c wrangler.steam.jsonc
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fail, hasFlag, info, ok, ROOT } from "../lib/local-env";

const cfg = readFileSync(resolve(ROOT, "wrangler.steam.jsonc"), "utf8");
if (cfg.includes("00000000-0000-0000-0000-000000000000")) {
  fail(
    "wrangler.steam.jsonc still has the placeholder D1 database id.\n" +
      "  1. wrangler d1 create steam-pulse            (creates remote infrastructure: do it deliberately)\n" +
      "  2. paste the printed id into wrangler.steam.jsonc → d1_databases[0].database_id\n" +
      "  3. pnpm steam:db:migrate:remote\n  4. pnpm steam:secrets:push --confirm\n  5. pnpm steam:deploy --confirm",
  );
}
ok("D1 database id is set");
if (!hasFlag("confirm")) {
  info("Checks passed. Re-run with --confirm to deploy the steam-pulse Worker to Cloudflare.");
  process.exit(0);
}
const r = spawnSync("pnpm", ["exec", "wrangler", "deploy", "-c", "wrangler.steam.jsonc"], {
  cwd: ROOT,
  stdio: "inherit",
});
process.exit(r.status ?? 1);
