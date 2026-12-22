import { existsSync } from "node:fs";
import { EpicConfigError, loadEpicConfig, type EpicConfig } from "../../src/epic/config";
import { registerSecret } from "../../src/security/redact";
import { ENV_PATH, fail } from "../lib/local-env";

export function loadEpicLocal(): EpicConfig {
  if (existsSync(ENV_PATH)) process.loadEnvFile(ENV_PATH);
  try {
    const cfg = loadEpicConfig(process.env);
    registerSecret(cfg.webhookUrl);
    return cfg;
  } catch (err) {
    if (err instanceof EpicConfigError) fail(`${err.message}\n(Values are not shown.)`);
    throw err;
  }
}
