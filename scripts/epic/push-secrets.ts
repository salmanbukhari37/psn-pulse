/**
 * Uploads only EPIC_SLACK_FREE_GAMES_WEBHOOK_URL to the epic-pulse Worker (via stdin).
 *   pnpm epic:secrets:push --confirm
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { redact } from "../../src/security/redact";
import { fail, hasFlag, info, ok, ROOT } from "../lib/local-env";
import { loadEpicLocal } from "./lib";

const CONFIG = "wrangler.epic.jsonc";
const cfg = loadEpicLocal();
if (readFileSync(resolve(ROOT, CONFIG), "utf8").includes("00000000-0000-0000-0000-000000000000")) {
  fail(`${CONFIG} still has the placeholder D1 id. Create the database first (docs/EPIC.md).`);
}
if (!hasFlag("confirm")) {
  info("Would set EPIC_SLACK_FREE_GAMES_WEBHOOK_URL on epic-pulse. Re-run with --confirm.");
  process.exit(0);
}
// Run Wrangler's JS entry with node: spawning `pnpm` without a shell fails on Windows.
const r = spawnSync(
  process.execPath,
  [resolve(ROOT, "node_modules/wrangler/bin/wrangler.js"), "secret", "bulk", "-c", CONFIG],
  {
    cwd: ROOT,
    input: JSON.stringify({ EPIC_SLACK_FREE_GAMES_WEBHOOK_URL: cfg.webhookUrl }),
    encoding: "utf8",
    env: { ...process.env, CI: "true" },
  },
);
if (r.status !== 0) fail(`Upload failed: ${redact(r.stderr || String(r.error)).slice(0, 300)}`);
ok("Uploaded 1 secret to epic-pulse");
