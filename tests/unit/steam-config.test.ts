import { describe, expect, it } from "vitest";
import { discoverAccountIds, loadConfig } from "../../src/config/env";
import { loadSteamConfig, SteamConfigError } from "../../src/steam/config";
import { clearRegisteredSecrets, redact } from "../../src/security/redact";
import { registerSteamSecrets } from "../../src/steam/scheduler";
import { HOOKS, PSN_HOOK_US, STEAM_ENV } from "../helpers/steam-env";

describe("loadSteamConfig", () => {
  it("applies the documented defaults and is disabled unless enabled", () => {
    const cfg = loadSteamConfig({});
    expect(cfg).toMatchObject({
      enabled: false,
      region: "IN",
      currency: "INR",
      pollIntervalMinutes: 15,
      wishlistMinDiscount: 1,
      topDealsMinDiscount: 50,
      digestHour: 20,
      thresholds: [50, 75, 90],
      localCurrency: "PKR",
    });
    expect(cfg.webApiKey).toBeUndefined();
    expect(cfg.itadApiKey).toBeUndefined();
  });

  it("treats empty .env values as unset (API keys are optional)", () => {
    const cfg = loadSteamConfig({ ...STEAM_ENV, STEAM_WEB_API_KEY: "", STEAM_ITAD_API_KEY: "  " });
    expect(cfg.enabled).toBe(true);
    expect(cfg.webApiKey).toBeUndefined();
  });

  it("requires a SteamID64 (or manual AppIDs) when enabled", () => {
    expect(() => loadSteamConfig({ STEAM_ENABLED: "true" })).toThrow(/STEAM_ID64/);
    expect(
      loadSteamConfig({ STEAM_ENABLED: "true", STEAM_WATCH_APPIDS: "10, 20" }).watchAppIds,
    ).toEqual([10, 20]);
  });

  it.each([
    ["STEAM_ID64", "12345"],
    ["STEAM_REGION", "India"],
    ["STEAM_CURRENCY", "RUPEES"],
    ["STEAM_POLL_INTERVAL_MINUTES", "7"],
    ["STEAM_WISHLIST_MIN_DISCOUNT", "0"],
    ["STEAM_TOP_DEALS_MIN_DISCOUNT", "101"],
    ["STEAM_DEALS_DIGEST_HOUR", "24"],
    ["STEAM_DISCOUNT_THRESHOLDS", "50,abc"],
    ["STEAM_WATCH_APPIDS", "x"],
    ["STEAM_DISABLED_FEATURES", "nope"],
    ["STEAM_UPCOMING_SALES", "Sale|notadate"],
    ["STEAM_SLACK_DEALS_WEBHOOK_URL", "https://example.com/hook"],
  ])("rejects an invalid %s without echoing its value", (key, value) => {
    let msg = "";
    try {
      loadSteamConfig({ ...STEAM_ENV, [key]: value });
    } catch (err) {
      expect(err).toBeInstanceOf(SteamConfigError);
      msg = (err as Error).message;
    }
    expect(msg).toContain(key);
    expect(msg).not.toContain(value);
  });

  it("parses thresholds, upcoming sales and disabled features", () => {
    const cfg = loadSteamConfig({
      ...STEAM_ENV,
      STEAM_DISCOUNT_THRESHOLDS: "90, 50,75,50",
      STEAM_UPCOMING_SALES:
        "Winter Sale|2026-12-18T18:00:00Z|2027-01-02T18:00:00Z;Fest|2027-02-02T18:00:00Z",
      STEAM_DISABLED_FEATURES: "digest, historical_low",
    });
    expect(cfg.thresholds).toEqual([50, 75, 90]);
    expect(cfg.upcomingSales).toHaveLength(2);
    expect(cfg.upcomingSales[1]?.endsAt).toBeNull();
    expect([...cfg.disabled]).toEqual(["digest", "historical_low"]);
  });

  it("requires three different webhooks", () => {
    expect(() =>
      loadSteamConfig({ ...STEAM_ENV, STEAM_SLACK_DEALS_WEBHOOK_URL: HOOKS.wishlist }),
    ).toThrow(/must differ from STEAM_SLACK_WISHLIST_WEBHOOK_URL/);
  });

  it("refuses a Steam webhook that is also a PSN webhook", () => {
    expect(() => loadSteamConfig({ ...STEAM_ENV, SLACK_US_WEBHOOK_URL: HOOKS.free })).toThrow(
      /must not reuse SLACK_US_WEBHOOK_URL/,
    );
    expect(loadSteamConfig({ ...STEAM_ENV, SLACK_US_WEBHOOK_URL: PSN_HOOK_US }).enabled).toBe(true);
  });
});

describe("PSN isolation", () => {
  const PSN_ENV = {
    TOKEN_ENCRYPTION_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
    PSN_US_NPSSO: "U".repeat(64),
    SLACK_US_WEBHOOK_URL: PSN_HOOK_US,
    PSN_US_REGION: "US",
    PSN_US_LOCALE: "en-US",
    PSN_US_CURRENCY: "USD",
  };

  it("Steam variables can never register PSN accounts", () => {
    const withSteam = { ...PSN_ENV, ...STEAM_ENV, STEAM_WEB_API_KEY: "k".repeat(32) };
    expect(discoverAccountIds(withSteam)).toEqual(["US"]);
    expect(loadConfig(withSteam).accounts.map((a) => a.key)).toEqual(["us"]);
    // names that LOOK like account keys are still ignored when they carry the STEAM_ prefix
    expect(
      discoverAccountIds({ STEAM_SLACK_US_WEBHOOK_URL: HOOKS.wishlist, STEAM_PSN_IN_NPSSO: "x" }),
    ).toEqual([]);
  });

  it("PSN configuration is unchanged by Steam variables", () => {
    expect(loadConfig({ ...PSN_ENV, ...STEAM_ENV })).toEqual(loadConfig(PSN_ENV));
  });
});

describe("secret redaction", () => {
  it("scrubs Steam/ITAD keys and Steam webhooks from logs", () => {
    clearRegisteredSecrets();
    const cfg = loadSteamConfig({
      ...STEAM_ENV,
      STEAM_WEB_API_KEY: "STEAMKEY0123456789ABCDEF",
      STEAM_ITAD_API_KEY: "ITADKEY0123456789abcdef",
    });
    registerSteamSecrets(cfg);
    const line = `GET https://api.steampowered.com/x?key=STEAMKEY0123456789ABCDEF itad=ITADKEY0123456789abcdef ${HOOKS.deals}`;
    const out = redact(line);
    expect(out).not.toContain("STEAMKEY0123456789ABCDEF");
    expect(out).not.toContain("ITADKEY0123456789abcdef");
    expect(out).not.toContain("steam-deals-secret");
    expect(redact("https://x.test/?a=1&key=SOMEOTHERKEY123")).not.toContain("SOMEOTHERKEY123");
    clearRegisteredSecrets();
  });
});
