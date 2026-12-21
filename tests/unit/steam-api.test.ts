import { describe, expect, it } from "vitest";
import { SteamClient } from "../../src/steam/api";
import { ItadClient } from "../../src/steam/itad";
import { SteamRouter } from "../../src/steam/router";
import { HttpError, requestUrl } from "../../src/utils/http";
import { SteamParseError, CurrencyMismatchError } from "../../src/steam/pricing";
import { FakeSteam } from "../helpers/fake-steam";
import { HOOKS } from "../helpers/steam-env";

const client = (f: FakeSteam, currency = "INR") => new SteamClient(f.deps(), "IN", currency);

describe("SteamClient", () => {
  it("returns wishlist entries, and treats {response:{}} as empty/private", async () => {
    const f = new FakeSteam();
    f.wishlist = [10, 20];
    expect((await client(f).getWishlist("76561198000000001")).items.map((i) => i.appid)).toEqual([
      10, 20,
    ]);
    f.wishlist = null;
    expect(await client(f).getWishlist("76561198000000001")).toEqual({ items: [], empty: true });
  });

  it("sends the optional Web API key only when configured", async () => {
    const urls: string[] = [];
    const f = new FakeSteam();
    const spy = f.deps();
    const c = (key?: string) =>
      new SteamClient(
        { ...spy, fetch: (i, n) => (urls.push(requestUrl(i)), spy.fetch(i, n)) },
        "IN",
        "INR",
        key,
      );
    await c().getWishlist("76561198000000001");
    await c("K".repeat(32)).getWishlist("76561198000000001");
    expect(urls[0]).not.toContain("key=");
    expect(urls[1]).toContain("key=");
  });

  it("requests the configured region and validates the returned currency", async () => {
    const f = new FakeSteam();
    f.setApp(1, { name: "A" });
    f.sale(1, 100_000, 20);
    expect((await client(f).getPrices([1]))[0]).toMatchObject({ discountPct: 20, currency: "INR" });
    f.currency = "USD";
    await expect(client(f).getPrices([1])).rejects.toBeInstanceOf(CurrencyMismatchError);
    expect(f.calls.some((c) => c.includes("appdetails"))).toBe(true);
  });

  it("surfaces HTTP failures and malformed payloads as typed errors", async () => {
    const f = new FakeSteam();
    f.failStore = 404;
    await expect(client(f).getTopSellers()).rejects.toBeInstanceOf(HttpError);
    const bad = new SteamClient(
      { ...f.deps(), fetch: () => Promise.resolve(new Response("<html>", { status: 200 })) },
      "IN",
      "INR",
    );
    await expect(bad.getTopSellers()).rejects.toBeInstanceOf(SteamParseError);
  });

  it("gives up after bounded retries on 5xx, sleeping with backoff in between", async () => {
    const f = new FakeSteam();
    f.failStore = 503;
    const sleeps: number[] = [];
    const c = new SteamClient(
      { ...f.deps(), sleep: (ms) => (sleeps.push(ms), Promise.resolve()) },
      "IN",
      "INR",
    );
    await expect(c.getWishlist("76561198000000001")).rejects.toBeInstanceOf(HttpError);
    expect(sleeps).toHaveLength(2); // 3 attempts
    expect(f.hostCalls("api.steampowered.com")).toBe(3);
  });

  it("does not wait for an unreasonably long Retry-After", async () => {
    const f = new FakeSteam();
    f.failStore = 429;
    f.retryAfter = "3600";
    const err = await client(f)
      .getWishlist("76561198000000001")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).retryAfterMs).toBe(3_600_000);
    expect(f.hostCalls("api.steampowered.com")).toBe(1);
  });

  it("parses top sellers with ranks, covers and sale expiry", async () => {
    const f = new FakeSteam();
    f.setApp(5, { name: "Top", endsTs: 1_800_000_000 });
    f.sale(5, 100_000, 50);
    f.tops = [5];
    const [t] = await client(f).getTopSellers();
    expect(t).toMatchObject({ rank: 1, appid: 5, name: "Top", endsTs: 1_800_000_000 });
    expect(t?.imageUrl).toContain("/apps/5/header.jpg");
  });

  it("discovers free-promo candidates from search HTML and ignores non-numeric ids", async () => {
    const f = new FakeSteam();
    f.freeCandidates = [3, 4];
    expect(await client(f).discoverFreePromoAppIds()).toEqual([3, 4]);
  });
});

describe("ItadClient", () => {
  it("looks up Steam ids and returns lows only in the configured currency", async () => {
    const f = new FakeSteam();
    f.itadIds.set(1, "uuid-1");
    f.itadIds.set(2, "uuid-2");
    f.itadLows.set("uuid-1", { amountInt: 50_000, currency: "INR", shop: "Steam" });
    f.itadLows.set("uuid-2", { amountInt: 500, currency: "USD", shop: "GOG" });
    const c = new ItadClient("k".repeat(32), f.deps(), "IN", "INR");
    const ids = await c.lookup([1, 2, 3]);
    expect(ids.get(3)).toBeNull();
    const lows = await c.historyLows(
      new Map([
        [1, "uuid-1"],
        [2, "uuid-2"],
      ]),
    );
    expect(lows.get(1)).toMatchObject({ lowMinor: 50_000, shop: "Steam" });
    expect(lows.has(2)).toBe(false); // wrong currency is never shown
  });
});

describe("SteamRouter", () => {
  it("delivers a channel's message to that channel's webhook only", async () => {
    const f = new FakeSteam();
    const r = new SteamRouter(
      { wishlist: HOOKS.wishlist, deals: HOOKS.deals, free: HOOKS.free },
      f.deps(),
    );
    await r.deliver({ accountKey: "deals", eventKey: "e", message: { text: "x" } });
    expect(f.slack.map((p) => p.url)).toEqual([HOOKS.deals]);
  });

  it("has no fallback: an unconfigured channel is a permanent failure, not a broadcast", async () => {
    const f = new FakeSteam();
    const r = new SteamRouter({ deals: HOOKS.deals }, f.deps());
    expect(r.hasRoute("free")).toBe(false);
    const res = await r.deliver({ accountKey: "free", eventKey: "e", message: { text: "x" } });
    expect(res).toMatchObject({ ok: false, retryable: false });
    expect(f.slack).toHaveLength(0);
  });

  it("refuses two channels sharing one webhook", () => {
    expect(() => new SteamRouter({ deals: HOOKS.deals, free: HOOKS.deals })).toThrow(/shares/);
  });

  it("only accepts Slack webhook URLs", () => {
    expect(() => new SteamRouter({ deals: "https://evil.example/hook" })).toThrow();
  });
});
