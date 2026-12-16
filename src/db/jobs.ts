/**
 * Per-account job scheduling state (table `job_state`). Jobs run when due;
 * failures back off exponentially and open a circuit after repeated errors.
 */
import { redact } from "../security/redact";

export interface JobRow {
  account_key: string;
  job: string;
  interval_sec: number;
  next_run_at: number;
  last_success_at: number | null;
  consecutive_failures: number;
  circuit_open_until: number | null;
  last_error: string | null;
}

export const GLOBAL_ACCOUNT = "*";
const MAX_BACKOFF_MS = 6 * 3_600_000;
const CIRCUIT_AFTER_FAILURES = 5;

export const jobId = (accountKey: string, job: string) => `${accountKey}/${job}`;

export async function loadJobs(db: D1Database): Promise<Map<string, JobRow>> {
  const { results } = await db
    .prepare(
      `SELECT account_key, job, interval_sec, next_run_at, last_success_at, consecutive_failures,
              circuit_open_until, last_error FROM job_state`,
    )
    .all<JobRow>();
  return new Map(results.map((r) => [jobId(r.account_key, r.job), r]));
}

export function isDue(row: JobRow | undefined, now: number): boolean {
  if (!row) return true;
  if (row.circuit_open_until !== null && row.circuit_open_until > now) return false;
  return row.next_run_at <= now;
}

export async function recordJobSuccess(
  db: D1Database,
  accountKey: string,
  job: string,
  intervalSec: number,
  nextRunAt: number,
  now: number,
): Promise<void> {
  await jobSuccessStatement(db, accountKey, job, intervalSec, nextRunAt, now).run();
}

export function jobSuccessStatement(
  db: D1Database,
  accountKey: string,
  job: string,
  intervalSec: number,
  nextRunAt: number,
  now: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO job_state (account_key, job, interval_sec, next_run_at, baseline_done_at,
         last_success_at, consecutive_failures, circuit_open_until, last_error)
       VALUES (?1, ?2, ?3, ?4, ?5, ?5, 0, NULL, NULL)
       ON CONFLICT (account_key, job) DO UPDATE SET
         interval_sec = excluded.interval_sec, next_run_at = excluded.next_run_at,
         baseline_done_at = COALESCE(job_state.baseline_done_at, excluded.baseline_done_at),
         last_success_at = excluded.last_success_at, consecutive_failures = 0,
         circuit_open_until = NULL, last_error = NULL`,
    )
    .bind(accountKey, job, intervalSec, nextRunAt, now);
}

/** Exponential backoff with full jitter, capped; returns the stored row values. */
export function failureSchedule(
  previous: JobRow | undefined,
  intervalSec: number,
  now: number,
  random: () => number = Math.random,
): { failures: number; nextRunAt: number; circuitOpenUntil: number | null } {
  const failures = (previous?.consecutive_failures ?? 0) + 1;
  const base = Math.max(intervalSec * 1000, 60_000);
  const backoff = Math.min(base * 2 ** (failures - 1), MAX_BACKOFF_MS);
  const nextRunAt = now + Math.max(60_000, Math.round(backoff * (0.5 + random() / 2)));
  const circuitOpenUntil = failures >= CIRCUIT_AFTER_FAILURES ? nextRunAt : null;
  return { failures, nextRunAt, circuitOpenUntil };
}

export async function recordJobFailure(
  db: D1Database,
  previous: JobRow | undefined,
  accountKey: string,
  job: string,
  intervalSec: number,
  error: unknown,
  now: number,
  random?: () => number,
): Promise<{ failures: number }> {
  const f = jobFailureStatement(db, previous, accountKey, job, intervalSec, error, now, random);
  await f.statement.run();
  return { failures: f.failures };
}

export function jobFailureStatement(
  db: D1Database,
  previous: JobRow | undefined,
  accountKey: string,
  job: string,
  intervalSec: number,
  error: unknown,
  now: number,
  random?: () => number,
): { statement: D1PreparedStatement; failures: number } {
  const s = failureSchedule(previous, intervalSec, now, random);
  const message = redact(
    error instanceof Error ? `${error.name}: ${error.message}` : String(error),
  );
  const statement = db
    .prepare(
      `INSERT INTO job_state (account_key, job, interval_sec, next_run_at, last_failure_at,
         consecutive_failures, circuit_open_until, last_error)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       ON CONFLICT (account_key, job) DO UPDATE SET
         interval_sec = excluded.interval_sec, next_run_at = excluded.next_run_at,
         last_failure_at = excluded.last_failure_at,
         consecutive_failures = excluded.consecutive_failures,
         circuit_open_until = excluded.circuit_open_until, last_error = excluded.last_error`,
    )
    .bind(
      accountKey,
      job,
      intervalSec,
      s.nextRunAt,
      now,
      s.failures,
      s.circuitOpenUntil,
      message.slice(0, 500),
    );
  return { statement, failures: s.failures };
}

export function pollRunStatement(
  db: D1Database,
  r: {
    accountKey: string;
    job: string;
    startedAt: number;
    durationMs: number;
    status: "ok" | "failed" | "skipped";
    requests?: number;
    events?: number;
    error?: string | undefined;
  },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO poll_runs (account_key, job, started_at, duration_ms, status, psn_requests, events, error)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    )
    .bind(
      r.accountKey,
      r.job,
      r.startedAt,
      r.durationMs,
      r.status,
      r.requests ?? 0,
      r.events ?? 0,
      r.error ? redact(r.error).slice(0, 500) : null,
    );
}
