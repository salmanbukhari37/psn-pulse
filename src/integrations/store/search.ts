/**
 * Find games by name in a regional PlayStation Store, and map a product to its concept.
 *
 * Same public, unauthenticated Store GraphQL endpoint as the deals digest.
 * `getSearchResults` is the persisted query store.playstation.com's own search
 * page sends (hash read from that page and verified live for en-US and en-IN on
 * 2026-12-24). Status: EXPERIMENTAL (unofficial; Sony may rotate the hashes).
 */
import { z } from "zod";
import { defaultHttpDeps, fetchWithRetry, HttpError, type HttpDeps } from "../../utils/http";
import { fetchConceptPrice, type ConceptPrice } from "./concept-price";
import {
  isRotationMessage,
  STORE_GRAPHQL_URL,
  StoreQueryRotatedError,
  StoreResponseError,
} from "./deals";

export const SEARCH_HASH = "4df6284f982e57bec70f23c77e2c219dc792eb19af7fb3d3a81767aa3f1958aa";
export const PRODUCT_HASH = "a128042177bd93dd831164103d53b73ef790d56f51dae647064cb8f9d9fc9d1a";

/** Games only: DLC, currency packs, costumes and subscriptions are left out. */
const GAME_KINDS = new Set(["FULL_GAME", "GAME_BUNDLE", "PREMIUM_EDITION"]);

const SearchSchema = z.object({
  universalSearch: z.object({
    results: z.array(
      z
        .object({
          __typename: z.string(),
          id: z.union([z.string(), z.number()]).transform(String),
          storeDisplayClassification: z.string().nullish(),
        })
        .loose(),
    ),
  }),
});

const ProductSchema = z.object({
  productRetrieve: z
    .object({
      name: z.string().nullish(),
      concept: z
        .object({
          id: z.union([z.string(), z.number()]).transform(String),
          name: z.string().nullish(),
        })
        .nullish(),
    })
    .nullish(),
});

async function storeQuery(
  operationName: string,
  hash: string,
  variables: Record<string, unknown>,
  locale: string,
  deps: HttpDeps,
): Promise<unknown> {
  const params = new URLSearchParams({
    operationName,
    variables: JSON.stringify(variables),
    extensions: JSON.stringify({ persistedQuery: { version: 1, sha256Hash: hash } }),
  });
  const res = await fetchWithRetry(
    `${STORE_GRAPHQL_URL}?${params.toString()}`,
    {
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "x-psn-store-locale-override": locale,
      },
    },
    { maxAttempts: 2, timeoutMs: 8_000 },
    deps,
  );
  const text = await res.text();
  if (isRotationMessage(text) && !text.includes('"data":{')) {
    throw new StoreQueryRotatedError(`Store query ${operationName} was rotated by Sony`);
  }
  if (!res.ok) throw new HttpError(res.status, "web.np.playstation.com/api/graphql/v1/op");
  try {
    return (JSON.parse(text) as { data?: unknown }).data;
  } catch {
    throw new StoreResponseError(`Store query ${operationName} did not return JSON`);
  }
}

/** Product ids of games matching `term`, in the store's own order. */
export async function searchGameProducts(
  term: string,
  locale: string,
  deps: HttpDeps = defaultHttpDeps(),
): Promise<string[]> {
  const [languageCode, countryCode] = locale.split("-");
  const data = await storeQuery(
    "getSearchResults",
    SEARCH_HASH,
    { countryCode, languageCode, nextCursor: "", pageOffset: 0, pageSize: 24, searchTerm: term },
    locale,
    deps,
  );
  const parsed = SearchSchema.safeParse(data);
  if (!parsed.success) throw new StoreResponseError("Store search had an unexpected shape");
  return parsed.data.universalSearch.results
    .filter((r) => r.__typename === "Product" && GAME_KINDS.has(r.storeDisplayClassification ?? ""))
    .map((r) => r.id);
}

export async function fetchProductConcept(
  productId: string,
  locale: string,
  deps: HttpDeps = defaultHttpDeps(),
): Promise<{ conceptId: string; name: string | null } | null> {
  const data = await storeQuery("metGetProductById", PRODUCT_HASH, { productId }, locale, deps);
  const parsed = ProductSchema.safeParse(data);
  if (!parsed.success) throw new StoreResponseError("Store product had an unexpected shape");
  const p = parsed.data.productRetrieve;
  return p?.concept ? { conceptId: p.concept.id, name: p.concept.name ?? p.name ?? null } : null;
}

export interface GameMatch {
  conceptId: string;
  name: string;
  price: ConceptPrice;
}

/** Current name and tracked price of one concept, or null when it is not on sale there. */
export async function lookupConcept(
  conceptId: string,
  locale: string,
  deps: HttpDeps = defaultHttpDeps(),
): Promise<GameMatch | null> {
  const price = await fetchConceptPrice(conceptId, locale, deps);
  if (!price) return null;
  const product = await fetchProductConcept(price.productId, locale, deps);
  return { conceptId, name: product?.name ?? conceptId, price };
}

/**
 * Games matching a name. Price alerts work per concept (all editions of a game),
 * so results are merged by concept and show the price that would be tracked.
 * At most 1 + 2 × `limit` requests (before retries).
 */
export async function searchGames(
  term: string,
  locale: string,
  limit = 6,
  deps: HttpDeps = defaultHttpDeps(),
): Promise<GameMatch[]> {
  const productIds = (await searchGameProducts(term, locale, deps)).slice(0, limit);
  const concepts = new Map<string, string>();
  for (const c of await Promise.all(
    productIds.map((id) => fetchProductConcept(id, locale, deps)),
  )) {
    if (c && !concepts.has(c.conceptId)) concepts.set(c.conceptId, c.name ?? c.conceptId);
  }
  const found = await Promise.all(
    [...concepts].map(async ([conceptId, name]) => {
      const price = await fetchConceptPrice(conceptId, locale, deps);
      return price ? { conceptId, name, price } : null;
    }),
  );
  return found.filter((g) => g !== null);
}
