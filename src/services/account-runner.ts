/**
 * Runs a task for every runnable account with failure isolation: one account's
 * auth failure, API outage or bug never prevents the others from running.
 */
import { accountBlocker, type AccountConfig } from "../config/env";
import { redact } from "../security/redact";
import { silentLogger, type Logger } from "../utils/logger";

export type AccountRunResult<T> =
  | { accountKey: string; status: "ok"; value: T }
  | { accountKey: string; status: "skipped"; reason: string }
  | { accountKey: string; status: "failed"; error: string; errorName: string };

export async function runForAccounts<T>(
  accounts: readonly AccountConfig[],
  task: (account: AccountConfig) => Promise<T>,
  log: Logger = silentLogger,
): Promise<AccountRunResult<T>[]> {
  return Promise.all(
    accounts.map(async (account): Promise<AccountRunResult<T>> => {
      const blocker = accountBlocker(account);
      if (blocker) return { accountKey: account.key, status: "skipped", reason: blocker };
      try {
        return { accountKey: account.key, status: "ok", value: await task(account) };
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        log.error("account.task_failed", { account: account.key, error: e });
        return {
          accountKey: account.key,
          status: "failed",
          error: redact(e.message),
          errorName: e.name,
        };
      }
    }),
  );
}
