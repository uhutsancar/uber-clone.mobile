import type { FareLine, RideCategory } from "@uber-clone/contracts";

/**
 * Server-owned, versioned rate card (docs/spec/03 §7.2). These are sandbox
 * numbers for Stripe test mode, not a real tariff. A changed card gets a new
 * version, so every quote names the exact card it was priced with.
 */
export interface RateCard {
  version: string;
  regionId: string;
  currency: string;
  baseMinor: number;
  perKmMinor: number;
  perMinuteMinor: number;
  minimumMinor: number;
}

export const RATE_CARDS: Record<RideCategory, RateCard> = {
  STANDARD: {
    version: "sandbox-2026-12-v1",
    regionId: "global-sandbox",
    currency: "USD",
    baseMinor: 250,
    perKmMinor: 120,
    perMinuteMinor: 30,
    minimumMinor: 600,
  },
};

/** Routes beyond these bounds are refused, never extrapolated. */
export const MAX_DISTANCE_M = 300_000;
export const MAX_DURATION_SEC = 6 * 3600;

/** n / d rounded half up, for non-negative integers. */
const divideRoundHalfUp = (n: bigint, d: bigint) => (n * 2n + d) / (d * 2n);

/**
 * Integer minor units only, no binary floats. Each line is rounded once and the
 * total is the sum of the lines, so the breakdown always adds up.
 */
export function computeFare(card: RateCard, distanceM: number, durationSec: number) {
  for (const value of [distanceM, durationSec]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("distance and duration must be non-negative integers");
  }
  const breakdown: FareLine[] = [
    { code: "BASE", amountMinor: card.baseMinor },
    { code: "DISTANCE", amountMinor: Number(divideRoundHalfUp(BigInt(card.perKmMinor) * BigInt(distanceM), 1000n)) },
    { code: "TIME", amountMinor: Number(divideRoundHalfUp(BigInt(card.perMinuteMinor) * BigInt(durationSec), 60n)) },
  ];
  const subtotal = breakdown.reduce((sum, line) => sum + line.amountMinor, 0);
  if (subtotal < card.minimumMinor) {
    breakdown.push({ code: "MINIMUM_FARE_ADJUSTMENT", amountMinor: card.minimumMinor - subtotal });
  }
  return { amountMinor: Math.max(subtotal, card.minimumMinor), breakdown };
}
