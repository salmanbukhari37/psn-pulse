/**
 * Slack Block Kit builders. Every message carries the account's regional
 * identifier (e.g. "🇺🇸 US") in its header and in the push-notification
 * fallback text. Only source data is rendered — nothing is invented.
 */
import type { AccountConfig } from "../config/env";
import type { SlackBlock, SlackMessage } from "../integrations/slack/webhook";
import { formatInTimeZone } from "../utils/time";
import {
  discountPercent,
  formatPrice,
  storeProductUrl,
  type Price,
} from "../integrations/store/pricing";
import type { Deal } from "../integrations/store/deals";
import {
  formatApprox,
  formatRate,
  parseDisplayAmount,
  type FxQuote,
} from "../integrations/fx/rates";

/** Regional-indicator flag from an ISO country code ("US" → 🇺🇸). */
export function regionFlag(region: string): string {
  const code = region.toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return "🌐";
  return String.fromCodePoint(0x1f1e6 + code.charCodeAt(0) - 65, 0x1f1e6 + code.charCodeAt(1) - 65);
}

export const regionTag = (a: AccountConfig) => `${regionFlag(a.region)} ${a.region}`;

/** Escape Slack mrkdwn control characters in user-provided text. */
export function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

interface Field {
  label: string;
  value: string | undefined | null;
}

function build(
  account: AccountConfig,
  emoji: string,
  title: string,
  fields: Field[],
  opts: { link?: { url: string; text: string } | undefined; footer?: string | undefined } = {},
): SlackMessage {
  const present = fields.filter((f): f is { label: string; value: string } => !!f.value);
  const blocks: SlackBlock[] = [
    {
      type: "header",
      text: { type: "plain_text", text: `${emoji} ${title} · ${regionTag(account)}`, emoji: true },
    },
  ];
  if (present.length > 0) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: present.map((f) => `*${f.label}:* ${esc(f.value)}`).join("\n"),
      },
    });
  }
  const linkUrl = opts.link ? safeLinkUrl(opts.link.url) : null;
  if (opts.link && linkUrl) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `<${linkUrl}|${esc(opts.link.text)}>` },
    });
  }
  if (opts.footer) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: esc(opts.footer) }] });
  }
  const summary = present
    .slice(0, 2)
    .map((f) => f.value)
    .join(" · ");
  return { text: `[${account.region}] ${emoji} ${title}${summary ? `: ${summary}` : ""}`, blocks };
}

/**
 * Links can come from third-party feeds: only plain https URLs without Slack
 * link syntax characters are rendered.
 */
export function safeLinkUrl(url: string): string | null {
  return /^https:\/\/[^\s<>|"]+$/.test(url) ? url : null;
}

export interface FormatContext {
  account: AccountConfig;
  timeZone: string;
}

const platformName = (p: string | undefined) =>
  p
    ? ({ ps5: "PS5", ps4: "PS4", pspc: "PC", mobile_app: "Mobile" }[p.toLowerCase()] ?? p)
    : undefined;

export const formatters = {
  friendOnline: (c: FormatContext, e: { player: string; platform?: string; at: Date }) =>
    build(c.account, "🟢", "Friend Online", [
      { label: "Player", value: e.player },
      { label: "Status", value: "Online" },
      { label: "Platform", value: platformName(e.platform) },
      { label: "Time", value: formatInTimeZone(e.at, c.timeZone) },
    ]),

  friendOffline: (c: FormatContext, e: { player: string; at: Date }) =>
    build(c.account, "⚫", "Friend Offline", [
      { label: "Player", value: e.player },
      { label: "Status", value: "Offline" },
      { label: "Time", value: formatInTimeZone(e.at, c.timeZone) },
    ]),

  friendPlaying: (c: FormatContext, e: { player: string; game: string; platform?: string }) =>
    build(c.account, "🎮", "Friend Started Playing", [
      { label: "Player", value: e.player },
      { label: "Game", value: e.game },
      { label: "Platform", value: platformName(e.platform) },
    ]),

  message: (
    c: FormatContext,
    e: { from: string; body?: string | null; group?: string | null; showPreview: boolean },
  ) =>
    build(c.account, "💬", "New PlayStation Message", [
      { label: "From", value: e.from },
      { label: "Chat", value: e.group },
      {
        label: "Message",
        value: e.showPreview
          ? e.body
            ? truncate(e.body, 300)
            : "(new message)"
          : "(preview hidden)",
      },
    ]),

  friendRequest: (c: FormatContext, e: { from: string }) =>
    build(c.account, "🤝", "New Friend Request", [{ label: "From", value: e.from }]),

  trophy: (
    c: FormatContext,
    e: {
      game: string;
      trophy: string;
      type: string;
      detail?: string | null;
      rarity?: string | undefined;
    },
  ) =>
    build(c.account, TROPHY_EMOJI[e.type.toLowerCase()] ?? "🏆", "New Trophy Unlocked", [
      { label: "Game", value: e.game },
      { label: "Trophy", value: e.trophy },
      { label: "Type", value: capitalize(e.type) },
      { label: "Description", value: e.detail ? truncate(e.detail, 200) : undefined },
      { label: "Rarity", value: e.rarity },
    ]),

  wishlistDiscount: (
    c: FormatContext,
    e: {
      game: string;
      original: Price;
      current: Price;
      url?: string;
      endsAt?: Date | undefined;
      localApprox?: string | null | undefined;
      imageUrl?: string | null | undefined;
    },
  ) => {
    const pct = discountPercent(e.original, e.current);
    const message = build(
      c.account,
      "🔥",
      "Wishlist Price Drop",
      [
        { label: "Game", value: e.game },
        { label: "Original price", value: formatPrice(e.original, c.account.locale) },
        { label: "Current price", value: formatPrice(e.current, c.account.locale) },
        { label: "Discount", value: pct !== null ? `${pct}%` : undefined },
        { label: "Approx.", value: e.localApprox },
        {
          label: "Ends",
          value: e.endsAt ? formatInTimeZone(e.endsAt, c.timeZone, true) : undefined,
        },
      ],
      { link: e.url ? { url: e.url, text: "View on PlayStation Store" } : undefined },
    );
    const image = e.imageUrl ? safeLinkUrl(e.imageUrl) : null;
    if (image) {
      message.blocks?.push({ type: "image", image_url: image, alt_text: truncate(e.game, 200) });
    }
    return message;
  },

  psPlusMonthly: (
    c: FormatContext,
    e: { month: string; games: string[]; url: string; publishedAt?: string | null },
  ) =>
    build(
      c.account,
      "🎁",
      "New PlayStation Plus Games",
      [
        { label: "Month", value: e.month },
        { label: "Games", value: e.games.join(", ") },
        {
          label: "Announced",
          value: e.publishedAt
            ? formatInTimeZone(new Date(e.publishedAt), c.timeZone, true)
            : undefined,
        },
      ],
      {
        link: { url: e.url, text: "Official PlayStation.Blog announcement" },
        footer: "Availability dates and regional line-ups are in the official post.",
      },
    ),

  gameNews: (c: FormatContext, e: { game: string; headline: string; url: string }) =>
    build(
      c.account,
      "📰",
      "News About Your Game",
      [
        { label: "Game", value: e.game },
        { label: "Post", value: e.headline },
      ],
      { link: { url: e.url, text: "Read on PlayStation.Blog" } },
    ),

  gameUpdate: (
    c: FormatContext,
    e: { game: string; headline: string; version?: string; url: string },
  ) =>
    build(
      c.account,
      "📦",
      "New Game Update",
      [
        { label: "Game", value: e.game },
        { label: "Update", value: e.headline },
        { label: "Version", value: e.version },
      ],
      { link: { url: e.url, text: "Read the update" } },
    ),

  /** Digest of current Store deals for the account's own regional store. */
  dealsDigest: (
    c: FormatContext,
    e: { deals: readonly Deal[]; totalCount: number; at: Date; fx?: FxQuote | undefined },
  ) => {
    const fx = e.fx && e.fx.base === c.account.currency ? e.fx : undefined;
    const approx = (price: string) => {
      const n = fx ? parseDisplayAmount(price) : null;
      return fx && n !== null ? formatApprox(n * fx.rate, fx.quote) : null;
    };
    const deals = e.deals.slice(0, MAX_DIGEST_DEALS);
    const blocks: SlackBlock[] = [
      {
        type: "header",
        text: {
          type: "plain_text",
          text: `🛒 PlayStation Store Deals · ${regionTag(c.account)}`,
          emoji: true,
        },
      },
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: esc(
              `Top ${deals.length} best-selling of ${e.totalCount.toLocaleString("en-US")} discounted items · ${c.account.currency} prices from the ${c.account.region} store · ${formatInTimeZone(e.at, c.timeZone, true)}`,
            ),
          },
        ],
      },
    ];
    if (fx) {
      const updated = fx.updatedAt
        ? ` · updated ${formatInTimeZone(new Date(fx.updatedAt), c.timeZone, true)}`
        : "";
      blocks.push({
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text:
              `💱 *${esc(formatRate(fx))}*${esc(updated)} · rates by <${fx.sourceUrl}|${esc(fx.source)}>\n` +
              `${esc(fx.quote)} amounts are approximate; your card or bank rate and fees will differ.`,
          },
        ],
      });
    }
    for (const d of deals) {
      const meta = [
        d.platforms.map((p) => platformName(p)).join("/"),
        d.kind,
        d.plusOnly ? "PS Plus price" : null,
      ]
        .filter((x): x is string => !!x)
        .join(" · ");
      const local = approx(d.salePrice);
      const section: SlackBlock = {
        type: "section",
        text: {
          type: "mrkdwn",
          text:
            `*<${storeProductUrl(c.account, d.productId)}|${esc(d.name)}>*\n` +
            `~${esc(d.originalPrice)}~ → *${esc(d.salePrice)}*  (${esc(d.discountText)})` +
            (local ? `  ≈ ${esc(local)}` : "") +
            (meta ? `\n${esc(meta)}` : ""),
        },
      };
      if (d.imageUrl) {
        section.accessory = {
          type: "image",
          image_url: d.imageUrl,
          alt_text: truncate(d.name, 100),
        };
      }
      blocks.push(section);
    }
    const top = deals[0];
    const topApprox = top ? approx(top.salePrice) : null;
    const summary = top
      ? `: ${top.name} ${top.salePrice}${topApprox ? ` (≈ ${topApprox})` : ""} ${top.discountText} and more`
      : "";
    return {
      text: `[${c.account.region}] 🛒 ${deals.length} PlayStation Store deals${summary}`,
      blocks,
      unfurl_links: false,
      unfurl_media: false,
    } satisfies SlackMessage;
  },

  storeSourceBroken: (c: FormatContext, e: { what: string; reason: string }) =>
    build(c.account, "🛠️", `${e.what} Paused`, [
      { label: "Reason", value: e.reason },
      {
        label: "Action",
        value:
          "Sony changed a Store query id; this feature waits for a code update. Other notifications keep working.",
      },
    ]),

  dealsSourceBroken: (c: FormatContext, e: { reason: string }) =>
    build(c.account, "🛠️", "Store Deals Paused", [
      { label: "Reason", value: e.reason },
      {
        label: "Action",
        value:
          "Sony changed the Store query id. Set STORE_QUERY_HASH (see docs/TROUBLESHOOTING.md). Other notifications keep working.",
      },
    ]),

  reauthRequired: (c: FormatContext, e: { reason: string; refreshExpiresAt?: Date }) =>
    build(c.account, "🔐", "PSN Sign-in Needed", [
      { label: "Account", value: `${c.account.key.toUpperCase()} (${c.account.region})` },
      { label: "Reason", value: e.reason },
      {
        label: "Service stops",
        value: e.refreshExpiresAt ? formatInTimeZone(e.refreshExpiresAt, c.timeZone, true) : "now",
      },
      {
        label: "Action",
        value: "Update this account's NPSSO secret (see docs/TROUBLESHOOTING.md)",
      },
    ]),
} as const;

/** Keeps the digest well under Slack's 50-block limit and readable on a phone. */
export const MAX_DIGEST_DEALS = 10;

const TROPHY_EMOJI: Record<string, string> = {
  platinum: "💎",
  gold: "🥇",
  silver: "🥈",
  bronze: "🥉",
};

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function capitalize(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : s;
}
