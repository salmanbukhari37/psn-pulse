/**
 * Local CLI helpers. Loads .env without ever printing values.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { ConfigError, loadConfig, type AccountConfig, type Config } from "../../src/config/env";
import { registerSecret } from "../../src/security/redact";

export const ROOT = resolve(import.meta.dirname, "..", "..");
export const ENV_PATH = resolve(ROOT, ".env");
export const LOCAL_DIR = resolve(ROOT, ".local");

export function loadLocalConfig(): Config {
  if (!existsSync(ENV_PATH)) {
    fail("No .env file found. Run `pnpm env:init`, then fill in the secret values locally.");
  }
  process.loadEnvFile(ENV_PATH);
  try {
    const cfg = loadConfig(process.env);
    registerSecret(cfg.TOKEN_ENCRYPTION_KEY);
    for (const a of cfg.accounts) {
      registerSecret(a.npsso);
      registerSecret(a.slackWebhookUrl);
    }
    return cfg;
  } catch (err) {
    if (err instanceof ConfigError)
      fail(`${err.message}\n(Values are not shown. Fix them in .env.)`);
    throw err;
  }
}

/** Accounts selected with --account <key>|all (default: all enabled accounts). */
export function selectAccounts(cfg: Config): AccountConfig[] {
  const wanted = argValue("account") ?? "all";
  if (wanted === "all") return cfg.accounts.filter((a) => a.enabled);
  const keys = wanted.split(",").map((k) => k.trim().toLowerCase());
  const picked = cfg.accounts.filter((a) => keys.includes(a.key));
  const unknown = keys.filter((k) => !cfg.accounts.some((a) => a.key === k));
  if (unknown.length)
    fail(
      `Unknown account(s): ${unknown.join(", ")}. Known: ${cfg.accounts.map((a) => a.key).join(", ")}`,
    );
  return picked;
}

export function fail(message: string): never {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

export const ok = (msg: string) => {
  console.log(`  ✔ ${msg}`);
};
export const info = (msg: string) => {
  console.log(`  • ${msg}`);
};
export const warn = (msg: string) => {
  console.log(`  ⚠ ${msg}`);
};
export const bad = (msg: string) => {
  console.log(`  ✖ ${msg}`);
};
export const heading = (msg: string) => {
  console.log(`\n── ${msg}`);
};

const args = process.argv.slice(2);

export function hasFlag(name: string): boolean {
  return args.includes(`--${name}`);
}

export function argValue(name: string): string | undefined {
  const i = args.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (i < 0) return undefined;
  const a = args[i] ?? "";
  return a.includes("=") ? a.slice(a.indexOf("=") + 1) : args[i + 1];
}

/** Positional (non-flag) arguments, skipping values that belong to --flag value pairs. */
export function positionals(valueFlags: readonly string[] = ["account"]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a.startsWith("--")) {
      if (!a.includes("=") && valueFlags.includes(a.slice(2))) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}
