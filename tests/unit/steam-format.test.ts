import { describe, expect, it } from "vitest";
import {
  baselineMessage,
  dealMessage,
  digestMessage,
  noticeMessage,
  testMessage,
} from "../../src/steam/format";

const ctx = {
  region: "IN",
  currency: "INR",
  fx: {
    base: "INR",
    quote: "PKR",
    rate: 3.1,
    updatedAt: null,
    source: "ExchangeRate-API",
    sourceUrl: "",
  },
};
const price = {
  appid: 1245620,
  currency: "INR",
  initialMinor: 359_900,
  finalMinor: 233_900,
  discountPct: 35,
  endsTs: 1_800_000_000,
};

describe("dealMessage", () => {
  const msg = dealMessage(
    "sale_start",
    {
      appid: 1245620,
      name: "ELDEN RING",
      imageUrl: "https://shared.akamai.steamstatic.com/a.jpg",
      price,
    },
    ctx,
  );
  const json = JSON.stringify(msg);

  it("contains every required fact", () => {
    for (const needle of [
      "ELDEN RING",
      "₹3,599",
      "₹2,339",
      "−35%",
      "₹1,260",
      "PKR",
      "Fri, Jan 15, 1:00 PM PKT", // 1800000000 = 2027-01-15 08:00 UTC
      "store.steampowered.com/app/1245620/",
      "🇮🇳 IN",
      "approximate",
    ]) {
      expect(json).toContain(needle);
    }
    expect(msg.text).toContain("ELDEN RING");
  });

  it("uses Block Kit with a header, cover image, fields and a link button", () => {
    const types = msg.blocks?.map((b) => b.type);
    expect(types).toEqual(["header", "section", "image", "section", "actions", "context"]);
  });

  it("omits optional facts it does not have", () => {
    const bare = JSON.stringify(
      dealMessage(
        "sale_start",
        { appid: 1, name: "X", imageUrl: null, price: { ...price, endsTs: null } },
        { ...ctx, fx: null },
      ),
    );
    expect(bare).not.toContain("<!date^");
    expect(bare).not.toContain("PKR");
    expect(bare).not.toContain('"image"');
    expect(bare).not.toContain("Historical low");
  });

  it("renders a historical-low indicator only when verified data is supplied", () => {
    const at = JSON.stringify(
      dealMessage(
        "sale_start",
        {
          appid: 1,
          name: "X",
          imageUrl: null,
          price,
          historicalLow: { lowMinor: 233_900, shop: "Steam", at: null, atLow: true },
        },
        ctx,
      ),
    );
    expect(at).toContain("🏆 Historical low");
    const above = JSON.stringify(
      dealMessage(
        "sale_start",
        {
          appid: 1,
          name: "X",
          imageUrl: null,
          price,
          historicalLow: { lowMinor: 100_000, shop: null, at: null, atLow: false },
        },
        ctx,
      ),
    );
    expect(above).not.toContain("🏆");
    expect(above).toContain("All-time low");
  });

  it("renders free-to-keep offers distinctly", () => {
    const m = dealMessage(
      "free_to_keep",
      {
        appid: 1,
        name: "Free Game",
        imageUrl: null,
        price: { ...price, finalMinor: 0, discountPct: 100 },
      },
      ctx,
    );
    expect(m.text).toContain("FREE to keep");
    expect(JSON.stringify(m)).toContain("Free to keep");
  });

  it("escapes Slack control characters in game titles", () => {
    const m = JSON.stringify(
      dealMessage("sale_start", { appid: 1, name: "<!channel> & Co", imageUrl: null, price }, ctx),
    );
    expect(m).not.toContain("<!channel>");
    expect(m).toContain("&lt;!channel&gt; &amp; Co");
  });

  it("rejects non-https / unsafe cover URLs", () => {
    const m = JSON.stringify(
      dealMessage(
        "sale_start",
        { appid: 1, name: "X", imageUrl: "javascript:alert(1)", price },
        ctx,
      ),
    );
    expect(m).not.toContain("javascript");
  });

  it("keeps header and field text within Slack's limits", () => {
    const m = dealMessage(
      "sale_start",
      { appid: 1, name: "N".repeat(500), imageUrl: null, price },
      ctx,
    );
    const header = m.blocks?.[0] as unknown as { text: { text: string } };
    expect(header.text.text.length).toBeLessThanOrEqual(150);
    expect(m.text.length).toBeLessThan(200);
  });
});

describe("other messages", () => {
  it("digest lists rows and stays within the section limit", () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({
      appid: i + 1,
      name: `Game ${String(i)}`,
      price,
      rank: i + 1,
      onWishlist: i === 0,
    }));
    const m = digestMessage(rows, "2026-12-21", ctx);
    expect(m.text).toContain("(10)");
    const section = m.blocks?.[1] as unknown as { text: { text: string } };
    expect(section.text.text.length).toBeLessThan(3000);
    expect(section.text.text).toContain("⭐ wishlist");
  });
  it("notice and test messages carry the region", () => {
    expect(noticeMessage("t", "b", ctx).text).toContain("[IN]");
    expect(testMessage("steam-deals", ctx).text).toContain("#steam-deals");
  });
});

describe("baselineMessage", () => {
  it("shows the home-currency estimate and the rate for every listed game", () => {
    const row = {
      appid: 1,
      name: "Game",
      price: {
        appid: 1,
        currency: ctx.currency,
        initialMinor: 98900,
        finalMinor: 14800,
        discountPct: 85,
        endsTs: null,
      },
      rank: null,
      onWishlist: true,
    };
    const m = baselineMessage({ total: 2, onSale: 1, best: [row] }, ctx);
    const text = JSON.stringify(m.blocks);
    expect(text).toContain(ctx.fx.quote);
    expect(text).toContain("≈");
    expect(text).toContain("Rate used");
    expect(text).toContain("~₹989~");
  });
});
