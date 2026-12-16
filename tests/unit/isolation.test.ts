/**
 * Account isolation: tokens, refresh, failures, dedupe keys. MOCKED HTTP.
 */
import { describe, expect, it } from "vitest";
import { TokenManager } from "../../src/auth/token-manager";
import { openTokens, sealTokens } from "../../src/auth/token-codec";
import type { TokenSet, TokenStore } from "../../src/auth/types";
import { loadConfig } from "../../src/config/env";
import { generateKeyBase64, importKey } from "../../src/security/crypto";
import { runForAccounts } from "../../src/services/account-runner";
import { messageKey } from "../../src/notifications/event-key";
import type { HttpDeps } from "../../src/utils/http";

const NOW = 1_800_000_000_000;
const tokens = (over: Partial<TokenSet> = {}): TokenSet => ({
  accessToken: "acc",
  accessTokenExpiresAt: NOW + 3_600_000,
  refreshToken: "ref",
  refreshTokenExpiresAt: NOW + 9 * 86_400_000,
  scope: "s",
  obtainedAt: NOW - 1,
  source: "npsso",
  ...over,
});

class MemoryStore implements TokenStore {
  constructor(public t: TokenSet | null) {}
  load() {
    return Promise.resolve(this.t);
  }
  save(t: TokenSet) {
    this.t = t;
    return Promise.resolve();
  }
}

function http(handler: (url: string, body: string) => Response): HttpDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    fetch: ((url: string, init: RequestInit) => {
      calls.push(`${url} ${typeof init.body === "string" ? init.body : ""}`);
      return Promise.resolve(handler(url, typeof init.body === "string" ? init.body : ""));
    }) as typeof fetch,
    sleep: () => Promise.resolve(),
    random: () => 0,
  };
}

const tokenResponse = (access: string) =>
  Response.json({
    access_token: access,
    expires_in: 3600,
    refresh_token: `r-${access}`,
    refresh_token_expires_in: 864_000,
    scope: "s",
  });

describe("token isolation", () => {
  it("a sealed US token set cannot be opened as the IN account (AAD binding)", async () => {
    const key = await importKey(generateKeyBase64());
    const sealed = await sealTokens(key, "us", tokens());
    await expect(openTokens(key, "us", sealed)).resolves.toBeTruthy();
    await expect(openTokens(key, "in", sealed)).rejects.toThrow(/Decryption failed/);
  });

  it("refreshing one account never touches the other account's tokens", async () => {
    const usStore = new MemoryStore(
      tokens({ accessToken: "us-old", refreshToken: "us-ref", accessTokenExpiresAt: NOW - 1 }),
    );
    const inStore = new MemoryStore(tokens({ accessToken: "in-current", refreshToken: "in-ref" }));
    const h = http(() => tokenResponse("us-new"));
    const usMgr = new TokenManager({
      accountKey: "us",
      store: usStore,
      npsso: "U".repeat(64),
      http: h,
      now: () => NOW,
    });
    const inMgr = new TokenManager({
      accountKey: "in",
      store: inStore,
      npsso: "I".repeat(64),
      http: h,
      now: () => NOW,
    });

    await expect(usMgr.getAccessToken()).resolves.toBe("us-new");
    await expect(inMgr.getAccessToken()).resolves.toBe("in-current");
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toContain("refresh_token=us-ref");
    expect(h.calls[0]).not.toContain("in-ref");
    expect(inStore.t?.accessToken).toBe("in-current");
  });

  it("one account's rejected NPSSO does not affect the other account", async () => {
    const h = http((url, body) => {
      if (url.includes("/authorize")) {
        return new Response(null, {
          status: 302,
          headers: { location: "x://redirect/?error=login_required&error_code=4165" },
        });
      }
      return body.includes("in-ref") ? tokenResponse("in-new") : new Response("", { status: 500 });
    });
    const usMgr = new TokenManager({
      accountKey: "us",
      store: new MemoryStore(null),
      npsso: "U".repeat(64),
      http: h,
      now: () => NOW,
    });
    const inMgr = new TokenManager({
      accountKey: "in",
      store: new MemoryStore(tokens({ refreshToken: "in-ref", accessTokenExpiresAt: NOW - 1 })),
      npsso: "I".repeat(64),
      http: h,
      now: () => NOW,
    });
    const [usRes, inRes] = await Promise.allSettled([
      usMgr.getAccessToken(),
      inMgr.getAccessToken(),
    ]);
    expect(usRes.status).toBe("rejected");
    expect(inRes).toEqual({ status: "fulfilled", value: "in-new" });
  });
});

describe("refresh-token renewal (maintain)", () => {
  it("re-exchanges the NPSSO when the refresh token is within the renewal window", async () => {
    const store = new MemoryStore(tokens({ refreshTokenExpiresAt: NOW + 24 * 3_600_000 }));
    const h = http((url) =>
      url.includes("/authorize")
        ? new Response(null, { status: 302, headers: { location: "x://redirect/?code=v3.C" } })
        : tokenResponse("fresh"),
    );
    const m = new TokenManager({
      accountKey: "us",
      store,
      npsso: "U".repeat(64),
      http: h,
      now: () => NOW,
    });
    const res = await m.maintain();
    expect(res.action).toBe("renewed");
    expect(store.t?.accessToken).toBe("fresh");
  });

  it("does nothing while the refresh token is far from expiry", async () => {
    const h = http(() => {
      throw new Error("no HTTP expected");
    });
    const m = new TokenManager({
      accountKey: "us",
      store: new MemoryStore(tokens()),
      npsso: "U".repeat(64),
      http: h,
      now: () => NOW,
    });
    expect((await m.maintain()).action).toBe("none");
  });

  it("reports a rejected NPSSO without throwing, so the owner can be alerted while service continues", async () => {
    const store = new MemoryStore(tokens({ refreshTokenExpiresAt: NOW + 3_600_000 }));
    const h = http(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "x://redirect/?error=login_required&error_code=4165" },
        }),
    );
    const m = new TokenManager({
      accountKey: "us",
      store,
      npsso: "U".repeat(64),
      http: h,
      now: () => NOW,
    });
    const res = await m.maintain();
    expect(res.action).toBe("npsso_rejected");
    expect(store.t?.accessToken).toBe("acc");
  });
});

describe("runForAccounts", () => {
  const cfg = loadConfig({
    TOKEN_ENCRYPTION_KEY: btoa(String.fromCharCode(...new Uint8Array(32))),
    SLACK_US_WEBHOOK_URL: "https://hooks.slack.com/services/A/B/us",
    PSN_US_REGION: "US",
    PSN_US_LOCALE: "en-US",
    PSN_US_CURRENCY: "USD",
    SLACK_IN_WEBHOOK_URL: "https://hooks.slack.com/services/A/B/in",
    PSN_IN_REGION: "IN",
    PSN_IN_LOCALE: "en-IN",
    PSN_IN_CURRENCY: "INR",
  });

  it("isolates a failing account from a healthy one", async () => {
    const results = await runForAccounts(cfg.accounts, (a) => {
      if (a.key === "us") return Promise.reject(new Error("PSN exploded with token abc.def"));
      return Promise.resolve(`${a.key}-done`);
    });
    expect(results.find((r) => r.accountKey === "in")).toMatchObject({
      status: "ok",
      value: "in-done",
    });
    expect(results.find((r) => r.accountKey === "us")).toMatchObject({ status: "failed" });
  });

  it("skips disabled accounts without running them", async () => {
    const accounts = cfg.accounts.map((a) => (a.key === "in" ? { ...a, enabled: false } : a));
    const ran: string[] = [];
    const results = await runForAccounts(accounts, (a) => {
      ran.push(a.key);
      return Promise.resolve(true);
    });
    expect(ran).toEqual(["us"]);
    expect(results.find((r) => r.accountKey === "in")).toMatchObject({
      status: "skipped",
      reason: "disabled",
    });
  });
});

describe("event keys", () => {
  it("are deterministic and do not embed the account (dedupe is per (account_key, event_key))", () => {
    expect(messageKey("g1", "1#42")).toBe(messageKey("g1", "1#42"));
    expect(messageKey("g1", "1#42")).toBe("message|g1|1#42");
  });
});
