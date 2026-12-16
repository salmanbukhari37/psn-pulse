/**
 * Token lifecycle for ONE account (instantiate one manager per account):
 *  - reuse the cached access token until shortly before expiry (~60 min life)
 *  - refresh with the refresh token (never re-exchange NPSSO per poll)
 *  - fall back to the NPSSO only when the refresh token is rejected/expired
 *  - proactively re-exchange the NPSSO before the refresh token expires
 *    (live test 2026-12-16: refresh tokens last ~10 days and a refresh grant
 *    neither rotates nor extends them)
 *  - raise ReauthRequiredError when no automatic path is left
 * Concurrency: in-process single-flight + optional store-level lock with a
 * re-read after the lock is acquired (double-checked).
 */
import { registerSecret } from "../security/redact";
import { silentLogger, type Logger } from "../utils/logger";
import { defaultHttpDeps, type HttpDeps } from "../utils/http";
import { authenticateWithNpsso, refreshTokens } from "./psn-auth";
import { PsnAuthError, ReauthRequiredError, type TokenSet, type TokenStore } from "./types";

export interface TokenManagerOptions {
  accountKey: string;
  store: TokenStore;
  npsso?: string | undefined;
  logger?: Logger;
  http?: HttpDeps;
  now?: () => number;
  /** Refresh this long before the access token expires. */
  accessSkewMs?: number;
  /** Treat the refresh token as unusable this long before it expires. */
  refreshSkewMs?: number;
  /** Re-exchange the NPSSO when the refresh token has less than this left. */
  renewWindowMs?: number;
}

export type AuthState =
  "missing" | "ok" | "access_expired" | "refresh_expiring" | "refresh_expired";

export interface AuthStatus {
  state: AuthState;
  accessExpiresInSec?: number;
  refreshExpiresInSec?: number;
  source?: TokenSet["source"];
}

export type MaintainResult =
  | { action: "none"; status: AuthStatus }
  | { action: "renewed"; status: AuthStatus }
  /** NPSSO rejected while the refresh token still works: alert the owner, keep running. */
  | { action: "npsso_rejected"; status: AuthStatus };

const HOUR_MS = 3_600_000;

export class TokenManager {
  readonly accountKey: string;
  private readonly store: TokenStore;
  private readonly npsso: string | undefined;
  private readonly log: Logger;
  private readonly http: HttpDeps;
  private readonly now: () => number;
  private readonly accessSkewMs: number;
  private readonly refreshSkewMs: number;
  private readonly renewWindowMs: number;
  private inflight: Promise<TokenSet> | null = null;
  /**
   * Tokens as last read or written by this instance (undefined = not read yet).
   * One manager lives for one scheduler run, so this saves a D1 read per PSN
   * request; renewal still re-reads under the lock.
   */
  private memo: TokenSet | null | undefined;

  constructor(opts: TokenManagerOptions) {
    this.accountKey = opts.accountKey;
    this.store = opts.store;
    this.npsso = opts.npsso;
    this.log = (opts.logger ?? silentLogger).child({ account: opts.accountKey });
    this.http = opts.http ?? defaultHttpDeps();
    this.now = opts.now ?? Date.now;
    this.accessSkewMs = opts.accessSkewMs ?? 5 * 60_000;
    this.refreshSkewMs = opts.refreshSkewMs ?? 10 * 60_000;
    this.renewWindowMs = opts.renewWindowMs ?? 48 * HOUR_MS;
    registerSecret(this.npsso);
  }

  async getAccessToken(): Promise<string> {
    return (await this.getTokens()).accessToken;
  }

  /** Returns a usable token set, renewing at most once concurrently. */
  getTokens(opts: { forceRefresh?: boolean } = {}): Promise<TokenSet> {
    if (!this.inflight) {
      this.inflight = this.obtain(opts.forceRefresh ?? false).finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  /** Call after an API returns 401 to force one refresh. */
  invalidate(): Promise<TokenSet> {
    return this.getTokens({ forceRefresh: true });
  }

  async status(): Promise<AuthStatus> {
    return this.statusOf(await this.loadOnce());
  }

  private async loadOnce(): Promise<TokenSet | null> {
    if (this.memo === undefined) this.memo = await this.store.load();
    return this.memo;
  }

  private async reload(): Promise<TokenSet | null> {
    this.memo = await this.store.load();
    return this.memo;
  }

  private async persist(t: TokenSet): Promise<void> {
    await this.store.save(t);
    this.memo = t;
  }

  /**
   * Periodic housekeeping (call about hourly). Re-exchanges the NPSSO when the
   * refresh token is close to expiry, so an expired NPSSO is noticed days
   * before the service actually stops.
   */
  async maintain(): Promise<MaintainResult> {
    const current = await this.loadOnce();
    const status = this.statusOf(current);
    if (!this.npsso || !current) return { action: "none", status };
    if (current.refreshTokenExpiresAt - this.now() > this.renewWindowMs) {
      return { action: "none", status };
    }
    const run = async (): Promise<MaintainResult> => {
      const latest = await this.reload();
      if (latest && latest.refreshTokenExpiresAt - this.now() > this.renewWindowMs) {
        return { action: "none", status: this.statusOf(latest) };
      }
      try {
        const fresh = await this.bootstrap();
        return { action: "renewed", status: this.statusOf(fresh) };
      } catch (err) {
        if (err instanceof ReauthRequiredError) {
          return { action: "npsso_rejected", status: this.statusOf(latest) };
        }
        throw err;
      }
    };
    return this.store.withLock ? this.store.withLock(run) : run();
  }

  private statusOf(t: TokenSet | null): AuthStatus {
    if (!t) return { state: "missing" };
    const now = this.now();
    const accessIn = Math.round((t.accessTokenExpiresAt - now) / 1000);
    const refreshIn = Math.round((t.refreshTokenExpiresAt - now) / 1000);
    const state: AuthState =
      refreshIn <= 0
        ? "refresh_expired"
        : refreshIn * 1000 < this.renewWindowMs
          ? "refresh_expiring"
          : accessIn <= 0
            ? "access_expired"
            : "ok";
    return {
      state,
      accessExpiresInSec: accessIn,
      refreshExpiresInSec: refreshIn,
      source: t.source,
    };
  }

  private accessValid(t: TokenSet): boolean {
    return t.accessTokenExpiresAt - this.accessSkewMs > this.now();
  }

  private refreshValid(t: TokenSet): boolean {
    return t.refreshTokenExpiresAt - this.refreshSkewMs > this.now();
  }

  private remember(t: TokenSet | null): void {
    if (!t) return;
    registerSecret(t.accessToken);
    registerSecret(t.refreshToken);
  }

  private async obtain(forceRefresh: boolean): Promise<TokenSet> {
    const cached = await this.loadOnce();
    this.remember(cached);
    if (cached && !forceRefresh && this.accessValid(cached)) return cached;
    const run = () => this.renew(forceRefresh, cached);
    return this.store.withLock ? this.store.withLock(run) : run();
  }

  private async renew(forceRefresh: boolean, before: TokenSet | null): Promise<TokenSet> {
    // Re-read under the lock: another invocation may have renewed already.
    const current = await this.reload();
    this.remember(current);
    const someoneElseRenewed =
      current && before && current.obtainedAt > before.obtainedAt && this.accessValid(current);
    if (current && (someoneElseRenewed || (!forceRefresh && this.accessValid(current)))) {
      return current;
    }

    if (current && this.refreshValid(current)) {
      try {
        const next = await refreshTokens(current, this.http, this.now());
        await this.persist(next);
        this.log.info("psn.auth.refreshed", {
          accessExpiresInSec: Math.round((next.accessTokenExpiresAt - this.now()) / 1000),
        });
        return next;
      } catch (err) {
        if (!(err instanceof PsnAuthError) || err.kind !== "refresh_rejected") throw err;
        this.log.warn("psn.auth.refresh_rejected", { reason: err.message });
      }
    }
    return this.bootstrap(current !== null);
  }

  private async bootstrap(hadTokens = true): Promise<TokenSet> {
    if (!this.npsso) {
      throw new ReauthRequiredError(
        hadTokens
          ? "refresh token expired or rejected and no NPSSO is configured"
          : "no stored tokens and no NPSSO configured",
      );
    }
    try {
      const fresh = await authenticateWithNpsso(this.npsso, this.http, this.now);
      await this.persist(fresh);
      this.log.info("psn.auth.bootstrapped_from_npsso", {
        refreshExpiresInHours: Math.round((fresh.refreshTokenExpiresAt - this.now()) / HOUR_MS),
      });
      return fresh;
    } catch (err) {
      if (err instanceof PsnAuthError && err.kind === "npsso_rejected") {
        throw new ReauthRequiredError("NPSSO was rejected by Sony (expired or invalid)");
      }
      throw err;
    }
  }
}
