import { describe, expect, it } from "vitest";
import { accountBlocker, ConfigError, discoverAccountIds, loadConfig } from "../../src/config/env";

const KEY = btoa(String.fromCharCode(...new Uint8Array(32)));
const NPSSO_US = "a1".repeat(32);
const NPSSO_IN = "b2".repeat(32);
const HOOK_US = "https://hooks.slack.com/services/T0/BUS/us-secret";
const HOOK_IN = "https://hooks.slack.com/services/T0/BIN/in-secret";

const base = {
  TOKEN_ENCRYPTION_KEY: KEY,
  PSN_US_NPSSO: NPSSO_US,
  SLACK_US_WEBHOOK_URL: HOOK_US,
  PSN_US_REGION: "US",
  PSN_US_LOCALE: "en-US",
  PSN_US_CURRENCY: "USD",
  PSN_IN_NPSSO: NPSSO_IN,
  SLACK_IN_WEBHOOK_URL: HOOK_IN,
  PSN_IN_REGION: "IN",
  PSN_IN_LOCALE: "en-IN",
  PSN_IN_CURRENCY: "INR",
};

describe("loadConfig (multi-account)", () => {
  it("discovers both accounts with their own region, locale, currency and secrets", () => {
    const cfg = loadConfig(base);
    expect(cfg.accounts.map((a) => a.key)).toEqual(["in", "us"]);
    const us = cfg.accounts.find((a) => a.key === "us");
    const india = cfg.accounts.find((a) => a.key === "in");
    expect(us).toMatchObject({
      region: "US",
      locale: "en-US",
      currency: "USD",
      npsso: NPSSO_US,
      slackWebhookUrl: HOOK_US,
      enabled: true,
    });
    expect(india).toMatchObject({
      region: "IN",
      locale: "en-IN",
      currency: "INR",
      npsso: NPSSO_IN,
      slackWebhookUrl: HOOK_IN,
      enabled: true,
    });
    expect(cfg.TIMEZONE).toBe("Asia/Karachi");
    expect(cfg.POLL_INTERVAL_MINUTES).toBe(3);
  });

  it("supports a future third account by configuration alone", () => {
    expect(discoverAccountIds({ ...base, PSN_JP_REGION: "JP" })).toEqual(["IN", "JP", "US"]);
  });

  it("supports disabling an account", () => {
    const cfg = loadConfig({ ...base, PSN_IN_ENABLED: "false" });
    const india = cfg.accounts.find((a) => a.key === "in");
    expect(india?.enabled).toBe(false);
    expect(india && accountBlocker(india)).toBe("disabled");
  });

  it("treats empty strings as unset; an account without NPSSO is still valid config", () => {
    const cfg = loadConfig({ ...base, PSN_IN_NPSSO: "" });
    expect(cfg.accounts.find((a) => a.key === "in")?.npsso).toBeUndefined();
  });

  it("accepts the raw JSON body from the ssocookie page", () => {
    const cfg = loadConfig({ ...base, PSN_US_NPSSO: `{"npsso":"${NPSSO_US}"}` });
    expect(cfg.accounts.find((a) => a.key === "us")?.npsso).toBe(NPSSO_US);
  });

  it("rejects two accounts sharing one webhook (cross-channel leakage)", () => {
    expect(() => loadConfig({ ...base, SLACK_IN_WEBHOOK_URL: HOOK_US })).toThrow(/must differ/);
  });

  it("requires region/locale/currency per account", () => {
    expect(() => loadConfig({ ...base, PSN_IN_CURRENCY: "" })).toThrow(/PSN_IN_CURRENCY/);
  });

  it("never echoes invalid secret values in errors", () => {
    const secret = "https://hooks.slack.com/wrong/zzzzSECRETzzzz";
    try {
      loadConfig({ ...base, SLACK_US_WEBHOOK_URL: secret, TIMEZONE: "Mars/Base" });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as Error).message).toContain("SLACK_US_WEBHOOK_URL");
      expect((err as Error).message).toContain("TIMEZONE");
      expect((err as Error).message).not.toContain("zzzzSECRETzzzz");
    }
  });
});
