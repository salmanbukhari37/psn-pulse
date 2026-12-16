/**
 * Current price of one game in a regional PlayStation Store, by concept id.
 *
 * Same public, unauthenticated Store GraphQL endpoint as the deals digest,
 * with the community-documented persisted query `metGetPricingDataByConceptId`.
 * Verified live on 2026-12-16: en-US returned USD ("$69.99" → "$39.89", raw
 * values 6999 → 3989) and en-IN returned INR ("Rs 4,399" → "Rs 2,199", raw 4399 → 2199) for the
 * same concept. Status: EXPERIMENTAL (unofficial; Sony may rotate the hash).
 */
import { z } from "zod";
import { defaultHttpDeps, fetchWithRetry, HttpError, type HttpDeps } from "../../utils/http";
import {
  isRotationMessage,
  StoreQueryRotatedError,
  StoreResponseError,
  STORE_GRAPHQL_URL,
} from "./deals";

export const CONCEPT_PRICE_HASH =
  "abcb311ea830e679fe2b697a27f755764535d825b24510ab1239a4ca3092bd09";

const PriceSchema = z
  .object({
    basePrice: z.string().nullish(),
    basePriceValue: z.number().nullish(),
    discountedPrice: z.string().nullish(),
    discountedValue: z.number().nullish(),
    discountText: z.string().nullish(),
    endTime: z.union([z.string(), z.number()]).nullish(),
    isFree: z.boolean().nullish(),
  })
  .loose();

const ResponseSchema = z
  .object({
    data: z
      .object({
        conceptRetrieve: z
          .object({
            id: z.union([z.string(), z.number()]).transform(String),
            defaultProduct: z
              .object({ id: z.string(), price: PriceSchema.nullish() })
              .loose()
              .nullish(),
          })
          .loose()
          .nullish(),
      })
      .loose()
      .nullish(),
  })
  .loose();

export interface ConceptPrice {
  conceptId: string;
  productId: string;
  /** Display strings exactly as the store shows them ("$69.99", "Rs 4,399"). */
  basePrice: string;
  salePrice: string;
  /**
   * The store's raw integer values. Their unit differs by store (USD cents,
   * but whole rupees for INR), so they are only compared, never displayed.
   */
  baseValue: number;
  saleValue: number;
  discountText: string | null;
  /** Sale end (epoch ms) when the store gives one. */
  endsAt: number | null;
  onSale: boolean;
}

export function buildConceptPriceUrl(conceptId: string, hash = CONCEPT_PRICE_HASH): string {
  const params = new URLSearchParams({
    operationName: "metGetPricingDataByConceptId",
    variables: JSON.stringify({ conceptId }),
    extensions: JSON.stringify({ persistedQuery: { version: 1, sha256Hash: hash } }),
  });
  return `${STORE_GRAPHQL_URL}?${params.toString()}`;
}

/** Null when the concept has no purchasable default product with a price. */
export function parseConceptPrice(body: unknown): ConceptPrice | null {
  const parsed = ResponseSchema.safeParse(body);
  if (!parsed.success) throw new StoreResponseError("Store price response had an unexpected shape");
  const c = parsed.data.data?.conceptRetrieve;
  const p = c?.defaultProduct?.price;
  if (!c || !c.defaultProduct || !p) return null;
  const base = p.basePriceValue;
  const sale = p.discountedValue ?? base;
  if (typeof base !== "number" || typeof sale !== "number" || !p.basePrice) return null;
  const end = p.endTime === null || p.endTime === undefined ? NaN : Number(p.endTime);
  return {
    conceptId: c.id,
    productId: c.defaultProduct.id,
    basePrice: p.basePrice,
    baseValue: base,
    salePrice: p.discountedPrice ?? p.basePrice,
    saleValue: sale,
    discountText: p.discountText ?? null,
    endsAt: Number.isFinite(end) && end > 0 ? end : null,
    onSale: sale < base,
  };
}

export async function fetchConceptPrice(
  conceptId: string,
  locale: string,
  deps: HttpDeps = defaultHttpDeps(),
): Promise<ConceptPrice | null> {
  if (!/^\d{1,12}$/.test(conceptId)) throw new StoreResponseError("Invalid Store concept id");
  const res = await fetchWithRetry(
    buildConceptPriceUrl(conceptId),
    {
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "x-psn-store-locale-override": locale,
      },
    },
    { maxAttempts: 2, timeoutMs: 15_000 },
    deps,
  );
  const text = await res.text();
  if (!res.ok) {
    if (res.status === 400 && isRotationMessage(text)) {
      throw new StoreQueryRotatedError("Store price query hash was rotated by Sony");
    }
    throw new HttpError(res.status, "web.np.playstation.com/api/graphql/v1/op");
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new StoreResponseError("Store price response was not JSON");
  }
  return parseConceptPrice(json);
}
