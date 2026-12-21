/**
 * Local helpers for the Steam scripts. Loads the env file, validates the Steam
 * configuration (never printing values) and registers secrets for redaction.
 * Unlike the PSN loader, this does not need PSN credentials.
 *
 * Profiles: `STEAM_PROFILE=pk` selects `.env.pk`, `wrangler.steam-pk.jsonc` and the
 * D1 database `steam-pulse-pk` (a second, fully independent Steam Worker).
 * No profile = `.env`, `wrangler.steam.jsonc`, `steam-pulse` (India).
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadSteamConfig, SteamConfigError, type SteamConfig } from "../../src/steam/config";
import { registerSteamSecrets } from "../../src/steam/scheduler";
import { SteamClient } from "../../src/steam/api";
import { defaultHttpDeps } from "../../src/utils/http";
import { ENV_PATH, fail, ROOT } from "../lib/local-env";

const profile = (process.env.STEAM_PROFILE ?? "").trim().toLowerCase();
if (profile && !/^[a-z]{2,6}$/.test(profile)) fail(`Invalid STEAM_PROFILE "${profile}".`);

export const PROFILE = profile;
export const STEAM_ENV_PATH = profile ? resolve(ROOT, `.env.${profile}`) : ENV_PATH;
export const STEAM_WRANGLER_CONFIG = profile
  ? `wrangler.steam-${profile}.jsonc`
  : "wrangler.steam.jsonc";
export const STEAM_D1_NAME = profile ? `steam-pulse-${profile}` : "steam-pulse";
export const STEAM_WORKER_NAME = STEAM_D1_NAME;

const WEBHOOK_KEYS = [
  "STEAM_SLACK_WISHLIST_WEBHOOK_URL",
  "STEAM_SLACK_DEALS_WEBHOOK_URL",
  "STEAM_SLACK_FREE_GAMES_WEBHOOK_URL",
];

/** Webhook URLs of the OTHER Steam profile(s): a profile must never reuse them. */
function otherProfileWebhooks(): Map<string, string> {
  const out = new Map<string, string>();
  const files = [ENV_PATH, ...["pk"].map((p) => resolve(ROOT, `.env.${p}`))].filter(
    (f) => f !== STEAM_ENV_PATH && existsSync(f),
  );
  for (const f of files) {
    for (const m of readFileSync(f, "utf8").matchAll(/^\s*([A-Z0-9_]+)\s*=(.*)$/gm)) {
      const key = m[1] ?? "";
      const value = (m[2] ?? "").trim().replace(/^["']|["']$/g, "");
      if (WEBHOOK_KEYS.includes(key) && value) out.set(value, `${f.split("/").pop() ?? f}:${key}`);
    }
  }
  return out;
}

export function loadSteamLocal(): SteamConfig {
  if (profile && !existsSync(STEAM_ENV_PATH)) {
    fail(
      `${STEAM_ENV_PATH.split("/").pop() ?? ""} not found. Copy .env.${profile}.example to it and fill it in.`,
    );
  }
  // The env file is optional for the default profile: STEAM_* may come from the shell.
  if (existsSync(STEAM_ENV_PATH)) process.loadEnvFile(STEAM_ENV_PATH);
  try {
    const cfg = loadSteamConfig(process.env);
    registerSteamSecrets(cfg);
    const others = otherProfileWebhooks();
    for (const [channel, url] of Object.entries(cfg.webhooks)) {
      const clash = others.get(url);
      if (clash) {
        fail(
          `The ${channel} webhook is the same as ${clash}. Each Steam Worker needs its own three channels.`,
        );
      }
    }
    return cfg;
  } catch (err) {
    if (err instanceof SteamConfigError) {
      fail(
        `${err.message}\n(Values are not shown. Fix them in ${STEAM_ENV_PATH.split("/").pop() ?? ".env"}.)`,
      );
    }
    throw err;
  }
}

export function localClient(cfg: SteamConfig): SteamClient {
  return new SteamClient(defaultHttpDeps(), cfg.region, cfg.currency, cfg.webApiKey);
}
