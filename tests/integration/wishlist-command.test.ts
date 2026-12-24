import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { handleSlackRequest, parseCommand } from "../../src/services/wishlist-command";
import { bodyText, requestUrl, type HttpDeps } from "../../src/utils/http";
import { silentLogger } from "../../src/utils/logger";
import { createTestD1, type TestD1 } from "../helpers/d1-shim";

const SECRET = "test-signing-secret-0123456789";
const NOW = 1_800_000_000_000;
const IMG = "https://image.api.playstation.com/vulcan/ap";
const RESPONSE_URL = "https://hooks.slack.com/commands/T0/1/abc";
const ENV = {
  TOKEN_ENCRYPTION_KEY: "x".repeat(44),
  SLACK_SIGNING_SECRET: SECRET,
  PSN_US_REGION: "US",
  PSN_US_LOCALE: "en-US",
  PSN_US_CURRENCY: "USD",
  PSN_IN_REGION: "IN",
  PSN_IN_LOCALE: "en-IN",
  PSN_IN_CURRENCY: "INR",
};

let t: TestD1;
let replies: Record<string, unknown>[];
let fxDown: boolean;
let storeDown: boolean;
let imagesBroken: boolean;
let storeCalls: { op: string; locale: string | null }[];

beforeEach(() => {
  t = createTestD1();
  t.sqlite.exec(
    `INSERT INTO accounts (account_key, region, locale, currency, enabled, created_at, updated_at)
     VALUES ('us','US','en-US','USD',1,0,0), ('in','IN','en-IN','INR',1,0,0)`,
  );
  replies = [];
  storeCalls = [];
  fxDown = false;
  storeDown = false;
  imagesBroken = false;
});

/** Two editions of concept 100, one DLC, one free game (concept 200). */
const http: HttpDeps = {
  sleep: () => Promise.resolve(),
  random: () => 0,
  fetch: (input, init) => {
    const url = new URL(requestUrl(input));
    if (url.host === "hooks.slack.com") {
      if (imagesBroken && bodyText(init).includes("image_url")) {
        return Promise.resolve(new Response("invalid_blocks", { status: 400 }));
      }
      replies.push(JSON.parse(bodyText(init)) as Record<string, unknown>);
      return Promise.resolve(new Response("ok"));
    }
    if (url.host === "www.playstation.com") {
      return Promise.resolve(
        url.pathname === "/en-us/games/god-and-war/"
          ? new Response('<head><meta name="conceptId" content="100" /></head>')
          : new Response("no", { status: 404 }),
      );
    }
    if (url.host !== "web.np.playstation.com") {
      if (fxDown) return Promise.resolve(new Response("no", { status: 404 }));
      const base = url.pathname.split("/").at(-1) ?? "";
      const rate = base === "USD" ? 276.84 : 3.009;
      return Promise.resolve(
        Response.json({ result: "success", base_code: base, rates: { PKR: rate } }),
      );
    }
    if (storeDown) return Promise.resolve(new Response("no", { status: 404 }));
    const op = url.searchParams.get("operationName") ?? "";
    const vars = JSON.parse(url.searchParams.get("variables") ?? "{}") as Record<string, string>;
    const locale = new Headers(init?.headers).get("x-psn-store-locale-override");
    storeCalls.push({ op, locale });
    const usd = locale === "en-US";
    let data: unknown;
    if (op === "getSearchResults") {
      const p = (id: string, kind: string) => ({
        __typename: "Product",
        id,
        storeDisplayClassification: kind,
      });
      data = {
        universalSearch: {
          results: vars.searchTerm?.startsWith("nothing")
            ? []
            : [
                p("STANDARD-1", "FULL_GAME"),
                p("DLC-1", "ADD_ON_PACK"),
                p("DELUXE-1", "PREMIUM_EDITION"),
                p("FREE-1", "FULL_GAME"),
              ],
        },
      };
    } else if (op === "metGetProductById") {
      const free = vars.productId === "FREE-1";
      data = {
        productRetrieve: {
          name: vars.productId === "STANDARD-1" ? "God & War" : "God & War Deluxe",
          media: [
            { role: "MASTER", type: "IMAGE", url: `${IMG}/cover.png` },
            { role: "SIXTEEN_BY_NINE_BANNER", type: "IMAGE", url: `${IMG}/wide.jpg` },
          ],
          concept: { id: free ? 200 : 100, name: free ? "Free Game" : "The Series" },
        },
      };
    } else {
      const free = vars.conceptId === "200";
      data = {
        conceptRetrieve: {
          id: vars.conceptId,
          defaultProduct: {
            id: free ? "FREE-1" : "STANDARD-1",
            price: {
              basePrice: free ? "Free" : usd ? "$69.99" : "Rs 4,999",
              basePriceValue: free ? 0 : 6999,
              discountedPrice: free ? "Free" : usd ? "$29.39" : "Rs 2,499",
              discountedValue: free ? 0 : 2939,
              discountText: "-58%",
            },
          },
        },
      };
    }
    return Promise.resolve(Response.json({ data }));
  },
};

async function post(
  path: string,
  form: Record<string, string>,
  o: { secret?: string; at?: number; env?: Record<string, unknown> } = {},
) {
  const body = new URLSearchParams(form).toString();
  const ts = String(Math.floor((o.at ?? NOW) / 1000));
  const sig = createHmac("sha256", o.secret ?? SECRET)
    .update(`v0:${ts}:${body}`)
    .digest("hex");
  const pending: Promise<unknown>[] = [];
  const res = await handleSlackRequest(
    new Request(`https://w.example${path}`, {
      method: "POST",
      body,
      headers: { "x-slack-request-timestamp": ts, "x-slack-signature": `v0=${sig}` },
    }),
    {
      db: t.d1,
      env: o.env ?? ENV,
      log: silentLogger,
      waitUntil: (p) => pending.push(p),
      http,
      now: () => NOW,
    },
  );
  await Promise.all(pending);
  return res;
}

const command = (text: string, channel = "psn-us", o = {}) =>
  post(
    "/slack/commands",
    { text, channel_id: "C1", channel_name: channel, response_url: RESPONSE_URL },
    o,
  );
const click = (action_id: string, value: string, response_url = RESPONSE_URL) =>
  post("/slack/interactions", {
    payload: JSON.stringify({
      type: "block_actions",
      response_url,
      actions: [{ action_id, value }],
    }),
  });
const rows = () =>
  t.sqlite
    .prepare("SELECT account_key, product_id, concept_id, name, active FROM wishlist_items")
    .all();

describe("/wishlist command (mocked Store and Slack)", () => {
  it("rejects a wrong signature, a stale request, and is absent without a secret", async () => {
    expect((await command("list", "psn-us", { secret: "wrong" })).status).toBe(401);
    expect((await command("list", "psn-us", { at: NOW - 6 * 60_000 })).status).toBe(401);
    const off = { ...ENV, SLACK_SIGNING_SECRET: "" };
    expect((await command("list", "psn-us", { env: off })).status).toBe(404);
    expect(replies).toHaveLength(0);
  });

  it("searches by name, merging editions and hiding DLC and free games", async () => {
    expect((await command("add god of war")).status).toBe(200);
    const body = JSON.stringify(replies[0]);
    expect(body.match(/wishlist_add/g)).toHaveLength(1);
    expect(body).toContain("us|100");
    expect(body).toContain("God &amp; War");
    expect(body).toContain("$29.39");
    expect(replies[0]?.response_type).toBe("ephemeral");
    expect(rows()).toHaveLength(0);
  });

  it("uses the India store in the India channel, and refuses an unknown channel", async () => {
    await command("god of war", "psn-india");
    expect(new Set(storeCalls.map((c) => c.locale))).toEqual(new Set(["en-IN"]));
    expect(JSON.stringify(replies[0])).toContain("in|100");
    const res = await command("add god of war", "random");
    expect(await res.text()).toContain("not linked");
    expect(replies).toHaveLength(1);
  });

  it("adds, lists, removes and re-adds a game for that account only", async () => {
    await click("wishlist_add", "us|100");
    const row = { account_key: "us", product_id: "STANDARD-1", concept_id: "100" };
    expect(rows()).toEqual([{ ...row, name: "God & War", active: 1 }]);
    await command("list");
    expect(JSON.stringify(replies.at(-1))).toContain("us|100");
    await command("list", "psn-india");
    expect(JSON.stringify(replies.at(-1))).toContain("empty");
    await click("wishlist_remove", "us|100");
    expect(rows()).toEqual([{ ...row, name: "God & War", active: 0 }]);
    await click("wishlist_add", "us|100");
    expect(rows()).toEqual([{ ...row, name: "God & War", active: 1 }]);
  });

  it("shows the approximate PKR price, and still answers when the rate is unavailable", async () => {
    await command("add god of war");
    expect(JSON.stringify(replies.at(-1))).toContain("PKR 8,136"); // 29.39 × 276.84
    await command("add god of war", "psn-india");
    expect(JSON.stringify(replies.at(-1))).toContain("PKR 7,519"); // 2,499 × 3.009
    await click("wishlist_add", "us|100");
    expect(JSON.stringify(replies.at(-1))).toContain("PKR 8,136");
    fxDown = true;
    await command("add god of war");
    const body = JSON.stringify(replies.at(-1));
    expect(body).toContain("$29.39");
    expect(body).not.toContain("PKR");
  });

  it("lists games with live prices, keeps the list when the Store fails, and caps requests", async () => {
    await click("wishlist_add", "in|100");
    await command("list", "psn-india");
    const body = JSON.stringify(replies.at(-1));
    expect(body).toContain("Rs 2,499");
    expect(body).toContain(`${IMG}/cover.png?w=240`);
    expect(body).toContain("in|100");
    expect(body).toContain("PKR 7,519");
    storeDown = true;
    await command("list", "psn-india");
    const down = JSON.stringify(replies.at(-1));
    expect(down).toContain("God &amp; War");
    expect(down).not.toContain("Rs 2,499");
    storeDown = false;
    for (let i = 0; i < 45; i++) {
      t.sqlite.exec(
        `INSERT INTO wishlist_items (account_key, product_id, concept_id, name, source, active, added_at)
         VALUES ('us', 'P${String(i)}', '${String(1000 + i)}', 'Game ${String(i)}', 'manual', 1, 0)`,
      );
    }
    storeCalls = [];
    await command("list");
    expect(storeCalls).toHaveLength(35); // 20 prices + 15 covers
    expect((replies.at(-1)?.blocks as unknown[]).length).toBeLessThanOrEqual(50);
  });

  it("accepts a Store link, reports no match, and ignores malformed clicks", async () => {
    await command("add https://store.playstation.com/en-us/concept/100");
    expect(JSON.stringify(replies.at(-1))).toContain("us|100");
    await command("add nothing here");
    expect(JSON.stringify(replies.at(-1))).toContain("No game with a price");
    const n = replies.length;
    await click("wishlist_add", "zz|100");
    await click("wishlist_add", "us|1; DROP");
    await click("wishlist_add", "us|100", "https://evil.example/x");
    expect(replies).toHaveLength(n);
    expect(rows()).toHaveLength(0);
  });

  it("names the tracked edition, shows covers, and still answers when Slack rejects them", async () => {
    await command("add god of war");
    const body = JSON.stringify(replies.at(-1));
    expect(body).toContain("God &amp; War"); // the product, not the series
    expect(body).not.toContain("The Series");
    expect(body).not.toContain("Deluxe");
    expect(body).toContain(`${IMG}/cover.png?w=240`);
    await click("wishlist_add", "us|100");
    expect(JSON.stringify(replies.at(-1))).toContain("cover.png");
    imagesBroken = true;
    await command("add god of war");
    const plain = JSON.stringify(replies.at(-1));
    expect(plain).toContain("us|100");
    expect(plain).not.toContain("image_url");
  });

  it("accepts an official game page link", async () => {
    await command("add <https://www.playstation.com/en-us/games/god-and-war/?srsltid=abc>");
    expect(JSON.stringify(replies.at(-1))).toContain("us|100");
    await command("add https://www.playstation.com/en-us/games/unknown/");
    expect(JSON.stringify(replies.at(-1))).toContain("No game with a price");
  });

  it("parses verbs and treats a bare name as add", () => {
    expect(parseCommand("  ")).toEqual({ verb: "help", arg: "" });
    expect(parseCommand("LIST")).toEqual({ verb: "list", arg: "" });
    expect(parseCommand("remove  gta 5")).toEqual({ verb: "remove", arg: "gta 5" });
    expect(parseCommand("Addams Family")).toEqual({ verb: "add", arg: "Addams Family" });
  });
});
