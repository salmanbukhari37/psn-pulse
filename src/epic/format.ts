/** Slack messages for Epic free games. Facts missing from the feed are omitted. */
import type { SlackBlock, SlackMessage } from "../integrations/slack/webhook";
import { esc, safeLinkUrl } from "../notifications/format";
import { FREE_GAMES_URL, isMystery, type FreeGame } from "./api";

const trunc = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Pakistan time, written out ("Thu, Dec 25, 9:00 PM PKT"). Not Slack's <!date>
 * token, which follows each reader's Slack profile time zone instead.
 */
export function pktTime(ms: number): string {
  const s = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Karachi",
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(ms));
  return `${s} PKT`;
}
const when = pktTime;

export function freeGameMessage(g: FreeGame, next: FreeGame | undefined): SlackMessage {
  const until = g.endsAt ? ` until ${pktTime(g.endsAt)}` : "";
  const link = safeLinkUrl(g.url) ?? FREE_GAMES_URL;
  const lines = [`*<${link}|${esc(trunc(g.title, 200))}>*`];
  if (g.description && g.description !== g.title) lines.push(esc(trunc(g.description, 300)));
  lines.push(g.originalPrice ? `~${esc(g.originalPrice)}~ → *FREE*` : "*FREE*");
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
  return { text: `🎁 Free on Epic: ${esc(g.title)}${until}`, blocks };
}

export function testMessage(): SlackMessage {
  return { text: "🧪 Epic Pulse test: free-game notifications will arrive in this channel." };
}
