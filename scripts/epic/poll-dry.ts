/**
 * Runs the REAL scheduler twice against the live Epic feed on an in-memory database.
 * Slack messages are printed, never sent. The second run must send nothing.
 *   pnpm epic:poll:dry
 */
import { resolve } from "node:path";
import { runEpicScheduled } from "../../src/epic/scheduler";
import { createLogger } from "../../src/utils/logger";
import { bodyText, defaultHttpDeps, requestUrl, type HttpDeps } from "../../src/utils/http";
import { createTestD1 } from "../../tests/helpers/d1-shim";
import { heading, info, ROOT } from "../lib/local-env";
import { loadEpicLocal } from "./lib";

loadEpicLocal();
const db = createTestD1(resolve(ROOT, "migrations-epic"));
const live = defaultHttpDeps();
const http: HttpDeps = {
  ...live,
  fetch: (input, init) => {
    if (!requestUrl(input).startsWith("https://hooks.slack.com/")) return live.fetch(input, init);
    console.log(`[would send] ${JSON.stringify(JSON.parse(bodyText(init)), null, 2)}`);
    return Promise.resolve(new Response("ok"));
  },
};
for (const run of [1, 2]) {
  heading(`Dry run ${String(run)}/2`);
  const env = { ...process.env, EPIC_ENABLED: "true" };
  info(JSON.stringify(await runEpicScheduled({ db: db.d1, env, http, log: createLogger("info") })));
}
