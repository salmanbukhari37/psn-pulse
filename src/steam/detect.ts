/**
 * Pure notification decision rules for one app at one poll.
 *
 * State is a "sale episode": a continuous discount. An episode ends when the
 * discount disappears (observed) or its announced end time has passed. A new
 * episode always has a new `seq`, so a later sale at the SAME price notifies
 * again, while repeated polls of the same sale never do.
 *
 *   sale_start  first time an episode reaches the audience's minimum discount
 *   price_drop  the price fell below what Slack last heard in this episode
 *               (deals audience: only when it crosses a higher 50/75/90 tier)
 *   free_to_keep a 100% discount on a paid game (own channel, own key)
 */
import { tierOf, type OfferKind, type PriceSnapshot } from "./pricing";

export type Audience = "wishlist" | "deals";

export interface EpisodeState {
  seq: number;
  startedAt: number;
  endsTs: number | null;
  lowestFinalMinor: number;
  notifiedFinalMinor: number | null;
  notifiedPct: number | null;
}

export type EventKind = "sale_start" | "price_drop" | "free_to_keep";

export interface Decision {
  /** What to do with the episode table. */
  episode: "none" | "open" | "continue" | "close" | "rollover";
  /** Sequence number the event/episode refers to. */
  seq: number;
  event: EventKind | null;
  /** Record the current price as "already told" without notifying (baseline). */
  markNotifiedSilently: boolean;
}

/** An announced end time is trusted this long past expiry before the episode is closed. */
export const EPISODE_END_GRACE_MS = 30 * 60_000;

export interface DecideInput {
  now: number;
  audience: Audience;
  price: PriceSnapshot;
  offer: OfferKind;
  /** The open (not ended) episode for this app, if any. */
  episode: EpisodeState | null;
  /** Highest seq ever used for this app/region (0 if none). */
  maxSeq: number;
  minDiscount: number;
  thresholds: readonly number[];
  /** Initial synchronisation: record state, send nothing. */
  silent: boolean;
}

export function decide(i: DecideInput): Decision {
  const none = (episode: Decision["episode"], seq: number): Decision => ({
    episode,
    seq,
    event: null,
    markNotifiedSilently: false,
  });

  if (i.price.discountPct === 0) {
    return i.episode ? none("close", i.episode.seq) : none("none", i.maxSeq);
  }

  let ep = i.episode;
  let rollover = false;
  if (ep?.endsTs && i.now > ep.endsTs * 1000 + EPISODE_END_GRACE_MS) {
    rollover = true; // the previous sale expired and a new one (maybe same price) is running
    ep = null;
  }

  const seq = ep ? ep.seq : Math.max(i.maxSeq, i.episode?.seq ?? 0) + 1;
  const episode: Decision["episode"] = ep ? "continue" : rollover ? "rollover" : "open";
  const minPct = i.minDiscount;
  const qualifies = i.price.discountPct >= minPct || i.offer === "free_to_keep";

  let event: EventKind | null = null;
  if (i.offer === "free_to_keep") {
    if (!ep || ep.notifiedPct !== 100) event = "free_to_keep";
  } else if (qualifies) {
    if (!ep || ep.notifiedFinalMinor === null) event = "sale_start";
    else if (i.price.finalMinor < ep.notifiedFinalMinor) {
      const deeper =
        i.audience === "wishlist" ||
        tierOf(i.price.discountPct, i.thresholds) > tierOf(ep.notifiedPct ?? 0, i.thresholds);
      if (deeper) event = "price_drop";
    }
  }

  if (event && i.silent) return { episode, seq, event: null, markNotifiedSilently: true };
  return { episode, seq, event, markNotifiedSilently: false };
}

export function saleEventKey(
  kind: EventKind,
  appid: number,
  region: string,
  seq: number,
  finalMinor: number,
): string {
  const base = `${String(appid)}|${region}|${String(seq)}`;
  if (kind === "sale_start") return `sale|${base}`;
  if (kind === "free_to_keep") return `free|${base}`;
  return `drop|${base}|${String(finalMinor)}`;
}
