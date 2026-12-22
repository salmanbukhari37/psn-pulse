/**
 * Steam Pulse end to end: scheduler → jobs → D1 (real Steam migrations on
 * node:sqlite) → outbox → Slack. ALL HTTP IS FAKED (tests/helpers/fake-steam.ts):
 * these tests prove the logic, not that the live services behave the same.
 */
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { requestUrl } from "../../src/utils/http";
import { runSteamScheduled, type SteamSummary } from "../../src/steam/scheduler";
import { FakeSteam } from "../helpers/fake-steam";
import { createTestD1, type TestD1 } from "../helpers/d1-shim";
import { HOOKS, MIN, PSN_HOOK_US, STEAM_ENV, T0 } from "../helpers/steam-env";

const STEAM_MIGRATIONS = resolve(import.meta.dirname, "../../migrations-steam");
const ELDEN = 1245620;
const BG3 = 1086940;
const HADES = 1145360;

let t: TestD1;
let fake: FakeSteam;
let now: number;
let env: Record<string, string>;

beforeEach(() => {
  t = createTestD1(STEAM_MIGRATIONS);
  fake = new FakeSteam();
  now = T0;
  env = { ...STEAM_ENV, SLACK_US_WEBHOOK_URL: PSN_HOOK_US };
  fake.setApp(ELDEN, { name: "ELDEN RING", endsTs: Math.floor(T0 / 1000) + 5 * 86_400 });
  fake.setApp(BG3, { name: "Baldur's Gate 3", endsTs: Math.floor(T0 / 1000) + 5 * 86_400 });
  fake.setApp(HADES, { name: "Hades II" });
  fake.sale(ELDEN, 359_900, 0);
  fake.sale(BG3, 299_900, 0);
  fake.sale(HADES, 99_900, 0);
  fake.wishlist = [ELDEN, BG3, HADES];
});

/** Run one scheduler tick, then advance the clock by `advanceMin` minutes. */
async function tick(advanceMin = 16, over: Record<string, string> = {}): Promise<SteamSummary> {
  const s = await runSteamScheduled({
    db: t.d1,
    env: { ...env, ...over },
    http: fake.deps(),
    now: () => now,
  });
  now += advanceMin * MIN;
  return s;
}

/** Complete the silent baseline so later changes notify. */
async function baseline() {
  await tick();
  fake.slack.length = 0;
}

const texts = (hook: string) => fake.postsTo(hook).map((p) => p.body.text);

describe("wishlist synchronisation and baseline", () => {
  it("syncs the wishlist and sends ONE summary instead of flooding on first run", async () => {
    fake.sale(ELDEN, 359_900, 35);
    fake.sale(BG3, 299_900, 50);
    const s = await tick();
    expect(s.jobs.find((j) => j.job === "wishlist")?.status).toBe("ok");
    const rows = t.sqlite.prepare("SELECT appid, active FROM wishlist_items ORDER BY appid").all();
    expect(rows).toHaveLength(3);
    const posts = fake.postsTo(HOOKS.wishlist);
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body.text).toContain("Steam wishlist synced: 3 games, 2 on sale");
    expect(fake.postsTo(HOOKS.deals)).toHaveLength(0);
    expect(fake.postsTo(HOOKS.free)).toHaveLength(0);
  });

  it("removes games the user dropped from the wishlist", async () => {
    await baseline();
    fake.wishlist = [ELDEN, BG3];
    await tick();
    const hades = t.sqlite
      .prepare("SELECT active FROM wishlist_items WHERE appid = ?")
      .get(HADES) as {
      active: number;
    };
    expect(hades.active).toBe(0);
  });

  it("never deactivates on an empty answer (private wishlist) and warns once per week", async () => {
    await baseline();
    fake.wishlist = null;
    await tick();
    await tick();
    const active = t.sqlite
      .prepare("SELECT COUNT(*) AS n FROM wishlist_items WHERE active = 1")
      .get() as {
      n: number;
    };
    expect(active.n).toBe(3);
    const notices = texts(HOOKS.wishlist).filter((x) => x.includes("not visible"));
    expect(notices).toHaveLength(1);
  });

  it("tracks manually configured AppIDs", async () => {
    fake.wishlist = [];
    fake.setApp(42, { name: "Manual Game" });
    fake.sale(42, 100_000, 0);
    const over = { STEAM_WATCH_APPIDS: "42" };
    await tick(16, over);
    fake.slack.length = 0;
    fake.sale(42, 100_000, 60);
    await tick(16, over);
    expect(texts(HOOKS.wishlist).some((x) => x.includes("Manual Game"))).toBe(true);
  });
});

describe("price and discount detection", () => {
  it("notifies when a sale begins, with the full Block Kit payload", async () => {
    await baseline();
    fake.sale(ELDEN, 359_900, 35);
    await tick();
    const posts = fake.postsTo(HOOKS.wishlist);
    expect(posts).toHaveLength(1);
    const body = JSON.stringify(posts[0]?.body);
    expect(body).toContain("ELDEN RING");
    expect(body).toContain("₹3,599"); // original
    expect(body).toContain("₹2,339"); // discounted
    expect(body).toContain("−35%");
    expect(body).toContain("₹1,260"); // total savings
    expect(body).toContain("PKR"); // approximate home currency
    expect(body).toMatch(/Offer ends\*\\n\w{3}, \w{3} \d+, \d+:\d{2} [AP]M PKT/); // expiry in Pakistan time
    expect(body).not.toContain("<!date^");
    expect(body).toContain("https://store.steampowered.com/app/1245620/");
    expect(body).toContain("/steam/apps/1245620/header.jpg"); // cover
    expect(body).toContain("🇮🇳 IN"); // store region
    expect(posts[0]?.body.blocks?.map((b) => b.type)).toContain("image");
    expect(posts[0]?.body.blocks?.[0]?.type).toBe("header");
  });

  it("does not repeat a notification for an unchanged sale", async () => {
    await baseline();
    fake.sale(ELDEN, 359_900, 35);
    await tick();
    await tick();
    await tick();
    expect(fake.postsTo(HOOKS.wishlist)).toHaveLength(1);
  });

  it("notifies again when the discounted price decreases further, but not for the same price", async () => {
    await baseline();
    fake.sale(ELDEN, 359_900, 35);
    await tick();
    fake.sale(ELDEN, 359_900, 50);
    await tick();
    await tick();
    const posts = texts(HOOKS.wishlist);
    expect(posts).toHaveLength(2);
    expect(posts[1]).toContain("−50%");
    expect(JSON.stringify(fake.postsTo(HOOKS.wishlist)[1]?.body)).toContain(
      "Previously announced at ₹2,339",
    );
  });

  it("does not notify when the price rises within a sale, nor on a shallower re-dip", async () => {
    await baseline();
    fake.sale(ELDEN, 359_900, 50);
    await tick();
    fake.sale(ELDEN, 359_900, 20);
    await tick();
    fake.sale(ELDEN, 359_900, 35);
    await tick();
    expect(fake.postsTo(HOOKS.wishlist)).toHaveLength(1);
  });

  it("detects a RECURRING sale at the same price after the discount ended", async () => {
    await baseline();
    fake.sale(ELDEN, 359_900, 35);
    await tick();
    fake.sale(ELDEN, 359_900, 0); // sale over
    await tick();
    fake.sale(ELDEN, 359_900, 35); // a later sale, identical price
    await tick();
    expect(fake.postsTo(HOOKS.wishlist)).toHaveLength(2);
    const keys = t.sqlite
      .prepare(
        "SELECT event_key FROM notification_history WHERE event_key LIKE 'sale|%' ORDER BY event_key",
      )
      .all() as {
      event_key: string;
    }[];
    expect(keys.map((k) => k.event_key)).toEqual(["sale|1245620|IN|1", "sale|1245620|IN|2"]);
  });

  it("detects a recurring sale that replaces the old one with no 0% poll in between", async () => {
    await baseline();
    fake.sale(ELDEN, 359_900, 35);
    await tick(); // announced end: T0 + 5 days
    now += 6 * 86_400_000; // the sale expired and an identical new one started unseen
    fake.apps.set(ELDEN, { name: "ELDEN RING", endsTs: Math.floor(now / 1000) + 3 * 86_400 });
    await tick();
    expect(fake.postsTo(HOOKS.wishlist)).toHaveLength(2);
  });

  it("respects STEAM_WISHLIST_MIN_DISCOUNT", async () => {
    await baseline();
    fake.sale(ELDEN, 359_900, 20);
    await tick(16, { STEAM_WISHLIST_MIN_DISCOUNT: "30" });
    expect(fake.postsTo(HOOKS.wishlist)).toHaveLength(0);
    fake.sale(ELDEN, 359_900, 40); // crossing the minimum starts the notified sale
    await tick(16, { STEAM_WISHLIST_MIN_DISCOUNT: "30" });
    expect(fake.postsTo(HOOKS.wishlist)).toHaveLength(1);
  });

  it("writes prices and history only when something changed", async () => {
    await baseline();
    const before = t.sqlite.prepare("SELECT COUNT(*) AS n FROM price_history").get() as {
      n: number;
    };
    await tick();
    await tick();
    const after = t.sqlite.prepare("SELECT COUNT(*) AS n FROM price_history").get() as {
      n: number;
    };
    expect(after.n).toBe(before.n);
  });

  it("announces a wishlist game when it is released", async () => {
    fake.setApp(HADES, { name: "Hades II", releaseTs: Math.floor(T0 / 1000) + 3600 });
    await baseline();
    fake.setApp(HADES, { name: "Hades II", releaseTs: Math.floor(T0 / 1000) + 3600 });
    now += 20 * 3_600_000; // past the release time and the metadata refresh window
    await tick();
    const rel = texts(HOOKS.wishlist).filter((x) => x.includes("now available"));
    expect(rel).toHaveLength(1);
    await tick();
    expect(texts(HOOKS.wishlist).filter((x) => x.includes("now available"))).toHaveLength(1);
  });
});

describe("regional pricing", () => {
  it("refuses prices in another currency and never notifies from them", async () => {
    await baseline();
    fake.sale(ELDEN, 359_900, 35);
    fake.currency = "USD"; // Steam silently falls back to USD for an unsupported cc
    const s = await tick();
    expect(s.jobs.find((j) => j.job === "wishlist")?.status).toBe("failed");
    expect(fake.postsTo(HOOKS.wishlist)).toHaveLength(0);
    const row = t.sqlite.prepare("SELECT currency FROM prices WHERE appid = ?").get(ELDEN) as {
      currency: string;
    };
    expect(row.currency).toBe("INR");
    const err = t.sqlite
      .prepare("SELECT last_error FROM job_state WHERE job = 'wishlist'")
      .get() as { last_error: string };
    expect(err.last_error).toContain("expected INR");
  });

  it("works for another region/currency when configured", async () => {
    fake.currency = "USD";
    const over = { STEAM_REGION: "US", STEAM_CURRENCY: "USD" };
    await tick(16, over);
    fake.slack.length = 0;
    fake.sale(ELDEN, 5_999, 35);
    await tick(16, over);
    const body = JSON.stringify(fake.postsTo(HOOKS.wishlist)[0]?.body);
    expect(body).toContain("$59.99");
    expect(body).toContain("🇺🇸 US");
  });
});

describe("free games", () => {
  const FREE = 7001;
  const DLC = 7002;
  const F2P = 7003;

  beforeEach(() => {
    fake.wishlist = [ELDEN];
    env.STEAM_DISABLED_FEATURES = "top_deals,digest"; // keep the heavy top-sellers job out of these tests
    fake.setApp(FREE, { name: "Free Promo Game", type: 0, endsTs: Math.floor(T0 / 1000) + 86_400 });
    fake.setApp(DLC, { name: "Free Promo DLC", type: 4 });
    fake.setApp(F2P, { name: "Forever Free", type: 0, isFree: true });
    fake.sale(FREE, 120_000, 100);
    fake.sale(DLC, 30_000, 100);
    fake.freeCandidates = [FREE, DLC, F2P];
  });

  it("announces a free-to-keep promotion in the free channel only, once", async () => {
    await tick();
    await tick();
    const posts = fake.postsTo(HOOKS.free);
    expect(posts).toHaveLength(1);
    const body = JSON.stringify(posts[0]?.body);
    expect(body).toContain("Free Promo Game");
    expect(body).toContain("FREE");
    expect(body).toContain("₹1,200"); // original price
    expect(
      fake.postsTo(HOOKS.deals).filter((p) => p.body.text.includes("Free Promo")),
    ).toHaveLength(0);
    expect(
      fake.postsTo(HOOKS.wishlist).filter((p) => p.body.text.includes("Free Promo")),
    ).toHaveLength(0);
  });

  it("classifies DLC promos and permanently free-to-play games as NOT free-to-keep", async () => {
    await tick();
    const all = fake.slack.map((p) => p.body.text).join("\n");
    expect(all).not.toContain("Free Promo DLC");
    expect(all).not.toContain("Forever Free");
  });

  it("announces a later free promotion of the same game again after the first one ended", async () => {
    await tick();
    now += 30 * MIN;
    fake.sale(FREE, 120_000, 0);
    await tick(31); // promo over: the open episode is closed
    fake.sale(FREE, 120_000, 100);
    await tick(31);
    expect(fake.postsTo(HOOKS.free)).toHaveLength(2);
  });
});

describe("top sellers and best deals", () => {
  const AAA = 9001;
  const INDIE = 9002;
  beforeEach(() => {
    fake.wishlist = [];
    fake.setApp(AAA, { name: "Big AAA Game", endsTs: Math.floor(T0 / 1000) + 86_400 });
    fake.setApp(INDIE, { name: "Small Indie" });
    fake.sale(AAA, 400_000, 0);
    fake.sale(INDIE, 50_000, 0);
    fake.tops = [AAA, INDIE];
  });

  it("is silent on the first run and notifies deals afterwards (AAA labelled)", async () => {
    await tick(61);
    expect(fake.postsTo(HOOKS.deals)).toHaveLength(0);
    fake.sale(AAA, 400_000, 60);
    fake.sale(INDIE, 50_000, 40); // below STEAM_TOP_DEALS_MIN_DISCOUNT
    await tick(61);
    const posts = fake.postsTo(HOOKS.deals);
    expect(posts).toHaveLength(1);
    const body = JSON.stringify(posts[0]?.body);
    expect(body).toContain("Big AAA Game");
    expect(body).toContain("Top seller #1");
    expect(body).toContain("AAA");
  });

  it("re-notifies only when a deeper 50/75/90 tier is crossed", async () => {
    await tick(61);
    fake.sale(AAA, 400_000, 55);
    await tick(61);
    fake.sale(AAA, 400_000, 60); // cheaper, same tier → quiet
    await tick(61);
    fake.sale(AAA, 400_000, 80); // 75+ tier
    await tick(61);
    fake.sale(AAA, 400_000, 92); // 90+ tier
    await tick(61);
    expect(fake.postsTo(HOOKS.deals)).toHaveLength(3);
  });

  it("sends the daily digest once, at the configured local hour", async () => {
    await tick(61);
    fake.sale(AAA, 400_000, 70);
    await tick(61);
    fake.slack.length = 0;
    // 20:00 PKT = 15:00 UTC the same day
    now = Date.UTC(2026, 11, 21, 15, 5);
    await tick(10);
    await tick(10);
    const digests = texts(HOOKS.deals).filter((x) => x.includes("Best Steam deals"));
    expect(digests).toHaveLength(1);
    now = Date.UTC(2026, 11, 22, 15, 5);
    await tick(10);
    expect(texts(HOOKS.deals).filter((x) => x.includes("Best Steam deals"))).toHaveLength(2);
  });

  it("announces upcoming sales a week ahead, from configuration only", async () => {
    const start = new Date(Date.UTC(2026, 11, 24, 18, 0)).toISOString();
    now = Date.UTC(2026, 11, 21, 15, 5);
    await tick(10, { STEAM_UPCOMING_SALES: `Winter Sale|${start}` });
    expect(
      texts(HOOKS.deals).filter((x) => x.includes("Upcoming Steam sale: Winter Sale")),
    ).toHaveLength(1);
  });
});

describe("historical lows (IsThereAnyDeal)", () => {
  it("shows a verified low only when a key is configured and the currency matches", async () => {
    fake.itadIds.set(ELDEN, "018d937f-07fc-72ed-8517-d8e24cb1eb22");
    fake.itadLows.set("018d937f-07fc-72ed-8517-d8e24cb1eb22", {
      amountInt: 233_900,
      currency: "INR",
      shop: "Steam",
    });
    const over = { STEAM_ITAD_API_KEY: "itad-test-key-0123456789" };
    await tick(16, over);
    fake.slack.length = 0;
    fake.sale(ELDEN, 359_900, 35);
    await tick(16, over);
    expect(JSON.stringify(fake.postsTo(HOOKS.wishlist)[0]?.body)).toContain("Historical low");
  });

  it("omits the badge when ITAD answers in another currency, or without a key", async () => {
    fake.itadIds.set(ELDEN, "018d937f-07fc-72ed-8517-d8e24cb1eb22");
    fake.itadLows.set("018d937f-07fc-72ed-8517-d8e24cb1eb22", {
      amountInt: 2_000,
      currency: "USD",
      shop: "Steam",
    });
    await baseline();
    fake.sale(ELDEN, 359_900, 35);
    await tick(16, { STEAM_ITAD_API_KEY: "itad-test-key-0123456789" });
    fake.sale(BG3, 299_900, 35);
    await tick();
    expect(fake.slack.map((p) => JSON.stringify(p.body)).join()).not.toContain("Historical low");
    expect(fake.hostCalls("api.isthereanydeal.com")).toBeGreaterThan(0);
  });
});

describe("optional providers fail soft", () => {
  it("still notifies when IsThereAnyDeal rejects the key", async () => {
    const over = { STEAM_ITAD_API_KEY: "itad-test-key-0123456789" };
    const http = fake.deps();
    const run = () =>
      runSteamScheduled({
        db: t.d1,
        env: { ...env, ...over },
        now: () => now,
        http: {
          ...http,
          fetch: (i, n) =>
            requestUrl(i).includes("isthereanydeal")
              ? Promise.resolve(new Response("{}", { status: 403 }))
              : http.fetch(i, n),
        },
      });
    await run();
    now += 16 * MIN;
    fake.slack.length = 0;
    fake.sale(ELDEN, 359_900, 35);
    await run();
    expect(fake.postsTo(HOOKS.wishlist)).toHaveLength(1);
    expect(JSON.stringify(fake.postsTo(HOOKS.wishlist)[0]?.body)).not.toContain("Historical low");
  });
});

describe("channel isolation", () => {
  it("delivers each notification type only to its own channel and never to PSN webhooks", async () => {
    fake.setApp(7001, { name: "Free Promo Game", type: 0 });
    fake.sale(7001, 120_000, 100);
    fake.freeCandidates = [7001];
    fake.setApp(9001, { name: "Big AAA Game" });
    fake.sale(9001, 400_000, 0);
    fake.tops = [9001];
    await tick(61);
    fake.slack.length = 0;
    fake.sale(ELDEN, 359_900, 40);
    fake.sale(9001, 400_000, 70);
    fake.setApp(7002, { name: "Another Free One", type: 0 });
    fake.sale(7002, 90_000, 100);
    fake.freeCandidates = [7001, 7002];
    await tick(40); // the free job runs (top sellers is not due yet)
    await tick(25); // top sellers runs; only one heavy job per tick
    const all = new Set(fake.slack.map((p) => p.url));
    expect(all.has(PSN_HOOK_US)).toBe(false);
    expect(texts(HOOKS.wishlist).join()).toContain("ELDEN RING");
    expect(texts(HOOKS.wishlist).join()).not.toContain("Big AAA");
    expect(texts(HOOKS.deals).join()).toContain("Big AAA Game");
    expect(texts(HOOKS.deals).join()).not.toContain("ELDEN");
    expect(texts(HOOKS.free).join()).toContain("Another Free One");
    expect(texts(HOOKS.free).join()).not.toContain("ELDEN");
  });

  it("does not drop or misroute events for a channel without a webhook", async () => {
    await baseline();
    env = Object.fromEntries(
      Object.entries(env).filter(([k]) => k !== "STEAM_SLACK_WISHLIST_WEBHOOK_URL"),
    );
    fake.sale(ELDEN, 359_900, 35);
    await tick();
    expect(fake.slack).toHaveLength(0);
    env = { ...env, STEAM_SLACK_WISHLIST_WEBHOOK_URL: HOOKS.wishlist };
    await tick(); // configured later: the sale is still announced
    expect(fake.postsTo(HOOKS.wishlist)).toHaveLength(1);
  });
});

describe("heavy-job staggering (10 ms CPU limit on Workers Free)", () => {
  it("runs at most one heavy job per invocation and the other on the next tick", async () => {
    fake.setApp(9001, { name: "Top" });
    fake.sale(9001, 100_000, 0);
    fake.tops = [9001];
    fake.freeCandidates = [];
    const first = await tick(16);
    const ran = (s: SteamSummary) =>
      s.jobs.filter((j) => ["topsellers", "free"].includes(j.job) && j.status !== "not_due");
    expect(ran(first).map((j) => `${j.job}:${j.status}`)).toEqual([
      "topsellers:ok",
      "free:deferred",
    ]);
    const second = await tick(16);
    expect(ran(second).map((j) => `${j.job}:${j.status}`)).toEqual(["free:ok"]);
  });
});

describe("reliability", () => {
  it("fails closed and backs off when the Store errors, without notifying or crashing", async () => {
    await baseline();
    fake.sale(ELDEN, 359_900, 35);
    fake.failStore = 503;
    const s = await tick();
    expect(s.ran).toBe(true);
    expect(s.jobs.find((j) => j.job === "wishlist")?.status).toBe("failed");
    const st = t.sqlite
      .prepare("SELECT consecutive_failures, next_run_at FROM job_state WHERE job='wishlist'")
      .get() as {
      consecutive_failures: number;
      next_run_at: number;
    };
    expect(st.consecutive_failures).toBe(1);
    expect(st.next_run_at).toBeGreaterThan(now - 16 * MIN);
    // recovers and notifies once the Store is back
    fake.failStore = null;
    now += 3 * 3_600_000;
    await tick();
    expect(fake.postsTo(HOOKS.wishlist)).toHaveLength(1);
  });

  it("retries Store requests with exponential backoff and honours Retry-After", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const base = fake.deps();
    await baseline();
    fake.sale(ELDEN, 359_900, 35);
    const s = await runSteamScheduled({
      db: t.d1,
      env,
      now: () => now,
      http: {
        ...base,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
        fetch: (input, init) => {
          if (requestUrl(input).includes("/api/appdetails") && calls++ < 1) {
            return Promise.resolve(
              new Response("slow down", { status: 429, headers: { "retry-after": "7" } }),
            );
          }
          return base.fetch(input, init);
        },
      },
    });
    expect(s.jobs.find((j) => j.job === "wishlist")?.status).toBe("ok");
    expect(sleeps).toContain(7000);
    expect(fake.postsTo(HOOKS.wishlist)).toHaveLength(1);
  });

  it("keeps a notification in the outbox when Slack fails and delivers it later exactly once", async () => {
    await baseline();
    fake.sale(ELDEN, 359_900, 35);
    fake.failSlack.set(HOOKS.wishlist, 500);
    await tick();
    const pending = t.sqlite
      .prepare("SELECT status, attempts FROM notification_outbox WHERE event_key LIKE 'sale|%'")
      .get() as {
      status: string;
      attempts: number;
    };
    expect(pending.status).toBe("pending");
    expect(pending.attempts).toBe(1);
    fake.failSlack.clear();
    now += 2 * MIN; // backoff passed
    await tick();
    await tick();
    expect(fake.postsTo(HOOKS.wishlist)).toHaveLength(1);
    const sent = t.sqlite
      .prepare("SELECT COUNT(*) AS n FROM notification_history WHERE event_key LIKE 'sale|%'")
      .get() as { n: number };
    expect(sent.n).toBe(1);
  });

  it("skips an overlapping invocation while another holds the lease", async () => {
    t.sqlite
      .prepare("INSERT INTO locks (name, holder, expires_at) VALUES ('run:steam', 'other', ?)")
      .run(now + 60_000);
    const s = await tick();
    expect(s).toMatchObject({ ran: false, reason: "overlap" });
    expect(fake.calls).toHaveLength(0);
    // an expired lease is taken over
    t.sqlite.prepare("UPDATE locks SET expires_at = ? WHERE name = 'run:steam'").run(now - 1);
    expect((await tick()).ran).toBe(true);
  });

  it("does nothing at all while STEAM_ENABLED is false", async () => {
    const s = await tick(16, { STEAM_ENABLED: "false" });
    expect(s).toMatchObject({ ran: false, reason: "disabled" });
    expect(fake.calls).toHaveLength(0);
    expect(t.queries).toBe(0);
  });

  it("limits a flood of simultaneous sales per run and loses none", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => 5000 + i);
    for (const id of ids) {
      fake.setApp(id, { name: `Game ${String(id)}` });
      fake.sale(id, 100_000, 0);
    }
    fake.wishlist = ids;
    await baseline();
    for (const id of ids) fake.sale(id, 100_000, 30 + (id % 10));
    await tick();
    expect(fake.postsTo(HOOKS.wishlist).length).toBeLessThanOrEqual(8);
    await tick();
    await tick();
    await tick();
    expect(fake.postsTo(HOOKS.wishlist)).toHaveLength(20);
    const names = new Set(texts(HOOKS.wishlist));
    expect(names.size).toBe(20); // no duplicates
  });
});

describe("Cloudflare free-tier budget", () => {
  it("stays within 50 subrequests and 50 D1 queries per invocation, even with a 300-game wishlist", async () => {
    const ids = Array.from({ length: 300 }, (_, i) => 20_000 + i);
    for (const id of ids) {
      fake.setApp(id, { name: `Game ${String(id)}` });
      fake.sale(id, 100_000, 0);
    }
    fake.wishlist = ids;
    fake.tops = ids.slice(0, 100);
    const first = await tick();
    expect(first.usage?.fetch).toBeLessThanOrEqual(50);
    expect(first.usage?.d1).toBeLessThanOrEqual(50);
    for (const id of ids) fake.sale(id, 100_000, 50);
    const busy = await tick();
    expect(busy.usage?.fetch).toBeLessThanOrEqual(50);
    expect(busy.usage?.d1).toBeLessThanOrEqual(50);
  });

  it("an idle tick costs only a handful of D1 queries and no outbound requests", async () => {
    await baseline();
    await tick(1); // the 15-minute jobs that came due run here
    const before = { q: t.queries, calls: fake.calls.length };
    const s = await tick(1); // one minute later nothing is due
    expect(s.jobs.every((j) => j.status === "not_due")).toBe(true);
    expect(t.queries - before.q).toBeLessThanOrEqual(6);
    expect(fake.calls.length - before.calls).toBe(0);
  });

  it("continues a long wishlist across invocations with a cursor", async () => {
    const ids = Array.from({ length: 700 }, (_, i) => 30_000 + i);
    for (const id of ids) {
      fake.setApp(id, { name: `G${String(id)}` });
      fake.sale(id, 100_000, 0);
    }
    fake.wishlist = ids;
    for (let i = 0; i < 4; i++) await tick(2);
    const done = t.sqlite.prepare("SELECT COUNT(*) AS n FROM prices").get() as { n: number };
    expect(done.n).toBe(700);
    const base = t.sqlite
      .prepare("SELECT COUNT(*) AS n FROM steam_state WHERE key = 'baseline:wishlist'")
      .get() as { n: number };
    expect(base.n).toBe(1);
  });
});

describe("retention", () => {
  it("purges old history but keeps the newest price row and episode counter", async () => {
    await baseline();
    fake.sale(ELDEN, 359_900, 35);
    await tick();
    now += 400 * 86_400_000;
    fake.sale(ELDEN, 359_900, 0);
    await tick();
    const s = await tick(1);
    expect(s.jobs.some((j) => j.job === "maintenance")).toBe(true);
    const hist = t.sqlite
      .prepare("SELECT COUNT(*) AS n FROM price_history WHERE appid = ?")
      .get(ELDEN) as { n: number };
    expect(hist.n).toBeGreaterThanOrEqual(1);
    const ep = t.sqlite
      .prepare("SELECT MAX(seq) AS s FROM active_discounts WHERE appid = ?")
      .get(ELDEN) as { s: number };
    expect(ep.s).toBe(1);
  });
});
