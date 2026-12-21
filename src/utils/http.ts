/**
 * Outbound HTTP with timeouts, bounded retries, exponential backoff with full
 * jitter, and Retry-After handling for HTTP 429 / 503.
 */
import { SafeError } from "../security/redact";

export interface RetryPolicy {
  /** Total attempts including the first one. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Per-attempt timeout. */
  timeoutMs: number;
  /** Never wait longer than this for a Retry-After header (Workers have finite wall time). */
  maxRetryAfterMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 500,
  maxDelayMs: 8_000,
  timeoutMs: 10_000,
  maxRetryAfterMs: 30_000,
};

export class HttpError extends SafeError {
  constructor(
    readonly status: number,
    readonly endpoint: string,
    readonly retryAfterMs?: number,
  ) {
    super(`HTTP ${status} from ${endpoint}`);
  }
  get isRateLimited(): boolean {
    return this.status === 429;
  }
  get isAuthError(): boolean {
    return this.status === 401;
  }
}

export class NetworkError extends SafeError {}

export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export interface HttpDeps {
  fetch: typeof fetch;
  sleep: Sleep;
  random: () => number;
}

export const defaultHttpDeps = (): HttpDeps => ({
  fetch: (input, init) => fetch(input, init),
  sleep: realSleep,
  random: Math.random,
});

/** Strip the query string so logs never contain request parameters. */
export function describeEndpoint(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}`;
  } catch {
    return "invalid-url";
  }
}

/** The URL of a fetch() input as a string. */
export function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

/** A fetch() body as text ("" when absent or not a string). */
export function bodyText(init?: RequestInit): string {
  return typeof init?.body === "string" ? init.body : "";
}

export function parseRetryAfter(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export function backoffDelay(attempt: number, policy: RetryPolicy, random: () => number): number {
  const cap = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
  return Math.floor(random() * cap); // full jitter
}

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

/**
 * Fetch with retries. Returns the final Response for any status that is not
 * retried (including 4xx), leaving status interpretation to the caller.
 * Throws HttpError only when retries are exhausted on a retryable status,
 * and NetworkError when the request never produced a response.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  policy: Partial<RetryPolicy> = {},
  deps: HttpDeps = defaultHttpDeps(),
): Promise<Response> {
  const p = { ...DEFAULT_RETRY, ...policy };
  const endpoint = describeEndpoint(url);

  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await deps.fetch(url, { ...init, signal: AbortSignal.timeout(p.timeoutMs) });
    } catch (err) {
      const reason =
        err instanceof Error && err.name === "TimeoutError" ? "timeout" : "network error";
      if (attempt >= p.maxAttempts) {
        throw new NetworkError(`${reason} calling ${endpoint} after ${attempt} attempt(s)`);
      }
      await deps.sleep(backoffDelay(attempt, p, deps.random));
      continue;
    }

    if (!RETRYABLE_STATUS.has(res.status)) return res;

    const retryAfter = parseRetryAfter(res.headers.get("retry-after"));
    // Drain the body so the connection can be reused.
    await res.body?.cancel();
    if (attempt >= p.maxAttempts || (retryAfter !== undefined && retryAfter > p.maxRetryAfterMs)) {
      throw new HttpError(res.status, endpoint, retryAfter);
    }
    await deps.sleep(retryAfter ?? backoffDelay(attempt, p, deps.random));
  }
}
