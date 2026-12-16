/**
 * Applies migrations/*.sql to an in-memory SQLite (node:sqlite — the same
 * engine family as D1) and checks the constraints that enforce per-account
 * isolation and idempotent notification delivery.
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";

const MIGRATIONS = resolve(import.meta.dirname, "../../migrations");
let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;"); // D1 enforces foreign keys by default
  for (const f of readdirSync(MIGRATIONS)
    .filter((n) => n.endsWith(".sql"))
    .sort()) {
    db.exec(readFileSync(resolve(MIGRATIONS, f), "utf8"));
  }
  const insert = db.prepare(
    "INSERT INTO accounts (account_key, region, locale, currency, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)",
  );
  insert.run("us", "US", "en-US", "USD");
  insert.run("in", "IN", "en-IN", "INR");
});

const enqueue = (account: string, eventKey: string) =>
  db
    .prepare(
      `INSERT INTO notification_outbox (account_key, event_key, feature, payload_json, next_attempt_at, created_at)
       VALUES (?, ?, 'message', '{}', 0, 0) ON CONFLICT (account_key, event_key) DO NOTHING`,
    )
    .run(account, eventKey).changes;

describe("schema", () => {
  it("deduplicates notifications per account", () => {
    expect(enqueue("us", "message|g1|1#1")).toBe(1);
    expect(enqueue("us", "message|g1|1#1")).toBe(0);
  });

  it("dedupes independently: the same event key is allowed once per account", () => {
    expect(enqueue("us", "psplus_monthly|post-1")).toBe(1);
    expect(enqueue("in", "psplus_monthly|post-1")).toBe(1);
    expect(enqueue("in", "psplus_monthly|post-1")).toBe(0);
  });

  it("rejects rows for unknown accounts", () => {
    expect(() => enqueue("jp", "x")).toThrow(/FOREIGN KEY/);
  });

  it("keeps friend data separate per account even for a shared friend", () => {
    const add = db.prepare(
      "INSERT INTO friends (account_key, friend_account_id, online_id, first_seen_at, updated_at) VALUES (?, ?, ?, 0, 0)",
    );
    add.run("us", "123", "Ketly");
    add.run("in", "123", "Ketly");
    const rows = db
      .prepare(
        "SELECT account_key FROM friends WHERE friend_account_id = '123' ORDER BY account_key",
      )
      .all();
    expect(rows.map((r) => r.account_key)).toEqual(["in", "us"]);
  });

  it("cascades account deletion to all account data", () => {
    db.prepare(
      "INSERT INTO friends (account_key, friend_account_id, first_seen_at, updated_at) VALUES ('in', '9', 0, 0)",
    ).run();
    enqueue("in", "e1");
    db.prepare("DELETE FROM accounts WHERE account_key = 'in'").run();
    expect(db.prepare("SELECT count(*) AS n FROM friends WHERE account_key = 'in'").get()?.n).toBe(
      0,
    );
    expect(
      db.prepare("SELECT count(*) AS n FROM notification_outbox WHERE account_key = 'in'").get()?.n,
    ).toBe(0);
  });

  it("validates account keys and currencies", () => {
    expect(() =>
      db
        .prepare(
          "INSERT INTO accounts (account_key, region, locale, currency, created_at, updated_at) VALUES ('US', 'US', 'en-US', 'USD', 0, 0)",
        )
        .run(),
    ).toThrow(/CHECK/);
    db.prepare(
      "INSERT INTO wishlist_items (account_key, product_id, source, added_at) VALUES ('us', 'p', 'manual', 0)",
    ).run();
    expect(() =>
      db
        .prepare(
          "INSERT INTO price_history (account_key, product_id, observed_at, currency, base_price_minor, discounted_price_minor) VALUES ('us','p',0,'DOLLARS',1,1)",
        )
        .run(),
    ).toThrow(/CHECK/);
  });
});
