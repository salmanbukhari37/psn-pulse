/**
 * One cron invocation (every 3 minutes):
 *   lease `run:scheduler` → mirror accounts → run due jobs per account (failure-
 *   isolated) → daily retention → drain the outbox → release.
 * Free-tier budget per invocation: ≤ 50 subrequests and ≤ 50 D1 queries.
 * An idle tick costs ~5 D1 queries and 2 row writes (the lease).
 */
import { loadConfig, type Config } from "../config/env";
import { syncAccounts } from "../db/accounts";
import {
  GLOBAL_ACCOUNT,
  isDue,
  jobId,
  loadJobs,
  jobFailureStatement,
  jobSuccessStatement,
  pollRunStatement,
  recordJobFailure,
  recordJobSuccess,
} from "../db/jobs";
import { acquireLease, releaseLease } from "../db/lease";
import { drainOutbox, type DrainResult } from "../db/outbox";
import { loadPreferences, type Preferences } from "../db/preferences";
import { purgeExpired } from "../db/retention";
import { SlackRouter } from "../notifications/router";
import { importKey } from "../security/crypto";
import { registerSecret } from "../security/redact";
import { countD1, countFetch, type Usage } from "../utils/budget";
import { defaultHttpDeps, type HttpDeps } from "../utils/http";
import { silentLogger, type Logger } from "../utils/logger";
import { runForAccounts, type AccountRunResult } from "./account-runner";
import { TokenManager } from "../auth/token-manager";
import { D1TokenStore } from "../db/token-store";
import { PsnClient } from "../integrations/psn/client";
import { authJob } from "./jobs/auth";
import { friendsJob } from "./jobs/friends";
import { presenceJob } from "./jobs/presence";
import type { JobContext, JobDefinition } from "./jobs/context";
import { dealsJob } from "./jobs/deals";

export const SCHEDULER_LEASE_MS = 4 * 60_000;
export const MAX_SENDS_PER_RUN = 8;

/**
 * Workers Free allows 50 subrequests and 50 D1 queries per invocation. A job
 * may use up to ~12 of either, and the Slack drain needs headroom, so jobs
 * stop starting past these marks. Time-sensitive jobs get a little more room.
 */
const FREE_LIMIT = 50;
const SOFT_MARK = { d1: 30, fetch: 26 };
const CRITICAL_MARK = { d1: 36, fetch: 32 };
const CRITICAL_JOBS = new Set(["auth", "presence", "inbox"]);

function withinBudget(u: Usage, critical: boolean): boolean {
  const mark = critical ? CRITICAL_MARK : SOFT_MARK;
  return u.d1 <= mark.d1 && u.fetch <= mark.fetch;
}

/** Each send is one webhook call and one D1 write; keep 4 D1 queries spare for claim/release. */
export function sendsWithinBudget(u: Usage): number {
  return Math.max(0, Math.min(MAX_SENDS_PER_RUN, FREE_LIMIT - 2 - u.fetch, FREE_LIMIT - 4 - u.d1));
}
/** Order matters: auth first, friends (names) before presence. */
import { inboxJob } from "./jobs/inbox";
import { gameNewsJob, gameUpdatesJob, psPlusJob } from "./jobs/news";
import { trophiesJob } from "./jobs/trophies";
import { wishlistJob } from "./jobs/wishlist";

export const ACCOUNT_JOBS: readonly JobDefinition[] = [
  authJob,
  friendsJob,
  presenceJob,
  inboxJob,
  trophiesJob,
  dealsJob,
  psPlusJob,
  wishlistJob,
  gameUpdatesJob,
  gameNewsJob,
];
const RETENTION_JOB = "retention";
const DAY = 86_400_000;

export interface SchedulerDeps {
  db: D1Database;
  env: Record<string, unknown>;
  http?: HttpDeps;
  now?: () => number;
  log?: Logger;
}

export interface JobReport {
  job: string;
  status: "ok" | "failed" | "not_due" | "no_session" | "deferred";
  events?: number;
}

export interface SchedulerSummary {
  ran: boolean;
  accounts: AccountRunResult<JobReport[]>[];
  drained?: DrainResult;
  purged?: number;
  /** D1 queries and outbound requests this invocation used (Free limit: 50 each). */
  usage?: Usage;
}

export async function runScheduled(deps: SchedulerDeps): Promise<SchedulerSummary> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? silentLogger;
  const usage: Usage = { d1: 0, fetch: 0 };
  const http = countFetch(deps.http ?? defaultHttpDeps(), usage);
  const db = countD1(deps.db, usage);
  const cfg: Config = loadConfig(deps.env);
  for (const a of cfg.accounts) {
    registerSecret(a.npsso);
    registerSecret(a.slackWebhookUrl);
  }
  registerSecret(cfg.TOKEN_ENCRYPTION_KEY);

  const holder = crypto.randomUUID();
  if (!(await acquireLease(db, "run:scheduler", holder, SCHEDULER_LEASE_MS, now()))) {
    log.info("scheduler.overlap_skipped");
    return { ran: false, accounts: [] };
  }
  try {
    await syncAccounts(db, cfg.accounts, now());
    const jobs = await loadJobs(db);
    const key = await importKey(cfg.TOKEN_ENCRYPTION_KEY);

    const accounts = await runForAccounts(
      cfg.accounts,
      async (account) => {
        let prefs: Promise<Preferences> | undefined;
        let tokens: TokenManager | undefined;
        let psn: PsnClient | undefined;
        const accountLog = log.child({ account: account.key });
        const getTokens = () =>
          (tokens ??= new TokenManager({
            accountKey: account.key,
            store: new D1TokenStore({
              db: db,
              key,
              accountKey: account.key,
              now,
              logger: accountLog,
            }),
            npsso: account.npsso,
            http,
            now,
            logger: accountLog,
          }));
        const ctx: JobContext = {
          db: db,
          cfg,
          account,
          key,
          http,
          now,
          log: accountLog,
          prefs: () => (prefs ??= loadPreferences(db, account.key)),
          tokens: getTokens,
          psn: () => (psn ??= new PsnClient({ tokens: getTokens(), region: account.region, http })),
        };
        const reports: JobReport[] = [];
        const bookkeeping: D1PreparedStatement[] = [];
        let session: boolean | undefined;
        const hasSession = async () => {
          if (session === undefined) {
            const state = (await getTokens().status()).state;
            session = state !== "missing" && state !== "refresh_expired";
          }
          return session;
        };
        for (const job of ACCOUNT_JOBS) {
          const prev = jobs.get(jobId(account.key, job.name));
          if (!isDue(prev, now())) {
            reports.push({ job: job.name, status: "not_due" });
            continue;
          }
          if (!withinBudget(usage, CRITICAL_JOBS.has(job.name))) {
            // Stays due: it runs on the next tick, within that invocation's limits.
            reports.push({ job: job.name, status: "deferred" });
            continue;
          }
          if (job.needsPsnSession && !(await hasSession())) {
            reports.push({ job: job.name, status: "no_session" });
            continue;
          }
          const started = now();
          try {
            const out = await job.run(ctx, { firstRun: !prev?.last_success_at });
            bookkeeping.push(
              jobSuccessStatement(db, account.key, job.name, job.intervalSec, out.nextRunAt, now()),
            );
            if (!out.idle) {
              bookkeeping.push(
                pollRunStatement(db, {
                  accountKey: account.key,
                  job: job.name,
                  startedAt: started,
                  durationMs: now() - started,
                  status: "ok",
                  requests: out.requests,
                  events: out.events,
                }),
              );
            }
            reports.push({ job: job.name, status: "ok", events: out.events });
          } catch (err) {
            const failure = jobFailureStatement(
              db,
              prev,
              account.key,
              job.name,
              job.intervalSec,
              err,
              now(),
              http.random,
            );
            bookkeeping.push(
              failure.statement,
              pollRunStatement(db, {
                accountKey: account.key,
                job: job.name,
                startedAt: started,
                durationMs: now() - started,
                status: "failed",
                error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
              }),
            );
            ctx.log.warn("job.failed", { job: job.name, failures: failure.failures, error: err });
            reports.push({ job: job.name, status: "failed" });
          }
        }
        // One write for all of this account's job bookkeeping (free-tier query budget).
        if (bookkeeping.length > 0) await db.batch(bookkeeping);
        return reports;
      },
      log,
    );

    let purged: number | undefined;
    const retention = jobs.get(jobId(GLOBAL_ACCOUNT, RETENTION_JOB));
    if (isDue(retention, now())) {
      try {
        purged = await purgeExpired(db, now());
        await recordJobSuccess(db, GLOBAL_ACCOUNT, RETENTION_JOB, 86_400, now() + DAY, now());
      } catch (err) {
        await recordJobFailure(db, retention, GLOBAL_ACCOUNT, RETENTION_JOB, 86_400, err, now());
        log.warn("retention.failed", { error: err });
      }
    }

    const drained = await drainOutbox(
      db,
      new SlackRouter(cfg.accounts, http),
      now,
      sendsWithinBudget(usage),
    );
    if (drained.sent + drained.retried + drained.dead > 0)
      log.info("outbox.drained", { ...drained });
    return {
      ran: true,
      accounts,
      drained,
      usage,
      ...(purged !== undefined ? { purged } : {}),
    };
  } finally {
    await releaseLease(db, "run:scheduler", holder);
  }
}
