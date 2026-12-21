/**
 * Local helpers for the Steam smoke scripts. Loads .env, validates the Steam
 * configuration (never printing values) and registers secrets for redaction.
 * Unlike the PSN loader, this does not need PSN credentials.
 */
import { existsSync } from "node:fs";
import { loadSteamConfig, SteamConfigError, type SteamConfig } from "../../src/steam/config";
import { registerSteamSecrets } from "../../src/steam/scheduler";
import { SteamClient } from "../../src/steam/api";
import { defaultHttpDeps } from "../../src/utils/http";
import { ENV_PATH, fail } from "../lib/local-env";

export function loadSteamLocal(): SteamConfig {
  // .env is optional for these read-only scripts: STEAM_* may come from the shell.
  if (existsSync(ENV_PATH)) process.loadEnvFile(ENV_PATH);
  try {
    const cfg = loadSteamConfig(process.env);
    registerSteamSecrets(cfg);
    return cfg;
  } catch (err) {
    if (err instanceof SteamConfigError)
      fail(`${err.message}\n(Values are not shown. Fix them in .env.)`);
    throw err;
  }
}

export function localClient(cfg: SteamConfig): SteamClient {
  return new SteamClient(defaultHttpDeps(), cfg.region, cfg.currency, cfg.webApiKey);
}
