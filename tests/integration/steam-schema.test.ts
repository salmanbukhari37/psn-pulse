import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestD1 } from "../helpers/d1-shim";
import { purgeSteam, STEAM_RETENTION } from "../../src/steam/store";

const t = () => createTestD1(resolve(import.meta.dirname, "../../migrations-steam"));
const names = (db: ReturnType<typeof t>, type: "table" | "index") =>
  (
    db.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = ?").all(type) as {
      name: string;
    }[]
  ).map((r) => r.name);

describe("Steam schema", () => {
  it("creates every persistent store the feature set needs", () => {
    const tables = names(t(), "table");
    for (const n of [
      "wishlist_items",
      "watched_games",
      "prices",
      "price_history",
      "active_discounts",
      "notification_history",
      "notification_outbox",
      "job_state",
      "poll_runs",
      "locks",
      "top_sellers",
      "apps",
      "historical_lows",
    ]) {
      expect(tables).toContain(n);
    }
  });

  it("has indexes for the hot queries", () => {
    const idx = names(t(), "index");
    for (const n of [
      "idx_outbox_due",
      "idx_history_sent",
      "idx_price_history_observed",
      "idx_active_discounts_open",
      "idx_wishlist_active",
      "idx_poll_runs_started",
      "idx_top_sellers_appid",
    ]) {
      expect(idx).toContain(n);
    }
  });

  it("only allows the three Steam channels in the outbox", () => {
    const db = t();
    const ins = (ch: string) =>
      db.sqlite
        .prepare(
          "INSERT INTO notification_outbox (account_key, event_key, feature, payload_json, next_attempt_at, created_at) VALUES (?, 'k', 'f', '{}', 0, 0)",
        )
        .run(ch);
    expect(() => ins("deals")).not.toThrow();
    expect(() => ins("us")).toThrow();
  });

  it("rejects prices without a 3-letter currency or with an impossible discount", () => {
    const db = t();
    const ins = (cur: string, pct: number) =>
      db.sqlite
        .prepare("INSERT INTO prices VALUES (1, 'IN', ?, 100, 50, ?, NULL, 0, 0)")
        .run(cur, pct);
    expect(() => ins("INR", 50)).not.toThrow();
    expect(() => ins("RUPEES", 50)).toThrow();
    expect(() => ins("INR", 101)).toThrow();
  });
});

describe("retention", () => {
  const DAY = 86_400_000;
  it("purges expired rows and keeps the sequence anchor and latest price", async () => {
    const db = t();
    const now = 1_800_000_000_000;
    const s = db.sqlite;
    s.prepare("INSERT INTO price_history VALUES (1,'IN',?,'INR',100,50,50,NULL)").run(
      now - 400 * DAY,
    );
    s.prepare("INSERT INTO price_history VALUES (1,'IN',?,'INR',100,60,40,NULL)").run(
      now - 300 * DAY,
    );
    s.prepare("INSERT INTO price_history VALUES (2,'IN',?,'INR',100,60,40,NULL)").run(
      now - 300 * DAY,
    );
    s.prepare("INSERT INTO active_discounts VALUES (1,'IN',1,?,NULL,?,50,50,50,50,?)").run(
      now - 400 * DAY,
      now - 390 * DAY,
      now - 400 * DAY,
    );
    s.prepare("INSERT INTO active_discounts VALUES (1,'IN',2,?,NULL,?,50,50,50,50,?)").run(
      now - 380 * DAY,
      now - 370 * DAY,
      now - 380 * DAY,
    );
    s.prepare("INSERT INTO notification_history VALUES ('deals','old','f',?)").run(
      now - (STEAM_RETENTION.historyDays + 1) * DAY,
    );
    s.prepare("INSERT INTO notification_history VALUES ('deals','new','f',?)").run(now - DAY);
    s.prepare(
      "INSERT INTO notification_outbox (account_key,event_key,feature,payload_json,status,next_attempt_at,created_at) VALUES ('deals','x','f','{}','sent',0,?)",
    ).run(now - 8 * DAY);
    s.prepare(
      "INSERT INTO poll_runs (account_key,job,started_at,status) VALUES ('steam','w',?,'ok')",
    ).run(now - 15 * DAY);
    s.prepare("INSERT INTO wishlist_items VALUES ('7',1,0,0,0,0,?)").run(now - 31 * DAY);
    await purgeSteam(db.d1, now);
    const count = (sql: string) => (s.prepare(sql).get() as { n: number }).n;
    expect(count("SELECT COUNT(*) n FROM price_history WHERE appid = 1")).toBe(1);
    expect(count("SELECT COUNT(*) n FROM price_history WHERE appid = 2")).toBe(1);
    expect(count("SELECT COUNT(*) n FROM active_discounts")).toBe(1); // the newest episode survives
    expect(count("SELECT COUNT(*) n FROM notification_history")).toBe(1);
    expect(count("SELECT COUNT(*) n FROM notification_outbox")).toBe(0);
    expect(count("SELECT COUNT(*) n FROM poll_runs")).toBe(0);
    expect(count("SELECT COUNT(*) n FROM wishlist_items")).toBe(0);
  });
});
