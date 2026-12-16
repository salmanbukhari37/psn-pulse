/**
 * MOCKED tests of the auth flow. These do not prove the live Sony endpoints
 * work — see `pnpm test:psn` for the live, opt-in check.
 */
import { describe, expect, it } from "vitest";
import { exchangeNpssoForCode, refreshTokens } from "../../src/auth/psn-auth";
import { TokenManager } from "../../src/auth/token-manager";
import {
  PsnAuthError,
  ReauthRequiredError,
  type TokenSet,
  type TokenStore,
} from "../../src/auth/types";
import type { HttpDeps } from "../../src/utils/http";

type Handler = (url: string, init: RequestInit) => Response;

function mockHttp(handler: Handler): HttpDeps & { urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    fetch: ((input: string, init: RequestInit) => {
      urls.push(input);
      return Promise.resolve(handler(input, init));
    }) as unknown as typeof fetch,
    sleep: () => Promise.resolve(),
    random: () => 0,
  };
}

const NPSSO = "A".repeat(64);
const tokenJson = (over: Record<string, unknown> = {}) =>
  Response.json({
    access_token: "acc-1",
    expires_in: 3600,
    refresh_token: "ref-1",
    refresh_token_expires_in: 5_183_999,
    scope: "psn:mobile.v2.core psn:clientapp",
    token_type: "bearer",
    ...over,
  });

class MemoryStore implements TokenStore {
  saves = 0;
  constructor(public tokens: TokenSet | null = null) {}
  load() {
    return Promise.resolve(this.tokens);
  }
  save(t: TokenSet) {
    this.saves++;
    this.tokens = t;
    return Promise.resolve();
  }
}

describe("exchangeNpssoForCode", () => {
  it("extracts the code from the redirect Location", async () => {
    const http = mockHttp(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "com.scee.psxandroid.scecompcall://redirect/?code=v3.CODE&cid=x" },
        }),
    );
    await expect(exchangeNpssoForCode(NPSSO, http)).resolves.toBe("v3.CODE");
  });

  it("classifies error_code 4165 as npsso_rejected", async () => {
    const http = mockHttp(
      () =>
        new Response(null, {
          status: 302,
          headers: {
            location:
              "com.scee.psxandroid.scecompcall://redirect/?error=login_required&error_code=4165",
          },
        }),
    );
    await expect(exchangeNpssoForCode(NPSSO, http)).rejects.toMatchObject({
      kind: "npsso_rejected",
    });
  });

  it("classifies HTTP 403 as blocked", async () => {
    const http = mockHttp(() => new Response("denied", { status: 403 }));
    await expect(exchangeNpssoForCode(NPSSO, http)).rejects.toMatchObject({ kind: "blocked" });
  });
});

describe("refreshTokens", () => {
  const prev: TokenSet = {
    accessToken: "old",
    accessTokenExpiresAt: 0,
    refreshToken: "ref-old",
    refreshTokenExpiresAt: 10_000_000,
    scope: "s",
    obtainedAt: 0,
    source: "npsso",
  };

  it("keeps the previous refresh token if the response omits one", async () => {
    const http = mockHttp(() =>
      Response.json({ access_token: "acc-2", expires_in: 3600, scope: "s" }),
    );
    const t = await refreshTokens(prev, http, 1000);
    expect(t.refreshToken).toBe("ref-old");
    expect(t.refreshTokenExpiresAt).toBe(10_000_000);
    expect(t.accessTokenExpiresAt).toBe(1000 + 3_600_000);
  });

  it("maps invalid_grant to refresh_rejected without echoing the body", async () => {
    const http = mockHttp(() =>
      Response.json({ error: "invalid_grant", error_code: 4159 }, { status: 400 }),
    );
    const err = (await refreshTokens(prev, http).catch((e: unknown) => e)) as PsnAuthError;
    expect(err.kind).toBe("refresh_rejected");
    expect(err.message).not.toContain("ref-old");
  });
});

describe("TokenManager", () => {
  const now = 1_000_000_000_000;
  const valid = (over: Partial<TokenSet> = {}): TokenSet => ({
    accessToken: "acc-cached",
    accessTokenExpiresAt: now + 3_600_000,
    refreshToken: "ref-cached",
    refreshTokenExpiresAt: now + 30 * 86_400_000,
    scope: "s",
    obtainedAt: now - 1000,
    source: "refresh",
    ...over,
  });

  it("reuses a valid cached access token without any HTTP call", async () => {
    const http = mockHttp(() => {
      throw new Error("should not be called");
    });
    const m = new TokenManager({
      accountKey: "us",
      store: new MemoryStore(valid()),
      npsso: NPSSO,
      http,
      now: () => now,
    });
    await expect(m.getAccessToken()).resolves.toBe("acc-cached");
    expect(http.urls).toHaveLength(0);
  });

  it("refreshes an expired access token with the refresh token (no NPSSO use)", async () => {
    const http = mockHttp(() => tokenJson({ access_token: "acc-new" }));
    const store = new MemoryStore(valid({ accessTokenExpiresAt: now - 1 }));
    const m = new TokenManager({ accountKey: "us", store, npsso: NPSSO, http, now: () => now });
    await expect(m.getAccessToken()).resolves.toBe("acc-new");
    expect(http.urls).toHaveLength(1);
    expect(http.urls[0]).toContain("/oauth/token");
  });

  it("single-flights concurrent refreshes", async () => {
    const http = mockHttp(() => tokenJson({ access_token: "acc-new" }));
    const store = new MemoryStore(valid({ accessTokenExpiresAt: now - 1 }));
    const m = new TokenManager({ accountKey: "us", store, npsso: NPSSO, http, now: () => now });
    const results = await Promise.all([m.getAccessToken(), m.getAccessToken(), m.getAccessToken()]);
    expect(new Set(results)).toEqual(new Set(["acc-new"]));
    expect(http.urls).toHaveLength(1);
    expect(store.saves).toBe(1);
  });

  it("falls back to NPSSO when the refresh token is rejected", async () => {
    const http = mockHttp((url) => {
      if (url.includes("/authorize")) {
        return new Response(null, {
          status: 302,
          headers: { location: "x://redirect/?code=v3.C" },
        });
      }
      return http.urls.length === 1
        ? Response.json({ error: "invalid_grant" }, { status: 400 })
        : tokenJson({ access_token: "acc-boot" });
    });
    const store = new MemoryStore(valid({ accessTokenExpiresAt: now - 1 }));
    const m = new TokenManager({ accountKey: "us", store, npsso: NPSSO, http, now: () => now });
    await expect(m.getAccessToken()).resolves.toBe("acc-boot");
    expect(store.tokens?.source).toBe("npsso");
  });

  it("raises ReauthRequiredError when nothing can recover", async () => {
    const http = mockHttp(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "x://redirect/?error=login_required&error_code=4165" },
        }),
    );
    const m = new TokenManager({
      accountKey: "us",
      store: new MemoryStore(null),
      npsso: NPSSO,
      http,
      now: () => now,
    });
    await expect(m.getAccessToken()).rejects.toBeInstanceOf(ReauthRequiredError);
  });

  it("does not burn the NPSSO on a transient refresh failure", async () => {
    const http = mockHttp(() => new Response("", { status: 503 }));
    const store = new MemoryStore(valid({ accessTokenExpiresAt: now - 1 }));
    const m = new TokenManager({ accountKey: "us", store, npsso: NPSSO, http, now: () => now });
    await expect(m.getAccessToken()).rejects.toMatchObject({ kind: "transient" });
    expect(http.urls.every((u) => !u.includes("/authorize"))).toBe(true);
  });
});
