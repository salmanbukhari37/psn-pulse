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
  recordJobFailure,
  recordJobSuccess,
  recordPollRun,
} from "../db/jobs";
import { acquireLease, releaseLease } from "../db/lease";
import { drainOutbox, type DrainResult } from "../db/outbox";
import { loadPreferences, type Preferences } from "../db/preferences";
import { purgeExpired } from "../db/retention";
import { SlackRouter } from "../notifications/router";
import { importKey } from "../security/crypto";
import { registerSecret } from "../security/redact";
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
/** Order matters: auth first, friends (names) before presence. */
export const ACCOUNT_JOBS: readonly JobDefinition[] = [authJob, friendsJob, presenceJob, dealsJob];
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
  status: "ok" | "failed" | "not_due" | "no_session";
  events?: number;
}

export interface SchedulerSummary {
  ran: boolean;
  accounts: AccountRunResult<JobReport[]>[];
  drained?: DrainResult;
  purged?: number;
}

export async function runScheduled(deps: SchedulerDeps): Promise<SchedulerSummary> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? silentLogger;
  const http = deps.http ?? defaultHttpDeps();
  const cfg: Config = loadConfig(deps.env);
  for (const a of cfg.accounts) {
    registerSecret(a.npsso);
    registerSecret(a.slackWebhookUrl);
  }
  registerSecret(cfg.TOKEN_ENCRYPTION_KEY);

  const holder = crypto.randomUUID();
  if (!(await acquireLease(deps.db, "run:scheduler", holder, SCHEDULER_LEASE_MS, now()))) {
    log.info("scheduler.overlap_skipped");
    return { ran: false, accounts: [] };
  }
  try {
    await syncAccounts(deps.db, cfg.accounts, now());
    const jobs = await loadJobs(deps.db);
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
              db: deps.db,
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
          db: deps.db,
          cfg,
          account,
          key,
          http,
          now,
          log: accountLog,
          prefs: () => (prefs ??= loadPreferences(deps.db, account.key)),
          tokens: getTokens,
          psn: () => (psn ??= new PsnClient({ tokens: getTokens(), region: account.region, http })),
        };
        const reports: JobReport[] = [];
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
          if (job.needsPsnSession && !(await hasSession())) {
            reports.push({ job: job.name, status: "no_session" });
            continue;
          }
          const started = now();
          try {
            const out = await job.run(ctx);
            await recordJobSuccess(
              deps.db,
              account.key,
              job.name,
              job.intervalSec,
              out.nextRunAt,
              now(),
            );
            if (!out.idle) {
              await recordPollRun(deps.db, {
                accountKey: account.key,
                job: job.name,
                startedAt: started,
                durationMs: now() - started,
                status: "ok",
                requests: out.requests,
                events: out.events,
              });
            }
            reports.push({ job: job.name, status: "ok", events: out.events });
          } catch (err) {
            const { failures } = await recordJobFailure(
              deps.db,
              prev,
              account.key,
              job.name,
              job.intervalSec,
              err,
              now(),
              http.random,
            );
            await recordPollRun(deps.db, {
              accountKey: account.key,
              job: job.name,
              startedAt: started,
              durationMs: now() - started,
              status: "failed",
              error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
            });
            ctx.log.warn("job.failed", { job: job.name, failures, error: err });
            reports.push({ job: job.name, status: "failed" });
          }
        }
        return reports;
      },
      log,
    );

    let purged: number | undefined;
    const retention = jobs.get(jobId(GLOBAL_ACCOUNT, RETENTION_JOB));
    if (isDue(retention, now())) {
      try {
        purged = await purgeExpired(deps.db, now());
        await recordJobSuccess(deps.db, GLOBAL_ACCOUNT, RETENTION_JOB, 86_400, now() + DAY, now());
      } catch (err) {
        await recordJobFailure(
          deps.db,
          retention,
          GLOBAL_ACCOUNT,
          RETENTION_JOB,
          86_400,
          err,
          now(),
        );
        log.warn("retention.failed", { error: err });
      }
    }

    const drained = await drainOutbox(
      deps.db,
      new SlackRouter(cfg.accounts, http),
      now,
      MAX_SENDS_PER_RUN,
    );
    if (drained.sent + drained.retried + drained.dead > 0)
      log.info("outbox.drained", { ...drained });
    return { ran: true, accounts, drained, ...(purged !== undefined ? { purged } : {}) };
  } finally {
    await releaseLease(deps.db, "run:scheduler", holder);
  }
}
