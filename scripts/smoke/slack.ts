/**
 * Slack routing smoke test. Sends ONE test message per selected account, to
 * that account's own webhook only, and only with --confirm.
 *   pnpm test:slack --account us --confirm
 *   pnpm test:slack --account in --confirm
 */
import { SlackRouter } from "../../src/notifications/router";
import { regionTag } from "../../src/notifications/format";
import { formatInTimeZone } from "../../src/utils/time";
import { bad, fail, hasFlag, info, loadLocalConfig, ok, selectAccounts } from "../lib/local-env";

const cfg = loadLocalConfig();
const accounts = selectAccounts(cfg);
const router = new SlackRouter(cfg.accounts);

for (const a of accounts) {
  if (!router.hasRoute(a.key)) fail(`SLACK_${a.key.toUpperCase()}_WEBHOOK_URL is empty in .env.`);
}
if (!hasFlag("confirm")) {
  info(
    `Dry run: no message sent. Re-run with --confirm to post one test message to each of: ${accounts
      .map((a) => a.key.toUpperCase())
      .join(", ")}.`,
  );
  process.exit(0);
}

let failed = false;
for (const a of accounts) {
  const title = `🧪 PSN Pulse test · ${regionTag(a)}`;
  const result = await router.deliver({
    accountKey: a.key,
    eventKey: `test|${Date.now()}`,
    message: {
      text: `[${a.region}] 🧪 PSN Pulse routing test for the ${a.key.toUpperCase()} account`,
      blocks: [
        { type: "header", text: { type: "plain_text", text: title, emoji: true } },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `*Account:* ${a.key.toUpperCase()} (${a.region}, ${a.currency})\n*Time:* ${formatInTimeZone(new Date(), cfg.TIMEZONE)}\nThis message must appear ONLY in this account's channel.`,
          },
        },
        {
          type: "context",
          elements: [{ type: "mrkdwn", text: "Sent by `pnpm test:slack`. No PSN data included." }],
        },
      ],
    },
  });
  if (result.ok)
    ok(
      `${a.key.toUpperCase()}: Slack accepted the message — check that it arrived in that account's channel only`,
    );
  else {
    failed = true;
    bad(`${a.key.toUpperCase()}: Slack rejected the message: ${result.reason}`);
  }
}
if (failed) process.exit(1);
