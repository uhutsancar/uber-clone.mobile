import { useMemo } from "react";

import { type Language, usePreferences } from "@/store/preferences";

import { type Dictionary, en } from "./en";
import { tr } from "./tr";

export { paymentKey } from "./en";
export type { Dictionary } from "./en";

const dictionaries: Record<Language, Dictionary> = { en, tr };

export const useT = (): Dictionary => dictionaries[usePreferences((state) => state.language)];

/** Locale-aware formatters for the selected language. */
export const useFormat = () => {
  const t = useT();
  return useMemo(() => formatters(t.locale), [t.locale]);
};

export const formatters = (locale: string) => {
  const money = (amountMinor: number, currency: string) => {
    const format = new Intl.NumberFormat(locale, { style: "currency", currency });
    const exponent = format.resolvedOptions().maximumFractionDigits ?? 2;
    return format.format(amountMinor / 10 ** exponent);
  };
  /** Whole units, no decimals: chart labels and totals. */
  const moneyShort = (amountMinor: number, currency: string) => {
    const exponent = new Intl.NumberFormat(locale, { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
    return new Intl.NumberFormat(locale, { style: "currency", currency, maximumFractionDigits: 0 }).format(
      Math.round(amountMinor / 10 ** exponent),
    );
  };
  const duration = (seconds: number) => {
    const minutes = Math.max(1, Math.round(seconds / 60));
    if (minutes < 60) return locale.startsWith("tr") ? `${minutes} dk` : `${minutes} min`;
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return locale.startsWith("tr") ? `${h} sa ${m} dk` : `${h} h ${m} min`;
  };
  const distance = (meters: number) =>
    meters < 1000 ? `${Math.round(meters)} m` : `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(meters / 1000)} km`;
  const dateTime = (iso: string) =>
    new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
  const monthYear = (date: Date) => new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(date);
  const monthShort = (date: Date) => new Intl.DateTimeFormat(locale, { month: "short" }).format(date);
  return { money, moneyShort, duration, distance, dateTime, monthYear, monthShort };
};
