/** Slack messages for Epic free games. Facts missing from the feed are omitted. */
import type { SlackBlock, SlackMessage } from "../integrations/slack/webhook";
import { esc, safeLinkUrl } from "../notifications/format";
import { formatLocalDateTime } from "../utils/time";
import { FREE_GAMES_URL, isMystery, type FreeGame } from "./api";
import type { GamePrice } from "./price";

const trunc = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Pakistan time, written out ("Thu, Dec 25, 9:00 PM PKT"). Not Slack's <!date>
 * token, which follows each reader's Slack profile time zone instead.
 */
export function pktTime(ms: number): string {
  return formatLocalDateTime(ms, "Asia/Karachi");
}
const when = pktTime;

export function freeGameMessage(
  g: FreeGame,
  next: FreeGame | undefined,
  price?: GamePrice,
): SlackMessage {
  const until = g.endsAt ? ` until ${pktTime(g.endsAt)}` : "";
  const worth = price
    ? ` (${price.normal}${price.approxLocal ? ` ${price.approxLocal}` : ""})`
    : "";
  const link = safeLinkUrl(g.url) ?? FREE_GAMES_URL;
  const lines = [`*<${link}|${esc(trunc(g.title, 200))}>*`];
  if (g.description && g.description !== g.title) lines.push(esc(trunc(g.description, 300)));
  if (price) {
    const approx = price.approxLocal ? ` · ${price.approxLocal}` : "";
    lines.push(`~${esc(price.normal)}~ → *FREE*${approx}`);
    if (price.steamUrl) lines.push(`_Normal price on <${price.steamUrl}|Steam>_`);
  } else {
    lines.push(g.originalPrice ? `~${esc(g.originalPrice)}~ → *FREE*` : "*FREE*");
  }
  if (g.endsAt) lines.push(`⏰ Claim before ${when(g.endsAt)}`);
  lines.push(`👉 <${link}|Claim on Epic Games>`);

  const blocks: SlackBlock[] = [
    {
      type: "header",
      text: { type: "plain_text", text: trunc(`🎁 Free on Epic: ${g.title}`, 150), emoji: true },
    },
    { type: "section", text: { type: "mrkdwn", text: lines.join("\n") } },
  ];
  if (g.imageUrl && safeLinkUrl(g.imageUrl)) {
    blocks.push({ type: "image", image_url: g.imageUrl, alt_text: trunc(g.title, 200) });
  }
  if (next) {
    const name = isMystery(next) ? "Mystery Game" : esc(trunc(next.title, 200));
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `Next: ${name} · ${when(next.startsAt)}` }],
    });
  }
  return { text: `🎁 Free on Epic: ${esc(g.title)}${worth}${until}`, blocks };
}

export function testMessage(): SlackMessage {
  return { text: "🧪 Epic Pulse test: free-game notifications will arrive in this channel." };
}
