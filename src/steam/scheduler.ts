/**
 * One Steam cron invocation (every 15 minutes):
 *   disabled? → return without touching D1 or the network.
 *   lease `run:steam` → run due jobs (failure-isolated, budget-aware) → drain the
 *   outbox to the three channel webhooks → release.
 * Independent of the PSN Worker: its own D1 database, lease table and cron.
 */
import {
  isDue,
  jobFailureStatement,
  jobId,
  jobSuccessStatement,
  loadJobs,
  pollRunStatement,
} from "../db/jobs";
import { acquireLease, releaseLease } from "../db/lease";
import { drainOutbox, type DrainResult } from "../db/outbox";
import { registerSecret } from "../security/redact";
import { countD1, countFetch, type Usage } from "../utils/budget";
import { defaultHttpDeps, type HttpDeps } from "../utils/http";
import { silentLogger, type Logger } from "../utils/logger";
import { SteamClient } from "./api";
import { loadSteamConfig, type SteamConfig } from "./config";
import { ItadClient } from "./itad";
import { STEAM_JOBS } from "./jobs";
import type { SteamCtx } from "./pipeline";
import { SteamRouter } from "./router";

export const STEAM_ACCOUNT = "steam";
export const STEAM_LEASE_MS = 4 * 60_000;
export const MAX_SENDS_PER_RUN = 8;

/** Workers Free: 50 subrequests and 50 D1 queries per invocation. */
const FREE_LIMIT = 50;
const SOFT_MARK = { d1: 30, fetch: 26 };

export const withinBudget = (u: Usage) => u.d1 <= SOFT_MARK.d1 && u.fetch <= SOFT_MARK.fetch;

/** Each send is one webhook call and one D1 write; keep spare room for claim/release. */
export function sendsWithinBudget(u: Usage): number {
  return Math.max(0, Math.min(MAX_SENDS_PER_RUN, FREE_LIMIT - 2 - u.fetch, FREE_LIMIT - 4 - u.d1));
}

export interface SteamSchedulerDeps {
  db: D1Database;
  env: Record<string, unknown>;
  http?: HttpDeps;
  now?: () => number;
  log?: Logger;
}

export interface SteamJobReport {
  job: string;
  status: "ok" | "failed" | "not_due" | "deferred";
  events?: number;
}

export interface SteamSummary {
  ran: boolean;
  reason?: "disabled" | "overlap";
  jobs: SteamJobReport[];
  drained?: DrainResult;
  usage?: Usage;
}

export function registerSteamSecrets(cfg: SteamConfig): void {
  registerSecret(cfg.webApiKey);
  registerSecret(cfg.itadApiKey);
  for (const url of Object.values(cfg.webhooks)) registerSecret(url);
}

export async function runSteamScheduled(deps: SteamSchedulerDeps): Promise<SteamSummary> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? silentLogger;
  const cfg = loadSteamConfig(deps.env);
  registerSteamSecrets(cfg);
  if (!cfg.enabled) {
    log.info("steam.disabled");
    return { ran: false, reason: "disabled", jobs: [] };
  }

  const usage: Usage = { d1: 0, fetch: 0 };
  const http = countFetch(deps.http ?? defaultHttpDeps(), usage);
  const db = countD1(deps.db, usage);

  const holder = crypto.randomUUID();
  if (!(await acquireLease(db, "run:steam", holder, STEAM_LEASE_MS, now()))) {
    log.info("steam.overlap_skipped");
    return { ran: false, reason: "overlap", jobs: [] };
  }
  try {
    const router = new SteamRouter(cfg.webhooks, http);
    const ctx: SteamCtx = {
      db,
      cfg,
      client: new SteamClient(http, cfg.region, cfg.currency, cfg.webApiKey),
      itad: cfg.itadApiKey ? new ItadClient(cfg.itadApiKey, http, cfg.region, cfg.currency) : null,
      router,
      http,
      now,
      log,
      fxMemo: new Map(),
    };

    const states = await loadJobs(db);
    const reports: SteamJobReport[] = [];
    const bookkeeping: D1PreparedStatement[] = [];
    let heavyRan = false;
    for (const job of STEAM_JOBS) {
      const prev = states.get(jobId(STEAM_ACCOUNT, job.name));
      if (!isDue(prev, now())) {
        reports.push({ job: job.name, status: "not_due" });
        continue;
      }
      if (!withinBudget(usage) || (job.heavy && heavyRan)) {
        reports.push({ job: job.name, status: "deferred" }); // stays due for the next tick
        continue;
      }
      const started = now();
      const fetchBefore = usage.fetch;
      const intervalSec = job.intervalSec(ctx);
      try {
        const out = await job.run(ctx, { firstRun: !prev?.last_success_at });
        if (job.heavy && !out.idle) heavyRan = true;
        bookkeeping.push(
          jobSuccessStatement(
            db,
            STEAM_ACCOUNT,
            job.name,
            intervalSec,
            out.nextRunAt ?? now() + intervalSec * 1000,
            now(),
          ),
        );
        if (!out.idle) {
          bookkeeping.push(
            pollRunStatement(db, {
              accountKey: STEAM_ACCOUNT,
              job: job.name,
              startedAt: started,
              durationMs: now() - started,
              status: "ok",
              requests: usage.fetch - fetchBefore,
              events: out.events,
            }),
          );
        }
        reports.push({ job: job.name, status: "ok", events: out.events });
      } catch (err) {
        if (job.heavy) heavyRan = true;
        const failure = jobFailureStatement(
          db,
          prev,
          STEAM_ACCOUNT,
          job.name,
          intervalSec,
          err,
          now(),
          http.random,
        );
        bookkeeping.push(
          failure.statement,
          pollRunStatement(db, {
            accountKey: STEAM_ACCOUNT,
            job: job.name,
            startedAt: started,
            durationMs: now() - started,
            status: "failed",
            requests: usage.fetch - fetchBefore,
            error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
          }),
        );
        log.warn("steam.job_failed", { job: job.name, failures: failure.failures, error: err });
        reports.push({ job: job.name, status: "failed" });
      }
    }
    if (bookkeeping.length > 0) await db.batch(bookkeeping);

    const drained = await drainOutbox(db, router, now, sendsWithinBudget(usage));
    if (drained.sent + drained.retried + drained.dead > 0) log.info("steam.outbox", { ...drained });
    return { ran: true, jobs: reports, drained, usage };
  } finally {
    await releaseLease(db, "run:steam", holder);
  }
}
