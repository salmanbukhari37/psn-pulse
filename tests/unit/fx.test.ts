/**
 * Exchange rates and PKR conversion (MOCKED HTTP — no request leaves the test).
 */
import { describe, expect, it } from "vitest";
import { loadConfig, type AccountConfig } from "../../src/config/env";
import {
  fetchFxRate,
  formatApprox,
  formatRate,
  FxUnavailableError,
  parseDisplayAmount,
  type FxQuote,
} from "../../src/integrations/fx/rates";
import type { Deal } from "../../src/integrations/store/deals";
import { formatters } from "../../src/notifications/format";
import type { HttpDeps } from "../../src/utils/http";

const base = {
  TOKEN_ENCRYPTION_KEY: btoa(String.fromCharCode(...new Uint8Array(32))),
  PSN_US_REGION: "US",
  PSN_US_LOCALE: "en-US",
  PSN_US_CURRENCY: "USD",
  PSN_IN_REGION: "IN",
  PSN_IN_LOCALE: "en-IN",
  PSN_IN_CURRENCY: "INR",
};
const cfg = loadConfig(base);
const us = cfg.accounts.find((a) => a.key === "us") as AccountConfig;
const india = cfg.accounts.find((a) => a.key === "in") as AccountConfig;

function routes(table: Record<string, { status: number; body: unknown }>) {
  const calls: string[] = [];
  const deps: HttpDeps = {
    fetch: (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      const hit = Object.entries(table).find(([k]) => url.includes(k));
      if (!hit) return Promise.reject(new TypeError("network down"));
      return Promise.resolve(new Response(JSON.stringify(hit[1].body), { status: hit[1].status }));
    },
    sleep: () => Promise.resolve(),
    random: () => 0,
  };
  return { deps, calls };
}

const erApi = (baseCode: string, rates: Record<string, number>) => ({
  result: "success",
  base_code: baseCode,
  time_last_update_utc: "Wed, 16 Dec 2026 00:02:31 +0000",
  rates,
});

describe("config LOCAL_CURRENCY", () => {
  it("defaults to PKR and accepts NONE / lowercase", () => {
    expect(cfg.LOCAL_CURRENCY).toBe("PKR");
    expect(loadConfig({ ...base, LOCAL_CURRENCY: "none" }).LOCAL_CURRENCY).toBe("NONE");
    expect(loadConfig({ ...base, LOCAL_CURRENCY: "aed" }).LOCAL_CURRENCY).toBe("AED");
  });

  it("rejects junk", () => {
    expect(() => loadConfig({ ...base, LOCAL_CURRENCY: "rupees" })).toThrow(/LOCAL_CURRENCY/);
  });
});

describe("fetchFxRate", () => {
  it("uses ExchangeRate-API first", async () => {
    const { deps, calls } = routes({
      "open.er-api.com/v6/latest/USD": {
        status: 200,
        body: erApi("USD", { PKR: 276.84, INR: 92 }),
      },
    });
    const q = await fetchFxRate("usd", "pkr", deps);
    expect(q).toMatchObject({
      base: "USD",
      quote: "PKR",
      rate: 276.84,
      source: "ExchangeRate-API",
    });
    expect(q.updatedAt).toBe("2026-12-16T00:02:31.000Z");
    expect(calls).toHaveLength(1);
  });

  it("falls back to the jsDelivr source when the first fails", async () => {
    const { deps } = routes({
      "open.er-api.com": { status: 503, body: {} },
      "currencies/inr.json": { status: 200, body: { date: "2026-12-15", inr: { pkr: 3.0066 } } },
    });
    const q = await fetchFxRate("INR", "PKR", deps);
    expect(q.rate).toBeCloseTo(3.0066);
    expect(q.source).toMatch(/fawazahmed0/);
  });

  it("rejects missing, zero or negative rates and fails clearly when all sources fail", async () => {
    const { deps } = routes({
      "open.er-api.com": { status: 200, body: erApi("USD", { INR: 92 }) },
      "currencies/usd.json": { status: 200, body: { usd: { pkr: -1 } } },
    });
    await expect(fetchFxRate("USD", "PKR", deps)).rejects.toBeInstanceOf(FxUnavailableError);
  });

  it("does not request anything for invalid codes or same currency", async () => {
    const { deps, calls } = routes({});
    await expect(fetchFxRate("US$", "PKR", deps)).rejects.toThrow(/Invalid/);
    expect((await fetchFxRate("PKR", "PKR", deps)).rate).toBe(1);
    expect(calls).toHaveLength(0);
  });
});

describe("price parsing and formatting", () => {
  it("parses Store display prices from both storefronts", () => {
    expect(parseDisplayAmount("$49.99")).toBe(49.99);
    expect(parseDisplayAmount("Rs 4,499")).toBe(4499);
    expect(parseDisplayAmount("₹1,04,999")).toBe(104999);
    expect(parseDisplayAmount("Free")).toBeNull();
  });

  it("formats with the ISO code, never the ambiguous 'Rs'", () => {
    expect(formatApprox(13839.2, "PKR")).toBe("PKR 13,839");
    const q = (base: string, rate: number): FxQuote => ({
      base,
      quote: "PKR",
      rate,
      updatedAt: null,
      source: "x",
      sourceUrl: "https://example.invalid",
    });
    expect(formatRate(q("USD", 276.8414))).toBe("1 USD = 276.84 PKR");
    expect(formatRate(q("INR", 3.00659))).toBe("1 INR = 3.007 PKR");
  });
});

describe("dealsDigest with PKR", () => {
  const deal: Deal = {
    productId: "EP0102-PPSA31246_00-REREQUIEM0000000",
    name: "Resident Evil Requiem",
    platforms: ["PS5"],
    originalPrice: "Rs 4,399",
    salePrice: "Rs 2,199",
    discountText: "-50%",
    percentOff: 50,
    plusOnly: false,
    kind: "Full Game",
    imageUrl: null,
  };
  const inrPkr: FxQuote = {
    base: "INR",
    quote: "PKR",
    rate: 3,
    updatedAt: "2026-12-16T00:02:31.000Z",
    source: "ExchangeRate-API",
    sourceUrl: "https://www.exchangerate-api.com",
  };
  const at = new Date("2026-12-16T10:00:00Z");

  it("shows the rate, attribution and approximate PKR price", () => {
    const msg = formatters.dealsDigest(
      { account: india, timeZone: "Asia/Karachi" },
      { deals: [deal], totalCount: 1, at, fx: inrPkr },
    );
    const json = JSON.stringify(msg);
    expect(json).toContain("1 INR = 3.000 PKR");
    expect(json).toContain("≈ PKR 6,597");
    expect(json).toContain("exchangerate-api.com");
    expect(json).toContain("approximate");
    expect(msg.text).toContain("≈ PKR 6,597");
  });

  it("ignores a rate whose base is not the account's currency", () => {
    const msg = formatters.dealsDigest(
      { account: us, timeZone: "Asia/Karachi" },
      {
        deals: [{ ...deal, originalPrice: "$69.99", salePrice: "$39.89" }],
        totalCount: 1,
        at,
        fx: inrPkr,
      },
    );
    const json = JSON.stringify(msg);
    expect(json).not.toContain("PKR");
  });
});
