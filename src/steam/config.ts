/**
 * Steam Pulse configuration. Parsed from the same flat environment as PSN
 * Pulse, but every key lives under the STEAM_ prefix, which the PSN account
 * discovery (src/config/env.ts: /^(?:PSN|SLACK)_<ID>_.../) can never match, so a
 * Steam variable can never register a PSN account.
 *
 * Values are never logged or echoed in error messages.
 */
import { z } from "zod";
import { redact } from "../security/redact";

export const STEAM_CHANNELS = ["wishlist", "deals", "free"] as const;
export type SteamChannel = (typeof STEAM_CHANNELS)[number];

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

const WebhookSchema = z
  .string()
  .trim()
  .regex(/^https:\/\/hooks\.slack\.com\/services\/\S+$/, "must be a Slack incoming webhook URL");

const pct = (def: number) => z.coerce.number().int().min(1).max(100).default(def);

/** "50,75,90" → [50, 75, 90] (sorted, unique, 1-99). */
const ThresholdsSchema = z
  .string()
  .trim()
  .default("50,75,90")
  .transform((v, ctx) => {
    const nums = v
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map(Number);
    if (nums.length === 0 || nums.some((n) => !Number.isInteger(n) || n < 1 || n > 99)) {
      ctx.addIssue({ code: "custom", message: "must be comma-separated integers from 1 to 99" });
      return z.NEVER;
    }
    return [...new Set(nums)].sort((a, b) => a - b);
  });

const AppIdList = z
  .string()
  .trim()
  .default("")
  .transform((v, ctx) => {
    const ids = v
      .split(/[,\s]+/)
      .filter(Boolean)
      .map(Number);
    if (ids.some((n) => !Number.isInteger(n) || n < 1 || n > 2_147_483_647)) {
      ctx.addIssue({ code: "custom", message: "must be comma-separated Steam AppIDs" });
      return z.NEVER;
    }
    return [...new Set(ids)];
  });

export interface UpcomingSale {
  name: string;
  startsAt: number;
  endsAt: number | null;
}

/** "Winter Sale|2026-12-18T18:00:00Z|2027-01-02T18:00:00Z; Next Fest|2027-02-02T18:00:00Z" */
const SalesSchema = z
  .string()
  .trim()
  .default("")
  .transform((v, ctx): UpcomingSale[] => {
    const out: UpcomingSale[] = [];
    for (const entry of v.split(";").filter((e) => e.trim())) {
      const [name, start, end] = entry.split("|").map((s) => s.trim());
      const startsAt = Date.parse(start ?? "");
      const endsAt = end ? Date.parse(end) : null;
      if (!name || Number.isNaN(startsAt) || (endsAt !== null && Number.isNaN(endsAt))) {
        ctx.addIssue({ code: "custom", message: "must be Name|startISO[|endISO];..." });
        return z.NEVER;
      }
      out.push({ name, startsAt, endsAt });
    }
    return out;
  });

const FEATURE_NAMES = [
  "wishlist_discount",
  "wishlist_release",
  "top_deals",
  "free_to_keep",
  "historical_low",
  "digest",
  "upcoming_sale",
  "manual_watch",
] as const;
export type SteamFeatureName = (typeof FEATURE_NAMES)[number];

const SteamSchema = z.object({
  STEAM_ENABLED: BoolSchema.default(false),
  STEAM_ID64: z
    .string()
    .trim()
    .regex(/^7656119\d{10}$/, "must be a 17-digit SteamID64 starting with 7656119")
    .optional(),
  STEAM_REGION: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/, "must be a 2-letter country code")
    .default("IN"),
  STEAM_CURRENCY: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/, "must be a 3-letter ISO currency")
    .default("INR"),
  STEAM_POLL_INTERVAL_MINUTES: z.coerce.number().int().min(15).max(1440).default(15),
  STEAM_WISHLIST_MIN_DISCOUNT: pct(1),
  STEAM_TOP_DEALS_MIN_DISCOUNT: pct(50),
  STEAM_DISCOUNT_THRESHOLDS: ThresholdsSchema,
  STEAM_DEALS_DIGEST_HOUR: z.coerce.number().int().min(0).max(23).default(20),
  /** Original price (in USD) from which a top-seller counts as "AAA"; 0 disables the label. */
  STEAM_AAA_MIN_USD: z.coerce.number().min(0).max(1000).default(40),
  STEAM_WATCH_APPIDS: AppIdList,
  STEAM_UPCOMING_SALES: SalesSchema,
  /** Comma-separated feature names to switch off. */
  STEAM_DISABLED_FEATURES: z
    .string()
    .trim()
    .default("")
    .transform((v, ctx) => {
      const names = v
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const bad = names.filter((n) => !(FEATURE_NAMES as readonly string[]).includes(n));
      if (bad.length > 0) {
        ctx.addIssue({
          code: "custom",
          message: `unknown feature(s); known: ${FEATURE_NAMES.join(", ")}`,
        });
        return z.NEVER;
      }
      return new Set(names as SteamFeatureName[]);
    }),
  STEAM_WEB_API_KEY: z.string().trim().min(16).optional(),
  STEAM_ITAD_API_KEY: z.string().trim().min(16).optional(),
  STEAM_SLACK_WISHLIST_WEBHOOK_URL: WebhookSchema.optional(),
  STEAM_SLACK_DEALS_WEBHOOK_URL: WebhookSchema.optional(),
  STEAM_SLACK_FREE_GAMES_WEBHOOK_URL: WebhookSchema.optional(),
  // Shared with PSN Pulse (same names, same meaning).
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
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  LOCAL_CURRENCY: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^(?:[A-Z]{3}|NONE)$/, "must be a 3-letter ISO currency code or NONE")
    .default("PKR"),
});

export interface SteamConfig {
  enabled: boolean;
  steamId: string | undefined;
  region: string;
  currency: string;
  pollIntervalMinutes: number;
  wishlistMinDiscount: number;
  topDealsMinDiscount: number;
  thresholds: number[];
  digestHour: number;
  aaaMinUsd: number;
  watchAppIds: number[];
  upcomingSales: UpcomingSale[];
  disabled: Set<SteamFeatureName>;
  webApiKey: string | undefined;
  itadApiKey: string | undefined;
  webhooks: Partial<Record<SteamChannel, string>>;
  timeZone: string;
  logLevel: "debug" | "info" | "warn" | "error";
  /** Home currency for approximate conversions, or null when disabled. */
  localCurrency: string | null;
}

export class SteamConfigError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid Steam configuration:\n - ${issues.join("\n - ")}`);
    this.name = "SteamConfigError";
  }
}

function str(raw: Record<string, unknown>, key: string): string | undefined {
  const v = raw[key];
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

const WEBHOOK_ENV: Record<SteamChannel, keyof z.infer<typeof SteamSchema>> = {
  wishlist: "STEAM_SLACK_WISHLIST_WEBHOOK_URL",
  deals: "STEAM_SLACK_DEALS_WEBHOOK_URL",
  free: "STEAM_SLACK_FREE_GAMES_WEBHOOK_URL",
};

export function loadSteamConfig(raw: Record<string, unknown>): SteamConfig {
  const parsed = SteamSchema.safeParse(
    Object.fromEntries(Object.keys(SteamSchema.shape).map((k) => [k, str(raw, k)])),
  );
  if (!parsed.success) {
    throw new SteamConfigError(
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${redact(i.message)}`),
    );
  }
  const v = parsed.data;
  const issues: string[] = [];

  const webhooks: Partial<Record<SteamChannel, string>> = {};
  for (const ch of STEAM_CHANNELS) {
    const url = v[WEBHOOK_ENV[ch]] as string | undefined;
    if (url) webhooks[ch] = url;
  }

  // Three channels, three webhooks: a shared one would mix notification types, and
  // reusing a PSN webhook would deliver Steam content into a PlayStation channel.
  const psnHooks = new Map<string, string>();
  for (const [key, value] of Object.entries(raw)) {
    if (
      /^SLACK_[A-Z][A-Z0-9]{1,9}_WEBHOOK_URL$/.test(key) &&
      typeof value === "string" &&
      value.trim()
    )
      psnHooks.set(value.trim(), key);
  }
  const seen = new Map<string, SteamChannel>();
  for (const ch of STEAM_CHANNELS) {
    const url = webhooks[ch];
    if (!url) continue;
    const other = seen.get(url);
    if (other)
      issues.push(
        `${WEBHOOK_ENV[ch]}: must differ from ${WEBHOOK_ENV[other]} (one webhook per channel)`,
      );
    seen.set(url, ch);
    const psn = psnHooks.get(url);
    if (psn)
      issues.push(
        `${WEBHOOK_ENV[ch]}: must not reuse ${psn} (Steam must never post to PSN channels)`,
      );
  }

  if (v.STEAM_ENABLED && !v.STEAM_ID64 && v.STEAM_WATCH_APPIDS.length === 0) {
    issues.push("STEAM_ID64: required when STEAM_ENABLED=true (or set STEAM_WATCH_APPIDS)");
  }
  if (issues.length > 0) throw new SteamConfigError(issues);

  return {
    enabled: v.STEAM_ENABLED,
    steamId: v.STEAM_ID64,
    region: v.STEAM_REGION,
    currency: v.STEAM_CURRENCY,
    pollIntervalMinutes: v.STEAM_POLL_INTERVAL_MINUTES,
    wishlistMinDiscount: v.STEAM_WISHLIST_MIN_DISCOUNT,
    topDealsMinDiscount: v.STEAM_TOP_DEALS_MIN_DISCOUNT,
    thresholds: v.STEAM_DISCOUNT_THRESHOLDS,
    digestHour: v.STEAM_DEALS_DIGEST_HOUR,
    aaaMinUsd: v.STEAM_AAA_MIN_USD,
    watchAppIds: v.STEAM_WATCH_APPIDS,
    upcomingSales: v.STEAM_UPCOMING_SALES,
    disabled: v.STEAM_DISABLED_FEATURES,
    webApiKey: v.STEAM_WEB_API_KEY,
    itadApiKey: v.STEAM_ITAD_API_KEY,
    webhooks,
    timeZone: v.TIMEZONE,
    logLevel: v.LOG_LEVEL,
    localCurrency: v.LOCAL_CURRENCY === "NONE" ? null : v.LOCAL_CURRENCY,
  };
}

export const featureOn = (cfg: SteamConfig, f: SteamFeatureName): boolean => !cfg.disabled.has(f);
