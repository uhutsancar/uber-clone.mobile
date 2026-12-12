// `npm run perf:bench` (docs/spec/06 §18.2 "indexed dataset"): nearby candidate search on
// a synthetic, clearly labelled 100K-driver dataset over three test regions, on the
// disposable test PostGIS and Redis. Never run against a real database.
//   1. bulk-loads presence + snapshots, then times the real live-index rebuild from PostGIS;
//   2. checks every sequential query against a brute-force oracle (all matchable drivers,
//      exact haversine) and samples a PostGIS KNN cross-check;
//   3. reports p50/p95/p99 per scenario (dense hotspot, uniform, region boundary, other
//      city, busy cluster) and the throughput at a fixed concurrency;
//   4. prints EXPLAIN (ANALYZE, BUFFERS) of the hot location queries at this size.
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import { compileZone, haversineMeters, marketCell, pointToS2Token } from "@uber-clone/geo";
import { intFromEnv } from "@uber-clone/service-kit";
import { Redis } from "ioredis";

import { loadMarketplaceConfig } from "../../../services/marketplace/src/config.ts";
import { shardKeys, shardOf } from "../../../services/marketplace/src/location/keys.ts";
import { createLiveIndex } from "../../../services/marketplace/src/location/live-index.ts";
import { createNearbySearch, type NearbyResult } from "../../../services/marketplace/src/location/nearby.ts";
import { loadZones } from "../../../services/marketplace/src/location/repository.ts";
import { defineScripts } from "../../../services/marketplace/src/location/scripts.ts";
import { createTestDatabase } from "../test/harness.ts";

const env = process.env;
const DRIVERS = intFromEnv(env, "BENCH_DRIVERS", 100_000, 1_000, 500_000);
const SEQUENTIAL = intFromEnv(env, "BENCH_QUERIES", 2_000, 100, 50_000);
const CONCURRENT = intFromEnv(env, "BENCH_CONCURRENT_QUERIES", 10_000, 100, 200_000);
const CONCURRENCY = intFromEnv(env, "BENCH_CONCURRENCY", 32, 1, 512);
const MATCH_LIMIT = 10;
const MATCH_FRESH_SEC = 20;

// Bench config: driver hashes outlive the run (no GPS refresh here); everything else default.
const config = loadMarketplaceConfig({ ...env, LIVE_HASH_TTL_SECONDS: "3600" });
const db = await createTestDatabase("bench", ["location"]);
const redis = new Redis({ host: env.TEST_REDIS_HOST ?? "test-redis", password: env.TEST_REDIS_PASSWORD ?? "test", db: 9, maxRetriesPerRequest: 1 });
await redis.flushdb();
defineScripts(redis);
/** Redis' own per-command time (INFO commandstats) for one phase of the bench. */
const redisStatsReset = () => redis.config("RESETSTAT");
async function redisStats() {
  const out: Record<string, { calls: number; usecPerCall: number; totalMs: number }> = {};
  for (const line of (await redis.info("commandstats")).split("\n")) {
    const m = /^cmdstat_(\w+):calls=(\d+),usec=(\d+),usec_per_call=([\d.]+)/.exec(line.trim());
    if (m && Number(m[3]) > 1_000) out[m[1]!] = { calls: Number(m[2]), usecPerCall: Number(m[4]), totalMs: Math.round(Number(m[3]) / 1000) };
  }
  return out;
}

// --- regions: Bursa (migration 0016) plus two labelled test zones ---
await db.admin.query(
  `INSERT INTO location.service_zones (region_id, name, geometry) VALUES
   ('bench-east', 'bench-east', ST_GeomFromText('MULTIPOLYGON(((29.25 40.12, 29.5 40.12, 29.5 40.3, 29.25 40.3, 29.25 40.12)))', 4326)::geography),
   ('bench-ankara', 'bench-ankara', ST_GeomFromText('MULTIPOLYGON(((32.6 39.8, 33.0 39.8, 33.0 40.05, 32.6 40.05, 32.6 39.8)))', 4326)::geography)`,
);
const zones = (await loadZones(db.pools.location)).map((zone) => compileZone(zone));

// --- dataset (deterministic) ---
let seed = 0xbe4c;
const random = () => ((seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff) / 0x7fffffff);
const around = (lat: number, lon: number, meters: number) => {
  const r = meters * Math.sqrt(random());
  const t = random() * 2 * Math.PI;
  return { lat: lat + (r * Math.cos(t)) / 111_320, lon: lon + (r * Math.sin(t)) / (111_320 * Math.cos((lat * Math.PI) / 180)) };
};
const HOTSPOT = { lat: 40.1885, lon: 29.061 };
const CLUSTER = { lat: 40.21, lon: 29.0 };
type Place = { lat: number; lon: number; region: string };
function place(i: number): Place & { busy: boolean } {
  const bucket = i % 100;
  if (bucket < 45) return { lat: 40.14 + random() * 0.13, lon: 28.82 + random() * 0.42, region: "bursa", busy: false };
  if (bucket < 60) return { ...around(HOTSPOT.lat, HOTSPOT.lon, 800), region: "bursa", busy: false };
  if (bucket < 65) return { lat: 40.14 + random() * 0.14, lon: 29.235 + random() * 0.015, region: "bursa", busy: false };
  if (bucket < 75) return { lat: 40.14 + random() * 0.14, lon: 29.25 + random() * 0.24, region: "bench-east", busy: false };
  if (bucket < 95) return { lat: 39.82 + random() * 0.21, lon: 32.62 + random() * 0.36, region: "bench-ankara", busy: false };
  // Busy cluster (an event venue): every driver within 150 m is on a trip.
  const inner = bucket < 97;
  return { ...around(CLUSTER.lat, CLUSTER.lon, inner ? 150 : 1_500), region: "bursa", busy: inner };
}

interface Driver {
  id: string;
  lat: number;
  lon: number;
  region: string;
  online: boolean;
  busy: boolean;
  category: string;
  ageSec: number;
}
const drivers: Driver[] = [];
for (let i = 0; i < DRIVERS; i++) {
  const p = place(i);
  const roll = random();
  drivers.push({
    id: randomUUID(),
    lat: p.lat,
    lon: p.lon,
    region: p.region,
    online: roll >= 0.04,
    busy: p.busy || (roll >= 0.04 && roll < 0.11),
    category: random() < 0.92 ? "STANDARD" : "XL",
    // 2% are older than the matching freshness (20 s) but still on the browse map.
    ageSec: random() < 0.02 ? 25 : random() * 4,
  });
}
// Outside the zone polygon means outside the index: keep the oracle on indexed drivers only.
const indexed = drivers.filter((d) => zones.some((zone) => zone.regionId === d.region));

const load = performance.now();
for (let start = 0; start < indexed.length; start += 5_000) {
  const page = indexed.slice(start, start + 5_000);
  await db.admin.query(
    `INSERT INTO location.driver_presence (driver_id, eligibility, online, session_id, session_generation, category, seats, fleet_version, busy_ride_id)
     SELECT id, 'ELIGIBLE', online, gen_random_uuid(), 1, category, 4, 1, CASE WHEN busy THEN gen_random_uuid() END
     FROM unnest($1::uuid[], $2::bool[], $3::text[], $4::bool[]) AS t(id, online, category, busy)`,
    [page.map((d) => d.id), page.map((d) => d.online), page.map((d) => d.category), page.map((d) => d.busy)],
  );
  await db.admin.query(
    `INSERT INTO location.driver_location_snapshots
       (driver_id, region_id, latitude, longitude, session_id, session_generation, sequence, observed_at, received_at, accuracy_m, h3_cell, s2_token)
     SELECT t.id, t.region, t.lat, t.lon, p.session_id, 1, 1, now(), now(), 8, t.h3, t.s2
     FROM unnest($1::uuid[], $2::text[], $3::float8[], $4::float8[], $5::text[], $6::text[]) AS t(id, region, lat, lon, h3, s2)
     JOIN location.driver_presence p ON p.driver_id = t.id`,
    [
      page.map((d) => d.id),
      page.map((d) => d.region),
      page.map((d) => d.lat),
      page.map((d) => d.lon),
      page.map((d) => marketCell(d.lat, d.lon)),
      page.map((d) => pointToS2Token(d.lat, d.lon)),
    ],
  );
}
// One reference time for the whole run: ages are relative to T0, the search clock runs at T0+1 s.
const T0 = Date.now();
for (let start = 0; start < indexed.length; start += 10_000) {
  const page = indexed.slice(start, start + 10_000);
  await db.admin.query(
    `UPDATE location.driver_location_snapshots s
     SET received_at = to_timestamp($1 / 1000.0) - make_interval(secs => t.age), observed_at = to_timestamp($1 / 1000.0) - make_interval(secs => t.age)
     FROM unnest($2::uuid[], $3::float8[]) AS t(id, age) WHERE s.driver_id = t.id`,
    [T0, page.map((d) => d.id), page.map((d) => d.ageSec)],
  );
}
await db.admin.query("ANALYZE location.driver_presence; ANALYZE location.driver_location_snapshots");
const loadSec = (performance.now() - load) / 1000;

let shift = 0;
const clock = () => Date.now() - shift;
const atT0 = () => (shift = Date.now() - (T0 + 1_000));
atT0();
const index = createLiveIndex({ redis, pool: db.pools.location, config, now: clock });
const search = createNearbySearch({ redis, index, zones: () => zones, config, now: clock });

// Concurrent, as marketplace main rebuilds its regions (perRegion = Promise.all).
await redisStatsReset();
atT0();
const rebuild: Record<string, number> = {};
await Promise.all(
  ["bursa", "bench-east", "bench-ankara"].map(async (region) => {
    const started = performance.now();
    const outcome = await index.ensureReady(region);
    rebuild[region] = Math.round(performance.now() - started);
    if (outcome !== "rebuilt") throw new Error(`rebuild of ${region}: ${outcome}`);
  }),
);
const rebuildRedis = await redisStats();
const geoMembers = Object.fromEntries(
  await Promise.all(["bursa", "bench-east", "bench-ankara"].map(async (r) => [r, await redis.zcard(shardKeys(shardOf(r)).geo)] as const)),
);

// --- oracle: every matchable indexed driver, exact distance, the search's ordering ---
const maxRadius = config.nearby.radiiM.at(-1)!;
function oracle(lat: number, lon: number, category: string, limit: number, freshSec: number) {
  return indexed
    .filter((d) => d.online && !d.busy && d.category === category && d.ageSec <= freshSec - 1)
    .map((d) => ({ id: d.id, distanceM: haversineMeters({ lat, lon }, { lat: d.lat, lon: d.lon }) }))
    .filter((d) => d.distanceM <= maxRadius)
    .sort((a, b) => a.distanceM - b.distanceM || (a.id < b.id ? -1 : 1))
    .slice(0, limit);
}

type Scenario = "hotspot" | "uniform" | "boundary" | "other_city" | "busy_cluster" | "xl_uniform";
function queryPoint(i: number): { scenario: Scenario; lat: number; lon: number; category: string } {
  const bucket = i % 20;
  const at = (scenario: Scenario, p: { lat: number; lon: number }, category = "STANDARD") => ({ scenario, ...p, category });
  if (bucket < 5) return at("hotspot", around(HOTSPOT.lat, HOTSPOT.lon, 600));
  if (bucket < 10) return at("uniform", { lat: 40.15 + random() * 0.1, lon: 28.85 + random() * 0.35 });
  if (bucket < 13) return at("boundary", { lat: 40.15 + random() * 0.1, lon: 29.24 + random() * 0.02 });
  if (bucket < 16) return at("other_city", { lat: 39.84 + random() * 0.17, lon: 32.65 + random() * 0.3 });
  if (bucket < 18) return at("busy_cluster", around(CLUSTER.lat, CLUSTER.lon, 50));
  // A minority category (8% of drivers) in a dense area.
  return at("xl_uniform", around(HOTSPOT.lat, HOTSPOT.lon, 1_500), "XL");
}

const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
};
const stats = (values: number[]) => ({
  n: values.length,
  p50: +percentile(values, 50).toFixed(2),
  p95: +percentile(values, 95).toFixed(2),
  p99: +percentile(values, 99).toFixed(2),
  max: +Math.max(...values).toFixed(2),
});

// --- 1. sequential queries, each checked against the oracle (default radii, then an alternative) ---
async function sequential(run: typeof search, label: string) {
  seed = 0x5eed;
  const latency: Record<string, number[]> = {};
  const mismatches: Record<string, number> = {};
  const short: Record<string, number> = {};
  const examples: object[] = [];
  let rounds = 0;
  await redisStatsReset();
  for (let i = 0; i < SEQUENTIAL; i++) {
    const q = queryPoint(i);
    atT0();
    const started = performance.now();
    const result: NearbyResult = await run({ lat: q.lat, lon: q.lon, category: q.category, limit: MATCH_LIMIT, freshSec: MATCH_FRESH_SEC });
    (latency[q.scenario] ??= []).push(performance.now() - started);
    rounds += result.rounds;
    const expected = oracle(q.lat, q.lon, q.category, MATCH_LIMIT, MATCH_FRESH_SEC);
    const got = new Set(result.candidates.map((c) => c.driverId));
    // GEO positions are 52-bit geohashes (< 1 m error): a tie within 2 m of the last place may swap.
    const edge = expected.at(-1)?.distanceM ?? 0;
    const missing = expected.filter((e) => !got.has(e.id) && e.distanceM < edge - 2);
    if (result.candidates.length < expected.length) short[q.scenario] = (short[q.scenario] ?? 0) + 1;
    if (missing.length > 0) {
      mismatches[q.scenario] = (mismatches[q.scenario] ?? 0) + 1;
      if (examples.length < 4) {
        const d = indexed.find((x) => x.id === missing[0]!.id)!;
        examples.push({
          scenario: q.scenario,
          expected: expected.length,
          got: result.candidates.length,
          rounds: result.rounds,
          missing: { distanceM: Math.round(missing[0]!.distanceM), region: d.region, ageSec: +d.ageSec.toFixed(1), inGeo: (await redis.geopos(shardKeys(shardOf(d.region)).geo, d.id))[0] !== null },
        });
      }
    }
  }
  const report = {
    label,
    perScenario: Object.fromEntries(Object.entries(latency).map(([k, v]) => [k, stats(v)])),
    all: stats(Object.values(latency).flat()),
    meanRounds: +(rounds / SEQUENTIAL).toFixed(2),
    oracleMismatches: mismatches,
    shorterThanOracle: short,
    examples,
    redis: await redisStats(),
  };
  console.log(JSON.stringify(report));
  return report;
}
// The pre-6C default, kept as the comparison.
const ALT_RADII = env.BENCH_ALT_RADII ?? "1000,2000,4000,8000";
const altConfig = loadMarketplaceConfig({ ...env, LIVE_HASH_TTL_SECONDS: "3600", NEARBY_RADII_M: ALT_RADII });
const defaultRun = await sequential(search, `radii ${config.nearby.radiiM.join(",")}`);
const altSearch = createNearbySearch({ redis, index, zones: () => zones, config: altConfig, now: clock });
const altRun = await sequential(altSearch, `radii ${ALT_RADII}`);

// --- 2. PostGIS cross-check (sample): same filters, KNN on the GiST index ---
const KNN = `
  SELECT s.driver_id FROM location.driver_location_snapshots s
  JOIN location.driver_presence p ON p.driver_id = s.driver_id
  WHERE p.online AND p.busy_ride_id IS NULL AND p.eligibility = 'ELIGIBLE' AND p.category = $3::text
    AND s.received_at >= to_timestamp($4::float8 / 1000.0)
    AND ST_DWithin(s.location, ST_MakePoint($2::float8, $1::float8)::geography, $5::float8)
  ORDER BY s.location <-> ST_MakePoint($2::float8, $1::float8)::geography
  LIMIT $6::int`;
let postgisAgree = 0;
const postgisSample = 200;
for (let i = 0; i < postgisSample; i++) {
  const q = queryPoint(i);
  const { rows } = await db.admin.query<{ driver_id: string }>(KNN, [q.lat, q.lon, q.category, T0 + 1_000 - MATCH_FRESH_SEC * 1_000, maxRadius, MATCH_LIMIT]);
  const expected = oracle(q.lat, q.lon, q.category, MATCH_LIMIT, MATCH_FRESH_SEC);
  const edge = expected.at(-1)?.distanceM ?? 0;
  const got = new Set(rows.map((r) => r.driver_id));
  if (expected.every((e) => got.has(e.id) || e.distanceM >= edge - 2)) postgisAgree++;
}

// --- 3. throughput at fixed concurrency (no oracle in the loop), both radius configs ---
async function concurrent(run: typeof search) {
  seed = 0xc0c0;
  const latencies: number[] = [];
  let next = 0;
  await redisStatsReset();
  const wall = performance.now();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < CONCURRENT) {
        const q = queryPoint(next++);
        // The search clock stays at T0+1 s: the dataset gets no GPS refresh during the run.
        atT0();
        const started = performance.now();
        await run({ lat: q.lat, lon: q.lon, category: q.category, limit: MATCH_LIMIT, freshSec: MATCH_FRESH_SEC });
        latencies.push(performance.now() - started);
      }
    }),
  );
  const wallSec = (performance.now() - wall) / 1000;
  return { concurrency: CONCURRENCY, queries: CONCURRENT, qps: Math.round(CONCURRENT / wallSec), ...stats(latencies), redis: await redisStats() };
}
const concurrentDefault = await concurrent(search);
const concurrentAlt = await concurrent(altSearch);

// --- 4. query plans at this size ---
async function plan(label: string, sql: string, params: unknown[]) {
  const { rows } = await db.admin.query(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${sql}`, params);
  return { label, plan: rows.map((row) => row["QUERY PLAN"] as string) };
}
const sample = indexed.find((d) => d.online && d.region === "bursa")!;
const plans = [
  await plan("ingestion presence lookup (findPresence, per batch)", "SELECT * FROM location.driver_presence WHERE driver_id = ANY($1::uuid[])", [[sample.id]]),
  await plan(
    "live index rebuild page (liveSnapshotsPage, a middle page of bursa)",
    `SELECT p.driver_id, s.latitude, s.longitude,
            (SELECT r.reason FROM location.driver_risk_events r WHERE r.driver_id = p.driver_id AND r.session_id = p.session_id ORDER BY r.first_seen LIMIT 1) AS risk
     FROM location.driver_presence p JOIN location.driver_location_snapshots s ON s.driver_id = p.driver_id
     WHERE (p.online OR p.busy_ride_id IS NOT NULL) AND s.region_id = $1 AND s.received_at > to_timestamp($2 / 1000.0) - make_interval(secs => 30)
       AND p.driver_id > $3::uuid AND s.driver_id > $3::uuid
     ORDER BY p.driver_id LIMIT 1000`,
    ["bursa", T0, "80000000-0000-0000-0000-000000000000"],
  ),
  await plan("PostGIS KNN cross-check (hotspot)", KNN, [HOTSPOT.lat, HOTSPOT.lon, "STANDARD", T0 + 1_000 - MATCH_FRESH_SEC * 1_000, maxRadius, MATCH_LIMIT]),
];

const report = {
  dataset: { generated: DRIVERS, indexed: indexed.length, regions: geoMembers, loadSec: +loadSec.toFixed(1), rebuildMs: rebuild, rebuildRedis },
  config: { radiiM: config.nearby.radiiM, rawCount: config.nearby.rawCount, budgetMs: config.nearby.budgetMs, limit: MATCH_LIMIT, freshSec: MATCH_FRESH_SEC },
  sequential: { default: defaultRun.all, alternative: { radii: ALT_RADII, ...altRun.all } },
  postgisCrossCheck: { agree: postgisAgree, of: postgisSample },
  concurrent: { default: concurrentDefault, alternative: { radii: ALT_RADII, ...concurrentAlt } },
};
console.log(JSON.stringify(report, null, 2));
for (const { label, plan: lines } of plans) console.log(`\n--- ${label}\n${lines.join("\n")}`);

await redis.flushdb();
redis.disconnect();
await db.drop();
// Gate: every STANDARD scenario equals the oracle, and PostGIS agrees. The minority-category
// scenario is reported, not gated: past 8x the raw window the search stops reading deeper
// (a bounded cost), so in an extreme hotspot it can return fewer XL drivers than exist.
const failed = Object.keys(defaultRun.oracleMismatches).some((scenario) => scenario !== "xl_uniform") || postgisAgree < postgisSample;
process.exit(failed ? 1 : 0);
