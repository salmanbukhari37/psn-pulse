/**
 * PSN Pulse Worker entry point.
 *  - scheduled: one cron (every 3 min) runs the scheduler (src/services/scheduler.ts).
 *  - fetch: `/health` only; no data or configuration is exposed over HTTP.
 */
import { runScheduled } from "./services/scheduler";
import { createLogger } from "./utils/logger";

const handler: ExportedHandler<Env> = {
  scheduled(controller, env, ctx) {
    const level: string = env.LOG_LEVEL;
    const log = createLogger(level === "debug" ? "debug" : "info", { cron: controller.cron });
    ctx.waitUntil(
      runScheduled({ db: env.DB, env: env as unknown as Record<string, unknown>, log }).then(
        (s) => {
          log.info("scheduler.done", {
            ran: s.ran,
            accounts: s.accounts.map((a) => ({ account: a.accountKey, status: a.status })),
            ...(s.drained ? { drained: s.drained } : {}),
            ...(s.usage ? { usage: s.usage } : {}),
          });
        },
        (err: unknown) => {
          log.error("scheduler.crashed", { error: err });
        },
      ),
    );
  },

  fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ service: "psn-pulse", phase: 5, ok: true });
    }
    return new Response("Not found", { status: 404 });
  },
};

export default handler;
