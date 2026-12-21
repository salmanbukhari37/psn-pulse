/**
 * Minimal D1Database stand-in over node:sqlite (same SQLite engine family as
 * D1) with the real migrations applied. Implements only what src/db uses:
 * prepare().bind().first/all/run and batch (atomic).
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

const MIGRATIONS = resolve(import.meta.dirname, "../../migrations");

interface Counter {
  queries: number;
  statements: number;
}

class Stmt {
  constructor(
    private readonly db: DatabaseSync,
    private readonly counter: Counter,
    readonly sql: string,
    readonly params: SQLInputValue[] = [],
  ) {}
  bind(...values: unknown[]): Stmt {
    return new Stmt(
      this.db,
      this.counter,
      this.sql,
      values.map((v) => (v === undefined ? null : (v as SQLInputValue))),
    );
  }
  private tick() {
    this.counter.queries++;
    this.counter.statements++;
  }
  first<T>(): Promise<T | null> {
    this.tick();
    return Promise.resolve(
      (this.db.prepare(this.sql).get(...this.params) as T | undefined) ?? null,
    );
  }
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- mirrors D1PreparedStatement.all<T>()
  all<T>(): Promise<{ results: T[]; success: true; meta: { changes: number } }> {
    this.tick();
    return Promise.resolve(this.allSync<T>());
  }
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- mirrors D1Result<T>
  allSync<T>(): { results: T[]; success: true; meta: { changes: number } } {
    const results = this.db.prepare(this.sql).all(...this.params) as T[];
    return { results, success: true, meta: { changes: results.length } };
  }
  /** Inside a batch: SELECT / RETURNING statements return rows, like D1. */
  batchSync(): { results: unknown[]; success: true; meta: { changes: number } } {
    this.counter.statements++;
    if (/^\s*SELECT\b/i.test(this.sql) || /\bRETURNING\b/i.test(this.sql)) {
      return this.allSync();
    }
    const r = this.runSync();
    return { results: [], ...r };
  }
  runSync(): { success: true; meta: { changes: number } } {
    const r = this.db.prepare(this.sql).run(...this.params);
    return { success: true, meta: { changes: Number(r.changes) } };
  }
  run() {
    this.tick();
    return Promise.resolve(this.runSync());
  }
}

export interface TestD1 {
  d1: D1Database;
  sqlite: DatabaseSync;
  /** D1 round trips (each first/all/run call, and each batch() call). */
  queries: number;
  /** Individual SQL statements executed (a batch counts each of its statements). */
  statements: number;
}

export function createTestD1(migrationsDir: string = MIGRATIONS): TestD1 {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  for (const f of readdirSync(migrationsDir)
    .filter((n) => n.endsWith(".sql"))
    .sort()) {
    sqlite.exec(readFileSync(resolve(migrationsDir, f), "utf8"));
  }
  const state: TestD1 = {
    d1: undefined as unknown as D1Database,
    sqlite,
    queries: 0,
    statements: 0,
  };
  const d1 = {
    prepare(sql: string) {
      return new Stmt(sqlite, state, sql);
    },
    batch(stmts: Stmt[]) {
      state.queries++;
      sqlite.exec("BEGIN");
      try {
        const out = stmts.map((s) => s.batchSync());
        sqlite.exec("COMMIT");
        return Promise.resolve(out);
      } catch (err) {
        sqlite.exec("ROLLBACK");
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
    },
  };
  state.d1 = d1 as unknown as D1Database;
  return state;
}
