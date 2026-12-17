// The analytics worker against a real Kafka broker, Redis and PostGIS
// (test profile). Events go through real topics and stream consumers; windows
// are closed with a controlled clock so every boundary is deterministic.
// Checked: distinct demand/supply (retries, duplicate deliveries and GPS
// message counts do not inflate), H3 boundary movement, late/out-of-order
// events, cancellation correction, replay after a consumer restart and a
// state rebuild from Kafka offsets, the lag guard, bounded surge in quotes,
// stale-aggregate fallback to the base policy and immutable quotes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { isDeepStrictEqual } from "node:util";

import type { EventEnvelope, GpsTelemetry } from "@uber-clone/contracts";
import { marketCell, pointToS2Token } from "@uber-clone/geo";
import { createProducer, createStreamConsumer, type Producer, type StreamConsumer, type StreamMessage } from "@uber-clone/kafka";
import { Redis } from "ioredis";

import { createFleetHandler, createGpsHandler, createRideHandler, type HandlerDeps } from "../../../services/analytics/src/consumers.ts";
import { SANDBOX_SURGE_POLICY } from "../../../services/analytics/src/domain/surge.ts";
import { createLagMonitor } from "../../../services/analytics/src/lag.ts";
import { createRebuild } from "../../../services/analytics/src/rebuild.ts";
import { createAnalyticsMetrics } from "../../../services/analytics/src/metrics.ts";
import { KEYS, defineAnalyticsScripts } from "../../../services/analytics/src/store.ts";
import { createWindowJob, type WindowConfig } from "../../../services/analytics/src/window-job.ts";
import { createQuoteService } from "../../../services/routing-pricing/src/application/quotes.ts";
import type { RouteProvider } from "../../../services/routing-pricing/src/domain/route.ts";
import { createSurgeReader } from "../../../services/routing-pricing/src/infrastructure/surge-reader.ts";
import { createTestDatabase } from "./harness.ts";
import { createTopics, kafka, memoryLog, waitFor } from "./kafka-harness.ts";

const run = Date.now().toString(36);
const TOPICS = { gps: `it-analytics.${run}.gps`, rides: `it-analytics.${run}.rides`, fleet: `it-analytics.${run}.fleet` };
const WINDOW = 30_000;
const config: WindowConfig = { windowMs: WINDOW, latenessMs: 10_000, freshnessMs: 30_000, rollingWindows: 10, pruneAfterMs: 3_600_000, policy: SANDBOX_SURGE_POLICY };
/** Two positions in neighbouring H3 market cells of the Bursa zone. */
const A = { lat: 40.2, lon: 29.06 };
const B = { lat: 40.2, lon: 29.08 };
const CELL_A = marketCell(A.lat, A.lon);
const CELL_B = marketCell(B.lat, B.lon);

const clock = { now: Math.floor(Date.now() / WINDOW) * WINDOW - 20 * WINDOW };
let redis: Redis;
let producer: Producer;
let healthy = true;
const metrics = createAnalyticsMetrics();
let closedUntil = 0;
const deps = (): HandlerDeps => ({ redis, metrics, closedUntil: () => closedUntil, now: () => clock.now });
const job = () => createWindowJob({ redis, config, metrics, isHealthy: () => healthy, now: () => clock.now });
const consumers: StreamConsumer[] = [];
let db: Awaited<ReturnType<typeof createTestDatabase>>;

before(async () => {
  assert.notEqual(CELL_A, CELL_B, "fixture positions are in different cells");
  redis = new Redis({ host: process.env.TEST_REDIS_HOST ?? "test-redis", password: process.env.TEST_REDIS_PASSWORD ?? "test", db: 7, maxRetriesPerRequest: 1 });
  await redis.flushdb();
  defineAnalyticsScripts(redis);
  await createTopics([
    [TOPICS.gps, 3],
    [TOPICS.rides, 3],
    [TOPICS.fleet, 3],
  ]);
  producer = createProducer(kafka);
  await producer.connect();
  db = await createTestDatabase("analytics", ["pricing"]);
});

after(async () => {
  await Promise.all(consumers.map((consumer) => consumer.stop()));
  await producer?.disconnect();
  redis?.disconnect();
  await db?.drop();
});

function fix(driverId: string, at: number, where = A, extra: Partial<GpsTelemetry> = {}): GpsTelemetry {
  return {
    eventId: randomUUID(),
    driverId,
    sessionId: "00000000-0000-4000-8000-000000000001",
    sessionGeneration: 1,
    sequence: at,
    observedAt: new Date(at).toISOString(),
    receivedAt: new Date(at).toISOString(),
    latitude: where.lat,
    longitude: where.lon,
    accuracyM: 8,
    speedMps: null,
    headingDeg: null,
    mocked: false,
    regionId: "bursa",
    s2Token: pointToS2Token(where.lat, where.lon),
    h3Cell: marketCell(where.lat, where.lon),
    ...extra,
  };
}

function rideEvent(eventType: string, rideId: string, version: number, at: number, payload: Record<string, unknown> = {}): EventEnvelope {
  return {
    eventId: randomUUID(),
    eventType,
    schemaVersion: 1,
    aggregateType: "ride",
    aggregateId: rideId,
    aggregateVersion: version,
    occurredAt: new Date(at).toISOString(),
    producer: "ride-service",
    correlationId: `it-analytics-${rideId}`,
    causationId: null,
    regionId: "bursa",
    payload: { rideId, state: "SEARCHING", ...payload },
  };
}

const requested = (rideId: string, at: number, cell = CELL_A) =>
  rideEvent("RideRequested", rideId, 2, at, { riderId: randomUUID(), category: "STANDARD", regionId: "bursa", pickupCell: cell });

function fleetEvent(driverId: string, online: boolean, version: number, at: number): EventEnvelope {
  return {
    eventId: randomUUID(),
    eventType: "DriverOnlineChanged",
    schemaVersion: 1,
    aggregateType: "driver",
    aggregateId: driverId,
    aggregateVersion: version,
    occurredAt: new Date(at).toISOString(),
    producer: "driver-service",
    correlationId: `it-analytics-${driverId}`,
    causationId: null,
    regionId: null,
    payload: { driverId, eligibility: "ELIGIBLE", online, sessionId: online ? randomUUID() : null, sessionGeneration: version, category: "STANDARD", seats: 4 },
  };
}

let offset = 0;
const asMessage = (topic: string, key: string, value: object): StreamMessage => ({
  topic,
  partition: 0,
  offset: String(offset++),
  key: Buffer.from(key),
  value: Buffer.from(JSON.stringify(value)),
});

async function send(topic: string, messages: { key: string; value: object }[]) {
  await producer.send({ topic, messages: messages.map(({ key, value }) => ({ key, value: JSON.stringify(value) })) });
}

/** Closes the window that contains `at` (clock moved past its end + lateness). */
async function closeWindowOf(at: number) {
  const start = Math.floor(at / WINDOW) * WINDOW;
  clock.now = start + WINDOW + config.latenessMs + 1;
  const result = await job().closeDue();
  closedUntil = await job().closedUntil();
  return { result, start };
}

async function historyOf(cell: string) {
  const raw = await redis.hget(KEYS.history, `STANDARD|${cell}`);
  return raw ? (JSON.parse(raw) as { w: [number, number, number][]; m: number }) : null;
}

test("real Kafka: distinct demand and supply; duplicates, retries, GPS message counts and boundary moves do not inflate", async () => {
  const w0 = Math.floor(clock.now / WINDOW) * WINDOW + WINDOW;
  const [d1, d2] = [randomUUID(), randomUUID()];
  const [r1, r2] = [randomUUID(), randomUUID()];
  const duplicate = requested(r1, w0 + 1_000);
  await send(TOPICS.fleet, [
    { key: d1, value: fleetEvent(d1, true, 1, w0 - 60_000) },
    { key: d2, value: fleetEvent(d2, true, 1, w0 - 60_000) },
  ]);
  await send(TOPICS.gps, [
    ...[2_000, 5_000, 9_000, 12_000, 20_000].map((ms) => ({ key: d1, value: fix(d1, w0 + ms) })), // 5 messages, 1 driver
    { key: d2, value: fix(d2, w0 + 3_000, A) },
    { key: d2, value: fix(d2, w0 + 15_000, B) }, // crossed into cell B: counted only there
    { key: d2, value: fix(d2, w0 + 8_000, A) }, // out of order (older): ignored
  ]);
  await send(TOPICS.rides, [
    { key: r1, value: duplicate },
    { key: r1, value: duplicate }, // the same event delivered twice
    { key: r1, value: requested(r1, w0 + 4_000) }, // a repeated request of the same ride (retry)
    { key: r2, value: requested(r2, w0 + 6_000) },
    { key: r2, value: rideEvent("RideCancelled", r2, 3, w0 + 10_000) }, // cancelled inside the window: still demand here
  ]);

  clock.now = w0 + 25_000;
  const groups = [
    [TOPICS.gps, createGpsHandler],
    [TOPICS.rides, createRideHandler],
    [TOPICS.fleet, createFleetHandler],
  ] as const;
  for (const [topic, create] of groups) {
    const consumer = createStreamConsumer({ kafka, groupId: `it-analytics-${run}-${topic}`, topic, fromBeginning: true, handleBatch: create(deps()), log: memoryLog().log });
    consumers.push(consumer);
    void consumer.start();
  }
  await waitFor("all events applied", async () => {
    const demand = await redis.hgetall(KEYS.demand);
    const drivers = await redis.hgetall(KEYS.drivers);
    const d2State = drivers[d2] ? JSON.parse(drivers[d2]) : null;
    return demand[r2]?.includes('"e"') && d2State?.c === CELL_B && JSON.parse(drivers[d1] ?? "{}").f === w0 + 20_000 && Object.keys(demand).length === 2;
  });

  const { result } = await closeWindowOf(w0);
  assert.equal(result, "closed");
  assert.deepEqual((await historyOf(CELL_A))?.w.at(-1), [w0, 2, 1], "2 distinct rides, 1 driver (d2 left A)");
  assert.deepEqual((await historyOf(CELL_B))?.w.at(-1), [w0, 0, 1]);

  // Next window: the cancelled ride is gone, the open search remains; no fix is fresh at its end any more.
  const w1 = w0 + WINDOW;
  const { result: next } = await closeWindowOf(w1);
  assert.equal(next, "closed");
  assert.deepEqual((await historyOf(CELL_A))?.w.at(-1), [w1, 1, 0]);
});

test("replay: a restarted consumer and a full re-read of the topic change nothing (dedup by event id and event time)", async () => {
  const before = { drivers: await redis.hgetall(KEYS.drivers), demand: await redis.hgetall(KEYS.demand) };
  await Promise.all(consumers.splice(0).map((consumer) => consumer.stop()));
  // A brand-new group re-reads every message from offset 0, like a replay after an offset reset.
  const applied: number[] = [];
  for (const [topic, create] of [
    [TOPICS.gps, createGpsHandler],
    [TOPICS.rides, createRideHandler],
    [TOPICS.fleet, createFleetHandler],
  ] as const) {
    const handle = create(deps());
    const consumer = createStreamConsumer({
      kafka,
      groupId: `it-analytics-${run}-${topic}-replay`,
      topic,
      fromBeginning: true,
      handleBatch: async (messages) => {
        applied.push(messages.length);
        return handle(messages);
      },
      log: memoryLog().log,
    });
    consumers.push(consumer);
    void consumer.start();
  }
  await waitFor("replay read", async () => applied.reduce((sum, n) => sum + n, 0) >= 15);
  assert.deepEqual(await redis.hgetall(KEYS.drivers), before.drivers);
  assert.deepEqual(await redis.hgetall(KEYS.demand), before.demand);
});

test("state rebuild: after a loss of the Redis state, replaying from a timestamp offset restores the same state", async () => {
  const expected = { drivers: await redis.hgetall(KEYS.drivers), demand: await redis.hgetall(KEYS.demand) };
  await Promise.all(consumers.splice(0).map((consumer) => consumer.stop()));
  await redis.del(KEYS.drivers, KEYS.demand, KEYS.rideDriver, KEYS.epoch, KEYS.rebuild);
  for (const key of await redis.keys("{an}:seen:*")) await redis.del(key);
  const lag = createLagMonitor({ kafka, groups: [], maxLag: 0, log: memoryLog().log });
  const rebuild = createRebuild({ redis, lag, log: memoryLog().log });
  assert.equal(await rebuild.needed(), true);
  const from = Date.now() - 600_000;
  const plans = [];
  for (const [topic, create] of [
    [TOPICS.gps, createGpsHandler],
    [TOPICS.rides, createRideHandler],
    [TOPICS.fleet, createFleetHandler],
  ] as const) {
    const groupId = `it-analytics-${run}-${topic}`;
    const startAt = await rebuild.plan(groupId, topic, from);
    assert.ok(startAt.length > 0);
    plans.push({ groupId, topic, startAt, handleBatch: rebuild.track(groupId, create(deps())) });
  }
  // The groups already committed everything, yet nothing of the replay is applied: a crash here
  // must leave the state marked incomplete so the next start rebuilds again.
  assert.equal(await rebuild.complete(), false);
  assert.equal(await redis.exists(KEYS.epoch), 0);
  for (const { groupId, topic, startAt, handleBatch } of plans) {
    // startAt overrides the committed offsets once, as the worker does on rebuild.
    const consumer = createStreamConsumer({ kafka, groupId, topic, fromBeginning: false, handleBatch, log: memoryLog().log, startAt });
    consumers.push(consumer);
    void consumer.start();
  }
  // Field order inside the stored JSON may differ: compare the parsed state.
  const parsed = (hash: Record<string, string>) => Object.fromEntries(Object.entries(hash).map(([id, raw]) => [id, JSON.parse(raw)]));
  await waitFor("state rebuilt", async () =>
    isDeepStrictEqual(parsed(await redis.hgetall(KEYS.drivers)), parsed(expected.drivers)) &&
    isDeepStrictEqual(parsed(await redis.hgetall(KEYS.demand)), parsed(expected.demand)),
  );
  // Applied and committed up to the end seen at rebuild start: only now is the epoch written.
  try {
    await waitFor("rebuild complete", () => rebuild.complete());
    assert.equal(await redis.exists(KEYS.epoch), 1);
    assert.equal(await redis.exists(KEYS.rebuild), 0);
    assert.equal(await createRebuild({ redis, lag, log: memoryLog().log }).needed(), false);
  } finally {
    await lag.stop();
  }
});

test("late and future events: a closed window is final, the state still moves; far-future event times are refused", async () => {
  const closedStart = Number(await redis.get(KEYS.closed));
  const before = await historyOf(CELL_A);
  const r3 = randomUUID();
  const late = createRideHandler(deps());
  // Requested inside the already closed window: late, applied to the state only.
  await late([asMessage(TOPICS.rides, r3, requested(r3, closedStart + 2_000))]);
  assert.deepEqual(await historyOf(CELL_A), before, "the published window is not rewritten");
  assert.ok((await redis.hget(KEYS.demand, r3))?.includes(`"q":${closedStart + 2000}`));
  const d3 = randomUUID();
  await createGpsHandler(deps())([asMessage(TOPICS.gps, d3, fix(d3, clock.now + 3_600_000))]);
  assert.equal(await redis.hget(KEYS.drivers, d3), null, "a fix an hour in the future is not applied");
  // The late ride counts from the next window on (it is still searching).
  const { start } = await closeWindowOf(closedStart + WINDOW);
  assert.deepEqual((await historyOf(CELL_A))?.w.at(-1), [start, 2, 0]);
});

test("lag guard: while consumers lag, no window closes and the aggregates age out", async () => {
  healthy = false;
  const last = await redis.get(KEYS.closed);
  clock.now += WINDOW;
  assert.equal(await job().closeDue(), "blocked_lag");
  assert.equal(await redis.get(KEYS.closed), last);
  healthy = true;
});

const routes: RouteProvider = { source: "google_routes", computeRoute: async () => ({ distanceM: 10_000, durationSec: 900, polyline: null }) };

test("bounded surge reaches the quote; stale aggregates price at base; a quote never changes afterwards", async () => {
  await redis.flushdb();
  const surge = createSurgeReader({ redis, now: () => clock.now });
  const quotes = createQuoteService({ pool: db.pools.pricing, routes, surge, ttlSeconds: 120 });
  const rider = randomUUID();
  const request = { pickup: { lat: A.lat, lon: A.lon }, dropoff: { lat: 40.21, lon: 29.1 }, category: "STANDARD" as const };

  const baseQuote = await quotes.create(rider, request, "it-analytics");
  assert.equal(baseQuote.surgeMultiplier, 1);
  assert.equal(baseQuote.surgeVersion, null, "no analytics yet: base policy");

  // A sudden spike: 12 searching rides, one free driver, in cell A for consecutive windows.
  const driver = randomUUID();
  let start = Math.floor(clock.now / WINDOW) * WINDOW + WINDOW;
  const rides = createRideHandler(deps());
  await rides(Array.from({ length: 12 }, () => randomUUID()).map((id) => asMessage(TOPICS.rides, id, requested(id, start + 1_000))));
  const multipliers: number[] = [];
  for (let i = 0; i < 6; i++) {
    clock.now = start + 5_000;
    await createGpsHandler(deps())([asMessage(TOPICS.gps, driver, fix(driver, start + 5_000))]);
    assert.equal((await closeWindowOf(start)).result, "closed");
    multipliers.push(Number((await redis.hget(KEYS.surge(`STANDARD|${CELL_A}`), "m")) ?? 1000));
    start += WINDOW;
  }
  assert.deepEqual(multipliers.slice(0, SANDBOX_SURGE_POLICY.minWindows - 1), [1000, 1000, 1000], "cold start");
  assert.equal(multipliers[SANDBOX_SURGE_POLICY.minWindows - 1], 1000 + SANDBOX_SURGE_POLICY.maxStepMilli);
  for (let i = 1; i < multipliers.length; i++) assert.ok(multipliers[i]! - multipliers[i - 1]! <= SANDBOX_SURGE_POLICY.maxStepMilli);

  const surged = await quotes.create(rider, request, "it-analytics");
  const expected = multipliers.at(-1)!;
  assert.equal(surged.surgeMultiplier, expected / 1000);
  assert.match(surged.surgeVersion ?? "", /^surge-sandbox-2026-12-v1@/);
  const line = surged.breakdown.find((entry) => entry.code === "SURGE");
  assert.equal(line?.multiplierMilli, expected);
  assert.equal(surged.breakdown.reduce((sum, entry) => sum + entry.amountMinor, 0), surged.amountMinor);
  assert.equal(surged.amountMinor, baseQuote.amountMinor + line!.amountMinor);

  // The worker stops (no window closes): once the aggregates are stale, quotes use the base policy.
  clock.now += 3 * WINDOW + config.latenessMs;
  const stale = await quotes.create(rider, request, "it-analytics");
  assert.equal(stale.surgeMultiplier, 1);
  assert.equal(stale.surgeVersion, null);
  assert.equal(stale.amountMinor, baseQuote.amountMinor);

  // Immutable: the surged quote keeps its amount and version in the database.
  const { rows } = await db.admin.query("SELECT amount_minor, surge_version FROM pricing.fare_quotes WHERE id = $1", [surged.quoteId]);
  assert.deepEqual(rows[0], { amount_minor: String(surged.amountMinor), surge_version: surged.surgeVersion });
});

test("a down Redis gives the base policy, never a failed quote", async () => {
  const broken = new Redis({ host: "127.0.0.1", port: 1, lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0 });
  broken.on("error", () => undefined);
  const quotes = createQuoteService({ pool: db.pools.pricing, routes, surge: createSurgeReader({ redis: broken }), ttlSeconds: 120 });
  const quote = await quotes.create(randomUUID(), { pickup: { lat: A.lat, lon: A.lon }, dropoff: { lat: 40.21, lon: 29.1 }, category: "STANDARD" }, "it-analytics");
  assert.equal(quote.surgeMultiplier, 1);
  broken.disconnect();
});
