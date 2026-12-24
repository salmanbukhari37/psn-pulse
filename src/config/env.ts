import { z } from "zod";

/**
 * Validated runtime configuration, shared by the Worker (bindings) and local
 * CLI scripts (process.env from .env). Values are never logged or echoed.
 *
 * Accounts are discovered from env key prefixes, so adding a third account is
 * configuration only:
 *   PSN_<ID>_NPSSO, SLACK_<ID>_WEBHOOK_URL, PSN_<ID>_REGION, PSN_<ID>_LOCALE,
 *   PSN_<ID>_CURRENCY, PSN_<ID>_ENABLED (optional, default true)
 */

/** Accept either the bare NPSSO value or the JSON body Sony's ssocookie page returns. */
function extractNpsso(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim().replace(/^["']|["']$/g, "");
  const match = /"npsso"\s*:\s*"([^"]+)"/.exec(trimmed);
  return match?.[1] ?? trimmed;
}

const NpssoSchema = z
  .preprocess(extractNpsso, z.string())
  .refine((v) => /^[A-Za-z0-9]{40,128}$/.test(v), "must be the alphanumeric NPSSO value");

const WebhookSchema = z
  .string()
  .trim()
  .regex(/^https:\/\/hooks\.slack\.com\/services\/\S+$/, "must be a Slack incoming webhook URL");

const BoolSchema = z
  .string()
  .trim()
  .toLowerCase()
  .transform((v, ctx) => {
    if (["true", "1", "yes", "on"].includes(v)) return true;
    if (["false", "0", "no", "off"].includes(v)) return false;
    ctx.addIssue({ code: "custom", message: "must be true or false" });
    return z.NEVER;
  });

const AccountSchema = z.object({
  /** Lower-case stable key used in D1 rows, locks and event ids, e.g. "us", "in". */
  key: z.string().regex(/^[a-z][a-z0-9]{1,9}$/),
  npsso: NpssoSchema.optional(),
  slackWebhookUrl: WebhookSchema.optional(),
  region: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/, "must be a 2-letter country code"),
  locale: z
    .string()
    .trim()
    .regex(/^[a-z]{2}-[A-Z]{2}$/, "must look like en-US"),
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/, "must be a 3-letter ISO currency"),
  enabled: BoolSchema.default(true),
});

export type AccountConfig = z.infer<typeof AccountSchema>;

const GlobalSchema = z.object({
  TOKEN_ENCRYPTION_KEY: z
    .string()
    .trim()
    .min(40, "must be a base64 32-byte key (run `pnpm env:init`)"),
  TIMEZONE: z
    .string()
    .trim()
    .default("Asia/Karachi")
    .refine((tz) => {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: tz });
        return true;
      } catch {
        return false;
      }
    }, "must be a valid IANA time zone"),
  POLL_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(60).default(3),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  /** Owner's home currency for approximate price conversions; "NONE" disables. */
  LOCAL_CURRENCY: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^(?:[A-Z]{3}|NONE)$/, "must be a 3-letter ISO currency code or NONE")
    .default("PKR"),
  /** Local hour (in TIMEZONE) at which the daily Store deals digest is sent. */
  DEALS_DIGEST_HOUR: z.coerce.number().int().min(0).max(23).default(20),
  /** Optional override for the Store's persisted-query id, tried before the built-in ones. */
  STORE_QUERY_HASH: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[0-9a-f]{64}$/, "must be a 64-character hex SHA-256 hash")
    .optional(),
  /** Which Slack channel (name or id) belongs to which account for `/wishlist`. */
  SLACK_WISHLIST_CHANNELS: z
    .string()
    .trim()
    .regex(
      /^[a-z0-9]+:[^,:\s]+(?:\s*,\s*[a-z0-9]+:[^,:\s]+)*$/i,
      "must look like us:psn-us,in:psn-india",
    )
    .default("us:psn-us,in:psn-india"),
});

export type GlobalConfig = z.infer<typeof GlobalSchema>;

export interface Config extends GlobalConfig {
  accounts: AccountConfig[];
}

export class ConfigError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid configuration:\n - ${issues.join("\n - ")}`);
    this.name = "ConfigError";
  }
}

const ACCOUNT_KEY =
  /^(?:PSN|SLACK)_([A-Z][A-Z0-9]{1,9})_(NPSSO|WEBHOOK_URL|REGION|LOCALE|CURRENCY|ENABLED)$/;

/** Empty strings in .env mean "not set". */
function str(raw: Record<string, unknown>, key: string): string | undefined {
  const v = raw[key];
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

/** Account prefixes present in the environment, in a stable order. */
export function discoverAccountIds(raw: Record<string, unknown>): string[] {
  const ids = new Set<string>();
  for (const key of Object.keys(raw)) {
    const m = ACCOUNT_KEY.exec(key);
    // SLACK_<ID>_WEBHOOK_URL and PSN_<ID>_* both identify an account.
    if (m?.[1] && (key.startsWith("PSN_") ? m[2] !== "WEBHOOK_URL" : m[2] === "WEBHOOK_URL")) {
      ids.add(m[1]);
    }
  }
  return [...ids].sort();
}

/** Parse configuration. Error messages name the variable but never echo its value. */
export function loadConfig(raw: Record<string, unknown>): Config {
  const issues: string[] = [];
  const global = GlobalSchema.safeParse(
    Object.fromEntries(Object.keys(GlobalSchema.shape).map((k) => [k, str(raw, k)])),
  );
  if (!global.success) {
    issues.push(...global.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
  }

  const accounts: AccountConfig[] = [];
  for (const id of discoverAccountIds(raw)) {
    const envName: Record<string, string> = {
      npsso: `PSN_${id}_NPSSO`,
      slackWebhookUrl: `SLACK_${id}_WEBHOOK_URL`,
      region: `PSN_${id}_REGION`,
      locale: `PSN_${id}_LOCALE`,
      currency: `PSN_${id}_CURRENCY`,
      enabled: `PSN_${id}_ENABLED`,
    };
    const parsed = AccountSchema.safeParse({
      key: id.toLowerCase(),
      npsso: str(raw, `PSN_${id}_NPSSO`),
      slackWebhookUrl: str(raw, `SLACK_${id}_WEBHOOK_URL`),
      region: str(raw, `PSN_${id}_REGION`),
      locale: str(raw, `PSN_${id}_LOCALE`),
      currency: str(raw, `PSN_${id}_CURRENCY`),
      enabled: str(raw, `PSN_${id}_ENABLED`),
    });
    if (parsed.success) accounts.push(parsed.data);
    else {
      issues.push(
        ...parsed.error.issues.map((i) => {
          const field = String(i.path[0] ?? "");
          return `${envName[field] ?? `account ${id}`}: ${i.code === "invalid_type" ? "is required" : i.message}`;
        }),
      );
    }
  }

  // A shared webhook would deliver one account's activity to the other's channel.
  const seen = new Map<string, string>();
  for (const a of accounts) {
    if (!a.slackWebhookUrl) continue;
    const other = seen.get(a.slackWebhookUrl);
    if (other) {
      issues.push(
        `SLACK_${a.key.toUpperCase()}_WEBHOOK_URL: must differ from SLACK_${other.toUpperCase()}_WEBHOOK_URL (accounts must not share a channel webhook)`,
      );
    }
    seen.set(a.slackWebhookUrl, a.key);
  }

  if (issues.length > 0 || !global.success) throw new ConfigError(issues);
  return { ...global.data, accounts };
}

export function getAccount(cfg: Config, key: string): AccountConfig {
  const a = cfg.accounts.find((x) => x.key === key);
  if (!a) throw new ConfigError([`unknown account "${key}"`]);
  return a;
}

/** Why an account cannot run right now, or null if it can. */
export function accountBlocker(a: AccountConfig): string | null {
  if (!a.enabled) return "disabled";
  if (!a.slackWebhookUrl) return `SLACK_${a.key.toUpperCase()}_WEBHOOK_URL is not set`;
  return null;
}
