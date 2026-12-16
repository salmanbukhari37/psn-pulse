/**
 * Per-invocation usage counters for the Workers Free limits (50 external
 * subrequests and 50 D1 queries per invocation). The scheduler wraps its D1
 * binding and HTTP deps with these, and defers low-priority jobs to the next
 * tick instead of letting an invocation hit a hard limit.
 */
import type { HttpDeps } from "./http";

export interface Usage {
  d1: number;
  fetch: number;
}

const COUNTED = new Set(["first", "all", "run", "raw"]);

function bindIfFunction(value: unknown, target: object): unknown {
  return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
}

/** D1 wrapper that counts round trips (each first/all/run/raw, and each batch). */
export function countD1(db: D1Database, usage: Usage): D1Database {
  const inner = new WeakMap<object, D1PreparedStatement>();
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, prop, receiver) {
        if (prop === "bind") {
          return (...values: unknown[]) => wrap(target.bind(...values));
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        if (typeof prop === "string" && COUNTED.has(prop) && typeof value === "function") {
          return (...args: unknown[]) => {
            usage.d1++;
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return bindIfFunction(value, target);
      },
    });
    inner.set(proxy, stmt);
    return proxy;
  };
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "prepare") return (sql: string) => wrap(target.prepare(sql));
      if (prop === "batch") {
        return (stmts: D1PreparedStatement[]) => {
          usage.d1++;
          return target.batch(stmts.map((s) => inner.get(s) ?? s));
        };
      }
      return bindIfFunction(Reflect.get(target, prop, receiver), target);
    },
  });
}

/** HTTP deps wrapper that counts every outbound request (retries included). */
export function countFetch(deps: HttpDeps, usage: Usage): HttpDeps {
  return {
    ...deps,
    fetch: (input, init) => {
      usage.fetch++;
      return deps.fetch(input, init);
    },
  };
}
