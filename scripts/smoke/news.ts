/**
 * Live check of the public PS Plus monthly-games source (no credentials needed).
 *   pnpm test:news
 */
import { fetchPsPlusMonthly, PS_PLUS_FEED_URL } from "../../src/integrations/news/psplus";
import { bad, info, ok } from "../lib/local-env";

console.log(`\nPS Plus monthly games — ${PS_PLUS_FEED_URL}\n`);
try {
  const list = await fetchPsPlusMonthly();
  ok(
    `Feed fetched and parsed: ${list.length} monthly-games announcement(s) in the current feed window`,
  );
  for (const a of list) {
    info(`${a.month} (${a.publishedAt?.slice(0, 10) ?? "no date"}): ${a.games.join(" | ")}`);
    info(`  ${a.url}`);
  }
  if (list.length === 0)
    info("No monthly-games post in the feed window right now (feed shows ~10 latest posts).");
} catch (err) {
  bad(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
console.log("");
