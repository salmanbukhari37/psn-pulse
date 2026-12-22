/** Epic Pulse end to end on the real migrations. ALL HTTP IS FAKED. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { FREE_GAMES_URL, parseFreeGames } from "../../src/epic/api";
import { loadEpicConfig } from "../../src/epic/config";
import { REVEAL_GRACE_MS, runEpicScheduled } from "../../src/epic/scheduler";
import type { SlackMessage } from "../../src/integrations/slack/webhook";
import { bodyText, requestUrl, type HttpDeps } from "../../src/utils/http";
import { createTestD1, type TestD1 } from "../helpers/d1-shim";

const HOOK = "https://hooks.slack.com/services/T0/B9/epic-secret";
const ENV = { EPIC_SLACK_FREE_GAMES_WEBHOOK_URL: HOOK };
const START = Date.UTC(2026, 11, 22, 16);
const DAY = 86_400_000;
const MIN = 60_000;

const windows = (start: number, pct: number) => [
  {
    promotionalOffers: [
      {
        startDate: new Date(start).toISOString(),
        endDate: new Date(start + DAY).toISOString(),
        discountSetting: { discountType: "PERCENTAGE", discountPercentage: pct },
      },
    ],
  },
];
function offer(id: string, title: string, start: number, o: Record<string, unknown> = {}) {
  const { pct = 0, upcoming = false, ...rest } = o as { pct?: number; upcoming?: boolean };
  return {
    id,
    title,
    description: title,
    offerType: "OTHERS",
    productSlug: `${id}-slug`,
    keyImages: [{ type: "OfferImageWide", url: "https://cdn1.epicgames.com/a b.png" }],
    offerMappings: [],
    catalogNs: { mappings: [] },
    price: { totalPrice: { discountPrice: 0, originalPrice: 0, fmtPrice: { originalPrice: "0" } } },
    promotions: {
      promotionalOffers: upcoming ? [] : windows(start, pct),
      upcomingPromotionalOffers: upcoming ? windows(start, pct) : [],
    },
    ...rest,
  };
}
const feed = (...elements: unknown[]) => ({ data: { Catalog: { searchStore: { elements } } } });

let t: TestD1;
let now: number;
let body: unknown;
let feedStatus: number;
let posts: SlackMessage[];
let slack: (m: SlackMessage) => Response;

beforeEach(() => {
  t = createTestD1(resolve(import.meta.dirname, "../../migrations-epic"));
  now = START + 2 * MIN;
  feedStatus = 200;
  posts = [];
  slack = () => new Response("ok");
});

const http: HttpDeps = {
  sleep: () => Promise.resolve(),
  random: () => 0.5,
  fetch: (input, init) => {
    if (requestUrl(input) !== HOOK) {
      return Promise.resolve(Response.json(body, { status: feedStatus }));
    }
    const m = JSON.parse(bodyText(init)) as SlackMessage;
    posts.push(m);
    return Promise.resolve(slack(m));
  },
};
async function tick(advance = 15 * MIN) {
  const s = await runEpicScheduled({ db: t.d1, env: ENV, http, now: () => now });
  now += advance;
  return s;
}

describe("notifications", () => {
  it("announces every current free game once, with the next one as a teaser", async () => {
    body = feed(
      offer("a", "Dungeon Clawler", START),
      offer("b", "Second & Game", START),
      offer("m", "Mystery Game 8 - Holiday Sale 2026", START + DAY, { upcoming: true }),
    );
    expect(await tick()).toMatchObject({ poll: "ok", queued: 2, drained: { sent: 2 } });
    expect(await tick()).toMatchObject({ poll: "ok", queued: 0, drained: { sent: 0 } });
    expect(posts.map((p) => p.text)).toEqual([
      "🎁 Free on Epic: Dungeon Clawler until Wed, Dec 23, 9:00 PM PKT",
      "🎁 Free on Epic: Second &amp; Game until Wed, Dec 23, 9:00 PM PKT",
    ]);
    const blocks = JSON.stringify(posts[0]?.blocks);
    expect(blocks).toContain("https://store.epicgames.com/en-US/p/a-slug");
    expect(blocks).toContain("https://cdn1.epicgames.com/a%20b.png");
    expect(blocks).toContain("Next: Mystery Game ·");
  });

  it("notifies again when the same offer is free in a later promotion", async () => {
    body = feed(offer("a", "Game", START));
    await tick(7 * DAY);
    body = feed(offer("a", "Game", START + 7 * DAY));
    await tick();
    expect(posts).toHaveLength(2);
  });

  it("waits for a mystery title to be revealed", async () => {
    body = feed(offer("m", "Mystery Game 8", START));
    await tick();
    expect(posts).toHaveLength(0);
    body = feed(offer("m", "Real Game", START));
    await tick();
    expect(posts.map((p) => p.text)[0]).toContain("Real Game");
  });

  it("announces an unrevealed mystery game after the grace period", async () => {
    now = START + REVEAL_GRACE_MS;
    body = feed(offer("m", "Mystery Game 8", START, { productSlug: "[]" }));
    await tick();
    expect(posts).toHaveLength(1);
    expect(JSON.stringify(posts[0]?.blocks)).toContain(FREE_GAMES_URL);
  });
});

describe("failures", () => {
  it("resends without the cover when Slack rejects the image", async () => {
    slack = (m) =>
      m.blocks?.some((b) => b.type === "image")
        ? new Response("invalid_blocks", { status: 400 })
        : new Response("ok");
    body = feed(offer("a", "Game", START));
    expect((await tick()).drained).toMatchObject({ sent: 1, dead: 0 });
    expect(posts).toHaveLength(2);
  });

  it("retries a Slack outage on a later run", async () => {
    slack = () => new Response("down", { status: 503 });
    body = feed(offer("a", "Game", START));
    expect((await tick()).drained).toMatchObject({ sent: 0, retried: 1 });
    slack = () => new Response("ok");
    expect((await tick()).drained).toMatchObject({ sent: 1 });
  });

  it("records an unreadable feed as a failure and recovers", async () => {
    body = { data: null };
    expect((await tick()).poll).toBe("failed");
    feedStatus = 403;
    expect((await tick()).poll).toBe("failed");
    now += 60 * MIN;
    feedStatus = 200;
    body = feed(offer("a", "Game", START));
    expect(await tick()).toMatchObject({ poll: "ok", queued: 1 });
  });
});

describe("feed parsing", () => {
  const parse = (...e: unknown[]) => parseFreeGames(feed(...e), START + MIN);

  it("ignores ordinary sales, ended and not yet started promotions", () => {
    const r = parse(
      offer("half", "Half price", START, { pct: 50 }),
      offer("old", "Ended", START - 2 * DAY),
      offer("soon", "Soon", START + DAY),
      offer("none", "No promo", START, { promotions: null }),
    );
    expect(r).toEqual({ current: [], upcoming: [], skipped: 0 });
  });
  it("skips a malformed element but rejects a feed with no readable one", () => {
    expect(parse({ id: 1 }, offer("a", "Game", START))).toMatchObject({
      current: [{ id: "a" }],
      skipped: 1,
    });
    expect(() => parse({ id: 1 })).toThrow(/expected shape/);
  });
  it("links bundles and mapped pages, and shows the normal price", () => {
    const g = parse(
      offer("a", "Bundle", START, {
        offerType: "BUNDLE",
        offerMappings: [{ pageSlug: "my-bundle" }],
        price: {
          totalPrice: {
            discountPrice: 0,
            originalPrice: 1999,
            fmtPrice: { originalPrice: "$19.99" },
          },
        },
      }),
    ).current[0];
    expect(g).toMatchObject({
      url: "https://store.epicgames.com/en-US/bundles/my-bundle",
      originalPrice: "$19.99",
    });
  });
});

describe("configuration", () => {
  it("requires its own webhook and never prints it", () => {
    expect(() => loadEpicConfig({})).toThrow(/EPIC_SLACK_FREE_GAMES_WEBHOOK_URL: is required/);
    for (const key of ["SLACK_US_WEBHOOK_URL", "STEAM_SLACK_FREE_GAMES_WEBHOOK_URL"]) {
      expect(() => loadEpicConfig({ ...ENV, [key]: HOOK })).toThrow(`must not reuse ${key}`);
    }
    expect(loadEpicConfig(ENV)).toMatchObject({ enabled: true, region: "PK" });
  });
  it("does nothing when disabled", async () => {
    const env = { ...ENV, EPIC_ENABLED: "false" };
    expect(await runEpicScheduled({ db: t.d1, env, http })).toMatchObject({ ran: false });
    expect(t.queries).toBe(0);
  });
  it("keeps all Workers within the five free-plan cron triggers", () => {
    const files = ["", ".steam", ".steam-pk", ".epic"].map((s) => `wrangler${s}.jsonc`);
    const crons = files.map(
      (f) =>
        /"crons": \[([^\]]*)\]/.exec(
          readFileSync(resolve(import.meta.dirname, "../..", f), "utf8"),
        )?.[1],
    );
    expect(new Set(crons).size).toBe(4);
    expect(crons.join().match(/"[^"]+"/g)?.length).toBeLessThanOrEqual(5);
  });
});
