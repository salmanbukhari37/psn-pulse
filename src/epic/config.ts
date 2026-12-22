/**
 * Epic Pulse configuration. Every key starts with EPIC_, which the PSN account
 * discovery regex can never match. Values are never echoed in error messages.
 */
import { z } from "zod";
import { redact } from "../security/redact";

const EpicSchema = z.object({
  /** Kill switch. */
  EPIC_ENABLED: z.enum(["true", "false"]).default("true"),
  EPIC_REGION: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/, "must be a 2-letter country code")
    .default("PK"),
  EPIC_SLACK_FREE_GAMES_WEBHOOK_URL: z
    .string({ error: "is required" })
    .trim()
    .regex(/^https:\/\/hooks\.slack\.com\/services\/\S+$/, "must be a Slack incoming webhook URL"),
});

export interface EpicConfig {
  enabled: boolean;
  region: string;
  webhookUrl: string;
}

export class EpicConfigError extends Error {
  constructor(issues: string[]) {
    super(`Invalid Epic configuration:\n - ${issues.join("\n - ")}`);
    this.name = "EpicConfigError";
  }
}

export function loadEpicConfig(raw: Record<string, unknown>): EpicConfig {
  const parsed = EpicSchema.safeParse(
    Object.fromEntries(
      Object.keys(EpicSchema.shape).map((k) => {
        const v = raw[k];
        return [k, typeof v === "string" && v.trim() !== "" ? v.trim() : undefined];
      }),
    ),
  );
  if (!parsed.success) {
    throw new EpicConfigError(
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${redact(i.message)}`),
    );
  }
  const v = parsed.data;
  // Reusing a PSN or Steam webhook would post Epic games into the wrong channel.
  for (const [key, value] of Object.entries(raw)) {
    if (
      /^(?:STEAM_)?SLACK_\w+_WEBHOOK_URL$/.test(key) &&
      typeof value === "string" &&
      value.trim() === v.EPIC_SLACK_FREE_GAMES_WEBHOOK_URL
    ) {
      throw new EpicConfigError([`EPIC_SLACK_FREE_GAMES_WEBHOOK_URL: must not reuse ${key}`]);
    }
  }
  return {
    enabled: v.EPIC_ENABLED === "true",
    region: v.EPIC_REGION,
    webhookUrl: v.EPIC_SLACK_FREE_GAMES_WEBHOOK_URL,
  };
}
