/** Epic Pulse Worker entry point: independent of the PSN and Steam Workers. */
import { createLogger } from "../utils/logger";
import { runEpicScheduled } from "./scheduler";

const handler: ExportedHandler<Env> = {
  scheduled(controller, env, ctx) {
    const level: string = env.LOG_LEVEL;
    const log = createLogger(level === "debug" ? "debug" : "info", {
      worker: "epic-pulse",
      cron: controller.cron,
    });
    ctx.waitUntil(
      runEpicScheduled({ db: env.DB, env: env as unknown as Record<string, unknown>, log }).then(
        (s) => {
          log.info("epic.scheduler.done", { ...s });
        },
        (err: unknown) => {
          log.error("epic.scheduler.crashed", { error: err });
        },
      ),
    );
  },

  fetch(request) {
    if (new URL(request.url).pathname === "/health") {
      return Response.json({ service: "epic-pulse", ok: true });
    }
    return new Response("Not found", { status: 404 });
  },
};

export default handler;
