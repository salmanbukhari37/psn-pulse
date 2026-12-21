import { describe, expect, it } from "vitest";
import {
  decide,
  saleEventKey,
  EPISODE_END_GRACE_MS,
  type DecideInput,
  type EpisodeState,
} from "../../src/steam/detect";

const NOW = 1_800_000_000_000;
const price = (pct: number, final = 1000 - pct * 10) => ({
  appid: 1,
  currency: "INR",
  initialMinor: 1000,
  finalMinor: pct === 100 ? 0 : final,
  discountPct: pct,
  endsTs: null,
});
const ep = (over: Partial<EpisodeState> = {}): EpisodeState => ({
  seq: 1,
  startedAt: NOW - 1000,
  endsTs: null,
  lowestFinalMinor: 650,
  notifiedFinalMinor: 650,
  notifiedPct: 35,
  ...over,
});
const base = (over: Partial<DecideInput>): DecideInput => ({
  now: NOW,
  audience: "wishlist",
  price: price(35),
  offer: "discount",
  episode: null,
  maxSeq: 0,
  minDiscount: 1,
  thresholds: [50, 75, 90],
  silent: false,
  ...over,
});

describe("decide: sale episodes", () => {
  it("opens an episode and notifies when a sale starts", () => {
    expect(decide(base({}))).toMatchObject({ episode: "open", seq: 1, event: "sale_start" });
  });
  it("is quiet for the same price", () => {
    expect(decide(base({ episode: ep() }))).toMatchObject({ episode: "continue", event: null });
  });
  it("notifies when the price decreases further", () => {
    expect(decide(base({ episode: ep(), price: price(50) }))).toMatchObject({
      event: "price_drop",
      seq: 1,
    });
  });
  it("closes the episode when the discount disappears", () => {
    expect(decide(base({ episode: ep(), price: price(0) }))).toMatchObject({
      episode: "close",
      event: null,
    });
    expect(decide(base({ price: price(0) }))).toMatchObject({ episode: "none", event: null });
  });
  it("a new sale after a closed episode gets the next seq (recurring sale)", () => {
    expect(decide(base({ maxSeq: 1 }))).toMatchObject({
      episode: "open",
      seq: 2,
      event: "sale_start",
    });
  });
  it("rolls over an expired episode even if the price is identical", () => {
    const old = ep({ endsTs: Math.floor((NOW - EPISODE_END_GRACE_MS - 1) / 1000) });
    expect(decide(base({ episode: old }))).toMatchObject({
      episode: "rollover",
      seq: 2,
      event: "sale_start",
    });
    const live = ep({ endsTs: Math.floor((NOW + 3_600_000) / 1000) });
    expect(decide(base({ episode: live }))).toMatchObject({ episode: "continue", event: null });
  });
  it("starts notifying when a sub-minimum discount deepens past the minimum", () => {
    const quiet = decide(base({ price: price(20), minDiscount: 30 }));
    expect(quiet).toMatchObject({ episode: "open", event: null });
    const later = decide(
      base({
        price: price(40),
        minDiscount: 30,
        episode: ep({ notifiedFinalMinor: null, notifiedPct: null }),
      }),
    );
    expect(later).toMatchObject({ episode: "continue", event: "sale_start", seq: 1 });
  });
  it("baseline (silent) records state without an event", () => {
    expect(decide(base({ silent: true }))).toMatchObject({
      event: null,
      markNotifiedSilently: true,
    });
  });
});

describe("decide: deals audience tiers", () => {
  const deals = (pct: number, notifiedPct: number) =>
    decide(
      base({
        audience: "deals",
        minDiscount: 50,
        price: price(pct),
        episode: ep({ notifiedPct, notifiedFinalMinor: 1000 - notifiedPct * 10 }),
      }),
    );
  it("ignores cheaper prices inside the same tier", () => {
    expect(deals(60, 55).event).toBeNull();
  });
  it("notifies on crossing 75% and 90%", () => {
    expect(deals(80, 55).event).toBe("price_drop");
    expect(deals(92, 80).event).toBe("price_drop");
  });
  it("does not notify below the minimum", () => {
    expect(decide(base({ audience: "deals", minDiscount: 50, price: price(40) })).event).toBeNull();
  });
});

describe("decide: free-to-keep", () => {
  const free = (episode: EpisodeState | null) =>
    decide(base({ price: price(100), offer: "free_to_keep", minDiscount: 100, episode }));
  it("notifies once per promotion, regardless of earlier discount notifications", () => {
    expect(free(null).event).toBe("free_to_keep");
    expect(free(ep()).event).toBe("free_to_keep");
    expect(free(ep({ notifiedPct: 100, notifiedFinalMinor: 0 })).event).toBeNull();
  });
});

describe("event keys", () => {
  it("are deterministic and distinguish sale episodes and price levels", () => {
    expect(saleEventKey("sale_start", 1, "IN", 2, 500)).toBe("sale|1|IN|2");
    expect(saleEventKey("price_drop", 1, "IN", 2, 500)).toBe("drop|1|IN|2|500");
    expect(saleEventKey("free_to_keep", 1, "IN", 3, 0)).toBe("free|1|IN|3");
  });
});
