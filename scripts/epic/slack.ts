/** Posts ONE test message to the Epic channel:  pnpm epic:test:slack --confirm */
import { testMessage } from "../../src/epic/format";
import { SlackWebhook } from "../../src/integrations/slack/webhook";
import { fail, hasFlag, info, ok } from "../lib/local-env";
import { loadEpicLocal } from "./lib";

const cfg = loadEpicLocal();
if (!hasFlag("confirm")) {
  info("Dry run: nothing sent. Re-run with --confirm to post one test message.");
  process.exit(0);
}
const r = await new SlackWebhook(cfg.webhookUrl).send(testMessage());
if (!r.ok) fail(`Slack rejected the message (${r.reason})`);
ok("Accepted by Slack: check the Epic channel");
