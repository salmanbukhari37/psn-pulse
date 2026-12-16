/**
 * Manage watched games (price-drop alerts) and game-update feeds per account.
 *
 *   pnpm watch list
 *   pnpm watch add-game    --account us <store.playstation.com URL>   [--confirm]
 *   pnpm watch remove-game --account us <concept id>                   [--confirm]
 *   pnpm watch add-feed    --account in --label "Game name" <https RSS URL> [--confirm]
 *   pnpm watch remove-feed --account in <source id>                    [--confirm]
 *
 * Writes go to the production D1 database (--remote) and only with --confirm;
 * add --local to use the local development database instead. Looking up a
 * game uses the public PlayStation Store (no PSN credentials).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fetchConceptPrice } from "../src/integrations/store/concept-price";
import { STORE_GRAPHQL_URL } from "../src/integrations/store/deals";
import { fetchRssFeed } from "../src/integrations/news/rss";
import {
  argValue,
  fail,
  hasFlag,
  heading,
  info,
  loadLocalConfig,
  ok,
  positionals,
  ROOT,
  warn,
} from "./lib/local-env";

const PRODUCT_HASH = "a128042177bd93dd831164103d53b73ef790d56f51dae647064cb8f9d9fc9d1a";
const DB_NAME = "psn-pulse";
const target = hasFlag("local") ? "--local" : "--remote";
const npx = process.platform === "win32" ? "npx.cmd" : "npx";

const [command, arg] = positionals(["account", "label"]);
const cfg = loadLocalConfig();

function account() {
  const key = (argValue("account") ?? "").toLowerCase();
  const a = cfg.accounts.find((x) => x.key === key);
  if (!a) fail(`Use --account <${cfg.accounts.map((x) => x.key).join("|")}>`);
  return a;
}

const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
const clean = (s: string, max: number) =>
  s
    .replace(/\p{Cc}/gu, " ")
    .trim()
    .slice(0, max);

function d1(sql: string): unknown[] {
  const r = spawnSync(
    npx,
    ["wrangler", "d1", "execute", DB_NAME, target, "--json", "--command", JSON.stringify(sql)],
    {
      cwd: ROOT,
      encoding: "utf8",
      shell: process.platform === "win32",
      env: { ...process.env, WRANGLER_HIDE_BANNER: "true", CI: "true" },
    },
  );
  if (r.status !== 0) fail(`wrangler d1 execute failed: ${(r.stderr || r.stdout).slice(0, 400)}`);
  try {
    const out = JSON.parse(r.stdout) as { results?: unknown[] }[];
    return out[0]?.results ?? [];
  } catch {
    fail("Unexpected output from wrangler d1 execute.");
  }
}

function requireConfirm(what: string) {
  if (!hasFlag("confirm")) {
    warn(
      `Dry run. Re-run with --confirm to ${what} (${target === "--remote" ? "production" : "local"} database).`,
    );
    process.exit(0);
  }
}

async function productInfo(productId: string, locale: string) {
  const params = new URLSearchParams({
    operationName: "metGetProductById",
    variables: JSON.stringify({ productId }),
    extensions: JSON.stringify({ persistedQuery: { version: 1, sha256Hash: PRODUCT_HASH } }),
  });
  const res = await fetch(`${STORE_GRAPHQL_URL}?${params.toString()}`, {
    headers: { "Content-Type": "application/json", "x-psn-store-locale-override": locale },
  });
  if (!res.ok) fail(`Store lookup failed (HTTP ${String(res.status)})`);
  const j = await res.json<{
    data?: {
      productRetrieve?: { name?: string; concept?: { id?: string | number; name?: string } };
    };
  }>();
  const p = j.data?.productRetrieve;
  if (!p?.concept?.id) fail("That product was not found in this account's store.");
  return { conceptId: String(p.concept.id), name: p.concept.name ?? p.name ?? null };
}

async function addGame() {
  const a = account();
  if (!arg) fail("Give a store.playstation.com product or concept URL.");
  const concept = /\/concept\/(\d{1,12})/.exec(arg)?.[1];
  const product = /\/product\/([A-Z0-9_-]{10,60})/i.exec(arg)?.[1];
  let conceptId: string;
  let name: string | null = null;
  if (concept) {
    conceptId = concept;
  } else if (product) {
    ({ conceptId, name } = await productInfo(product, a.locale));
  } else {
    fail("That does not look like a PlayStation Store product or concept URL.");
  }
  const price = await fetchConceptPrice(conceptId, a.locale);
  if (!price) fail(`No price found for concept ${conceptId} in the ${a.region} store.`);
  if (!name) name = (await productInfo(price.productId, a.locale)).name;
  heading(`${a.region} store, watch: ${name ?? conceptId}`);
  info(`Concept ${conceptId}, product ${price.productId}`);
  info(
    `Price now: ${price.salePrice}${price.onSale ? ` (was ${price.basePrice}, ${price.discountText ?? "on sale"})` : ""}`,
  );
  requireConfirm("add it");
  d1(
    `INSERT INTO wishlist_items (account_key, product_id, concept_id, name, source, active, added_at, checked_at)
     VALUES (${q(a.key)}, ${q(price.productId)}, ${q(conceptId)}, ${q(clean(name ?? conceptId, 200))}, 'manual', 1, ${String(Date.now())}, 0)
     ON CONFLICT (account_key, product_id) DO UPDATE SET active = 1, concept_id = excluded.concept_id, name = excluded.name, checked_at = 0`,
  );
  ok(
    "Added. It is checked within 6 hours, then every 6 hours; a price drop is posted to this account's channel.",
  );
}

function removeGame() {
  const a = account();
  const conceptId = /(\d{1,12})/.exec(arg ?? "")?.[1];
  if (!conceptId) fail("Give the concept id (see `pnpm watch list`).");
  requireConfirm(`stop watching concept ${conceptId}`);
  d1(
    `UPDATE wishlist_items SET active = 0 WHERE account_key = ${q(a.key)} AND concept_id = ${q(conceptId)}`,
  );
  ok("Removed.");
}

async function addFeed() {
  const a = account();
  const label = clean(argValue("label") ?? "", 80);
  if (!label) fail('Give --label "Game name".');
  if (!arg || !/^https:\/\/[^\s'"<>|]+$/.test(arg)) fail("Give an https RSS feed URL.");
  const items = await fetchRssFeed(arg);
  if (items.length === 0) fail("That URL returned no RSS items.");
  heading(`${a.key.toUpperCase()} game-update feed: ${label}`);
  for (const i of items.slice(0, 3)) info(`${i.publishedAt ?? "?"}  ${i.title}`);
  const sourceId = createHash("sha256").update(arg).digest("hex").slice(0, 16);
  requireConfirm("add it");
  d1(
    `INSERT INTO game_update_sources (account_key, source_id, label, feed_url, enabled, added_at)
     VALUES (${q(a.key)}, ${q(sourceId)}, ${q(label)}, ${q(arg)}, 1, ${String(Date.now())})
     ON CONFLICT (account_key, source_id) DO UPDATE SET enabled = 1, label = excluded.label`,
  );
  ok(`Added (source ${sourceId}). Only posts published from now on are announced.`);
}

function removeFeed() {
  const a = account();
  if (!arg || !/^[a-f0-9]{16}$/.test(arg)) fail("Give the source id (see `pnpm watch list`).");
  requireConfirm(`disable feed ${arg}`);
  d1(
    `UPDATE game_update_sources SET enabled = 0 WHERE account_key = ${q(a.key)} AND source_id = ${q(arg)}`,
  );
  ok("Disabled.");
}

function list() {
  heading("Watched games");
  for (const r of d1(
    "SELECT account_key, concept_id, name, checked_at FROM wishlist_items WHERE active = 1 ORDER BY account_key, name",
  ) as { account_key: string; concept_id: string; name: string; checked_at: number }[]) {
    info(
      `${r.account_key.toUpperCase()}  ${r.concept_id}  ${r.name}${r.checked_at ? "" : "  (not checked yet)"}`,
    );
  }
  heading("Game-update feeds");
  for (const r of d1(
    "SELECT account_key, source_id, label, feed_url FROM game_update_sources WHERE enabled = 1 ORDER BY account_key, label",
  ) as { account_key: string; source_id: string; label: string; feed_url: string }[]) {
    info(`${r.account_key.toUpperCase()}  ${r.source_id}  ${r.label}  ${r.feed_url}`);
  }
}

switch (command) {
  case "list":
    list();
    break;
  case "add-game":
    await addGame();
    break;
  case "remove-game":
    removeGame();
    break;
  case "add-feed":
    await addFeed();
    break;
  case "remove-feed":
    removeFeed();
    break;
  default:
    fail("Commands: list | add-game | remove-game | add-feed | remove-feed (see scripts/watch.ts)");
}
