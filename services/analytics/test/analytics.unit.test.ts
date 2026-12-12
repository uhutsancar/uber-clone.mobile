import assert from "node:assert/strict";
import { test } from "node:test";

import { BASE_MULTIPLIER_MILLI, SANDBOX_SURGE_POLICY as P, computeSurge, type WindowCount } from "../src/domain/surge.ts";
import { aggregateWindow, isSupplyAt, statusAt, type DemandState, type DriverState } from "../src/domain/windows.ts";

const windows = (n: number, demand: number, supply: number): WindowCount[] =>
  Array.from({ length: n }, (_, i) => ({ windowStart: i * 30_000, demand, supply }));

/** Runs the policy for `n` windows with the same counts, returning every published multiplier. */
function run(n: number, demand: number, supply: number, start = BASE_MULTIPLIER_MILLI) {
  const out: number[] = [];
  let m = start;
  for (let i = 1; i <= n; i++) {
    m = computeSurge(m, windows(Math.min(i + P.minWindows, 10), demand, supply), P).multiplierMilli;
    out.push(m);
  }
  return out;
}

test("cold start, low sample and zero supply keep x1.0 (a higher price creates no cars)", () => {
  assert.deepEqual(computeSurge(1000, windows(P.minWindows - 1, 50, 1), P), { multiplierMilli: 1000, rawMilli: 1000, state: "COLD_START", meanDemand: 50, meanSupply: 1 });
  assert.equal(computeSurge(1000, windows(10, 50, 0), P).state, "NO_SUPPLY");
  assert.equal(computeSurge(1000, windows(10, 50, 0), P).multiplierMilli, 1000);
  assert.equal(computeSurge(1000, windows(10, P.minDemand - 1, 1), P).state, "LOW_SAMPLE");
  assert.equal(computeSurge(1000, [], P).multiplierMilli, 1000, "an empty history is never a division by zero");
});

test("balanced or oversupplied cells stay at x1.0; the prior smooths tiny counts", () => {
  assert.equal(computeSurge(1000, windows(10, 5, 5), P).multiplierMilli, 1000);
  assert.equal(computeSurge(1000, windows(10, 5, 50), P).multiplierMilli, 1000);
  // (2 + 2) / (1 + 2) = 1.33 -> raw 1.167
  assert.equal(computeSurge(1000, windows(10, 2, 1), P).rawMilli, 1167);
});

test("a sudden demand spike rises at most maxStep per window, smoothed, and never above the cap", () => {
  const series = run(15, 200, 2);
  assert.equal(series[0], 1000 + P.maxStepMilli);
  for (let i = 1; i < series.length; i++) assert.ok(series[i]! - series[i - 1]! <= P.maxStepMilli && series[i]! >= series[i - 1]!);
  assert.ok(Math.max(...series) <= P.capMilli);
  assert.ok(series.at(-1)! >= P.capMilli - 2 * P.hysteresisMilli, "settles just under the cap");
  assert.equal(computeSurge(P.capMilli, windows(10, 500, 1), P).multiplierMilli, P.capMilli);
  assert.equal(computeSurge(9_000, windows(10, 500, 1), P).multiplierMilli, P.capMilli, "a stored value above the cap is clamped");
});

test("after the spike it decays step by step back to exactly x1.0 (hysteresis does not stick)", () => {
  const down = run(20, 5, 20, P.capMilli);
  for (let i = 1; i < down.length; i++) assert.ok(down[i - 1]! - down[i]! <= P.maxStepMilli && down[i]! <= down[i - 1]!);
  assert.equal(down.at(-1), 1000);
});

test("changes inside the hysteresis band are ignored, so the price does not flap", () => {
  // raw (5+2)/(4+2) -> 1.083; EMA from 1.10 moves by 0.008 -> ignored.
  assert.equal(computeSurge(1100, windows(10, 5, 4), P).multiplierMilli, 1100);
});

test("eligibility at a window's end uses the status before a later change", () => {
  assert.equal(statusAt(true, 100, 50), false, "went online after t");
  assert.equal(statusAt(true, 100, 150), true);
  assert.equal(statusAt(false, undefined, 150), false);
  const fresh: DriverState = { c: "a", r: "bursa", f: 9_000 };
  assert.equal(isSupplyAt(fresh, 10_000, 30_000), true, "no fleet event yet: GPS implies online");
  assert.equal(isSupplyAt({ ...fresh, o: 0, oa: 5_000 }, 10_000, 30_000), false, "offline before the end");
  assert.equal(isSupplyAt({ ...fresh, o: 0, oa: 12_000 }, 10_000, 30_000), true, "went offline after the end");
  assert.equal(isSupplyAt({ ...fresh, h: { r1: 3 }, ba: 8_000 }, 10_000, 30_000), false, "held by a ride");
  assert.equal(isSupplyAt({ ...fresh, h: { r1: 3 }, ba: 11_000 }, 10_000, 30_000), true, "reserved after the end");
  assert.equal(isSupplyAt({ ...fresh, f: 1_000 }, 40_000, 30_000), false, "stale fix");
  assert.equal(isSupplyAt({ ...fresh, m: 1 }, 10_000, 30_000), false, "mock location");
});

test("distinct counts: a driver once, in the cell of its latest fix; a ride once however often requested", () => {
  const drivers: DriverState[] = [
    { c: "cellB", r: "bursa", f: 29_000 }, // moved from cellA to cellB inside the window: only cellB
    { c: "cellA", r: "bursa", f: 25_000, k: "STANDARD" },
  ];
  const rides: DemandState[] = [
    { c: "cellA", r: "bursa", k: "STANDARD", q: 1_000 }, // still searching
    { c: "cellA", r: "bursa", k: "STANDARD", q: 2_000, e: 5_000 }, // assigned before the window
    { c: "cellA", r: "bursa", k: "STANDARD", q: 12_000, e: 20_000 }, // searched during the window
    { c: "cellA", r: "bursa", k: "STANDARD", q: 31_000 }, // requested after the window
    { e: 15_000 }, // an end without a request (pre-Faz 6 event): never counted
  ];
  const cells = aggregateWindow(drivers, rides, 10_000, 30_000, 30_000);
  assert.deepEqual(cells.get("STANDARD|cellA"), { regionId: "bursa", category: "STANDARD", cell: "cellA", demand: 2, supply: 1 });
  assert.deepEqual(cells.get("STANDARD|cellB"), { regionId: "bursa", category: "STANDARD", cell: "cellB", demand: 0, supply: 1 });
  assert.equal(cells.size, 2);
});
