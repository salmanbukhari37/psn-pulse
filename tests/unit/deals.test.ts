/**
 * Store deals parsing, region/currency guard and digest formatting
 * (MOCKED HTTP — no Store or Slack request is made).
 */
import { describe, expect, it } from "vitest";
import { loadConfig, type AccountConfig } from "../../src/config/env";
import {
  ALL_DEALS_CATEGORY_ID,
  buildDealsUrl,
  CATEGORY_GRID_HASH,
  dealsMatchCurrency,
  fetchDeals,
  parseDealsResponse,
  parsePercent,
  StoreQueryRotatedError,
  type Deal,
} from "../../src/integrations/store/deals";
import { formatters, MAX_DIGEST_DEALS } from "../../src/notifications/format";
import type { HttpDeps } from "../../src/utils/http";

const cfg = loadConfig({
  TOKEN_ENCRYPTION_KEY: btoa(String.fromCharCode(...new Uint8Array(32))),
  SLACK_US_WEBHOOK_URL: "https://hooks.slack.com/services/T0/BUS/us-secret",
  PSN_US_REGION: "US",
  PSN_US_LOCALE: "en-US",
  PSN_US_CURRENCY: "USD",
  SLACK_IN_WEBHOOK_URL: "https://hooks.slack.com/services/T0/BIN/in-secret",
  PSN_IN_REGION: "IN",
  PSN_IN_LOCALE: "en-IN",
  PSN_IN_CURRENCY: "INR",
});
const us = cfg.accounts.find((a) => a.key === "us") as AccountConfig;
const india = cfg.accounts.find((a) => a.key === "in") as AccountConfig;

const product = (id: string, name: string, price: Record<string, unknown> | null) => ({
  __typename: "Product",
  id,
  name,
  platforms: ["PS5"],
  localizedStoreDisplayClassification: "Full Game",
  media: [
    { role: "PREVIEW", type: "VIDEO", url: "https://example.invalid/v.mp4" },
    { role: "MASTER", type: "IMAGE", url: "https://image.api.playstation.com/master.png" },
  ],
  price,
});

const body = (products: unknown[], totalCount = 4505) => ({
  data: { categoryGridRetrieve: { pageInfo: { totalCount, isLast: false }, products } },
});

describe("parseDealsResponse", () => {
  it("keeps only real discounts and maps fields", () => {
    const page = parseDealsResponse(
      body([
        product("UP0001-A", "Discounted", {
          basePrice: "$69.99",
          discountedPrice: "$34.99",
          discountText: "-50%",
          isExclusive: false,
          serviceBranding: ["NONE"],
        }),
        product("UP0001-B", "Full price", {
          basePrice: "$19.99",
          discountedPrice: "$19.99",
          discountText: null,
        }),
        product("UP0001-C", "No price", null),
        product("UP0001-D", "Plus deal", {
          basePrice: "$59.99",
          discountedPrice: "$29.99",
          discountText: "-50%",
          isExclusive: true,
          serviceBranding: ["PS_PLUS"],
        }),
      ]),
    );
    expect(page.totalCount).toBe(4505);
    expect(page.deals.map((d) => d.name)).toEqual(["Discounted", "Plus deal"]);
    expect(page.deals[0]).toMatchObject({
      productId: "UP0001-A",
      originalPrice: "$69.99",
      salePrice: "$34.99",
      percentOff: 50,
      plusOnly: false,
      imageUrl: "https://image.api.playstation.com/master.png",
    });
    expect(page.deals[1]?.plusOnly).toBe(true);
  });

  it("raises StoreQueryRotatedError when Sony rotates the persisted query", () => {
    expect(() =>
      parseDealsResponse({ errors: [{ message: "PersistedQueryNotFound" }], data: null }),
    ).toThrow(StoreQueryRotatedError);
  });

  it("parses percent text", () => {
    expect(parsePercent("-45%")).toBe(45);
    expect(parsePercent("Save 30 %")).toBe(30);
    expect(parsePercent(null)).toBeNull();
  });
});

describe("fetchDeals", () => {
  function mock(status: number, payload: string) {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const deps: HttpDeps = {
      fetch: (input, init) => {
        calls.push({
          url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          headers: Object.fromEntries(new Headers(init?.headers).entries()),
        });
        return Promise.resolve(new Response(payload, { status }));
      },
      sleep: () => Promise.resolve(),
      random: () => 0,
    };
    return { deps, calls };
  }

  it("requests the account's regional store and sends no PSN credentials", async () => {
    const { deps, calls } = mock(
      200,
      JSON.stringify(
        body([
          product("EP1-A", "X", {
            basePrice: "Rs 4,399",
            discountedPrice: "Rs 2,199",
            discountText: "-50%",
          }),
        ]),
      ),
    );
    const page = await fetchDeals({ locale: "en-IN", size: 5 }, deps);
    expect(page.deals[0]?.salePrice).toBe("Rs 2,199");
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.headers["x-psn-store-locale-override"]).toBe("en-IN");
    expect(call?.headers.authorization).toBeUndefined();
    expect(call?.headers.cookie).toBeUndefined();
    const url = new URL(call?.url ?? "");
    expect(url.searchParams.get("operationName")).toBe("categoryGridRetrieve");
    expect(JSON.parse(url.searchParams.get("variables") ?? "{}")).toMatchObject({
      id: ALL_DEALS_CATEGORY_ID,
      pageArgs: { size: 5, offset: 0 },
      sortBy: { name: "sales30", isAscending: false },
    });
    expect(url.searchParams.get("extensions")).toContain(CATEGORY_GRID_HASH);
  });

  it("maps a 'not whitelisted' 400 to StoreQueryRotatedError", async () => {
    const { deps } = mock(400, '{"message":"Query abc not whitelisted"}');
    await expect(fetchDeals({ locale: "en-US" }, deps)).rejects.toBeInstanceOf(
      StoreQueryRotatedError,
    );
  });

  it("falls back to the next known query id when Sony rotates one", async () => {
    const seen: string[] = [];
    const deps: HttpDeps = {
      fetch: (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        seen.push(url);
        if (url.includes("aaaa")) {
          return Promise.resolve(
            new Response('{"message":"Query aaaa not whitelisted"}', { status: 400 }),
          );
        }
        return Promise.resolve(
          Response.json(
            body([
              product("UP1-A", "X", {
                basePrice: "$10.00",
                discountedPrice: "$5.00",
                discountText: "-50%",
              }),
            ]),
          ),
        );
      },
      sleep: () => Promise.resolve(),
      random: () => 0,
    };
    const page = await fetchDeals(
      { locale: "en-US", hashes: ["a".repeat(64), "b".repeat(64)] },
      deps,
    );
    expect(page.hash).toBe("b".repeat(64));
    expect(page.deals).toHaveLength(1);
    expect(seen).toHaveLength(2);
  });

  it("raises StoreQueryRotatedError only when every id is rejected", async () => {
    const { deps, calls } = mock(400, '{"message":"not whitelisted"}');
    await expect(
      fetchDeals({ locale: "en-US", hashes: ["a".repeat(64), "b".repeat(64)] }, deps),
    ).rejects.toBeInstanceOf(StoreQueryRotatedError);
    expect(calls).toHaveLength(2);
  });

  it("rejects malformed locales before any request", async () => {
    const { deps, calls } = mock(200, "{}");
    await expect(fetchDeals({ locale: "en_us" }, deps)).rejects.toThrow(/locale/);
    expect(calls).toHaveLength(0);
  });

  it("builds a deterministic URL", () => {
    expect(buildDealsUrl({ locale: "en-US" })).toBe(buildDealsUrl({ locale: "en-US" }));
  });
});

const deal = (over: Partial<Deal> = {}): Deal => ({
  productId: "UP0102-PPSA30803_00-REREQUIEM0000000",
  name: "Resident Evil <Requiem>",
  platforms: ["PS5"],
  originalPrice: "$69.99",
  salePrice: "$39.89",
  discountText: "-43%",
  percentOff: 43,
  plusOnly: false,
  kind: "Full Game",
  imageUrl: "https://image.api.playstation.com/x.png",
  ...over,
});

describe("dealsMatchCurrency (cross-region guard)", () => {
  it("accepts each store's own currency", () => {
    expect(dealsMatchCurrency([deal()], "USD")).toBe(true);
    expect(
      dealsMatchCurrency([deal({ originalPrice: "Rs 8,999", salePrice: "Rs 4,499" })], "INR"),
    ).toBe(true);
    expect(
      dealsMatchCurrency([deal({ originalPrice: "₹8,999", salePrice: "₹4,499" })], "INR"),
    ).toBe(true);
  });

  it("rejects prices from the other region", () => {
    expect(dealsMatchCurrency([deal()], "INR")).toBe(false);
    expect(
      dealsMatchCurrency([deal({ originalPrice: "Rs 8,999", salePrice: "Rs 4,499" })], "USD"),
    ).toBe(false);
  });

  it("does not guess unknown currencies", () => {
    expect(dealsMatchCurrency([deal()], "EUR")).toBe(false);
  });
});

describe("dealsDigest formatter", () => {
  const at = new Date("2026-12-16T10:00:00Z");

  it("tags the region and links to the account's own regional store", () => {
    const msg = formatters.dealsDigest(
      { account: india, timeZone: "Asia/Karachi" },
      {
        deals: [deal({ originalPrice: "Rs 4,399", salePrice: "Rs 2,199", discountText: "-50%" })],
        totalCount: 4275,
        at,
      },
    );
    const json = JSON.stringify(msg);
    expect(msg.text.startsWith("[IN] 🛒")).toBe(true);
    expect(json).toContain("🇮🇳 IN");
    expect(json).toContain("store.playstation.com/en-in/product/");
    expect(json).not.toContain("/en-us/");
    expect(json).toContain("Rs 2,199");
    expect(json).toContain("4,275");
  });

  it("escapes names, caps the list and attaches thumbnails", () => {
    const many = Array.from({ length: MAX_DIGEST_DEALS + 5 }, (_, i) =>
      deal({ productId: `P${String(i)}` }),
    );
    const msg = formatters.dealsDigest(
      { account: us, timeZone: "Asia/Karachi" },
      { deals: many, totalCount: 4505, at },
    );
    const sections = msg.blocks.filter((b) => b.type === "section");
    expect(sections).toHaveLength(MAX_DIGEST_DEALS);
    expect(msg.blocks.length).toBeLessThanOrEqual(50);
    const first = JSON.stringify(sections[0]);
    expect(first).toContain("Resident Evil &lt;Requiem&gt;");
    expect(first).toContain('"accessory"');
    expect(first).toContain("store.playstation.com/en-us/product/");
    expect(msg.unfurl_links).toBe(false);
  });
});
