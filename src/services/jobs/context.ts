import type { TokenManager } from "../../auth/token-manager";
import type { AccountConfig, Config } from "../../config/env";
import type { PsnClient } from "../../integrations/psn/client";
import type { Preferences } from "../../db/preferences";
import type { HttpDeps } from "../../utils/http";
import type { Logger } from "../../utils/logger";

/** Everything a job needs for one account in one scheduler run. */
export interface JobContext {
  db: D1Database;
  cfg: Config;
  account: AccountConfig;
  key: CryptoKey;
  http: HttpDeps;
  now: () => number;
  log: Logger;
  prefs: () => Promise<Preferences>;
  /** One token manager per account per run (shared by all jobs). */
  tokens: () => TokenManager;
  /** Read-only PSN client for this account (Country = account region). */
  psn: () => PsnClient;
}

export interface JobOutcome {
  /** When this job should run next (epoch ms). */
  nextRunAt: number;
  /** Notifications enqueued. */
  events: number;
  /** Outbound requests made (for budgeting/telemetry). */
  requests: number;
  /** True when the job only checked its schedule and did no real work. */
  idle?: boolean;
}

export interface JobDefinition {
  name: string;
  /** Nominal interval, used for backoff and as the default cadence. */
  intervalSec: number;
  /**
   * Calls PSN APIs. Such jobs are skipped while the account has no usable
   * session, so sign-in is only ever attempted by the hourly auth job (never
   * every 3 minutes with a rejected NPSSO).
   */
  needsPsnSession?: boolean;
  run(ctx: JobContext, meta: JobMeta): Promise<JobOutcome>;
}

/** This job's own history for this account. */
export interface JobMeta {
  /**
   * The job has never succeeded for this account. Detectors use it to record
   * the current state silently (a baseline) instead of announcing old items.
   */
  firstRun: boolean;
}
