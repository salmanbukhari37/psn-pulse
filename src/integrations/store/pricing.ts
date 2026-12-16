/**
 * Regional store helpers. Prices are integers in minor units (cents / paise)
 * and always carry their ISO currency; a price whose currency does not match
 * the account's configured store currency is rejected, never displayed.
 */
import type { AccountConfig } from "../../config/env";
import { SafeError } from "../../security/redact";

export interface Price {
  amountMinor: number;
  currency: string;
}

export class CurrencyMismatchError extends SafeError {}

/** ISO 4217 minor-unit digits for currencies we expect; default 2. */
const MINOR_DIGITS: Record<string, number> = { JPY: 0, KRW: 0 };
const minorDigits = (currency: string) => MINOR_DIGITS[currency] ?? 2;

/** "$39.89" / "Rs 2,199" → minor units of `currency` (3989 / 219900), or null. */
export function displayToMinor(display: string, currency: string): number | null {
  const m = /(\d[\d,]*(?:\.\d+)?)/.exec(display);
  if (!m?.[1]) return null;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 10 ** minorDigits(currency)) : null;
}

export function assertAccountCurrency(account: AccountConfig, price: Price): Price {
  if (price.currency.toUpperCase() !== account.currency) {
    throw new CurrencyMismatchError(
      `Price in ${price.currency} cannot be used for account "${account.key}" (store currency ${account.currency})`,
    );
  }
  return price;
}

export function formatPrice(price: Price, locale: string): string {
  const digits = minorDigits(price.currency);
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: price.currency,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(price.amountMinor / 10 ** digits);
}

/** Integer percent off, or null when it is not a real discount. */
export function discountPercent(original: Price, current: Price): number | null {
  if (original.currency !== current.currency) return null;
  if (original.amountMinor <= 0 || current.amountMinor >= original.amountMinor) return null;
  return Math.round((1 - current.amountMinor / original.amountMinor) * 100);
}

/** Official store URL in the account's own regional storefront. */
export function storeProductUrl(account: AccountConfig, productId: string): string {
  return `https://store.playstation.com/${account.locale.toLowerCase()}/product/${encodeURIComponent(productId)}`;
}

export function storeConceptUrl(account: AccountConfig, conceptId: string): string {
  return `https://store.playstation.com/${account.locale.toLowerCase()}/concept/${encodeURIComponent(conceptId)}`;
}
