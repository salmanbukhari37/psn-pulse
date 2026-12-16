import { describe, expect, it, vi } from "vitest";
import {
  backoffDelay,
  DEFAULT_RETRY,
  fetchWithRetry,
  HttpError,
  NetworkError,
  parseRetryAfter,
  type HttpDeps,
} from "../../src/utils/http";

function deps(responses: (Response | Error)[]): HttpDeps & { sleeps: number[]; calls: number } {
  const state = { sleeps: [] as number[], calls: 0 };
  return {
    ...state,
    get calls() {
      return state.calls;
    },
    sleeps: state.sleeps,
    fetch: vi.fn(() => {
      const next = responses[state.calls++];
      if (!next) throw new Error("no more responses");
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    }),
    sleep: (ms) => {
      state.sleeps.push(ms);
      return Promise.resolve();
    },
    random: () => 0.5,
  };
}

describe("fetchWithRetry", () => {
  it("returns non-retryable responses immediately (including 4xx)", async () => {
    const d = deps([new Response("nope", { status: 404 })]);
    const res = await fetchWithRetry("https://x.test/a?secret=1", {}, {}, d);
    expect(res.status).toBe(404);
    expect(d.calls).toBe(1);
  });

  it("retries 5xx with backoff then succeeds", async () => {
    const d = deps([new Response("", { status: 503 }), new Response("ok", { status: 200 })]);
    const res = await fetchWithRetry("https://x.test/a", {}, {}, d);
    expect(res.status).toBe(200);
    expect(d.sleeps).toHaveLength(1);
  });

  it("honours Retry-After on 429", async () => {
    const d = deps([
      new Response("", { status: 429, headers: { "retry-after": "2" } }),
      new Response("ok", { status: 200 }),
    ]);
    await fetchWithRetry("https://x.test/a", {}, {}, d);
    expect(d.sleeps).toEqual([2000]);
  });

  it("gives up immediately when Retry-After exceeds the cap", async () => {
    const d = deps([new Response("", { status: 429, headers: { "retry-after": "3600" } })]);
    const err = await fetchWithRetry("https://x.test/a", {}, {}, d).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).isRateLimited).toBe(true);
    expect(d.calls).toBe(1);
  });

  it("throws NetworkError after exhausting attempts and never leaks the query string", async () => {
    const d = deps([new TypeError("fail"), new TypeError("fail"), new TypeError("fail")]);
    const err = await fetchWithRetry("https://x.test/path?npsso=abc", {}, {}, d).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(NetworkError);
    expect((err as Error).message).toContain("x.test/path");
    expect((err as Error).message).not.toContain("npsso=abc");
  });
});

describe("backoff helpers", () => {
  it("caps exponential backoff and applies jitter", () => {
    expect(backoffDelay(1, DEFAULT_RETRY, () => 0.999)).toBeLessThan(DEFAULT_RETRY.baseDelayMs);
    expect(backoffDelay(20, DEFAULT_RETRY, () => 0.999)).toBeLessThan(DEFAULT_RETRY.maxDelayMs);
  });

  it("parses Retry-After seconds and dates", () => {
    expect(parseRetryAfter("5")).toBe(5000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6000);
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});
