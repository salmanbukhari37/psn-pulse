/**
 * Phase 1 core: D1 repositories and the scheduler, against real migrations
 * on node:sqlite. ALL HTTP IS MOCKED: no PSN, Store, FX or Slack request is
 * made, so these tests do not prove the live services work.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/env";
import { openTokens } from "../../src/auth/token-codec";
import type { TokenSet } from "../../src/auth/types";
import { acquireLease, releaseLease } from "../../src/db/lease";
import { claimDue, drainOutbox, enqueue, markFailed, MAX_ATTEMPTS } from "../../src/db/outbox";
import { syncAccounts } from "../../src/db/accounts";
import { D1TokenStore } from "../../src/db/token-store";
import { failureSchedule } from "../../src/db/jobs";
import { SlackRouter } from "../../src/notifications/router";
import { importKey } from "../../src/security/crypto";
import { runScheduled } from "../../src/services/scheduler";
import type { HttpDeps } from "../../src/utils/http";
import { createTestD1, type TestD1 } from "../helpers/d1-shim";

const KEY_B64 = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const HOOK_US = "https://hooks.slack.com/services/T0/BUS/us-secret";
const HOOK_IN = "https://hooks.slack.com/services/T0/BIN/in-secret";
const NPSSO_US = "U".repeat(64);
const NPSSO_IN = "I".repeat(64);

const ENV = {
  TOKEN_ENCRYPTION_KEY: KEY_B64,
  TIMEZONE: "Asia/Karachi",
  DEALS_DIGEST_HOUR: "20",
  LOCAL_CURRENCY: "PKR",
  PSN_US_NPSSO: NPSSO_US,
  SLACK_US_WEBHOOK_URL: HOOK_US,
  PSN_US_REGION: "US",
  PSN_US_LOCALE: "en-US",
  PSN_US_CURRENCY: "USD",
  PSN_IN_NPSSO: NPSSO_IN,
  SLACK_IN_WEBHOOK_URL: HOOK_IN,
  PSN_IN_REGION: "IN",
  PSN_IN_LOCALE: "en-IN",
  PSN_IN_CURRENCY: "INR",
};
const cfg = loadConfig(ENV);

/** 20:30 PKT on 2026-12-16 (UTC+5) — inside the deals window. */
const T_DIGEST = Date.UTC(2026, 11, 16, 15, 30);
/** 10:00 PKT — outside the deals window. */
const T_MORNING = Date.UTC(2026, 11, 16, 5, 0);

let t: TestD1;
beforeEach(() => {
  t = createTestD1();
});

const tokens = (over: Partial<TokenSet> = {}): TokenSet => ({
  accessToken: "acc",
  accessTokenExpiresAt: T_DIGEST + 3_600_000,
  refreshToken: "ref",
  refreshTokenExpiresAt: T_DIGEST + 10 * 86_400_000,
  scope: "psn:mobile.v2.core psn:clientapp",
  obtainedAt: T_DIGEST,
  source: "npsso",
  ...over,
});

// ---------------------------------------------------------------- fake network
interface FakeOptions {
  rejectNpsso?: string;
  storeFails?: string;
  storeRotated?: boolean;
  /** Friend ids per account region (Country header). */
  friends?: Record<string, string[]>;
  /** Mutable presence per friend id, read on every presence request. */
  presence?: Map<string, { online: boolean; titleId?: string; titleName?: string; last?: string }>;
  onlineIds?: Record<string, string>;
}
interface Call {
  url: string;
  headers: Headers;
  body: string;
}

function fakeNet(opts: FakeOptions = {}) {
  const calls: Call[] = [];
  let code = 0;
  const deps: HttpDeps = {
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : "";
      calls.push({ url, headers, body });
      if (url.includes("/oauth/authorize")) {
        const npsso = headers.get("cookie") ?? "";
        if (opts.rejectNpsso && npsso.includes(opts.rejectNpsso)) {
          return new Response(null, {
            status: 302,
            headers: {
              location:
                "com.scee.psxandroid.scecompcall://redirect/?error=login_required&error_code=4165",
            },
          });
        }
        code++;
        return new Response(null, {
          status: 302,
          headers: {
            location: `com.scee.psxandroid.scecompcall://redirect/?code=v3.C${String(code)}`,
          },
        });
      }
      if (url.includes("/oauth/token")) {
        return Response.json({
          access_token: `acc-${String(code)}`,
          expires_in: 3600,
          refresh_token: `ref-${String(code)}`,
          refresh_token_expires_in: 863_999,
          scope: "psn:mobile.v2.core psn:clientapp",
          token_type: "bearer",
        });
      }
      if (url.startsWith("https://web.np.playstation.com/api/graphql/v1/op")) {
        const locale = headers.get("x-psn-store-locale-override") ?? "";
        if (opts.storeRotated)
          return new Response('{"message":"Query x not whitelisted"}', { status: 400 });
        if (opts.storeFails === locale) return new Response("boom", { status: 500 });
        const [base, sale] = locale === "en-IN" ? ["Rs 4,399", "Rs 2,199"] : ["$69.99", "$39.89"];
        return Response.json({
          data: {
            categoryGridRetrieve: {
              pageInfo: { totalCount: 4000, isLast: false },
              products: [
                {
                  id: "UP0102-PPSA30803_00-REREQUIEM0000000",
                  name: "Resident Evil Requiem",
                  platforms: ["PS5"],
                  price: { basePrice: base, discountedPrice: sale, discountText: "-50%" },
                  media: [],
                },
              ],
            },
          },
        });
      }
      if (url.startsWith("https://open.er-api.com/v6/latest/")) {
        const b = url.slice(url.lastIndexOf("/") + 1);
        return Response.json({
          result: "success",
          base_code: b,
          time_last_update_utc: "Wed, 16 Dec 2026 00:02:31 +0000",
          rates: { PKR: b === "USD" ? 276.84 : 3.0066 },
        });
      }
      if (url.startsWith("https://m.np.playstation.com/api/userProfile/")) {
        const country = headers.get("country") ?? "";
        expect(headers.get("authorization")).toMatch(/^Bearer acc-/);
        if (url.includes("/me/friends?")) {
          const ids = opts.friends?.[country] ?? [];
          return Response.json({ friends: ids, totalItemCount: ids.length });
        }
        if (url.includes("/basicPresences?")) {
          const ids = (new URL(url).searchParams.get("accountIds") ?? "").split(",");
          return Response.json({
            basicPresences: ids.map((id) => {
              const p = opts.presence?.get(id);
              return {
                accountId: id,
                availability: p?.online ? "availableToPlay" : "unavailable",
                primaryPlatformInfo: {
                  onlineStatus: p?.online ? "online" : "offline",
                  platform: "PS5",
                  lastOnlineDate: p?.last ?? "2026-12-16T09:00:00.000Z",
                },
                ...(p?.online && p.titleId
                  ? {
                      gameTitleInfoList: [
                        { npTitleId: p.titleId, titleName: p.titleName, launchPlatform: "PS5" },
                      ],
                    }
                  : {}),
              };
            }),
          });
        }
        const m = /users\/(\d+)\/profiles/.exec(url);
        if (m?.[1]) {
          return Response.json({
            onlineId: opts.onlineIds?.[m[1]] ?? `Player${m[1].slice(-3)}`,
            personalDetail: { firstName: "Real", lastName: "Name" },
          });
        }
      }
      if (url.startsWith("https://hooks.slack.com/")) return new Response("ok", { status: 200 });
      return Promise.reject(new TypeError(`unexpected request ${url}`));
    },
    sleep: () => Promise.resolve(),
    random: () => 0.5,
  };
  const slack = () => calls.filter((c) => c.url.startsWith("https://hooks.slack.com/"));
  return { deps, calls, slack };
}

const run = (net: ReturnType<typeof fakeNet>, at: number) =>
  runScheduled({ db: t.d1, env: ENV, http: net.deps, now: () => at });

const count = (sql: string) => (t.sqlite.prepare(sql).get() as { n: number }).n;

// ---------------------------------------------------------------- leases
describe("leases", () => {
  it("allows one holder at a time and lets an expired lease be taken over", async () => {
    expect(await acquireLease(t.d1, "run:scheduler", "a", 1000, 0)).toBe(true);
    expect(await acquireLease(t.d1, "run:scheduler", "b", 1000, 500)).toBe(false);
    expect(await acquireLease(t.d1, "run:scheduler", "a", 1000, 600)).toBe(true); // renew own
    expect(await acquireLease(t.d1, "run:scheduler", "b", 1000, 1601)).toBe(true); // expired
    await releaseLease(t.d1, "run:scheduler", "a"); // not the holder: no effect
    expect(await acquireLease(t.d1, "run:scheduler", "c", 1000, 1700)).toBe(false);
  });
});

// ---------------------------------------------------------------- token store
describe("D1TokenStore", () => {
  beforeEach(async () => {
    await syncAccounts(t.d1, cfg.accounts, 0);
  });

  it("stores tokens sealed, never in clear, and round-trips them", async () => {
    const key = await importKey(KEY_B64);
    const store = new D1TokenStore({ db: t.d1, key, accountKey: "us", now: () => T_DIGEST });
    await store.save(tokens({ accessToken: "SECRET-ACCESS", refreshToken: "SECRET-REFRESH" }));
    const raw = JSON.stringify(t.sqlite.prepare("SELECT * FROM auth_state").all());
    expect(raw).not.toContain("SECRET-ACCESS");
    expect(raw).not.toContain("SECRET-REFRESH");
    expect((await store.load())?.accessToken).toBe("SECRET-ACCESS");
  });

  it("cannot read another account's tokens (AAD bound to the account)", async () => {
    const key = await importKey(KEY_B64);
    await new D1TokenStore({ db: t.d1, key, accountKey: "us" }).save(tokens());
    t.sqlite.exec(
      "INSERT INTO auth_state (account_key, sealed_tokens, access_expires_at, refresh_expires_at, updated_at) SELECT 'in', sealed_tokens, 0, 0, 0 FROM auth_state WHERE account_key = 'us'",
    );
    expect(await new D1TokenStore({ db: t.d1, key, accountKey: "in" }).load()).toBeNull();
  });

  it("serializes renewal with an auth lease and gives up cleanly when busy", async () => {
    const key = await importKey(KEY_B64);
    const store = new D1TokenStore({
      db: t.d1,
      key,
      accountKey: "us",
      now: () => 0,
      sleep: () => Promise.resolve(),
    });
    await acquireLease(t.d1, "auth:us", "someone-else", 60_000, 0);
    await expect(store.withLock(() => Promise.resolve(1))).rejects.toThrow(/busy/);
    await releaseLease(t.d1, "auth:us", "someone-else");
    await expect(store.withLock(() => Promise.resolve(2))).resolves.toBe(2);
    expect(count("SELECT COUNT(*) AS n FROM locks")).toBe(0);
  });
});

// ---------------------------------------------------------------- outbox
describe("outbox", () => {
  beforeEach(async () => {
    await syncAccounts(t.d1, cfg.accounts, 0);
  });
  const msg = { text: "hi" };

  it("dedupes per account, and history blocks re-delivery after purge", async () => {
    const e = (account: string) =>
      enqueue(t.d1, {
        accountKey: account,
        eventKey: "deals_digest|2026-12-16",
        feature: "store_deals",
        message: msg,
        now: 0,
      });
    expect(await e("us")).toBe(true);
    expect(await e("us")).toBe(false);
    expect(await e("in")).toBe(true);
    const net = fakeNet();
    const res = await drainOutbox(t.d1, new SlackRouter(cfg.accounts, net.deps), () => 1, 10);
    expect(res.sent).toBe(2);
    t.sqlite.exec("DELETE FROM notification_outbox");
    expect(await e("us")).toBe(false); // already in notification_history
  });

  it("routes every row strictly to its own account's webhook", async () => {
    await enqueue(t.d1, {
      accountKey: "us",
      eventKey: "a",
      feature: "store_deals",
      message: { text: "[US]" },
      now: 0,
    });
    await enqueue(t.d1, {
      accountKey: "in",
      eventKey: "b",
      feature: "store_deals",
      message: { text: "[IN]" },
      now: 0,
    });
    const net = fakeNet();
    await drainOutbox(t.d1, new SlackRouter(cfg.accounts, net.deps), () => 1, 10);
    const sent = net.slack().map((c) => [c.url, (JSON.parse(c.body) as { text: string }).text]);
    expect(sent).toEqual(
      expect.arrayContaining([
        [HOOK_US, "[US]"],
        [HOOK_IN, "[IN]"],
      ]),
    );
    expect(sent).toHaveLength(2);
  });

  it("retries retryable failures with backoff and gives up after MAX_ATTEMPTS", async () => {
    await enqueue(t.d1, {
      accountKey: "us",
      eventKey: "x",
      feature: "store_deals",
      message: msg,
      now: 0,
    });
    let now = 0;
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      const [row] = await claimDue(t.d1, now, 1);
      expect(row?.attempts).toBe(i - 1);
      if (!row) return;
      const r = await markFailed(t.d1, row, { retryable: true, reason: "http_500" }, now);
      expect(r).toBe(i < MAX_ATTEMPTS ? "retry" : "dead");
      expect(await claimDue(t.d1, now, 1)).toHaveLength(0); // backoff: not due yet
      now += 10 * 3_600_000;
    }
    expect(count("SELECT COUNT(*) AS n FROM notification_outbox WHERE status = 'dead'")).toBe(1);
  });

  it("re-claims a row whose send crashed once its lease expires", async () => {
    await enqueue(t.d1, {
      accountKey: "us",
      eventKey: "y",
      feature: "store_deals",
      message: msg,
      now: 0,
    });
    expect(await claimDue(t.d1, 0, 5)).toHaveLength(1);
    expect(await claimDue(t.d1, 60_000, 5)).toHaveLength(0);
    expect(await claimDue(t.d1, 11 * 60_000, 5)).toHaveLength(1);
  });
});

describe("job backoff", () => {
  it("grows exponentially, is capped, and opens a circuit after 5 failures", () => {
    let prev;
    const seen: number[] = [];
    for (let i = 0; i < 6; i++) {
      const s = failureSchedule(prev, 3600, 0, () => 1);
      seen.push(s.nextRunAt);
      prev = {
        account_key: "us",
        job: "auth",
        interval_sec: 3600,
        next_run_at: s.nextRunAt,
        last_success_at: null,
        consecutive_failures: s.failures,
        circuit_open_until: s.circuitOpenUntil,
        last_error: null,
      };
      if (i === 4) expect(s.circuitOpenUntil).not.toBeNull();
    }
    expect(seen[1]).toBeGreaterThan(seen[0] ?? 0);
    expect(Math.max(...seen)).toBeLessThanOrEqual(6 * 3_600_000);
  });
});

// ---------------------------------------------------------------- scheduler
describe("scheduler (end-to-end, mocked network)", () => {
  it("bootstraps both accounts, sends one deals digest per channel with PKR, never crossing", async () => {
    const net = fakeNet();
    const s = await run(net, T_DIGEST);
    expect(s.ran).toBe(true);
    expect(s.accounts.map((a) => a.status)).toEqual(["ok", "ok"]);
    expect(count("SELECT COUNT(*) AS n FROM auth_state")).toBe(2);

    const posts = net.slack();
    expect(posts).toHaveLength(2);
    const us = posts.find((p) => p.url === HOOK_US)?.body ?? "";
    const india = posts.find((p) => p.url === HOOK_IN)?.body ?? "";
    expect(us).toContain("$39.89");
    expect(us).toContain("1 USD = 276.84 PKR");
    expect(us).toContain("/en-us/product/");
    expect(us).not.toContain("Rs 2,199");
    expect(india).toContain("Rs 2,199");
    expect(india).toContain("1 INR = 3.007 PKR");
    expect(india).toContain("/en-in/product/");
    expect(india).not.toContain("$39.89");

    // Tokens are stored per account and sealed for that account only.
    const key = await importKey(KEY_B64);
    const row = t.sqlite
      .prepare("SELECT sealed_tokens FROM auth_state WHERE account_key = 'in'")
      .get() as {
      sealed_tokens: string;
    };
    expect((await openTokens(key, "in", row.sealed_tokens)).accessToken).toMatch(/^acc-/);
    await expect(openTokens(key, "us", row.sealed_tokens)).rejects.toThrow();
  });

  it("does not send the same digest twice and does no work when nothing is due", async () => {
    await run(fakeNet(), T_DIGEST);
    const net2 = fakeNet();
    await run(net2, T_DIGEST + 3 * 60_000);
    expect(net2.calls).toHaveLength(0);
  });

  it("sends no digest outside the configured hour", async () => {
    const net = fakeNet();
    await run(net, T_MORNING);
    expect(net.slack()).toHaveLength(0);
    expect(net.calls.some((c) => c.url.includes("graphql"))).toBe(false);
  });

  it("skips a run when another invocation holds the scheduler lease", async () => {
    await acquireLease(t.d1, "run:scheduler", "other", 240_000, T_DIGEST);
    const net = fakeNet();
    expect((await run(net, T_DIGEST)).ran).toBe(false);
    expect(net.calls).toHaveLength(0);
  });

  it("isolates failures: the India store failing does not stop the US digest", async () => {
    const net = fakeNet({ storeFails: "en-IN" });
    const s = await run(net, T_DIGEST);
    expect(s.accounts.map((a) => a.status)).toEqual(["ok", "ok"]);
    expect(net.slack().map((p) => p.url)).toEqual([HOOK_US]);
    const job = t.sqlite
      .prepare(
        "SELECT consecutive_failures, next_run_at FROM job_state WHERE account_key = 'in' AND job = 'deals'",
      )
      .get() as { consecutive_failures: number; next_run_at: number };
    expect(job.consecutive_failures).toBe(1);
    expect(job.next_run_at).toBeGreaterThan(T_DIGEST);
  });

  it("sends ONE sign-in alert per rejected NPSSO, only to that account's channel", async () => {
    const net = fakeNet({ rejectNpsso: NPSSO_IN });
    await run(net, T_MORNING);
    const posts = net.slack();
    expect(posts).toHaveLength(1);
    expect(posts[0]?.url).toBe(HOOK_IN);
    expect(posts[0]?.body).toContain("PSN Sign-in Needed");
    expect(posts[0]?.body).not.toContain(NPSSO_IN);
    expect(count("SELECT COUNT(*) AS n FROM auth_state")).toBe(1); // US still signed in

    const later = fakeNet({ rejectNpsso: NPSSO_IN });
    await run(later, T_MORNING + 2 * 3_600_000);
    expect(later.slack()).toHaveLength(0);
  });

  it("alerts once when every Store query id is rotated, and keeps other jobs running", async () => {
    const net = fakeNet({ storeRotated: true });
    const s = await run(net, T_DIGEST);
    expect(s.accounts.map((a) => a.status)).toEqual(["ok", "ok"]);
    const bodies = net.slack().map((p) => p.body);
    expect(bodies).toHaveLength(2);
    for (const b of bodies) expect(b).toContain("Store Deals Paused");
    expect(count("SELECT COUNT(*) AS n FROM auth_state")).toBe(2);
  });

  it("keeps an idle tick within the free-tier per-invocation D1 query budget", async () => {
    await run(fakeNet(), T_DIGEST);
    const before = t.queries;
    await run(fakeNet(), T_DIGEST + 3 * 60_000);
    // Free plan allows 50 queries per invocation; an idle tick with presence polling uses ~11.
    expect(t.queries - before).toBeLessThanOrEqual(16);
  });
});

// ---------------------------------------------------------------- presence (Phase 2)
describe("friends & presence (end-to-end, mocked network)", () => {
  const SHARED = "1000000000000000001"; // a friend of BOTH accounts
  const IN_ONLY = "2000000000000000002";
  const US_ONLY = "3000000000000000003";
  const TICK = 3 * 60_000;

  function setup() {
    const presence = new Map<
      string,
      { online: boolean; titleId?: string; titleName?: string; last?: string }
    >();
    const net = fakeNet({
      friends: { US: [SHARED, US_ONLY], IN: [SHARED, IN_ONLY] },
      presence,
      onlineIds: { [SHARED]: "SharedPal", [IN_ONLY]: "DesiGamer", [US_ONLY]: "YankeePlayer" },
    });
    return { presence, net };
  }
  const posts = (net: ReturnType<typeof fakeNet>, from = 0) =>
    net
      .slack()
      .slice(from)
      .map((p) => ({ url: p.url, text: (JSON.parse(p.body) as { text: string }).text }));

  it("baselines silently, then notifies 'started playing' only in the right channel", async () => {
    const { presence, net } = setup();
    await run(net, T_MORNING); // auth + friends + baseline
    expect(net.slack()).toHaveLength(0);
    expect(count("SELECT COUNT(*) AS n FROM friends")).toBe(4);
    expect(count("SELECT COUNT(*) AS n FROM presence_state")).toBe(4);
    // Only onlineId is stored; real-name profile fields never are.
    expect(JSON.stringify(t.sqlite.prepare("SELECT * FROM friends").all())).not.toContain("Real");

    presence.set(IN_ONLY, {
      online: true,
      titleId: "PPSA01521_00",
      titleName: "Horizon Forbidden West",
    });
    await run(net, T_MORNING + TICK);
    expect(posts(net)).toEqual([
      {
        url: HOOK_IN,
        text: expect.stringContaining(
          "[IN] 🎮 Friend Started Playing: DesiGamer · Horizon Forbidden West",
        ) as string,
      },
    ]);

    await run(net, T_MORNING + 2 * TICK); // unchanged: nothing new
    expect(net.slack()).toHaveLength(1);
  });

  it("notifies each account separately for a shared friend, with its own region tag", async () => {
    const { presence, net } = setup();
    await run(net, T_MORNING);
    presence.set(SHARED, { online: true });
    await run(net, T_MORNING + TICK);
    const sent = posts(net);
    expect(sent).toHaveLength(2);
    expect(sent.find((p) => p.url === HOOK_US)?.text).toMatch(
      /^\[US\] 🟢 Friend Online: SharedPal/,
    );
    expect(sent.find((p) => p.url === HOOK_IN)?.text).toMatch(
      /^\[IN\] 🟢 Friend Online: SharedPal/,
    );
  });

  it("debounces offline and respects the per-account offline toggle (default off)", async () => {
    const { presence, net } = setup();
    await run(net, T_MORNING);
    // Turn friend_offline ON for IN only.
    t.sqlite
      .prepare(
        "INSERT INTO notification_preferences (account_key, feature, enabled, updated_at) VALUES ('in', 'friend_offline', 1, 0)",
      )
      .run();
    presence.set(SHARED, { online: true });
    await run(net, T_MORNING + TICK); // online (US + IN)
    const afterOnline = net.slack().length;

    presence.set(SHARED, { online: false, last: "2026-12-16T05:05:00.000Z" });
    await run(net, T_MORNING + 2 * TICK); // first offline reading: candidate only
    expect(net.slack()).toHaveLength(afterOnline);

    await run(net, T_MORNING + 3 * TICK); // still offline: confirmed
    const sent = posts(net, afterOnline);
    expect(sent).toEqual([
      {
        url: HOOK_IN,
        text: expect.stringContaining("[IN] ⚫ Friend Offline: SharedPal") as string,
      },
    ]);
  });

  it("does not send offline/online for a single flaky reading", async () => {
    const { presence, net } = setup();
    await run(net, T_MORNING);
    presence.set(US_ONLY, { online: true });
    await run(net, T_MORNING + TICK);
    const n = net.slack().length;
    presence.set(US_ONLY, { online: false });
    await run(net, T_MORNING + 2 * TICK);
    presence.set(US_ONLY, { online: true });
    await run(net, T_MORNING + 3 * TICK);
    expect(net.slack()).toHaveLength(n);
  });

  it("never retries a rejected NPSSO every tick: PSN jobs wait for the hourly auth job", async () => {
    const net = fakeNet({ rejectNpsso: NPSSO_IN, friends: { US: [US_ONLY], IN: [IN_ONLY] } });
    await run(net, T_MORNING);
    const authorizeCalls = () =>
      net.calls.filter(
        (c) =>
          c.url.includes("/oauth/authorize") && (c.headers.get("cookie") ?? "").includes(NPSSO_IN),
      ).length;
    expect(authorizeCalls()).toBe(1);
    for (let i = 1; i <= 5; i++) await run(net, T_MORNING + i * TICK);
    expect(authorizeCalls()).toBe(1);
  });
});
