/** The Steam Worker must be fully independent of the PSN Worker. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** Minimal JSONC reader: strips // comments and trailing commas. */
function jsonc(file: string): Record<string, unknown> {
  const text = readFileSync(resolve(import.meta.dirname, "../..", file), "utf8")
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*\/\/.*$/, ""))
    .join("\n")
    .replace(/,(\s*[}\]])/g, "$1");
  return JSON.parse(text) as Record<string, unknown>;
}

interface WranglerShape {
  name: string;
  main: string;
  triggers: { crons: string[] };
  vars: Record<string, string>;
  d1_databases: {
    binding: string;
    database_name: string;
    database_id: string;
    migrations_dir: string;
  }[];
}
const psn = jsonc("wrangler.jsonc") as unknown as WranglerShape;
const steam = jsonc("wrangler.steam.jsonc") as unknown as WranglerShape;

describe("PSN Worker is unchanged", () => {
  it("keeps its name, entry point, 3-minute cron and D1 database", () => {
    expect(psn.name).toBe("psn-pulse");
    expect(psn.main).toBe("src/index.ts");
    expect(psn.triggers.crons).toEqual(["*/3 * * * *"]);
    expect(psn.d1_databases[0]).toMatchObject({
      database_name: "psn-pulse",
      database_id: "fde1759a-ad56-4883-b49b-b491ea09bd73",
      migrations_dir: "migrations",
    });
  });
  it("has no Steam variables", () => {
    expect(Object.keys(psn.vars).filter((k) => k.startsWith("STEAM_"))).toEqual([]);
  });
});

describe("Pakistan Steam Worker is separate from India and PSN", () => {
  const pk = jsonc("wrangler.steam-pk.jsonc") as unknown as WranglerShape;
  it("has its own name, database, region and an offset cron", () => {
    expect(pk.name).toBe("steam-pulse-pk");
    expect(pk.vars).toMatchObject({ STEAM_REGION: "PK", STEAM_CURRENCY: "USD" });
    expect(pk.d1_databases[0]?.database_name).toBe("steam-pulse-pk");
    expect(pk.d1_databases[0]?.database_id).not.toBe(steam.d1_databases[0]?.database_id);
    expect(pk.d1_databases[0]?.database_id).not.toBe(psn.d1_databases[0]?.database_id);
    expect(pk.triggers.crons).not.toEqual(steam.triggers.crons);
  });
  it("keeps the three Workers within the five free-plan cron triggers", () => {
    expect(
      psn.triggers.crons.length + steam.triggers.crons.length + pk.triggers.crons.length,
    ).toBeLessThanOrEqual(5);
  });
});

describe("Steam Worker is separate", () => {
  it("has its own name, entry point, cron, database and migrations", () => {
    expect(steam.name).toBe("steam-pulse");
    expect(steam.main).toBe("src/steam/index.ts");
    expect(steam.triggers.crons).toEqual(["*/15 * * * *"]);
    const db = steam.d1_databases[0];
    expect(db?.database_name).toBe("steam-pulse");
    expect(db?.migrations_dir).toBe("migrations-steam");
    expect(db?.database_id).not.toBe(psn.d1_databases[0]?.database_id);
  });
  it("is switched on only deliberately and uses at most one of the five free-plan cron triggers", () => {
    expect(["true", "false"]).toContain(steam.vars.STEAM_ENABLED);
    expect(psn.triggers.crons.length + steam.triggers.crons.length).toBeLessThanOrEqual(5);
  });
  it("does not import PSN-only modules from the Steam entry point", () => {
    const src = ["index", "scheduler", "jobs", "pipeline", "api"]
      .map((f) => readFileSync(resolve(import.meta.dirname, `../../src/steam/${f}.ts`), "utf8"))
      .join("\n");
    expect(src).not.toMatch(/from "\.\.\/(auth|detectors|integrations\/psn|services)\//);
    expect(src).not.toMatch(/token-store|TokenManager|npsso/i);
  });
});
