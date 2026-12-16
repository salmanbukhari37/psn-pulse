/**
 * Low-level PSN OAuth calls:
 *   NPSSO cookie → authorization code → access + refresh tokens
 *   refresh token → new access token
 * Nothing in this module logs or returns raw secrets in error messages.
 */
import { z } from "zod";
import {
  fetchWithRetry,
  HttpError,
  NetworkError,
  type HttpDeps,
  defaultHttpDeps,
} from "../utils/http";
import { registerSecret } from "../security/redact";
import {
  NPSSO_INVALID_ERROR_CODE,
  PSN_AUTH_BASE_URL,
  PSN_CLIENT_BASIC_AUTH,
  PSN_CLIENT_ID,
  PSN_REDIRECT_URI,
  PSN_SCOPE,
} from "./constants";
import { PsnAuthError, type TokenSet } from "./types";

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
  refresh_token: z.string().min(1).optional(),
  refresh_token_expires_in: z.number().positive().optional(),
  scope: z.string().default(PSN_SCOPE),
  token_type: z.string().optional(),
});

const TokenErrorSchema = z.object({
  error: z.string().optional(),
  error_code: z.union([z.number(), z.string()]).optional(),
});

// Auth calls get one quick retry only: hammering Sony's login service is
// exactly the behaviour that triggers account protection.
const AUTH_RETRY = { maxAttempts: 2, baseDelayMs: 1_000, timeoutMs: 15_000 };

function wrapTransport(err: unknown, step: string): never {
  if (err instanceof HttpError) {
    throw new PsnAuthError("transient", `${step}: ${err.message}`, err.status);
  }
  if (err instanceof NetworkError) throw new PsnAuthError("transient", `${step}: ${err.message}`);
  throw err;
}

/** Step 1: NPSSO cookie → single-use authorization code. */
export async function exchangeNpssoForCode(
  npsso: string,
  deps: HttpDeps = defaultHttpDeps(),
): Promise<string> {
  registerSecret(npsso);
  const query = new URLSearchParams({
    access_type: "offline",
    client_id: PSN_CLIENT_ID,
    redirect_uri: PSN_REDIRECT_URI,
    response_type: "code",
    scope: PSN_SCOPE,
  });

  let res: Response;
  try {
    res = await fetchWithRetry(
      `${PSN_AUTH_BASE_URL}/authorize?${query.toString()}`,
      { method: "GET", headers: { Cookie: `npsso=${npsso}` }, redirect: "manual" },
      AUTH_RETRY,
      deps,
    );
  } catch (err) {
    wrapTransport(err, "authorize");
  }
  await res.body?.cancel();

  const location = res.headers.get("location") ?? "";
  if (res.status >= 300 && res.status < 400 && location) {
    const params = new URLSearchParams(
      location.includes("?") ? location.slice(location.indexOf("?") + 1) : "",
    );
    const code = params.get("code");
    if (code) {
      registerSecret(code);
      return code;
    }
    const errorCode = params.get("error_code") ?? "";
    if (params.has("error")) {
      if (errorCode === NPSSO_INVALID_ERROR_CODE || params.get("error") === "login_required") {
        throw new PsnAuthError(
          "npsso_rejected",
          `NPSSO was rejected (error_code ${errorCode || "n/a"})`,
          res.status,
        );
      }
      throw new PsnAuthError(
        "unexpected",
        `authorize redirected with error_code ${errorCode || "n/a"}`,
        res.status,
      );
    }
    throw new PsnAuthError("unexpected", "authorize redirect did not contain a code", res.status);
  }
  if (res.status === 403) {
    throw new PsnAuthError(
      "blocked",
      "authorize returned HTTP 403 (request refused by Sony edge)",
      403,
    );
  }
  throw new PsnAuthError(
    "unexpected",
    `authorize returned HTTP ${res.status} without redirect`,
    res.status,
  );
}

async function postToken(
  body: URLSearchParams,
  step: string,
  rejectedKind: "npsso_rejected" | "refresh_rejected",
  deps: HttpDeps,
  now: number,
  previous?: TokenSet,
): Promise<TokenSet> {
  let res: Response;
  try {
    res = await fetchWithRetry(
      `${PSN_AUTH_BASE_URL}/token`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${PSN_CLIENT_BASIC_AUTH}`,
        },
        body: body.toString(),
      },
      AUTH_RETRY,
      deps,
    );
  } catch (err) {
    wrapTransport(err, step);
  }

  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new PsnAuthError(
      res.status === 403 ? "blocked" : "unexpected",
      `${step}: HTTP ${res.status}, non-JSON body`,
      res.status,
    );
  }

  if (!res.ok) {
    const parsed = TokenErrorSchema.safeParse(json);
    const oauthError = parsed.success ? (parsed.data.error ?? "unknown") : "unknown";
    const code = parsed.success ? String(parsed.data.error_code ?? "n/a") : "n/a";
    if (res.status === 400 || res.status === 401) {
      throw new PsnAuthError(
        rejectedKind,
        `${step}: ${oauthError} (error_code ${code})`,
        res.status,
      );
    }
    if (res.status === 403) throw new PsnAuthError("blocked", `${step}: HTTP 403`, 403);
    throw new PsnAuthError("unexpected", `${step}: HTTP ${res.status} ${oauthError}`, res.status);
  }

  const parsed = TokenResponseSchema.safeParse(json);
  if (!parsed.success)
    throw new PsnAuthError("unexpected", `${step}: token response failed validation`);
  const t = parsed.data;
  registerSecret(t.access_token);
  registerSecret(t.refresh_token);

  const refreshToken = t.refresh_token ?? previous?.refreshToken;
  const refreshTokenExpiresAt =
    t.refresh_token_expires_in !== undefined
      ? now + t.refresh_token_expires_in * 1000
      : previous?.refreshTokenExpiresAt;
  if (!refreshToken || refreshTokenExpiresAt === undefined) {
    throw new PsnAuthError("unexpected", `${step}: response contained no refresh token`);
  }
  return {
    accessToken: t.access_token,
    accessTokenExpiresAt: now + t.expires_in * 1000,
    refreshToken,
    refreshTokenExpiresAt,
    scope: t.scope,
    obtainedAt: now,
    source: rejectedKind === "npsso_rejected" ? "npsso" : "refresh",
  };
}

/** Step 2: authorization code → token set. */
export function exchangeCodeForTokens(
  code: string,
  deps: HttpDeps = defaultHttpDeps(),
  now = Date.now(),
): Promise<TokenSet> {
  return postToken(
    new URLSearchParams({
      code,
      redirect_uri: PSN_REDIRECT_URI,
      grant_type: "authorization_code",
      token_format: "jwt",
    }),
    "code exchange",
    "npsso_rejected",
    deps,
    now,
  );
}

/** Refresh grant. Keeps the previous refresh token if Sony does not rotate it. */
export function refreshTokens(
  previous: TokenSet,
  deps: HttpDeps = defaultHttpDeps(),
  now = Date.now(),
): Promise<TokenSet> {
  return postToken(
    new URLSearchParams({
      refresh_token: previous.refreshToken,
      grant_type: "refresh_token",
      token_format: "jwt",
      scope: PSN_SCOPE,
    }),
    "refresh",
    "refresh_rejected",
    deps,
    now,
    previous,
  );
}

/** Full bootstrap from NPSSO. */
export async function authenticateWithNpsso(
  npsso: string,
  deps: HttpDeps = defaultHttpDeps(),
  now: () => number = Date.now,
): Promise<TokenSet> {
  const code = await exchangeNpssoForCode(npsso, deps);
  return exchangeCodeForTokens(code, deps, now());
}
