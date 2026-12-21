/**
 * Steam Pulse Worker entry point (deployed separately from the PSN Worker).
 *  - scheduled: one cron every 15 minutes runs src/steam/scheduler.ts.
 *  - fetch: `/health` only; no data or configuration is exposed over HTTP.
 * Nothing here is imported by, or imports, the PSN Worker's scheduler.
 */
import { createLogger } from "../utils/logger";
import { runSteamScheduled } from "./scheduler";

const handler: ExportedHandler<Env> = {
  scheduled(controller, env, ctx) {
    const level: string = env.LOG_LEVEL;
    const log = createLogger(level === "debug" ? "debug" : "info", {
      worker: "steam-pulse",
      cron: controller.cron,
    });
    ctx.waitUntil(
      runSteamScheduled({ db: env.DB, env: env as unknown as Record<string, unknown>, log }).then(
        (s) => {
          log.info("steam.scheduler.done", {
            ran: s.ran,
            ...(s.reason ? { reason: s.reason } : {}),
            jobs: s.jobs.map((j) => ({ job: j.job, status: j.status })),
            ...(s.drained ? { drained: s.drained } : {}),
            ...(s.usage ? { usage: s.usage } : {}),
          });
        },
        (err: unknown) => {
          // Contained: a Steam failure only ever surfaces in this Worker's logs.
          log.error("steam.scheduler.crashed", { error: err });
        },
      ),
    );
  },

  fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ service: "steam-pulse", ok: true });
    }
    return new Response("Not found", { status: 404 });
  },
};

export default handler;
