/**
 * The `/wishlist` Slack command: add, list and remove watched games.
 *
 *   POST /slack/commands      the slash command itself
 *   POST /slack/interactions  clicks on the Add / Remove buttons
 *
 * Both are rejected unless Slack's signature is valid. Slack wants an answer
 * within 3 seconds, so the request is acknowledged at once and the result is
 * posted to the request's `response_url` (visible only to the person who asked).
 * The channel decides the account (SLACK_WISHLIST_CHANNELS).
 */
import { z } from "zod";
import { loadConfig, type AccountConfig, type Config } from "../config/env";
import { addWatchStatement, deactivateWatchStatement, listWatched } from "../db/store-watch";
import { verifySlackSignature } from "../integrations/slack/signature";
import {
  fetchFxRate,
  formatApprox,
  formatRate,
  parseDisplayAmount,
  type FxQuote,
} from "../integrations/fx/rates";
import {
  deliverWithImageFallback,
  SlackWebhook,
  type SlackBlock,
  type SlackMessage,
} from "../integrations/slack/webhook";
import { fetchConceptPrice } from "../integrations/store/concept-price";
import { priceMatchesCurrency } from "../integrations/store/deals";
import { storeConceptUrl } from "../integrations/store/pricing";
import {
  fetchGamePageConcept,
  fetchProductConcept,
  lookupConcept,
  searchGames,
  toMatch,
  type GameMatch,
} from "../integrations/store/search";
import { esc, regionTag } from "../notifications/format";
import { registerSecret } from "../security/redact";
import { defaultHttpDeps, type HttpDeps } from "../utils/http";
import type { Logger } from "../utils/logger";

const MAX_BODY = 64 * 1024;
/** Slack allows 50 blocks per message; a game with a cover takes two. */
const MAX_LISTED = 30;
/** One Store request each (two with a retry); Workers Free allows 50 per invocation. */
const MAX_PRICED = 20;
/** Listed games that also get a cover and their current name (one more request, never retried). */
const MAX_PICTURED = 15;

export interface CommandDeps {
  db: D1Database;
  env: Record<string, unknown>;
  log: Logger;
  waitUntil: (p: Promise<unknown>) => void;
  http?: HttpDeps;
  now?: () => number;
}

interface Reply extends SlackMessage {
  response_type?: "ephemeral";
  replace_original?: boolean;
}

const section = (text: string, accessory?: SlackBlock): SlackBlock => ({
  type: "section",
  text: { type: "mrkdwn", text },
  ...(accessory ? { accessory } : {}),
});

const button = (label: string, action: string, value: string, style?: string): SlackBlock => ({
  type: "button",
  text: { type: "plain_text", text: label, emoji: true },
  action_id: action,
  value,
  ...(style ? { style } : {}),
});

const cover = (g: GameMatch): SlackBlock | undefined =>
  g.coverUrl ? { type: "image", image_url: g.coverUrl, alt_text: g.name.slice(0, 200) } : undefined;

const HELP = [
  "*How to use /wishlist*",
  "`/wishlist add God of War Ragnarok` find a game and add it",
  "`/wishlist list` show watched games",
  "`/wishlist remove God of War` pick a game to remove",
  "You can also paste a game link from store.playstation.com or www.playstation.com after `add`.",
].join("\n");

export function parseCommand(text: string): { verb: string; arg: string } {
  const t = text.trim().replace(/\s+/g, " ").slice(0, 200);
  if (t === "") return { verb: "help", arg: "" };
  const m = /^(add|list|remove|help)(?: (.*))?$/i.exec(t);
  // A bare game name means "add".
  return m?.[1] ? { verb: m[1].toLowerCase(), arg: m[2] ?? "" } : { verb: "add", arg: t };
}

/** Account for a channel, by channel id or name ("us:psn-us,in:psn-india"). */
export function accountForChannel(cfg: Config, id: string, name: string): AccountConfig | null {
  for (const pair of cfg.SLACK_WISHLIST_CHANNELS.split(",")) {
    const [key, channel] = pair.split(":").map((s) => s.trim().replace(/^#/, ""));
    if (channel && (channel === id || channel === name)) {
      return cfg.accounts.find((a) => a.key === key?.toLowerCase() && a.enabled) ?? null;
    }
  }
  return null;
}

/** Home-currency rate, or null when disabled or unavailable (prices are then shown without it). */
async function homeRate(
  d: CommandDeps,
  cfg: Config,
  a: AccountConfig,
  http: HttpDeps,
): Promise<FxQuote | null> {
  if (cfg.LOCAL_CURRENCY === "NONE" || cfg.LOCAL_CURRENCY === a.currency) return null;
  try {
    return await fetchFxRate(a.currency, cfg.LOCAL_CURRENCY, http);
  } catch (err) {
    d.log.warn("wishlist_command.fx_unavailable", { error: err });
    return null;
  }
}

/** The rate used and its source (the free rate API asks for attribution). */
const rateNote = (fx: FxQuote | null): SlackBlock[] =>
  fx
    ? [
        {
          type: "context",
          elements: [
            {
              type: "mrkdwn",
              text: `≈ ${formatRate(fx)}, before card fees and taxes · <${fx.sourceUrl}|${esc(fx.source)}>`,
            },
          ],
        },
      ]
    : [];

function gameLine(
  a: AccountConfig,
  g: Pick<GameMatch, "conceptId" | "name" | "price">,
  fx: FxQuote | null,
): string {
  const was = g.price.onSale
    ? ` ~${esc(g.price.basePrice)}~ ${esc(g.price.discountText ?? "on sale")}`
    : "";
  const amount = fx ? parseDisplayAmount(g.price.salePrice) : null;
  const home = fx && amount !== null ? `\n≈ *${formatApprox(amount * fx.rate, fx.quote)}*` : "";
  return `*<${storeConceptUrl(a, g.conceptId)}|${esc(g.name)}>*\n${esc(g.price.salePrice)}${was}${home}`;
}

async function findGames(a: AccountConfig, arg: string, http: HttpDeps): Promise<GameMatch[]> {
  let games: GameMatch[];
  if (/store\.playstation\.com\//i.test(arg)) {
    const product = /\/product\/([A-Z0-9_-]{10,60})/i.exec(arg)?.[1];
    const conceptId =
      /\/concept\/(\d{1,12})/.exec(arg)?.[1] ??
      (product ? (await fetchProductConcept(product, a.locale, http))?.conceptId : undefined);
    const game = conceptId ? await lookupConcept(conceptId, a.locale, http) : null;
    games = game ? [game] : [];
  } else if (/www\.playstation\.com\//i.test(arg)) {
    const conceptId = await fetchGamePageConcept(arg, http);
    const game = conceptId ? await lookupConcept(conceptId, a.locale, http) : null;
    games = game ? [game] : [];
  } else {
    games = await searchGames(arg, a.locale, 6, http);
  }
  // Free games have no price to watch; another store's currency is never shown.
  return games.filter((g) => priceMatchesCurrency(g.price.basePrice, a.currency));
}

async function searchReply(
  d: CommandDeps,
  cfg: Config,
  a: AccountConfig,
  arg: string,
  http: HttpDeps,
): Promise<Reply> {
  if (!arg) return { text: "Add a game name, for example `/wishlist add God of War Ragnarok`." };
  const [games, fx] = await Promise.all([findGames(a, arg, http), homeRate(d, cfg, a, http)]);
  if (games.length === 0) {
    return {
      text: `No game with a price found for “${esc(arg)}” in the ${a.region} store. Try the full name or a Store link.`,
    };
  }
  return {
    text: `Results for ${esc(arg)}`,
    blocks: [
      section(`🔎 *Results for “${esc(arg)}”* · ${regionTag(a)}`),
      // A section holds one accessory (the cover), so the button gets its own row.
      ...games.flatMap((g) => [
        section(gameLine(a, g, fx), cover(g)),
        {
          type: "actions",
          elements: [button("Add", "wishlist_add", `${a.key}|${g.conceptId}`, "primary")],
        },
      ]),
      ...rateNote(fx),
    ],
  };
}

/**
 * Live price, name and cover by concept id. A game whose price cannot be read is
 * left out; one whose details cannot be read has no cover and its id as name.
 */
async function liveGames(
  d: CommandDeps,
  a: AccountConfig,
  conceptIds: string[],
  http: HttpDeps,
): Promise<Map<string, GameMatch>> {
  const games = new Map<string, GameMatch>();
  await Promise.all(
    conceptIds.map(async (id, i) => {
      try {
        const price = await fetchConceptPrice(id, a.locale, http);
        if (!price || !priceMatchesCurrency(price.basePrice, a.currency)) return;
        const product =
          i < MAX_PICTURED
            ? await fetchProductConcept(price.productId, a.locale, http, 1).catch(() => null)
            : null;
        games.set(id, toMatch(price, id, product));
      } catch (err) {
        d.log.warn("wishlist_command.price_failed", { concept: id, error: err });
      }
    }),
  );
  return games;
}

async function listReply(
  d: CommandDeps,
  cfg: Config,
  a: AccountConfig,
  filter: string,
  http: HttpDeps,
  note?: string,
): Promise<Reply> {
  const needle = filter.toLowerCase();
  const items = (await listWatched(d.db, a.key)).filter((i) =>
    (i.name ?? "").toLowerCase().includes(needle),
  );
  const priced = items.slice(0, MAX_PRICED).map((i) => i.conceptId);
  const [games, fx] =
    priced.length > 0
      ? await Promise.all([liveGames(d, a, priced, http), homeRate(d, cfg, a, http)])
      : [new Map<string, GameMatch>(), null];
  const row = (i: { conceptId: string; name: string | null }): SlackBlock[] => {
    const remove = button("Remove", "wishlist_remove", `${a.key}|${i.conceptId}`);
    const live = games.get(i.conceptId);
    if (!live) {
      const name = i.name ?? i.conceptId;
      return [section(`*<${storeConceptUrl(a, i.conceptId)}|${esc(name)}>*`, remove)];
    }
    // Without details the live name is only the id: keep the stored one.
    const game = live.name === i.conceptId ? { ...live, name: i.name ?? live.name } : live;
    const image = cover(game);
    return image
      ? [section(gameLine(a, game, fx), image), { type: "actions", elements: [remove] }]
      : [section(gameLine(a, game, fx), remove)];
  };
  const title =
    items.length > 0
      ? `⭐ *Wishlist* · ${regionTag(a)} · ${String(items.length)} game(s)`
      : filter
        ? `No watched game matches “${esc(filter)}”.`
        : `The ${a.region} wishlist is empty. Add a game with \`/wishlist add <name>\`.`;
  const blocks = [
    ...(note ? [section(note)] : []),
    section(title),
    ...items.slice(0, MAX_LISTED).flatMap(row),
    ...(items.length > MAX_LISTED
      ? [
          section(
            `Only the first ${String(MAX_LISTED)} are shown. Use \`/wishlist remove <name>\`.`,
          ),
        ]
      : []),
    ...(games.size > 0 ? rateNote(fx) : []),
  ];
  return { text: note ?? title, blocks };
}

async function addReply(
  d: CommandDeps,
  cfg: Config,
  a: AccountConfig,
  conceptId: string,
  http: HttpDeps,
): Promise<Reply> {
  const [game, fx] = await Promise.all([
    lookupConcept(conceptId, a.locale, http),
    homeRate(d, cfg, a, http),
  ]);
  if (!game || !priceMatchesCurrency(game.price.basePrice, a.currency)) {
    return { text: "That game has no price in this store right now, so it was not added." };
  }
  await addWatchStatement(d.db, {
    accountKey: a.key,
    productId: game.price.productId,
    conceptId,
    name: game.name.slice(0, 200),
    now: (d.now ?? Date.now)(),
  }).run();
  const text = `✅ Added to the wishlist · ${regionTag(a)}`;
  const next = game.price.onSale
    ? "It is on sale now, so the first alert arrives within 6 hours."
    : "You will get an alert in this account's channel when the price drops (checked every 6 hours).";
  return {
    text,
    blocks: [
      section(text),
      section(gameLine(a, game, fx), cover(game)),
      section(next),
      ...rateNote(fx),
    ],
  };
}

async function removeReply(
  d: CommandDeps,
  cfg: Config,
  a: AccountConfig,
  conceptId: string,
  http: HttpDeps,
): Promise<Reply> {
  await deactivateWatchStatement(d.db, a.key, conceptId).run();
  return listReply(d, cfg, a, "", http, "🗑️ Removed from the wishlist.");
}

/** Run `work` after the acknowledgement and post its result (or a plain failure note). */
function respondLater(
  d: CommandDeps,
  responseUrl: string,
  extra: Partial<Reply>,
  work: () => Promise<Reply>,
): void {
  d.waitUntil(
    (async () => {
      const hook = new SlackWebhook(responseUrl, d.http);
      let reply: Reply;
      try {
        reply = await work();
      } catch (err) {
        d.log.error("wishlist_command.failed", { error: err });
        reply = { text: "Something went wrong with the PlayStation Store. Please try again." };
      }
      const message: Reply = { ...reply, ...extra };
      const sent = await deliverWithImageFallback(hook, message);
      if (!sent.ok) d.log.warn("wishlist_command.reply_failed", { reason: sent.reason });
    })().catch((err: unknown) => {
      d.log.error("wishlist_command.crashed", { error: err });
    }),
  );
}

const ResponseUrl = z.string().regex(/^https:\/\/hooks\.slack\.com\//);

const InteractionSchema = z.object({
  type: z.literal("block_actions"),
  response_url: ResponseUrl,
  actions: z
    .array(z.object({ action_id: z.string(), value: z.string().optional() }).loose())
    .min(1),
});

const ephemeral = (text: string) => Response.json({ response_type: "ephemeral", text });

export async function handleSlackRequest(request: Request, d: CommandDeps): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const secret = d.env.SLACK_SIGNING_SECRET;
  // Not set up yet: behave as if the route did not exist.
  if (typeof secret !== "string" || secret.trim() === "") {
    return new Response("Not found", { status: 404 });
  }
  registerSecret(secret.trim());
  if (Number(request.headers.get("content-length") ?? "0") > MAX_BODY) {
    return new Response("Too large", { status: 413 });
  }
  const raw = await request.text();
  const now = (d.now ?? Date.now)();
  if (!(await verifySlackSignature(secret.trim(), request.headers, raw, now))) {
    return new Response("Invalid signature", { status: 401 });
  }

  const cfg = loadConfig(d.env);
  const form = new URLSearchParams(raw);
  const http = d.http ?? defaultHttpDeps();

  if (new URL(request.url).pathname === "/slack/interactions") {
    let payload: unknown;
    try {
      payload = JSON.parse(form.get("payload") ?? "");
    } catch {
      return new Response("Bad request", { status: 400 });
    }
    const parsed = InteractionSchema.safeParse(payload);
    const action = parsed.data?.actions[0];
    const m = /^([a-z][a-z0-9]{1,9})\|(\d{1,12})$/.exec(action?.value ?? "");
    const account = cfg.accounts.find((a) => a.key === m?.[1] && a.enabled);
    const conceptId = m?.[2];
    // Anything else (e.g. a click on a plain link) only needs an acknowledgement.
    if (parsed.success && account && conceptId) {
      const { response_url } = parsed.data;
      if (action?.action_id === "wishlist_add") {
        respondLater(d, response_url, { replace_original: true }, () =>
          addReply(d, cfg, account, conceptId, http),
        );
      } else if (action?.action_id === "wishlist_remove") {
        respondLater(d, response_url, { replace_original: true }, () =>
          removeReply(d, cfg, account, conceptId, http),
        );
      }
    }
    return new Response(null, { status: 200 });
  }

  const { verb, arg } = parseCommand(form.get("text") ?? "");
  if (verb === "help") return ephemeral(HELP);
  const channelId = form.get("channel_id") ?? "";
  const account = accountForChannel(cfg, channelId, form.get("channel_name") ?? "");
  if (!account) {
    return ephemeral(
      `This channel is not linked to a PSN account. Use the command in your PSN US or India channel, or link this one (channel id \`${esc(channelId)}\`) in SLACK_WISHLIST_CHANNELS.`,
    );
  }
  const url = ResponseUrl.safeParse(form.get("response_url"));
  if (!url.success) return new Response("Bad request", { status: 400 });
  respondLater(d, url.data, { response_type: "ephemeral" }, () =>
    verb === "add"
      ? searchReply(d, cfg, account, arg, http)
      : listReply(d, cfg, account, arg, http),
  );
  return ephemeral(verb === "add" ? "🔎 Searching the PlayStation Store…" : "Loading…");
}
