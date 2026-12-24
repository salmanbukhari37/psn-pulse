/**
 * PSN Pulse Worker entry point.
 *  - scheduled: one cron (every 3 min) runs the scheduler (src/services/scheduler.ts).
 *  - fetch: `/health`, and the signed `/slack/*` routes of the `/wishlist` command.
 *    No data or configuration is exposed to unsigned requests.
 */
import { runScheduled } from "./services/scheduler";
import { handleSlackRequest } from "./services/wishlist-command";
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

  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ service: "psn-pulse", phase: 5, ok: true });
    }
    if (url.pathname === "/slack/commands" || url.pathname === "/slack/interactions") {
      return handleSlackRequest(request, {
        db: env.DB,
        env: env as unknown as Record<string, unknown>,
        log: createLogger("info", { route: url.pathname }),
        waitUntil: (p) => {
          ctx.waitUntil(p);
        },
      });
    }
    return new Response("Not found", { status: 404 });
  },
};

export default handler;
