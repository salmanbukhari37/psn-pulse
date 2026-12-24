/**
 * Copy this machine's PSN/Slack credentials from .env into Cloudflare Workers
 * Secrets for the deployed Worker, without printing or writing them anywhere.
 *   pnpm secrets:push            dry run: lists which secret NAMES would be set
 *   pnpm secrets:push --confirm  uploads them via `wrangler secret bulk` (stdin)
 *
 * TOKEN_ENCRYPTION_KEY: production gets its OWN random key, generated here and
 * piped straight to Cloudflare (never shown, never saved). It is only created
 * when the Worker does not have one yet, because replacing it makes the stored
 * tokens unreadable (the Worker then signs in again from the NPSSO). Use
 * --rotate-key to replace it deliberately.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { redact, registerSecret } from "../src/security/redact";
import { bad, fail, hasFlag, info, loadLocalConfig, ok, ROOT, warn } from "./lib/local-env";

const cfg = loadLocalConfig();
const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const wrangler = (args: string[], input?: string) =>
  spawnSync(npx, ["wrangler", ...args], {
    cwd: ROOT,
    input,
    encoding: "utf8",
    shell: process.platform === "win32",
    env: { ...process.env, WRANGLER_HIDE_BANNER: "true", CI: "true" },
  });

const listed = wrangler(["secret", "list", "--format", "json"]);
if (listed.status !== 0)
  fail(`Could not list Worker secrets: ${redact(listed.stderr).slice(0, 300)}`);
let existing: string[] = [];
try {
  existing = (JSON.parse(listed.stdout) as { name: string }[]).map((s) => s.name);
} catch {
  fail("Unexpected output from `wrangler secret list`.");
}

const secrets: Record<string, string> = {};
for (const a of cfg.accounts) {
  const id = a.key.toUpperCase();
  if (!a.enabled) {
    info(`${id}: disabled, skipped`);
    continue;
  }
  if (a.npsso) secrets[`PSN_${id}_NPSSO`] = a.npsso;
  else warn(`PSN_${id}_NPSSO is empty in .env; not uploaded`);
  if (a.slackWebhookUrl) secrets[`SLACK_${id}_WEBHOOK_URL`] = a.slackWebhookUrl;
  else warn(`SLACK_${id}_WEBHOOK_URL is empty in .env; not uploaded`);
}
const signing = (process.env.SLACK_SIGNING_SECRET as string | undefined)?.trim();
if (signing) {
  registerSecret(signing);
  secrets.SLACK_SIGNING_SECRET = signing;
} else warn("SLACK_SIGNING_SECRET is empty in .env; not uploaded (/wishlist stays off)");
const rotate = hasFlag("rotate-key");
if (!existing.includes("TOKEN_ENCRYPTION_KEY") || rotate) {
  const key = randomBytes(32).toString("base64");
  registerSecret(key);
  secrets.TOKEN_ENCRYPTION_KEY = key;
}

const names = Object.keys(secrets);
console.log("");
for (const n of names) {
  const note =
    n === "TOKEN_ENCRYPTION_KEY"
      ? rotate
        ? "new random production key (replaces the old one)"
        : "new random production key"
      : existing.includes(n)
        ? "from .env (replaces the current value)"
        : "from .env";
  info(`${n}: ${note}`);
}
if (existing.includes("TOKEN_ENCRYPTION_KEY") && !rotate) {
  info("TOKEN_ENCRYPTION_KEY: already set on Cloudflare, kept");
}
if (names.length === 0) fail("Nothing to upload.");
if (!hasFlag("confirm")) {
  info("\nDry run: nothing uploaded. Re-run with --confirm to upload these secrets.");
  process.exit(0);
}

const res = wrangler(["secret", "bulk"], JSON.stringify(secrets));
if (res.status !== 0) {
  bad(`Upload failed: ${redact(`${res.stdout}\n${res.stderr}`).trim().slice(-400)}`);
  process.exit(1);
}
ok(`Uploaded ${String(names.length)} secret(s) to the psn-pulse Worker. Values were not printed.`);
