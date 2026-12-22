/**
 * Slack Block Kit builders for Steam notifications. Only verified source data is
 * rendered; optional facts (expiry, historical low, PKR estimate, cover) are
 * omitted when unavailable — never guessed.
 */
import type { SlackBlock, SlackMessage } from "../integrations/slack/webhook";
import { formatRate, type FxQuote } from "../integrations/fx/rates";
import { esc, regionFlag, safeLinkUrl } from "../notifications/format";
import { approxHome, formatMoney, steamStoreUrl, type PriceSnapshot } from "./pricing";
import type { EventKind } from "./detect";
import { formatLocalDateTime } from "../utils/time";

export interface RenderContext {
  region: string;
  currency: string;
  fx: FxQuote | null;
  /** Zone the dates are written in; Pakistan time when absent. */
  timeZone?: string;
}

export interface HistoricalLowView {
  lowMinor: number;
  shop: string | null;
  at: string | null;
  /** Current price is at (or below) the verified historical low. */
  atLow: boolean;
}

export interface DealView {
  appid: number;
  name: string;
  imageUrl: string | null;
  price: PriceSnapshot;
  /** Price Slack last heard in this sale (price_drop only). */
  previousFinalMinor?: number | null;
  historicalLow?: HistoricalLowView | null;
  /** e.g. "Top seller #12", "AAA". */
  badges?: string[];
}

const TITLES: Record<EventKind, { emoji: string; title: string }> = {
  sale_start: { emoji: "🔥", title: "On sale" },
  price_drop: { emoji: "📉", title: "Price dropped further" },
  free_to_keep: { emoji: "🎁", title: "Free to keep" },
};

const trunc = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const tag = (c: RenderContext) => `${regionFlag(c.region)} ${c.region}`;

function header(emoji: string, title: string, c: RenderContext): SlackBlock {
  return {
    type: "header",
    text: { type: "plain_text", text: trunc(`${emoji} ${title} · ${tag(c)}`, 150), emoji: true },
  };
}

function image(url: string | null, alt: string): SlackBlock[] {
  const safe = url ? safeLinkUrl(url) : null;
  return safe ? [{ type: "image", image_url: safe, alt_text: trunc(alt, 200) }] : [];
}

/** Dates in the owner's zone (TIMEZONE), not Slack's <!date>, which follows each reader's profile. */
const when = (ms: number, c: RenderContext) =>
  formatLocalDateTime(ms, c.timeZone ?? "Asia/Karachi");

function expiryText(endsTs: number | null, c: RenderContext): string | null {
  return endsTs ? when(endsTs * 1000, c) : null;
}

function fxFooter(c: RenderContext): SlackBlock[] {
  const parts = [`Store region: ${tag(c)} (${c.currency})`];
  if (c.fx) {
    const t =
      c.fx.source === "identity" ? "" : ` · ${formatRate(c.fx)} (${c.fx.source}, approximate)`;
    parts.push(`${c.fx.quote} amounts are estimates${t}`);
  }
  return [{ type: "context", elements: [{ type: "mrkdwn", text: esc(parts.join(" · ")) }] }];
}

export function dealMessage(kind: EventKind, d: DealView, c: RenderContext): SlackMessage {
  const { emoji, title } = TITLES[kind];
  const p = d.price;
  const free = p.discountPct === 100;
  const orig = formatMoney(p.initialMinor, c.currency, c.region);
  const now = free ? "Free" : formatMoney(p.finalMinor, c.currency, c.region);
  const saved = p.initialMinor - p.finalMinor;
  const lines: string[] = [];
  lines.push(
    free
      ? `*${esc(d.name)}*\n~${orig}~ → *FREE* (−100%)`
      : `*${esc(d.name)}*\n~${orig}~ → *${now}* (−${String(p.discountPct)}%)`,
  );
  if (kind === "price_drop" && d.previousFinalMinor != null) {
    lines.push(
      `Previously announced at ${formatMoney(d.previousFinalMinor, c.currency, c.region)}`,
    );
  }
  const fields: string[] = [
    `*Original price*\n${orig}`,
    `*Discounted price*\n${now}`,
    `*Discount*\n−${String(p.discountPct)}%`,
    `*You save*\n${formatMoney(saved, c.currency, c.region)}`,
  ];
  const approx = approxHome(p.finalMinor, c.fx);
  if (approx && !free) fields.push(`*Estimated ${c.fx?.quote ?? ""}*\n${approx}`);
  const approxSaved = approxHome(saved, c.fx);
  if (approxSaved) fields.push(`*Saves (est.)*\n${approxSaved}`);
  const ends = expiryText(p.endsTs, c);
  if (ends) fields.push(`*Offer ends*\n${ends}`);
  fields.push(`*Store region*\n${tag(c)}`);

  const blocks: SlackBlock[] = [header(emoji, title, c)];
  blocks.push({ type: "section", text: { type: "mrkdwn", text: lines.join("\n") } });
  blocks.push(...image(d.imageUrl, d.name));
  blocks.push({
    type: "section",
    fields: fields.slice(0, 10).map((text) => ({ type: "mrkdwn", text })),
  });

  const flags = [...(d.badges ?? [])];
  const hl = d.historicalLow;
  if (hl) {
    const lowText = formatMoney(hl.lowMinor, c.currency, c.region);
    flags.push(
      hl.atLow
        ? `🏆 Historical low (${lowText}${hl.shop ? `, ${hl.shop}` : ""}) — verified via IsThereAnyDeal`
        : `All-time low: ${lowText}${hl.shop ? ` (${hl.shop})` : ""} — IsThereAnyDeal`,
    );
  }
  if (kind === "free_to_keep") {
    flags.push("Add it to your library before the offer ends; it stays yours afterwards.");
  }
  if (flags.length > 0) {
    blocks.push({
      type: "context",
      elements: flags.map((t) => ({ type: "mrkdwn", text: esc(t) })),
    });
  }
  blocks.push({
    type: "actions",
    elements: [
      {
        type: "button",
        text: { type: "plain_text", text: "View on Steam", emoji: true },
        url: steamStoreUrl(d.appid),
        style: "primary",
      },
    ],
  });
  blocks.push(...fxFooter(c));

  const text = `[${c.region}] ${emoji} ${esc(trunc(d.name, 80))} ${free ? "is FREE to keep" : `−${String(p.discountPct)}%: ${now} (was ${orig})`}`;
  return { text, blocks };
}

export function releaseMessage(
  d: { appid: number; name: string; imageUrl: string | null; releasedTs: number | null },
  c: RenderContext,
): SlackMessage {
  const blocks: SlackBlock[] = [
    header("🚀", "Wishlist game released", c),
    {
      type: "section",
      text: { type: "mrkdwn", text: `*${esc(d.name)}* is now available on Steam.` },
    },
    ...image(d.imageUrl, d.name),
    {
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "View on Steam", emoji: true },
          url: steamStoreUrl(d.appid),
          style: "primary",
        },
      ],
    },
    ...fxFooter({ ...c, fx: null }),
  ];
  return { text: `[${c.region}] 🚀 ${esc(trunc(d.name, 80))} is now available on Steam`, blocks };
}

export interface DigestRow {
  appid: number;
  name: string;
  price: PriceSnapshot;
  rank: number | null;
  onWishlist: boolean;
}

export function digestMessage(
  rows: DigestRow[],
  dateLabel: string,
  c: RenderContext,
): SlackMessage {
  const lines = rows.map((r) => {
    const link = `<${steamStoreUrl(r.appid)}|${esc(trunc(r.name, 60))}>`;
    const now =
      r.price.discountPct === 100 ? "FREE" : formatMoney(r.price.finalMinor, c.currency, c.region);
    const approx = r.price.discountPct === 100 ? null : approxHome(r.price.finalMinor, c.fx);
    const was =
      r.price.discountPct === 100 ? null : formatMoney(r.price.initialMinor, c.currency, c.region);
    const meta = [r.rank ? `#${String(r.rank)}` : null, r.onWishlist ? "⭐ wishlist" : null]
      .filter(Boolean)
      .join(" ");
    return `• *−${String(r.price.discountPct)}%* ${link} — ${now}${approx ? ` (${approx})` : ""}${was ? ` ~${was}~` : ""}${meta ? ` · ${meta}` : ""}`;
  });
  const blocks: SlackBlock[] = [
    header("🗞️", `Best Steam deals · ${dateLabel}`, c),
    { type: "section", text: { type: "mrkdwn", text: lines.join("\n").slice(0, 2900) } },
    ...fxFooter(c),
  ];
  return { text: `[${c.region}] 🗞️ Best Steam deals today (${String(rows.length)})`, blocks };
}

export function baselineMessage(
  stats: { total: number; onSale: number; best: DigestRow[] },
  c: RenderContext,
): SlackMessage {
  const best = stats.best.map((r) => {
    const free = r.price.discountPct === 100;
    const now = free ? "FREE" : formatMoney(r.price.finalMinor, c.currency, c.region);
    const was = formatMoney(r.price.initialMinor, c.currency, c.region);
    const approx = free ? null : approxHome(r.price.finalMinor, c.fx);
    return `• *−${String(r.price.discountPct)}%* <${steamStoreUrl(r.appid)}|${esc(trunc(r.name, 60))}> — ${now}${
      approx ? ` (${approx})` : ""
    } · ~${was}~`;
  });
  const rate =
    c.fx && c.fx.source !== "identity"
      ? `\n_Rate used: ${formatRate(c.fx)} (approximate; Steam charges in ${c.currency})_`
      : "";
  const blocks: SlackBlock[] = [
    header("✅", "Steam wishlist synced", c),
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `Tracking *${String(stats.total)}* wishlist games; *${String(stats.onSale)}* currently on sale.\nFrom now on you will be notified when a sale starts or a price falls further. To avoid flooding this channel, current sales are listed once here instead of individually.${best.length ? `\n\n*Best right now*\n${best.join("\n")}${rate}` : ""}`,
      },
    },
    ...fxFooter(c),
  ];
  return {
    text: `[${c.region}] ✅ Steam wishlist synced: ${String(stats.total)} games, ${String(stats.onSale)} on sale`,
    blocks,
  };
}

export function upcomingSaleMessage(
  s: { name: string; startsAt: number; endsAt: number | null },
  c: RenderContext,
): SlackMessage {
  const start = when(s.startsAt, c);
  const end = s.endsAt ? `\nEnds: ${when(s.endsAt, c)}` : "";
  return {
    text: `[${c.region}] 📅 Upcoming Steam sale: ${esc(s.name)}`,
    blocks: [
      header("📅", "Upcoming Steam sale", c),
      {
        type: "section",
        text: { type: "mrkdwn", text: `*${esc(s.name)}*\nStarts: ${start}${end}` },
      },
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: "Dates come from your STEAM_UPCOMING_SALES setting." }],
      },
    ],
  };
}

export function noticeMessage(title: string, body: string, c: RenderContext): SlackMessage {
  return {
    text: `[${c.region}] ⚠️ ${esc(title)}`,
    blocks: [
      header("⚠️", title, c),
      { type: "section", text: { type: "mrkdwn", text: esc(body) } },
    ],
  };
}

export function testMessage(channel: string, c: RenderContext): SlackMessage {
  return {
    text: `[${c.region}] 🧪 Steam Pulse test for #${channel}`,
    blocks: [
      header("🧪", `Steam Pulse test · ${channel}`, c),
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `This message must appear ONLY in the *${esc(channel)}* channel.\nRegion ${tag(c)} · ${c.currency}`,
        },
      },
      {
        type: "context",
        elements: [
          { type: "mrkdwn", text: "Sent by `pnpm steam:test:slack`. No Steam data included." },
        ],
      },
    ],
  };
}
