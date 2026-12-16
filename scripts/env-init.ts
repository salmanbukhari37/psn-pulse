/**
 * Creates or upgrades .env. Idempotent; never prints values.
 *  1. Creates .env from .env.example if missing.
 *  2. Migrates single-account keys (PSN_NPSSO, SLACK_WEBHOOK_URL, PSN_REGION, ...)
 *     to the US account's keys, preserving values. Backs up .env first.
 *  3. Appends any keys from .env.example that are missing.
 *  4. Generates TOKEN_ENCRYPTION_KEY if empty.
 *  5. Re-seals a legacy local token cache as the US account's cache.
 */
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { generateKeyBase64, importKey } from "../src/security/crypto";
import { LEGACY_SINGLE_ACCOUNT_AAD, openTokens } from "../src/auth/token-codec";
import { ENV_PATH, LOCAL_DIR, ROOT, info, ok, warn } from "./lib/local-env";
import { FileTokenStore } from "./lib/file-token-store";

const LEGACY_TO_US: Record<string, string> = {
  PSN_NPSSO: "PSN_US_NPSSO",
  SLACK_WEBHOOK_URL: "SLACK_US_WEBHOOK_URL",
  PSN_REGION: "PSN_US_REGION",
  PSN_LOCALE: "PSN_US_LOCALE",
  PSN_CURRENCY: "PSN_US_CURRENCY",
};

const example = readFileSync(resolve(ROOT, ".env.example"), "utf8");
const exampleKeys = [...example.matchAll(/^([A-Z0-9_]+)=(.*)$/gm)].map((m) => ({
  key: m[1] ?? "",
  def: m[2] ?? "",
}));

if (!existsSync(ENV_PATH)) {
  writeFileSync(ENV_PATH, example, { encoding: "utf8", mode: 0o600 });
  ok("Created .env from .env.example");
}

const original = readFileSync(ENV_PATH, "utf8");
let lines = original.split(/\r?\n/);
const lineRe = /^\s*([A-Z0-9_]+)\s*=(.*)$/;
const valueOf = (key: string): string | undefined => {
  for (const l of lines) {
    const m = lineRe.exec(l);
    if (m?.[1] === key) return (m[2] ?? "").trim();
  }
  return undefined;
};
const setValue = (key: string, value: string) => {
  const idx = lines.findIndex((l) => lineRe.exec(l)?.[1] === key);
  if (idx >= 0) lines[idx] = `${key}=${value}`;
  else lines.push(`${key}=${value}`);
};

// --- 2. migrate legacy single-account keys -------------------------------
const migrated: string[] = [];
for (const [oldKey, newKey] of Object.entries(LEGACY_TO_US)) {
  const oldVal = valueOf(oldKey);
  if (oldVal === undefined) continue;
  const newVal = valueOf(newKey);
  if (newVal && newVal !== oldVal) {
    warn(`${oldKey} kept as-is: ${newKey} already has a different value (resolve manually)`);
    continue;
  }
  if (oldVal) setValue(newKey, oldVal);
  lines = lines.filter((l) => lineRe.exec(l)?.[1] !== oldKey);
  migrated.push(`${oldKey} → ${newKey}`);
}

// --- 3. append missing keys, in example order ----------------------------
const missing = exampleKeys.filter(({ key }) => valueOf(key) === undefined);
if (missing.length > 0) {
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  lines.push("", "# Added by pnpm env:init", ...missing.map(({ key, def }) => `${key}=${def}`));
}

// --- 4. encryption key ----------------------------------------------------
let generatedKey = false;
if (!valueOf("TOKEN_ENCRYPTION_KEY")) {
  setValue("TOKEN_ENCRYPTION_KEY", generateKeyBase64());
  generatedKey = true;
}

const next = lines.join("\n").replace(/\n*$/, "\n");
if (next !== original) {
  const backup = `${ENV_PATH}.backup`;
  copyFileSync(ENV_PATH, backup);
  writeFileSync(ENV_PATH, next, { encoding: "utf8", mode: 0o600 });
  ok("Previous .env saved to .env.backup (gitignored; delete it once you've checked .env)");
}
if (migrated.length) ok(`Migrated (values preserved): ${migrated.join(", ")}`);
if (missing.length) ok(`Added missing keys: ${missing.map((m) => m.key).join(", ")}`);
if (generatedKey) ok("Generated TOKEN_ENCRYPTION_KEY (value not shown)");

// --- 5. legacy local token cache → US account ----------------------------
const legacyCache = resolve(LOCAL_DIR, "psn-tokens.enc");
const encKey = valueOf("TOKEN_ENCRYPTION_KEY");
if (existsSync(legacyCache) && encKey) {
  try {
    const key = await importKey(encKey);
    const tokens = await openTokens(
      key,
      "us",
      readFileSync(legacyCache, "utf8").trim(),
      LEGACY_SINGLE_ACCOUNT_AAD,
    );
    await new FileTokenStore(key, "us").save(tokens);
    ok("Local token cache re-sealed for account 'us'");
  } catch {
    warn("Legacy local token cache could not be migrated; it will be re-created on next auth");
  }
  rmSync(legacyCache, { force: true });
}

for (const { key } of exampleKeys) info(`${key}: ${valueOf(key) ? "set" : "EMPTY"}`);
