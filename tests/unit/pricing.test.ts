import { describe, expect, it } from "vitest";
import type { AccountConfig } from "../../src/config/env";
import {
  assertAccountCurrency,
  CurrencyMismatchError,
  discountPercent,
  formatPrice,
  storeProductUrl,
} from "../../src/integrations/store/pricing";
import { formatters } from "../../src/notifications/format";

const us: AccountConfig = {
  key: "us",
  region: "US",
  locale: "en-US",
  currency: "USD",
  enabled: true,
};
const india: AccountConfig = {
  key: "in",
  region: "IN",
  locale: "en-IN",
  currency: "INR",
  enabled: true,
};

describe("regional pricing", () => {
  it("formats USD for the US account and INR for the India account", () => {
    expect(formatPrice({ amountMinor: 6999, currency: "USD" }, us.locale)).toBe("$69.99");
    expect(formatPrice({ amountMinor: 349900, currency: "INR" }, india.locale)).toBe("₹3,499.00");
  });

  it("rejects a price in the other region's currency", () => {
    expect(() => assertAccountCurrency(india, { amountMinor: 6999, currency: "USD" })).toThrow(
      CurrencyMismatchError,
    );
    expect(() => assertAccountCurrency(us, { amountMinor: 349900, currency: "INR" })).toThrow(
      CurrencyMismatchError,
    );
    expect(assertAccountCurrency(india, { amountMinor: 1, currency: "inr" })).toBeTruthy();
  });

  it("computes discounts only for real, same-currency drops", () => {
    expect(
      discountPercent(
        { amountMinor: 6999, currency: "USD" },
        { amountMinor: 3499, currency: "USD" },
      ),
    ).toBe(50);
    expect(
      discountPercent(
        { amountMinor: 6999, currency: "USD" },
        { amountMinor: 6999, currency: "USD" },
      ),
    ).toBeNull();
    expect(
      discountPercent(
        { amountMinor: 6999, currency: "USD" },
        { amountMinor: 3499, currency: "INR" },
      ),
    ).toBeNull();
  });

  it("links to the account's regional storefront", () => {
    expect(storeProductUrl(us, "UP0001-X")).toBe(
      "https://store.playstation.com/en-us/product/UP0001-X",
    );
    expect(storeProductUrl(india, "EP0001-X")).toBe(
      "https://store.playstation.com/en-in/product/EP0001-X",
    );
  });

  it("renders discount notifications in the account's currency", () => {
    const msg = formatters.wishlistDiscount(
      { account: india, timeZone: "Asia/Karachi" },
      {
        game: "Example Game",
        original: { amountMinor: 399900, currency: "INR" },
        current: { amountMinor: 199900, currency: "INR" },
      },
    );
    const body = JSON.stringify(msg.blocks);
    expect(body).toContain("₹3,999.00");
    expect(body).toContain("₹1,999.00");
    expect(body).toContain("50%");
    expect(body).not.toContain("$");
  });
});
