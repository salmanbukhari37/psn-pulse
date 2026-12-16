/**
 * Trophies (read-only). All three endpoints VERIFIED live on 2026-12-16:
 * trophyTitles (most recently updated first), earned trophies per title
 * (with earnedDateTime and trophyEarnedRate), and title definitions (names).
 */
import { z } from "zod";
import { psnEndpoints } from "./endpoints";
import type { PsnClient } from "./client";

export type NpServiceName = "trophy" | "trophy2";

const TitlesSchema = z
  .object({
    trophyTitles: z
      .array(
        z
          .object({
            npServiceName: z.enum(["trophy", "trophy2"]),
            npCommunicationId: z.string(),
            trophyTitleName: z.string().nullish(),
            trophyTitlePlatform: z.string().nullish(),
            lastUpdatedDateTime: z.string(),
            earnedTrophies: z
              .object({
                bronze: z.number(),
                silver: z.number(),
                gold: z.number(),
                platinum: z.number(),
              })
              .loose()
              .nullish(),
          })
          .loose(),
      )
      .default([]),
  })
  .loose();

const EarnedSchema = z
  .object({
    trophies: z
      .array(
        z
          .object({
            trophyId: z.number(),
            earned: z.boolean().nullish(),
            earnedDateTime: z.string().nullish(),
            trophyType: z.string().nullish(),
            trophyEarnedRate: z.string().nullish(),
          })
          .loose(),
      )
      .default([]),
  })
  .loose();

const DefinitionsSchema = z
  .object({
    trophies: z
      .array(
        z
          .object({
            trophyId: z.number(),
            trophyType: z.string().nullish(),
            trophyName: z.string().nullish(),
            trophyDetail: z.string().nullish(),
            trophyGroupId: z.string().nullish(),
          })
          .loose(),
      )
      .default([]),
  })
  .loose();

export interface TrophyTitle {
  npCommunicationId: string;
  npServiceName: NpServiceName;
  name: string | null;
  platform: string | null;
  lastUpdatedAt: string;
  earnedTotal: number;
}

export interface EarnedTrophy {
  trophyId: number;
  earnedAt: string;
  type: string | null;
  earnedRate: string | null;
}

export interface TrophyDefinition {
  trophyId: number;
  groupId: string;
  name: string | null;
  detail: string | null;
  type: string | null;
}

export async function fetchTrophyTitles(client: PsnClient, limit = 20): Promise<TrophyTitle[]> {
  const r = await client.get(psnEndpoints.trophyTitles("me", limit, 0), TitlesSchema);
  return r.trophyTitles.map((t) => ({
    npCommunicationId: t.npCommunicationId,
    npServiceName: t.npServiceName,
    name: t.trophyTitleName ?? null,
    platform: t.trophyTitlePlatform ?? null,
    lastUpdatedAt: t.lastUpdatedDateTime,
    earnedTotal: t.earnedTrophies
      ? t.earnedTrophies.bronze +
        t.earnedTrophies.silver +
        t.earnedTrophies.gold +
        t.earnedTrophies.platinum
      : 0,
  }));
}

export async function fetchEarnedTrophies(
  client: PsnClient,
  npCommunicationId: string,
  npServiceName: NpServiceName,
): Promise<EarnedTrophy[]> {
  const r = await client.get(
    psnEndpoints.trophiesEarnedForTitle(npCommunicationId, npServiceName),
    EarnedSchema,
  );
  return r.trophies
    .filter((t) => t.earned && t.earnedDateTime)
    .map((t) => ({
      trophyId: t.trophyId,
      earnedAt: t.earnedDateTime ?? "",
      type: t.trophyType ?? null,
      earnedRate: t.trophyEarnedRate ?? null,
    }));
}

export async function fetchTrophyDefinitions(
  client: PsnClient,
  npCommunicationId: string,
  npServiceName: NpServiceName,
): Promise<Map<number, TrophyDefinition>> {
  const r = await client.get(
    psnEndpoints.titleTrophies(npCommunicationId, npServiceName),
    DefinitionsSchema,
  );
  return new Map(
    r.trophies.map((t) => [
      t.trophyId,
      {
        trophyId: t.trophyId,
        groupId: t.trophyGroupId ?? "default",
        name: t.trophyName ?? null,
        detail: t.trophyDetail ?? null,
        type: t.trophyType ?? null,
      },
    ]),
  );
}
