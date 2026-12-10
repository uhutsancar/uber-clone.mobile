import assert from "node:assert/strict";
import { test } from "node:test";

import { RATE_CARDS, computeFare, type RateCard } from "../src/domain/fare.ts";

const card: RateCard = { ...RATE_CARDS.STANDARD, baseMinor: 250, perKmMinor: 120, perMinuteMinor: 30, minimumMinor: 600 };
const sum = (lines: { amountMinor: number }[]) => lines.reduce((total, line) => total + line.amountMinor, 0);

test("integer minor units, each line rounded once (half up), and the breakdown adds up to the total", () => {
  // 12.345 km -> 1481.4 -> 1481; 1499 s -> 749.5 -> 750; base 250.
  const fare = computeFare(card, 12_345, 1_499);
  assert.deepEqual(fare.breakdown, [
    { code: "BASE", amountMinor: 250 },
    { code: "DISTANCE", amountMinor: 1481 },
    { code: "TIME", amountMinor: 750 },
  ]);
  assert.equal(fare.amountMinor, 2481);
  assert.equal(sum(fare.breakdown), fare.amountMinor);
  assert.ok(Number.isSafeInteger(fare.amountMinor));
});

test("short trips are raised to the minimum fare with an explicit adjustment line", () => {
  const fare = computeFare(card, 500, 60);
  assert.equal(fare.amountMinor, 600);
  assert.deepEqual(fare.breakdown.at(-1), { code: "MINIMUM_FARE_ADJUSTMENT", amountMinor: 600 - (250 + 60 + 30) });
  assert.equal(sum(fare.breakdown), 600);
});

test("no float drift: $19.95-style amounts stay exact and inputs must be non-negative integers", () => {
  const fare = computeFare({ ...card, baseMinor: 1995, perKmMinor: 0, perMinuteMinor: 0, minimumMinor: 0 }, 0, 0);
  assert.equal(fare.amountMinor, 1995);
  for (const [distance, duration] of [[-1, 0], [0, 1.5], [Number.NaN, 0], [2 ** 53, 0]]) {
    assert.throws(() => computeFare(card, distance!, duration!), RangeError);
  }
});
