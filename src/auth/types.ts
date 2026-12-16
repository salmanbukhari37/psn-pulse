import { SafeError } from "../security/redact";

/** Authentication state. Persisted only in encrypted form. */
export interface TokenSet {
  accessToken: string;
  /** Epoch ms. */
  accessTokenExpiresAt: number;
  refreshToken: string;
  /** Epoch ms. */
  refreshTokenExpiresAt: number;
  scope: string;
  /** Epoch ms when this set was obtained. */
  obtainedAt: number;
  /** How the current access token was obtained. */
  source: "npsso" | "refresh";
}

export interface TokenStore {
  load(): Promise<TokenSet | null>;
  save(tokens: TokenSet): Promise<void>;
  /**
   * Optional cross-process mutual exclusion (e.g. a D1 lease). When absent,
   * only in-process single-flight protection applies.
   */
  withLock?<T>(fn: () => Promise<T>): Promise<T>;
}

export type PsnAuthErrorKind =
  /** NPSSO expired, revoked or wrong. Needs a human. */
  | "npsso_rejected"
  /** Refresh token expired or revoked. Recoverable via NPSSO if still valid. */
  | "refresh_rejected"
  /** Request refused before reaching OAuth logic (WAF/bot protection, HTTP 403). */
  | "blocked"
  /** Transient: network failure, timeout, 5xx, 429. */
  | "transient"
  /** Response did not match the documented contract. */
  | "unexpected";

export class PsnAuthError extends SafeError {
  constructor(
    readonly kind: PsnAuthErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Raised when automatic recovery is impossible and the owner must supply a new NPSSO. */
export class ReauthRequiredError extends SafeError {
  constructor(readonly reason: string) {
    super(`PSN re-authentication required: ${reason}`);
  }
}
