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
  IMAGE_ROLES,
  isRotationMessage,
  pickImage,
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
      media: z
        .array(
          z.object({ role: z.string().nullish(), type: z.string().nullish(), url: z.string() }),
        )
        .nullish()
        .catch(null),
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
  maxAttempts = 2,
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
    { maxAttempts, timeoutMs: 8_000 },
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

export interface ProductInfo {
  conceptId: string;
  /** Concept name; can be a whole series ("Call of Duty®"). */
  name: string | null;
  /** This product's own name ("Call of Duty®: Modern Warfare® 4"). */
  productName: string | null;
  /** Small square cover, for a thumbnail. */
  coverUrl: string | null;
  /** Wide picture, for an alert. */
  bannerUrl: string | null;
}

/** The store's image server scales pictures down with `?w=`. Other hosts are not used. */
function sized(url: string | null, width: number): string | null {
  return url && /^https:\/\/image\.api\.playstation\.com\/[\w./-]+$/.test(url)
    ? `${url}?w=${String(width)}`
    : null;
}

export async function fetchProductConcept(
  productId: string,
  locale: string,
  deps: HttpDeps = defaultHttpDeps(),
  maxAttempts = 2,
): Promise<ProductInfo | null> {
  const data = await storeQuery(
    "metGetProductById",
    PRODUCT_HASH,
    { productId },
    locale,
    deps,
    maxAttempts,
  );
  const parsed = ProductSchema.safeParse(data);
  if (!parsed.success) throw new StoreResponseError("Store product had an unexpected shape");
  const p = parsed.data.productRetrieve;
  if (!p?.concept) return null;
  return {
    conceptId: p.concept.id,
    name: p.concept.name ?? p.name ?? null,
    productName: p.name ?? null,
    coverUrl: sized(pickImage(p.media), 240),
    bannerUrl: sized(pickImage(p.media, ["SIXTEEN_BY_NINE_BANNER", ...IMAGE_ROLES]), 960),
  };
}

/** Concept id from an official game page (www.playstation.com/<locale>/games/<slug>). */
export async function fetchGamePageConcept(
  link: string,
  deps: HttpDeps = defaultHttpDeps(),
): Promise<string | null> {
  const m = /www\.playstation\.com\/([a-z]{2}-[a-z]{2,4})\/games\/([a-z0-9-]{1,120})/i.exec(link);
  if (!m?.[1] || !m[2]) return null;
  const res = await fetchWithRetry(
    `https://www.playstation.com/${m[1].toLowerCase()}/games/${m[2].toLowerCase()}/`,
    { headers: { Accept: "text/html" } },
    { maxAttempts: 2, timeoutMs: 10_000 },
    deps,
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new HttpError(res.status, "www.playstation.com/games");
  return /<meta name="conceptId" content="(\d{1,12})"/.exec(await res.text())?.[1] ?? null;
}

export interface GameMatch {
  conceptId: string;
  name: string;
  price: ConceptPrice;
  coverUrl: string | null;
}

/** Named after the product whose price is tracked, not the concept (which can be a series). */
export const toMatch = (
  price: ConceptPrice,
  conceptId: string,
  p?: ProductInfo | null,
): GameMatch => ({
  conceptId,
  name: p?.productName ?? p?.name ?? conceptId,
  price,
  coverUrl: p?.coverUrl ?? null,
});

/** Current name and tracked price of one concept, or null when it is not on sale there. */
export async function lookupConcept(
  conceptId: string,
  locale: string,
  deps: HttpDeps = defaultHttpDeps(),
): Promise<GameMatch | null> {
  const price = await fetchConceptPrice(conceptId, locale, deps);
  if (!price) return null;
  const product = await fetchProductConcept(price.productId, locale, deps);
  return toMatch(price, conceptId, product);
}

/**
 * Games matching a name. Price alerts work per concept (all editions of a game),
 * so results are merged by concept and show the price that would be tracked.
 * At most 1 + 3 × `limit` requests (before retries).
 */
export async function searchGames(
  term: string,
  locale: string,
  limit = 6,
  deps: HttpDeps = defaultHttpDeps(),
): Promise<GameMatch[]> {
  const productIds = (await searchGameProducts(term, locale, deps)).slice(0, limit);
  const products = new Map<string, ProductInfo>();
  const concepts = new Map<string, ProductInfo>();
  await Promise.all(
    productIds.map(async (id) => {
      const p = await fetchProductConcept(id, locale, deps);
      if (p) products.set(id, p);
    }),
  );
  // In the store's order, whatever order the answers came in.
  for (const id of productIds) {
    const p = products.get(id);
    if (p && !concepts.has(p.conceptId)) concepts.set(p.conceptId, p);
  }
  const found = await Promise.all(
    [...concepts].map(async ([conceptId, first]) => {
      const price = await fetchConceptPrice(conceptId, locale, deps);
      if (!price) return null;
      // The tracked edition is usually among the results; otherwise ask for it.
      const tracked =
        products.get(price.productId) ??
        (await fetchProductConcept(price.productId, locale, deps).catch(() => null));
      return toMatch(price, conceptId, tracked ?? { ...first, productName: null });
    }),
  );
  return found.filter((g) => g !== null);
}
