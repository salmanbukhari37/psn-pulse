/**
 * In-memory stand-in for every host Steam Pulse talks to. Response SHAPES mirror
 * what the live endpoints returned on 2026-12-21 (see docs/STEAM_API_FEASIBILITY.md);
 * the values are test data. No real network access happens in tests.
 */
import { bodyText, requestUrl, type HttpDeps } from "../../src/utils/http";

export interface FakeApp {
  name: string;
  type?: number;
  isFree?: boolean;
  releaseTs?: number;
  /** Sale end, epoch seconds. */
  endsTs?: number;
}

export interface FakePrice {
  initial: number;
  final: number;
  pct: number;
}

export interface FakeSlackPost {
  url: string;
  body: { text: string; blocks?: { type: string; [k: string]: unknown }[] };
}

export class FakeSteam {
  wishlist: number[] | null = [];
  apps = new Map<number, FakeApp>();
  prices = new Map<number, FakePrice>();
  tops: number[] = [];
  freeCandidates: number[] = [];
  /** Currency the store claims to return (default INR). */
  currency = "INR";
  /** HTTP status to fail steam hosts with (null = healthy). */
  failStore: number | null = null;
  failSlack: Map<string, number> = new Map();
  retryAfter: string | null = null;
  slack: FakeSlackPost[] = [];
  calls: string[] = [];
  fxPkrPerInr = 3.1;
  /** IsThereAnyDeal: appid → game uuid, and uuid → historical low. */
  itadIds = new Map<number, string>();
  itadLows = new Map<string, { amountInt: number; currency: string; shop: string }>();

  setApp(appid: number, app: FakeApp, price?: FakePrice): this {
    this.apps.set(appid, app);
    if (price) this.prices.set(appid, price);
    return this;
  }

  sale(appid: number, initial: number, pct: number): void {
    // Steam prices are whole currency units (multiples of 100 minor units).
    const final = pct === 100 ? 0 : Math.round((initial * (100 - pct)) / 10_000) * 100;
    this.prices.set(appid, { initial, final, pct });
  }

  hostCalls(host: string): number {
    return this.calls.filter((c) => c.startsWith(host)).length;
  }

  postsTo(hook: string): FakeSlackPost[] {
    return this.slack.filter((p) => p.url === hook);
  }

  deps(): HttpDeps {
    return {
      fetch: (input, init) => Promise.resolve(this.handle(requestUrl(input), init)),
      sleep: () => Promise.resolve(),
      random: () => 0.5,
    };
  }

  private json(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  private item(appid: number) {
    const a = this.apps.get(appid);
    if (!a) return { id: appid, success: 15 };
    const p = this.prices.get(appid);
    return {
      item_type: 0,
      id: appid,
      success: 1,
      visible: true,
      name: a.name,
      appid,
      type: a.type ?? 0,
      is_free: a.isFree ?? false,
      ...(a.releaseTs !== undefined ? { release: { steam_release_date: a.releaseTs } } : {}),
      assets: {
        asset_url_format: `steam/apps/${String(appid)}/\${FILENAME}?t=1`,
        header: "header.jpg",
      },
      ...(p && !a.isFree
        ? {
            best_purchase_option: {
              final_price_in_cents: String(p.final),
              original_price_in_cents: String(p.initial),
              discount_pct: p.pct,
              active_discounts:
                p.pct > 0 && a.endsTs
                  ? [{ discount_amount: "1", discount_end_date: a.endsTs }]
                  : [],
            },
          }
        : {}),
    };
  }

  private handle(url: string, init?: RequestInit): Response {
    const u = new URL(url);
    this.calls.push(`${u.host}${u.pathname}`);

    if (u.host === "hooks.slack.com") {
      const status = this.failSlack.get(url);
      if (status) {
        return new Response("rate_limited", {
          status,
          headers: this.retryAfter ? { "retry-after": this.retryAfter } : {},
        });
      }
      this.slack.push({ url, body: JSON.parse(bodyText(init)) as FakeSlackPost["body"] });
      return new Response("ok", { status: 200 });
    }

    if (u.host === "open.er-api.com") {
      const base = u.pathname.split("/").pop() ?? "";
      const rates: Record<string, Record<string, number>> = {
        INR: { PKR: this.fxPkrPerInr, USD: 1 / 85 },
        USD: { INR: 85, PKR: 85 * this.fxPkrPerInr },
      };
      return this.json({
        result: "success",
        base_code: base,
        time_last_update_utc: "Mon, 21 Dec 2026 00:00:01 +0000",
        rates: rates[base] ?? {},
      });
    }

    if (u.host === "api.isthereanydeal.com") {
      if (init?.headers && (init.headers as Record<string, string>)["ITAD-API-Key"] === undefined) {
        return new Response("forbidden", { status: 403 });
      }
      const body = JSON.parse(bodyText(init)) as string[];
      if (u.pathname.startsWith("/lookup/id/shop/61/")) {
        return this.json(
          Object.fromEntries(body.map((k) => [k, this.itadIds.get(Number(k.slice(4))) ?? null])),
        );
      }
      if (u.pathname === "/games/historylow/v1") {
        return this.json(
          body
            .filter((id) => this.itadLows.has(id))
            .map((id) => {
              const l = this.itadLows.get(id);
              return {
                id,
                low: {
                  shop: { id: 1, name: l?.shop },
                  price: {
                    amount: (l?.amountInt ?? 0) / 100,
                    amountInt: l?.amountInt,
                    currency: l?.currency,
                  },
                  cut: 80,
                  timestamp: "2025-11-27T10:00:00+01:00",
                },
              };
            }),
        );
      }
    }

    if (this.failStore !== null) {
      return new Response("nope", {
        status: this.failStore,
        headers: this.retryAfter ? { "retry-after": this.retryAfter } : {},
      });
    }

    if (u.pathname.endsWith("/IWishlistService/GetWishlist/v1/")) {
      if (this.wishlist === null || this.wishlist.length === 0) return this.json({ response: {} });
      return this.json({
        response: {
          items: this.wishlist.map((appid, i) => ({
            appid,
            priority: i,
            date_added: 1_700_000_000,
          })),
        },
      });
    }

    if (u.pathname === "/api/appdetails") {
      const ids = (u.searchParams.get("appids") ?? "").split(",").map(Number);
      const out: Record<string, unknown> = {};
      for (const id of ids) {
        const p = this.prices.get(id);
        out[String(id)] =
          p && !this.apps.get(id)?.isFree
            ? {
                success: true,
                data: {
                  price_overview: {
                    currency: this.currency,
                    initial: p.initial,
                    // Steam quirk: a 100% promotion still reports the undiscounted `final`.
                    final: p.pct === 100 ? p.initial : p.final,
                    discount_percent: p.pct,
                  },
                },
              }
            : { success: true, data: [] };
      }
      return this.json(out);
    }

    if (u.pathname.endsWith("/IStoreBrowseService/GetItems/v1/")) {
      const input = JSON.parse(u.searchParams.get("input_json") ?? "{}") as {
        ids: { appid: number }[];
      };
      return this.json({ response: { store_items: input.ids.map((i) => this.item(i.appid)) } });
    }

    if (u.pathname.endsWith("/IStoreTopSellersService/GetWeeklyTopSellers/v1/")) {
      return this.json({
        response: {
          start_date: 1,
          ranks: this.tops.map((appid, i) => ({ rank: i + 1, appid, item: this.item(appid) })),
        },
      });
    }

    if (u.pathname === "/search/results/") {
      const html = this.freeCandidates
        .map(
          (id) =>
            `<a href="https://store.steampowered.com/app/${String(id)}/" data-ds-appid="${String(id)}"></a>`,
        )
        .join("");
      return this.json({ success: 1, results_html: html, total_count: this.freeCandidates.length });
    }

    return new Response("unexpected host in test", { status: 599 });
  }
}
