import assert from "node:assert/strict";
import { test } from "node:test";

import type { GpsPoint } from "@uber-clone/contracts";

import { loadMarketplaceConfig } from "../src/config.ts";
import { costOf, rankCandidates, type CandidateSignals } from "../src/dispatch/scoring.ts";
import { retryDelayMs } from "../src/dispatch/worker.ts";
import { checkPoint } from "../src/location/ingestion.ts";
import { shardKeys, shardOf } from "../src/location/keys.ts";

const config = loadMarketplaceConfig({});
const scale = { etaCapSec: 900, distanceCapM: 8_000, idleCapSec: 1_800, freshSec: 20 };
const NOW = Date.parse("2026-12-11T10:00:00.000Z");

function point(overrides: Partial<GpsPoint> = {}): GpsPoint {
  return {
    eventId: "0193a0a0-0000-7000-8000-000000000001",
    sequence: 1,
    observedAt: new Date(NOW - 1_000).toISOString(),
    latitude: 40.2,
    longitude: 29.0,
    accuracyM: 10,
    ...overrides,
  };
}

test("GPS checks: range, Mercator limit, accuracy, clock drift and age", () => {
  const gps = config.gps;
  assert.deepEqual(checkPoint(point(), NOW, gps), { ok: true });
  assert.deepEqual(checkPoint(point({ latitude: 0, longitude: 0 }), NOW, gps), { ok: true }, "0,0 is a valid coordinate");
  assert.deepEqual(checkPoint(point({ latitude: 91 }), NOW, gps), { ok: false, reason: "out_of_range" });
  assert.deepEqual(checkPoint(point({ longitude: -180.0001 }), NOW, gps), { ok: false, reason: "out_of_range" });
  assert.deepEqual(checkPoint(point({ latitude: Number.NaN }), NOW, gps), { ok: false, reason: "out_of_range" });
  assert.deepEqual(checkPoint(point({ latitude: 85.06 }), NOW, gps), { ok: false, reason: "outside_geo_index" });
  assert.deepEqual(checkPoint(point({ latitude: -85.0511 }), NOW, gps), { ok: true });
  assert.deepEqual(checkPoint(point({ accuracyM: -1 }), NOW, gps), { ok: false, reason: "invalid_accuracy" });
  assert.deepEqual(checkPoint(point({ accuracyM: Number.POSITIVE_INFINITY }), NOW, gps), { ok: false, reason: "invalid_accuracy" });
  assert.deepEqual(checkPoint(point({ accuracyM: 5_000 }), NOW, gps), { ok: false, reason: "invalid_accuracy" });
  assert.deepEqual(checkPoint(point({ observedAt: new Date(NOW + 31_000).toISOString() }), NOW, gps), { ok: false, reason: "clock_ahead" });
  assert.deepEqual(checkPoint(point({ observedAt: new Date(NOW + 29_000).toISOString() }), NOW, gps), { ok: true });
  assert.deepEqual(checkPoint(point({ observedAt: new Date(NOW - 121_000).toISOString() }), NOW, gps), { ok: false, reason: "too_old" });
});

test("cost terms are clamped and weighted 0.65/0.15/0.10/0.10", () => {
  const best: CandidateSignals = { driverId: "a", etaSec: 0, distanceM: 0, idleSec: 1_800, locationAgeSec: 0 };
  const worst: CandidateSignals = { driverId: "b", etaSec: 5_000, distanceM: 50_000, idleSec: 0, locationAgeSec: 999 };
  assert.equal(costOf(best, scale), 0);
  assert.equal(Number(costOf(worst, scale).toFixed(10)), 1);
  assert.equal(Number(costOf({ ...best, etaSec: 450 }, scale).toFixed(10)), 0.325);
  assert.equal(Number(costOf({ ...best, etaSec: null }, scale).toFixed(10)), 0.65, "no ETA counts as the worst ETA");
});

test("ranking prefers ETA over straight-line distance and is stable", () => {
  const near: CandidateSignals = { driverId: "c1", etaSec: 600, distanceM: 800, idleSec: 60, locationAgeSec: 2 };
  const fast: CandidateSignals = { driverId: "c2", etaSec: 180, distanceM: 2_500, idleSec: 60, locationAgeSec: 2 };
  assert.deepEqual(rankCandidates([near, fast], scale).map((candidate) => candidate.driverId), ["c2", "c1"]);

  // Equal cost: longer idle first, then driver id.
  const twinA: CandidateSignals = { driverId: "b-driver", etaSec: 300, distanceM: 1_000, idleSec: 2_000, locationAgeSec: 1 };
  const twinB: CandidateSignals = { ...twinA, driverId: "a-driver" };
  const twinC: CandidateSignals = { ...twinA, driverId: "c-driver", idleSec: 3_000 };
  const order = (input: CandidateSignals[]) => rankCandidates(input, scale).map((candidate) => candidate.driverId);
  assert.deepEqual(order([twinA, twinB, twinC]), ["c-driver", "a-driver", "b-driver"]);
  assert.deepEqual(order([twinC, twinB, twinA]), ["c-driver", "a-driver", "b-driver"]);
});

test("retry delay grows and is bounded", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 9].map(retryDelayMs), [1_000, 2_000, 4_000, 8_000, 10_000, 10_000]);
});

test("every key of a shard shares one hash tag (one cluster slot per Lua script)", () => {
  const keys = shardKeys(shardOf("bursa"));
  const tagged = [keys.geo, keys.fresh, keys.supply, keys.ready, keys.driver("d1"), keys.demand(0)];
  for (const key of tagged) assert.match(key, /\{bursa-0\}/);
});

test("config rejects unordered nearby radii", () => {
  assert.throws(() => loadMarketplaceConfig({ NEARBY_RADII_M: "2000,1000" }));
  assert.deepEqual(loadMarketplaceConfig({ NEARBY_RADII_M: "500,1500" }).nearby.radiiM, [500, 1_500]);
  assert.deepEqual(loadMarketplaceConfig({}).nearby.radiiM, [500, 1_000, 2_000, 4_000, 8_000]);
  assert.equal(loadMarketplaceConfig({}).gps.ackTimeoutMs, 2_000);
  assert.throws(() => loadMarketplaceConfig({ NEARBY_RADII_M: "100,200,300,400,500,600" }));
});
