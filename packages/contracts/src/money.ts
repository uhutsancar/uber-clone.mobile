/*
 * Money is an integer amount in the currency's smallest unit (cents for USD)
 * plus an ISO 4217 code: never a binary float. These helpers convert exact
 * decimal strings and format amounts for display; they never round.
 */

/** Currencies the platform can charge in: minor-unit exponent and Stripe's minimum charge. */
export const CURRENCIES = {
  USD: { exponent: 2, minChargeMinor: 50, symbol: "$" },
  EUR: { exponent: 2, minChargeMinor: 50, symbol: "€" },
  GBP: { exponent: 2, minChargeMinor: 30, symbol: "£" },
  JPY: { exponent: 0, minChargeMinor: 50, symbol: "¥" },
} as const;

export type SupportedCurrency = keyof typeof CURRENCIES;

/** Stripe accepts at most eight integer digits in the smallest unit. */
export const MAX_AMOUNT_MINOR = 99_999_999;

export type MoneyErrorCode = "invalid_amount" | "too_many_decimals" | "out_of_range" | "unsupported_currency";

export class MoneyError extends Error {
  override name = "MoneyError";
  readonly code: MoneyErrorCode;
  constructor(code: MoneyErrorCode) {
    super(code);
    this.code = code;
  }
}

export function isSupportedCurrency(currency: string): currency is SupportedCurrency {
  return Object.prototype.hasOwnProperty.call(CURRENCIES, currency);
}

/**
 * Converts an exact, positive decimal string to minor units: "19.95" USD is
 * 1995. Zero, negative, exponent notation, more decimals than the currency
 * has, amounts over the provider maximum and unknown currencies are rejected.
 */
export function toMinorUnits(amount: string, currency: string): number {
  if (!isSupportedCurrency(currency)) throw new MoneyError("unsupported_currency");
  const { exponent } = CURRENCIES[currency];
  const match = /^(\d{1,12})(?:\.(\d+))?$/.exec(amount.trim());
  if (!match) throw new MoneyError("invalid_amount");
  const [, whole, fraction = ""] = match;
  if (fraction.length > exponent) throw new MoneyError("too_many_decimals");
  const minor = BigInt(whole!) * 10n ** BigInt(exponent) + BigInt(fraction.padEnd(exponent, "0") || "0");
  if (minor <= 0n) throw new MoneyError("invalid_amount");
  if (minor > BigInt(MAX_AMOUNT_MINOR)) throw new MoneyError("out_of_range");
  return Number(minor);
}

/** "$19.95", "¥1,500"; an unknown currency is shown with its code ("19.95 CHF"). */
export function formatMinorUnits(amountMinor: number, currency: string): string {
  if (!Number.isSafeInteger(amountMinor)) throw new MoneyError("invalid_amount");
  const spec = isSupportedCurrency(currency) ? CURRENCIES[currency] : null;
  const exponent = spec?.exponent ?? 2;
  const digits = Math.abs(amountMinor).toString().padStart(exponent + 1, "0");
  const whole = digits.slice(0, digits.length - exponent).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = exponent > 0 ? `.${digits.slice(-exponent)}` : "";
  const sign = amountMinor < 0 ? "-" : "";
  return spec ? `${sign}${spec.symbol}${whole}${fraction}` : `${sign}${whole}${fraction} ${currency}`;
}
