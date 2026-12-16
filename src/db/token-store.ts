/**
 * D1-backed TokenStore. Tokens are sealed with AES-256-GCM (AAD bound to the
 * account) before they touch D1; only expiry metadata is stored in clear.
 * Renewal is serialized across invocations with an `auth:<account>` lease.
 */
import { openTokens, sealTokens } from "../auth/token-codec";
import { PsnAuthError, type TokenSet, type TokenStore } from "../auth/types";
import { silentLogger, type Logger } from "../utils/logger";
import { acquireLease, releaseLease } from "./lease";

export interface D1TokenStoreOptions {
  db: D1Database;
  key: CryptoKey;
  accountKey: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  logger?: Logger;
  lockTtlMs?: number;
}

export class D1TokenStore implements TokenStore {
  private readonly o: Required<Omit<D1TokenStoreOptions, "logger">> & { logger: Logger };

  constructor(opts: D1TokenStoreOptions) {
    this.o = {
      now: Date.now,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      lockTtlMs: 60_000,
      ...opts,
      logger: (opts.logger ?? silentLogger).child({ account: opts.accountKey }),
    };
  }

  async load(): Promise<TokenSet | null> {
    const row = await this.o.db
      .prepare("SELECT sealed_tokens FROM auth_state WHERE account_key = ?1")
      .bind(this.o.accountKey)
      .first<{ sealed_tokens: string }>();
    if (!row) return null;
    try {
      return await openTokens(this.o.key, this.o.accountKey, row.sealed_tokens);
    } catch {
      // Wrong key (rotated TOKEN_ENCRYPTION_KEY) or tampered row: start over from the NPSSO.
      this.o.logger.warn("auth.tokens_unreadable");
      return null;
    }
  }

  async save(t: TokenSet): Promise<void> {
    const sealed = await sealTokens(this.o.key, this.o.accountKey, t);
    const now = this.o.now();
    await this.o.db
      .prepare(
        `INSERT INTO auth_state (account_key, sealed_tokens, access_expires_at, refresh_expires_at,
           last_refresh_at, last_npsso_exchange_at, consecutive_failures, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7)
         ON CONFLICT (account_key) DO UPDATE SET
           sealed_tokens = excluded.sealed_tokens,
           access_expires_at = excluded.access_expires_at,
           refresh_expires_at = excluded.refresh_expires_at,
           last_refresh_at = COALESCE(excluded.last_refresh_at, auth_state.last_refresh_at),
           last_npsso_exchange_at = COALESCE(excluded.last_npsso_exchange_at, auth_state.last_npsso_exchange_at),
           consecutive_failures = 0, last_error_kind = NULL,
           updated_at = excluded.updated_at`,
      )
      .bind(
        this.o.accountKey,
        sealed,
        t.accessTokenExpiresAt,
        t.refreshTokenExpiresAt,
        t.source === "refresh" ? now : null,
        t.source === "npsso" ? now : null,
        now,
      )
      .run();
  }

  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const name = `auth:${this.o.accountKey}`;
    const holder = crypto.randomUUID();
    for (let attempt = 0; attempt < 4; attempt++) {
      if (await acquireLease(this.o.db, name, holder, this.o.lockTtlMs, this.o.now())) {
        try {
          return await fn();
        } finally {
          await releaseLease(this.o.db, name, holder);
        }
      }
      await this.o.sleep(500 * (attempt + 1));
    }
    throw new PsnAuthError("transient", "Token renewal is busy in another invocation");
  }
}
