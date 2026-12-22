/**
 * Epic Games Store free-games feed: the public JSON behind the store's own
 * "Free Games" section. No login or key. It is undocumented, so every element is
 * validated and a feed we can no longer read fails loudly instead of looking empty.
 */
import { z } from "zod";
import { SafeError } from "../security/redact";
import { fetchWithRetry, HttpError, type HttpDeps } from "../utils/http";

const FEED = "https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions";
const STORE = "https://store.epicgames.com/en-US";
export const FREE_GAMES_URL = `${STORE}/free-games`;

const Window = z.object({
  startDate: z.string().nullable(),
  endDate: z.string().nullable(),
  // Percentage of the price still to PAY: 0 = free, 50 = an ordinary half-price sale.
  discountSetting: z.object({ discountPercentage: z.number() }),
});
const Groups = z.array(z.object({ promotionalOffers: z.array(Window) })).nullish();
const Mappings = z.array(z.object({ pageSlug: z.string().nullish() })).nullish();

const Element = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string().nullish(),
  offerType: z.string().nullish(),
  productSlug: z.string().nullish(),
  keyImages: z.array(z.object({ type: z.string(), url: z.string() })).nullish(),
  offerMappings: Mappings,
  catalogNs: z.object({ mappings: Mappings }).nullish(),
  price: z
    .object({
      totalPrice: z.object({
        discountPrice: z.number(),
        originalPrice: z.number(),
        currencyCode: z.string().nullish(),
        fmtPrice: z.object({ originalPrice: z.string() }).nullish(),
      }),
    })
    .nullish(),
  promotions: z.object({ promotionalOffers: Groups, upcomingPromotionalOffers: Groups }).nullish(),
});
type Element = z.infer<typeof Element>;

const Feed = z.object({
  data: z.object({
    Catalog: z.object({ searchStore: z.object({ elements: z.array(z.unknown()) }) }),
  }),
});

export interface FreeGame {
  id: string;
  title: string;
  description: string | null;
  url: string;
  imageUrl: string | null;
  /** Formatted normal price, or null when Epic does not state one. */
  originalPrice: string | null;
  /** Currency of originalPrice, e.g. "USD". */
  currency: string | null;
  startsAt: number;
  endsAt: number | null;
}

export interface FreeGames {
  current: FreeGame[];
  /** Soonest first. */
  upcoming: FreeGame[];
  /** Elements that did not match the expected shape. */
  skipped: number;
}

/** Holiday placeholders ("Mystery Game 8 - Holiday Sale 2026") until Epic reveals the game. */
export const isMystery = (g: FreeGame) => /^mystery game\b/i.test(g.title);

function storeUrl(e: Element): string {
  const slug = [
    e.offerMappings?.[0]?.pageSlug,
    e.catalogNs?.mappings?.[0]?.pageSlug,
    e.productSlug?.replace(/\/home$/, ""),
  ].find((s) => s && /^[\w-]+(?:\/[\w-]+)*$/.test(s)); // Epic uses "[]" for "none"
  if (!slug) return FREE_GAMES_URL;
  return `${STORE}/${e.offerType === "BUNDLE" ? "bundles" : "p"}/${slug}`;
}

function imageUrl(e: Element): string | null {
  for (const type of ["OfferImageWide", "DieselStoreFrontWide", "Thumbnail", "OfferImageTall"]) {
    const url = e.keyImages?.find((i) => i.type === type)?.url;
    // .href percent-encodes the spaces some Epic image names contain.
    if (url?.startsWith("https://") && URL.canParse(url)) return new URL(url).href;
  }
  return null;
}

/** The earliest 100 %-off window accepted by `when`. */
function freeWindow(
  groups: z.infer<typeof Groups>,
  when: (start: number, end: number | null) => boolean,
): { startsAt: number; endsAt: number | null } | null {
  return (
    (groups ?? [])
      .flatMap((g) => g.promotionalOffers)
      .filter((w) => w.discountSetting.discountPercentage === 0)
      .map((w) => ({
        startsAt: Date.parse(w.startDate ?? ""),
        endsAt: w.endDate ? Date.parse(w.endDate) : null,
      }))
      .filter((w) => !Number.isNaN(w.startsAt) && !Number.isNaN(w.endsAt ?? 0))
      .filter((w) => when(w.startsAt, w.endsAt))
      .sort((a, b) => a.startsAt - b.startsAt)[0] ?? null
  );
}

export function parseFreeGames(json: unknown, now: number): FreeGames {
  const feed = Feed.safeParse(json);
  if (!feed.success) throw new SafeError("Epic free-games feed has an unexpected shape");
  const elements = feed.data.data.Catalog.searchStore.elements;
  const out: FreeGames = { current: [], upcoming: [], skipped: 0 };
  const seen = new Set<string>();

  for (const raw of elements) {
    const parsed = Element.safeParse(raw);
    if (!parsed.success) {
      out.skipped++;
      continue;
    }
    const e = parsed.data;
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    const price = e.price?.totalPrice;
    const game = (w: { startsAt: number; endsAt: number | null }): FreeGame => ({
      id: e.id,
      title: e.title.trim(),
      description: e.description?.trim() ?? null,
      url: storeUrl(e),
      imageUrl: imageUrl(e),
      originalPrice:
        price && price.originalPrice > 0 ? (price.fmtPrice?.originalPrice ?? null) : null,
      currency: price?.currencyCode ?? null,
      ...w,
    });
    const active = freeWindow(
      e.promotions?.promotionalOffers,
      (start, end) => start <= now && (end === null || end > now),
    );
    if (active && (!price || price.discountPrice === 0)) out.current.push(game(active));
    const next = freeWindow(e.promotions?.upcomingPromotionalOffers, (start) => start > now);
    if (next) out.upcoming.push(game(next));
  }
  if (elements.length > 0 && out.skipped === elements.length) {
    throw new SafeError("Epic free-games feed: no element has the expected shape");
  }
  out.upcoming.sort((a, b) => a.startsAt - b.startsAt);
  return out;
}

export async function fetchFreeGames(
  region: string,
  now: number,
  http: HttpDeps,
): Promise<FreeGames> {
  const url = `${FEED}?locale=en-US&country=${region}&allowCountries=${region}`;
  const res = await fetchWithRetry(url, { headers: { Accept: "application/json" } }, {}, http);
  if (!res.ok) throw new HttpError(res.status, "Epic free-games feed");
  return parseFreeGames(await res.json(), now);
}
