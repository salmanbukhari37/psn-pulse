/**
 * PlayStation Store deals, read from the Store's public web GraphQL endpoint
 * (the same read-only call store.playstation.com makes for a category grid).
 *
 * - No PSN credentials are sent: the endpoint is public and region is chosen
 *   with the store-locale header, so the US store returns USD and the India
 *   store returns INR (verified live for both on 2026-12-16).
 * - The query is a *persisted* query identified by a SHA-256 hash that Sony
 *   controls. If Sony rotates it the call fails with "not whitelisted" /
 *   PersistedQueryNotFound and we raise StoreQueryRotatedError instead of
 *   guessing. Status: EXPERIMENTAL (unofficial, may break without notice).
 * - Prices arrive as display strings already localized by the store
 *   ("$49.99", "Rs 4,499"); they are shown verbatim, never converted.
 */
import { z } from "zod";
import { SafeError } from "../../security/redact";
import { defaultHttpDeps, fetchWithRetry, HttpError, type HttpDeps } from "../../utils/http";

export const STORE_GRAPHQL_URL = "https://web.np.playstation.com/api/graphql/v1/op";
/** categoryGridRetrieve persisted-query hash (community-documented; verified live 2026-12-16). */
export const CATEGORY_GRID_HASH =
  "4ce7d410a4db2c8b635a48c1dcec375906ff63b19dadd87e073f8fd0c0481d35";
/**
 * Every hash known to work, tried in order when Sony rejects one. The second
 * is an older one (mrt1m/playstation-store-api README) that still worked on
 * 2026-12-16, which suggests Sony keeps old hashes whitelisted for a long time.
 */
export const CATEGORY_GRID_HASHES: readonly string[] = [
  CATEGORY_GRID_HASH,
  "9845afc0dbaab4965f6563fffc703f588c8e76792000e8610843b8d3ee9c4c09",
];
/** Store "All Deals" dynamic category (GMA_ALL_DEALS_(DYNAMIC)); same id for en-US and en-IN. */
export const ALL_DEALS_CATEGORY_ID = "3f772501-f6f8-49b7-abac-874a88ca4897";

export type DealsSort = "sales30" | "downloads30" | "productReleaseDate";

export class StoreQueryRotatedError extends SafeError {}
export class StoreResponseError extends SafeError {}

const PriceSchema = z
  .object({
    basePrice: z.string().nullish(),
    discountedPrice: z.string().nullish(),
    discountText: z.string().nullish(),
    isFree: z.boolean().nullish(),
    isExclusive: z.boolean().nullish(),
    isTiedToSubscription: z.boolean().nullish(),
    serviceBranding: z.array(z.string()).nullish(),
  })
  .loose();

const ProductSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    platforms: z.array(z.string()).nullish(),
    price: PriceSchema.nullish(),
    localizedStoreDisplayClassification: z.string().nullish(),
    media: z
      .array(z.object({ role: z.string().nullish(), type: z.string().nullish(), url: z.string() }))
      .nullish(),
  })
  .loose();

const ResponseSchema = z
  .object({
    data: z
      .object({
        categoryGridRetrieve: z
          .object({
            pageInfo: z.object({ totalCount: z.number(), isLast: z.boolean().nullish() }).loose(),
            products: z.array(ProductSchema).nullish(),
          })
          .loose()
          .nullish(),
      })
      .loose()
      .nullish(),
    errors: z.array(z.object({ message: z.string() }).loose()).nullish(),
  })
  .loose();

export interface Deal {
  productId: string;
  name: string;
  platforms: string[];
  /** Store-formatted strings in the account's own currency. */
  originalPrice: string;
  salePrice: string;
  /** e.g. "-50%". */
  discountText: string;
  /** Integer percent off parsed from discountText, or null. */
  percentOff: number | null;
  /** Discount requires PlayStation Plus. */
  plusOnly: boolean;
  kind: string | null;
  imageUrl: string | null;
}

export interface DealsPage {
  totalCount: number;
  deals: Deal[];
}

export interface FetchDealsOptions {
  /** Store locale, e.g. "en-US" or "en-IN" (from the account config). */
  locale: string;
  size?: number;
  offset?: number;
  sort?: DealsSort;
  categoryId?: string;
  /** Persisted-query hash to use; defaults to CATEGORY_GRID_HASH. */
  hash?: string;
  /** Hashes tried in order on rotation (fetchDeals only). Defaults to CATEGORY_GRID_HASHES. */
  hashes?: readonly string[];
}

export function buildDealsUrl(o: FetchDealsOptions): string {
  const variables = {
    id: o.categoryId ?? ALL_DEALS_CATEGORY_ID,
    pageArgs: { size: o.size ?? 24, offset: o.offset ?? 0 },
    sortBy: { name: o.sort ?? "sales30", isAscending: false },
    filterBy: [],
    facetOptions: [],
  };
  const extensions = { persistedQuery: { version: 1, sha256Hash: o.hash ?? CATEGORY_GRID_HASH } };
  return (
    `${STORE_GRAPHQL_URL}?operationName=categoryGridRetrieve` +
    `&variables=${encodeURIComponent(JSON.stringify(variables))}` +
    `&extensions=${encodeURIComponent(JSON.stringify(extensions))}`
  );
}

export const IMAGE_ROLES = ["MASTER", "GAMEHUB_COVER_ART", "FOUR_BY_THREE_BANNER", "BACKGROUND"];

export function pickImage(
  media: z.infer<typeof ProductSchema>["media"],
  roles: readonly string[] = IMAGE_ROLES,
): string | null {
  const images = (media ?? []).filter((m) => m.type === "IMAGE");
  for (const role of roles) {
    const hit = images.find((m) => m.role === role);
    if (hit) return hit.url;
  }
  return images[0]?.url ?? null;
}

export function parsePercent(text: string | null | undefined): number | null {
  const m = /(\d{1,3})\s*%/.exec(text ?? "");
  return m?.[1] ? Number(m[1]) : null;
}

/** Turn a raw categoryGridRetrieve body into discounted deals only. */
export function parseDealsResponse(body: unknown): DealsPage {
  const parsed = ResponseSchema.safeParse(body);
  if (!parsed.success) throw new StoreResponseError("Store deals response has an unexpected shape");
  const { data, errors } = parsed.data;
  const grid = data?.categoryGridRetrieve;
  if (!grid) {
    const msg = errors?.[0]?.message ?? "no categoryGridRetrieve in response";
    if (/whitelist|PersistedQueryNotFound/i.test(msg)) {
      throw new StoreQueryRotatedError("Store query hash was rotated by Sony; deals unavailable");
    }
    throw new StoreResponseError(`Store deals query failed: ${msg.slice(0, 120)}`);
  }
  const deals: Deal[] = [];
  for (const p of grid.products ?? []) {
    const price = p.price;
    if (!price?.discountText || !price.basePrice || !price.discountedPrice) continue;
    if (price.basePrice === price.discountedPrice) continue;
    deals.push({
      productId: p.id,
      name: p.name,
      platforms: p.platforms ?? [],
      originalPrice: price.basePrice,
      salePrice: price.discountedPrice,
      discountText: price.discountText,
      percentOff: parsePercent(price.discountText),
      plusOnly: Boolean(price.isExclusive) || (price.serviceBranding ?? []).includes("PS_PLUS"),
      kind: p.localizedStoreDisplayClassification ?? null,
      imageUrl: pickImage(p.media),
    });
  }
  return { totalCount: grid.pageInfo.totalCount, deals };
}

export function isRotationMessage(text: string): boolean {
  return /whitelist|PersistedQueryNotFound/i.test(text);
}

/**
 * Fetch deals, trying each known query hash in order. Only a "rotated" answer
 * moves on to the next hash; any other failure is raised immediately.
 */
export async function fetchDeals(
  o: FetchDealsOptions,
  deps: HttpDeps = defaultHttpDeps(),
): Promise<DealsPage & { hash: string }> {
  if (!/^[a-z]{2}-[A-Z]{2}$/.test(o.locale)) throw new StoreResponseError("Invalid store locale");
  const hashes = [...new Set(o.hashes ?? CATEGORY_GRID_HASHES)];
  for (const hash of hashes) {
    try {
      return { ...(await fetchDealsWithHash({ ...o, hash }, deps)), hash };
    } catch (err) {
      if (!(err instanceof StoreQueryRotatedError)) throw err;
    }
  }
  throw new StoreQueryRotatedError(
    `All ${String(hashes.length)} Store query ids were rejected; deals unavailable until updated`,
  );
}

async function fetchDealsWithHash(o: FetchDealsOptions, deps: HttpDeps): Promise<DealsPage> {
  const res = await fetchWithRetry(
    buildDealsUrl(o),
    {
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "x-psn-store-locale-override": o.locale,
      },
    },
    { maxAttempts: 2, timeoutMs: 15_000 },
    deps,
  );
  const text = await res.text();
  if (!res.ok) {
    if (res.status === 400 && isRotationMessage(text)) {
      throw new StoreQueryRotatedError("Store query hash was rotated by Sony; deals unavailable");
    }
    throw new HttpError(res.status, "web.np.playstation.com/api/graphql/v1/op");
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new StoreResponseError("Store deals response was not JSON");
  }
  return parseDealsResponse(json);
}

/** Currency markers the Store uses in its display strings, per ISO currency. */
const CURRENCY_MARKERS: Record<string, RegExp> = {
  USD: /^(US)?\$\s?\d/,
  INR: /^(Rs\.?|₹)\s?\d/,
};

/**
 * Guard against cross-region leakage: true only when every price string looks
 * like the account's currency. Unknown currencies are not guessed (false).
 */
export function dealsMatchCurrency(deals: readonly Deal[], currency: string): boolean {
  return deals.every(
    (d) =>
      priceMatchesCurrency(d.originalPrice, currency) &&
      priceMatchesCurrency(d.salePrice, currency),
  );
}

/** True when a Store display price ("$39.89", "Rs 2,199") is in the given currency. */
export function priceMatchesCurrency(display: string, currency: string): boolean {
  const marker = CURRENCY_MARKERS[currency.toUpperCase()];
  return marker ? marker.test(display) : false;
}
