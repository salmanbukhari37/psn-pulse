import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  approxHome,
  classifyOffer,
  CurrencyMismatchError,
  formatMoney,
  parsePriceOverviews,
  tierOf,
  coverUrl,
  SteamParseError,
  normalisePrice,
} from "../../src/steam/pricing";

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(resolve(import.meta.dirname, "../fixtures", name), "utf8"));

describe("parsePriceOverviews (live response shape)", () => {
  const snaps = parsePriceOverviews(fixture("steam-appdetails-live.json"), "INR");

  it("parses discounted prices in minor units and skips free-to-play / failed apps", () => {
    expect(snaps.map((s) => s.appid).sort()).toEqual([24010, 844890]);
    expect(snaps.find((s) => s.appid === 24010)).toMatchObject({
      currency: "INR",
      initialMinor: 130000,
      finalMinor: 26000,
      discountPct: 80,
    });
  });

  it("forces the final price of a 100% promotion to 0 (Steam reports the undiscounted price)", () => {
    expect(snaps.find((s) => s.appid === 844890)).toMatchObject({
      finalMinor: 0,
      discountPct: 100,
    });
  });

  it("rejects a silent USD fallback instead of substituting US prices for Indian prices", () => {
    expect(() => parsePriceOverviews(fixture("steam-appdetails-usd-fallback.json"), "INR")).toThrow(
      CurrencyMismatchError,
    );
    expect(() => parsePriceOverviews(fixture("steam-appdetails-usd-fallback.json"), "INR")).toThrow(
      /expected INR/,
    );
  });

  it("rejects an unexpected response shape", () => {
    expect(() => parsePriceOverviews(null, "INR")).toThrow(SteamParseError);
    expect(() => parsePriceOverviews([], "INR")).toThrow(SteamParseError);
  });

  it("ignores malformed entries", () => {
    const out = parsePriceOverviews(
      {
        "1": {
          success: true,
          data: {
            price_overview: { currency: "INR", initial: "x", final: 1, discount_percent: 5 },
          },
        },
      },
      "INR",
    );
    expect(out).toEqual([]);
  });
});

describe("normalisePrice", () => {
  const base = { appid: 1, currency: "INR" };
  it("drops a 'discount' that saves nothing", () => {
    expect(normalisePrice({ ...base, initial: 1000, final: 1000, pct: 20 }).discountPct).toBe(0);
  });
  it("derives a missing percentage", () => {
    expect(normalisePrice({ ...base, initial: 1000, final: 500, pct: 0 }).discountPct).toBe(50);
  });
  it("keeps the expiry only while discounted", () => {
    expect(normalisePrice({ ...base, initial: 1000, final: 500, pct: 50, endsTs: 99 }).endsTs).toBe(
      99,
    );
    expect(
      normalisePrice({ ...base, initial: 1000, final: 1000, pct: 0, endsTs: 99 }).endsTs,
    ).toBeNull();
  });
});

describe("classifyOffer (free-to-keep vs free-to-play)", () => {
  const snap = (pct: number, initial = 100_000) => ({
    appid: 1,
    currency: "INR",
    initialMinor: initial,
    finalMinor: pct === 100 ? 0 : Math.round(initial * (1 - pct / 100)),
    discountPct: pct,
    endsTs: null,
  });
  it("100% off a paid game is free-to-keep", () => {
    expect(classifyOffer(snap(100), { isFree: false, appType: 0 })).toBe("free_to_keep");
  });
  it("a permanently free-to-play app is never an offer", () => {
    expect(classifyOffer(snap(100), { isFree: true, appType: 0 })).toBe("none");
    expect(classifyOffer(snap(0, 0), { isFree: true, appType: 0 })).toBe("none");
  });
  it("DLC and unknown types are not announced as free games", () => {
    expect(classifyOffer(snap(100), { isFree: false, appType: 4 })).toBe("none");
    expect(classifyOffer(snap(100), null)).toBe("none");
    expect(classifyOffer(snap(100), { isFree: false, appType: null })).toBe("none");
  });
  it("1-99% off is a discount; no discount is none", () => {
    expect(classifyOffer(snap(35), { isFree: false, appType: 0 })).toBe("discount");
    expect(classifyOffer(snap(0), { isFree: false, appType: 0 })).toBe("none");
  });
});

describe("helpers", () => {
  it("tiers follow the configured thresholds", () => {
    expect(tierOf(49, [50, 75, 90])).toBe(0);
    expect(tierOf(50, [50, 75, 90])).toBe(1);
    expect(tierOf(89, [50, 75, 90])).toBe(2);
    expect(tierOf(100, [50, 75, 90])).toBe(3);
  });
  it("formats money with the store currency and region", () => {
    expect(formatMoney(233_900, "INR", "IN")).toBe("₹2,339");
    expect(formatMoney(233_950, "INR", "IN")).toBe("₹2,339.50");
    expect(formatMoney(5_999, "USD", "US")).toBe("$59.99");
  });
  it("converts approximately to the home currency, and to nothing without a rate", () => {
    const fx = {
      base: "INR",
      quote: "PKR",
      rate: 3.1,
      updatedAt: null,
      source: "t",
      sourceUrl: "",
    };
    expect(approxHome(100_000, fx)).toBe("≈ PKR 3,100");
    expect(approxHome(100_000, null)).toBeNull();
  });
  it("builds cover URLs only from the Steam asset CDN", () => {
    expect(
      coverUrl({ asset_url_format: "steam/apps/1/${FILENAME}?t=1", header: "header.jpg" }),
    ).toBe("https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1/header.jpg?t=1");
    expect(coverUrl({ asset_url_format: "../../evil/${FILENAME}>", header: "x" })).toBeNull();
    expect(coverUrl(undefined)).toBeNull();
  });
});
