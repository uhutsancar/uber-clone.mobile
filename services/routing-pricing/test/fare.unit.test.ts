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

test("surge is one integer line on the whole fare (minimum included); x1.0 adds nothing; bad multipliers are refused", async () => {
  const { applySurge } = await import("../src/domain/fare.ts");
  const base = computeFare(card, 12_345, 1_499);
  assert.equal(applySurge(base, 1000), base);
  // 2481 * 0.25 = 620.25 -> 620
  const surged = applySurge(base, 1250);
  assert.deepEqual(surged.breakdown.at(-1), { code: "SURGE", amountMinor: 620, multiplierMilli: 1250 });
  assert.equal(surged.amountMinor, 3101);
  assert.equal(sum(surged.breakdown), surged.amountMinor);
  const minimum = applySurge(computeFare(card, 500, 60), 1500);
  assert.equal(minimum.amountMinor, 900);
  for (const bad of [999, 10_001, 1250.5, Number.NaN]) assert.throws(() => applySurge(base, bad), RangeError);
});
