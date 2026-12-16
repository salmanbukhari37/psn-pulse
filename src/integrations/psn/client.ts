/**
 * Read-only PSN HTTP client. Adds auth, locale headers, timeouts and retry
 * policy; on HTTP 401 it forces one token refresh and retries once.
 * No write (POST/PUT/PATCH/DELETE) method exists on purpose.
 */
import type { z } from "zod";
import {
  defaultHttpDeps,
  describeEndpoint,
  fetchWithRetry,
  type HttpDeps,
  type RetryPolicy,
} from "../../utils/http";
import { SafeError } from "../../security/redact";

export interface AccessTokenProvider {
  getAccessToken(): Promise<string>;
  invalidate(): Promise<unknown>;
}

export class PsnApiError extends SafeError {
  constructor(
    readonly status: number,
    readonly endpoint: string,
    readonly psnErrorCode?: number,
  ) {
    super(
      `PSN API HTTP ${status} from ${endpoint}${psnErrorCode ? ` (code ${psnErrorCode})` : ""}`,
    );
  }
  /** Privacy settings / not a friend / no permission. */
  get isForbidden(): boolean {
    return this.status === 403;
  }
}

/**
 * Language sent to PSN APIs. Verified 2026-12-16: the messaging (gamingLounge)
 * API answers HTTP 406 (code 2285702) to Accept-Language "en-IN" for any
 * account, while "en-US" works with Country "IN". Store locale is separate.
 */
export const PSN_API_LANGUAGE = "en-US";

export interface PsnClientOptions {
  tokens: AccessTokenProvider;
  /** Accept-Language for PSN APIs; defaults to PSN_API_LANGUAGE. Not the store locale. */
  apiLanguage?: string;
  region?: string;
  http?: HttpDeps;
  retry?: Partial<RetryPolicy>;
}

export interface RawResult {
  status: number;
  ok: boolean;
  durationMs: number;
  body: unknown;
}

export class PsnClient {
  private readonly http: HttpDeps;

  constructor(private readonly opts: PsnClientOptions) {
    this.http = opts.http ?? defaultHttpDeps();
  }

  private headers(token: string): HeadersInit {
    return {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "Accept-Language": this.opts.apiLanguage ?? PSN_API_LANGUAGE,
      Country: this.opts.region ?? "US",
    };
  }

  /** GET returning status + parsed body without throwing on 4xx. Used by probes. */
  async getRaw(url: string): Promise<RawResult> {
    const started = Date.now();
    let token = await this.opts.tokens.getAccessToken();
    let res = await fetchWithRetry(
      url,
      { headers: this.headers(token) },
      this.opts.retry ?? {},
      this.http,
    );
    if (res.status === 401) {
      await res.body?.cancel();
      await this.opts.tokens.invalidate();
      token = await this.opts.tokens.getAccessToken();
      res = await fetchWithRetry(
        url,
        { headers: this.headers(token) },
        this.opts.retry ?? {},
        this.http,
      );
    }
    const text = await res.text();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = { nonJsonBodyLength: text.length };
      }
    }
    return { status: res.status, ok: res.ok, durationMs: Date.now() - started, body };
  }

  /** GET + Zod validation. Throws PsnApiError on non-2xx. */
  async get<T>(url: string, schema: z.ZodType<T>): Promise<T> {
    const r = await this.getRaw(url);
    if (!r.ok) {
      const code = extractPsnErrorCode(r.body);
      throw new PsnApiError(r.status, describeEndpoint(url), code);
    }
    const parsed = schema.safeParse(r.body);
    if (!parsed.success) {
      throw new SafeError(
        `PSN response from ${describeEndpoint(url)} failed validation: ${parsed.error.issues
          .slice(0, 3)
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; ")}`,
      );
    }
    return parsed.data;
  }
}

function extractPsnErrorCode(body: unknown): number | undefined {
  if (body && typeof body === "object" && "error" in body) {
    const e = (body as { error?: { code?: unknown } }).error;
    if (e && typeof e.code === "number") return e.code;
  }
  return undefined;
}
