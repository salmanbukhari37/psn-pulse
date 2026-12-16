/**
 * Read-only PSN endpoint probe, per account. GET requests only, spaced out to
 * stay far below community-observed rate limits (~300 requests / 15 min).
 *
 *   pnpm test:probe                            all enabled accounts
 *   pnpm test:probe --account in               one account
 *   pnpm test:probe --account us presence      only probes whose name contains "presence"
 *
 * Output shows HTTP status, latency and response STRUCTURE only (no names,
 * IDs, or message text). Structures are saved to .local/probe/<account>/.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { TokenManager } from "../../src/auth/token-manager";
import type { AccountConfig } from "../../src/config/env";
import { importKey } from "../../src/security/crypto";
import { redact } from "../../src/security/redact";
import { PsnClient, type RawResult } from "../../src/integrations/psn/client";
import { psnEndpoints } from "../../src/integrations/psn/endpoints";
import { FileTokenStore } from "../lib/file-token-store";
import {
  LOCAL_DIR,
  bad,
  heading,
  info,
  loadLocalConfig,
  ok,
  positionals,
  selectAccounts,
  warn,
} from "../lib/local-env";
import { shapeOf } from "../lib/shape";

const cfg = loadLocalConfig();
const filter = positionals()[0];
const SPACING_MS = 1_500;
const encKey = await importKey(cfg.TOKEN_ENCRYPTION_KEY);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const get = (o: unknown, path: (string | number)[]): unknown =>
  path.reduce<unknown>(
    (acc, k) => (acc && typeof acc === "object" ? (acc as Record<string, unknown>)[k] : undefined),
    o,
  );
/** Own PSN accountId per configured account — compared, never printed. */
const ownAccountIds = new Map<string, string>();
const num = (v: unknown) => (typeof v === "number" ? v : 0);

interface Row {
  name: string;
  status: number | string;
  ms?: number;
  note?: string;
}

async function probeAccount(account: AccountConfig): Promise<Row[]> {
  heading(`Account ${account.key.toUpperCase()} (${account.region}, ${account.locale})`);
  const outDir = resolve(LOCAL_DIR, "probe", account.key);
  mkdirSync(outDir, { recursive: true });
  const tokens = new TokenManager({
    accountKey: account.key,
    store: new FileTokenStore(encKey, account.key),
    npsso: account.npsso,
  });
  const client = new PsnClient({ tokens, region: account.region });
  const rows: Row[] = [];
  const ctx: {
    friendIds: string[];
    groupIds: string[];
    trophyTitle?: { id: string; service: "trophy" | "trophy2" };
  } = {
    friendIds: [],
    groupIds: [],
  };

  async function probe(
    name: string,
    url: () => string | null,
    after?: (r: RawResult) => string | undefined,
  ) {
    if (filter && !name.includes(filter)) return;
    const target = url();
    if (!target) {
      rows.push({ name, status: "skipped", note: "prerequisite data unavailable" });
      warn(`${name}: skipped (prerequisite data unavailable)`);
      return;
    }
    try {
      const r = await client.getRaw(target);
      writeFileSync(
        resolve(outDir, `${name}.json`),
        JSON.stringify({ status: r.status, shape: shapeOf(r.body) }, null, 2),
      );
      const note = r.ok
        ? after?.(r)
        : JSON.stringify(shapeOf(get(r.body, ["error"]) ?? r.body)).slice(0, 160);
      (r.ok ? ok : bad)(
        `${name}: HTTP ${r.status} in ${r.durationMs} ms${note ? ` — ${note}` : ""}`,
      );
      rows.push({ name, status: r.status, ms: r.durationMs, ...(note ? { note } : {}) });
    } catch (err) {
      const msg = redact(err instanceof Error ? err.message : String(err));
      bad(`${name}: ${msg}`);
      rows.push({ name, status: "error", note: msg });
    }
    await sleep(SPACING_MS);
  }

  await probe("account_me", psnEndpoints.myAccount, (r) => {
    const region = get(r.body, ["region"]);
    const id = get(r.body, ["accountId"]);
    if (typeof id === "string") ownAccountIds.set(account.key, id);
    return `accountId ${typeof get(r.body, ["accountId"]) === "string" ? "present" : "absent"}${typeof region === "string" ? `; account region=${region}` : ""}`;
  });

  await probe(
    "friends_list",
    () => psnEndpoints.friends(1000),
    (r) => {
      const f = get(r.body, ["friends"]);
      if (Array.isArray(f)) ctx.friendIds = f.filter((x): x is string => typeof x === "string");
      return `${ctx.friendIds.length} friend id(s)`;
    },
  );

  await probe(
    "presence_batch_v2",
    () =>
      ctx.friendIds.length ? psnEndpoints.basicPresencesBatch(ctx.friendIds.slice(0, 100)) : null,
    (r) => {
      const list = get(r.body, ["basicPresences"]);
      if (!Array.isArray(list)) return "no basicPresences array";
      const online = list.filter(
        (p) => get(p, ["primaryPlatformInfo", "onlineStatus"]) === "online",
      ).length;
      const playing = list.filter((p) => Array.isArray(get(p, ["gameTitleInfoList"]))).length;
      const gameShape = list
        .map((p) => get(p, ["gameTitleInfoList", 0]))
        .find((g) => g !== undefined);
      return `${list.length}/${Math.min(ctx.friendIds.length, 100)} presences, ${online} online, ${playing} with gameTitleInfoList${gameShape ? `; game fields=${Object.keys(gameShape).join(",")}` : ""}`;
    },
  );

  await probe(
    "profile_single",
    () => (ctx.friendIds[0] ? psnEndpoints.profile(ctx.friendIds[0]) : null),
    (r) => (typeof get(r.body, ["onlineId"]) === "string" ? "onlineId present" : "onlineId absent"),
  );

  await probe("friend_requests_received", psnEndpoints.receivedFriendRequests, (r) => {
    const list = get(r.body, ["receivedRequests"]);
    return Array.isArray(list) ? `${list.length} pending request(s)` : undefined;
  });

  await probe(
    "groups_messages",
    () => psnEndpoints.groups(20),
    (r) => {
      const groups = get(r.body, ["groups"]);
      if (!Array.isArray(groups)) return "no groups array";
      ctx.groupIds = groups
        .map((g) => get(g, ["groupId"]))
        .filter((x): x is string => typeof x === "string");
      const types = [
        ...new Set(
          groups.map((g) => String(get(g, ["mainThread", "latestMessage", "messageType"]))),
        ),
      ];
      return `${groups.length} group(s); latestMessage types=[${types.join(",")}]`;
    },
  );

  // Inspect non-text message types (e.g. 2006): field names only, never values.
  await probe(
    "group_conversation",
    () => (ctx.groupIds[0] ? psnEndpoints.groupMessages(ctx.groupIds[0], 20) : null),
    (r) => {
      const msgs = get(r.body, ["messages"]);
      if (!Array.isArray(msgs)) return undefined;
      const byType = new Map<string, unknown>();
      for (const m of msgs) {
        const t = String(get(m, ["messageType"]));
        if (t !== "1" && !byType.has(t)) byType.set(t, shapeOf(m));
      }
      if (byType.size > 0) {
        writeFileSync(
          resolve(outDir, "message_types_non_text.json"),
          JSON.stringify(Object.fromEntries(byType), null, 2),
        );
      }
      const types = [...new Set(msgs.map((m) => String(get(m, ["messageType"]))))].join(",");
      return `${msgs.length} message(s); messageTypes=[${types}]${byType.size ? "; non-text shapes saved" : ""}`;
    },
  );

  await probe("trophy_summary_me", () => psnEndpoints.trophySummary("me"));

  await probe(
    "trophy_titles_me",
    () => psnEndpoints.trophyTitles("me", 20),
    (r) => {
      const titles = get(r.body, ["trophyTitles"]);
      if (!Array.isArray(titles)) return undefined;
      const withEarned: unknown = titles.find((t) => {
        const e = get(t, ["earnedTrophies"]);
        return (
          num(get(e, ["bronze"])) +
            num(get(e, ["silver"])) +
            num(get(e, ["gold"])) +
            num(get(e, ["platinum"])) >
          0
        );
      });
      const id = get(withEarned, ["npCommunicationId"]);
      const svc = get(withEarned, ["npServiceName"]);
      if (typeof id === "string" && (svc === "trophy" || svc === "trophy2"))
        ctx.trophyTitle = { id, service: svc };
      return `${titles.length} title(s); totalItemCount=${String(get(r.body, ["totalItemCount"]))}; title with earned trophies ${ctx.trophyTitle ? "found" : "not found"}`;
    },
  );

  await probe(
    "trophies_earned_title",
    () =>
      ctx.trophyTitle
        ? psnEndpoints.trophiesEarnedForTitle(ctx.trophyTitle.id, ctx.trophyTitle.service)
        : null,
    (r) => {
      const list = get(r.body, ["trophies"]);
      if (!Array.isArray(list)) return undefined;
      const earned = list.filter((x) => get(x, ["earned"]) === true);
      const withDate = earned.filter((x) => typeof get(x, ["earnedDateTime"]) === "string").length;
      return `${list.length} trophies, ${earned.length} earned, ${withDate} with earnedDateTime`;
    },
  );

  await probe(
    "title_trophies_definitions",
    () =>
      ctx.trophyTitle
        ? psnEndpoints.titleTrophies(ctx.trophyTitle.id, ctx.trophyTitle.service)
        : null,
    (r) => {
      const t: unknown = get(r.body, ["trophies", 0]);
      return t ? `fields=${Object.keys(t).join(",")}` : undefined;
    },
  );

  await probe("played_games_me", () => psnEndpoints.playedGames("me", 5));

  writeFileSync(
    resolve(outDir, "_summary.json"),
    JSON.stringify({ at: new Date().toISOString(), rows }, null, 2),
  );
  return rows;
}

console.log("\nPSN read-only endpoint probe");
// Sequential on purpose: one account's failure is reported and the next still runs.
for (const account of selectAccounts(cfg)) {
  try {
    await probeAccount(account);
  } catch (err) {
    bad(
      `${account.key.toUpperCase()}: probe aborted — ${redact(err instanceof Error ? err.message : String(err))}`,
    );
  }
}
const distinct = new Set(ownAccountIds.values());
if (ownAccountIds.size > 1) {
  if (distinct.size === ownAccountIds.size) {
    ok(
      `Account separation: ${[...ownAccountIds.keys()].map((k) => k.toUpperCase()).join(" and ")} resolve to different PSN accounts`,
    );
  } else {
    bad(
      "Account separation: two configured accounts resolve to the SAME PSN account — check the NPSSO values",
    );
  }
}
info("Structures saved to .local/probe/<account>/ (no personal values)");
console.log("");
