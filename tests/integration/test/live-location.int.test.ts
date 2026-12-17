// Live location against a real Kafka broker, Redis and PostGIS (test
// profile). Fleet presence travels driver outbox -> Kafka -> location inbox ->
// Redis; GPS travels ingestion (broker ack) -> location.gps.v1 -> projection ->
// Redis GEO + PostgreSQL snapshots. The nearby search is checked against a
// brute-force oracle and PostGIS, and a Redis loss must fail closed until the
// shard is rebuilt from PostgreSQL. Positions are deterministic test inputs.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { FLEET_EVENT_TYPES, FLEET_TOPIC, LOCATION_GPS_TOPIC, type EventEnvelope, type GpsPoint, type GpsTelemetry } from "@uber-clone/contracts";
import { withTransaction } from "@uber-clone/db";
import { compileZone, haversineMeters, marketCell, pointToS2Token, type CompiledZone } from "@uber-clone/geo";
import { createInboxConsumer, createOutboxRelay, createProducer, createStreamConsumer, type InboxConsumer, type Producer, type StreamConsumer } from "@uber-clone/kafka";
import { INTERNAL_TOKEN_HEADER, createInternalTokenSigner, createInternalTokenVerifier } from "@uber-clone/service-kit";
import type { FastifyInstance } from "fastify";
import { Redis } from "ioredis";

import { createDriverService, type DriverService } from "../../../services/driver/src/application/drivers.ts";
import { loadMarketplaceConfig } from "../../../services/marketplace/src/config.ts";
import { createFleetPresenceHandler, createGpsProjection, createRideHoldHandler } from "../../../services/marketplace/src/location/consumers.ts";
import { IngestionError, createIngestion } from "../../../services/marketplace/src/location/ingestion.ts";
import { pointerKey, shardKeys } from "../../../services/marketplace/src/location/keys.ts";
import { createLiveIndex, type LiveIndex } from "../../../services/marketplace/src/location/live-index.ts";
import { LocationIndexNotReadyError, createNearbySearch, type NearbySearch } from "../../../services/marketplace/src/location/nearby.ts";
import { loadZones } from "../../../services/marketplace/src/location/repository.ts";
import { defineScripts } from "../../../services/marketplace/src/location/scripts.ts";
import { buildMarketplaceApp } from "../../../services/marketplace/src/presentation/http.ts";
import { call, createTestDatabase, listen } from "./harness.ts";
import { createTopics, kafka, memoryLog, readTopic, waitFor } from "./kafka-harness.ts";

const run = Date.now().toString(36);
const REGION = "bursa";
const SHARD = shardKeys("bursa-0");
/** Inside the seeded Bursa zone; every test position is within 8 km of it and inside the polygon. */
const CENTER = { lat: 40.2, lon: 29.06 };
const config = loadMarketplaceConfig({});

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let drivers: DriverService;
let redis: Redis;
let producer: Producer;
let zones: CompiledZone[] = [];
let index: LiveIndex;
let search: NearbySearch;
let marketplaceUrl: string;
let signGateway: Awaited<ReturnType<typeof createInternalTokenSigner>>;
const apps: FastifyInstance[] = [];
const consumers: (InboxConsumer | StreamConsumer)[] = [];
let relay: ReturnType<typeof createOutboxRelay>;

before(async () => {
  db = await createTestDatabase("location", ["driver", "location"]);
  drivers = createDriverService(db.pools.driver);
  await createTopics([
    [FLEET_TOPIC, 6],
    [`${FLEET_TOPIC}.dlq`, 3],
    [LOCATION_GPS_TOPIC, 6],
    [`${LOCATION_GPS_TOPIC}.dlq`, 3],
  ]);
  // A Redis database of its own: the Redis-loss test flushes it (never FLUSHALL).
  redis = new Redis({ host: process.env.TEST_REDIS_HOST ?? "test-redis", password: process.env.TEST_REDIS_PASSWORD ?? "test", db: 5, maxRetriesPerRequest: 1 });
  await redis.flushdb();
  defineScripts(redis);
  producer = createProducer(kafka);
  await producer.connect();

  zones = (await loadZones(db.pools.location)).map((zone) => compileZone(zone));
  index = createLiveIndex({ redis, pool: db.pools.location, config });
  search = createNearbySearch({ redis, index, zones: () => zones, config });
  assert.equal(await index.ensureReady(REGION), "rebuilt", "an empty shard is marked ready");

  const keys = generateKeyPairSync("ed25519");
  signGateway = await createInternalTokenSigner(JSON.stringify(keys.privateKey.export({ format: "jwk" })));
  marketplaceUrl = await listen(
    buildMarketplaceApp({
      ingestion: createIngestion({ pool: db.pools.location, redis, producer: async () => producer, zones: () => zones, config }),
      search,
      config,
      verifyGateway: await createInternalTokenVerifier(JSON.stringify(keys.publicKey.export({ format: "jwk" })), "marketplace"),
      verifyRealtime: null,
      logLevel: "warn",
    }),
    apps,
  );

  relay = createOutboxRelay({ kafka, pool: db.pools.driver, schema: "fleet", log: memoryLog().log });
  const presence = createInboxConsumer({
    kafka,
    pool: db.pools.location,
    schema: "location",
    consumerName: `location.fleet-presence.${run}`,
    topic: FLEET_TOPIC,
    dlqTopic: `${FLEET_TOPIC}.dlq`,
    accepts: Object.fromEntries(FLEET_EVENT_TYPES.map((type) => [type, [1]])),
    handle: createFleetPresenceHandler({ index }),
    log: memoryLog().log,
    maxBackoffMs: 1_000,
  });
  const projection = createStreamConsumer({
    kafka,
    groupId: `location.live-projection.${run}`,
    topic: LOCATION_GPS_TOPIC,
    fromBeginning: true,
    dlqTopic: `${LOCATION_GPS_TOPIC}.dlq`,
    handleBatch: createGpsProjection({ pool: db.pools.location, index }),
    log: memoryLog().log,
    maxBackoffMs: 1_000,
  });
  consumers.push(presence, projection);
  void presence.start();
  void projection.start();
});

after(async () => {
  for (const consumer of consumers) await consumer.stop();
  await relay?.stop();
  await producer?.disconnect();
  for (const app of apps) await app.close();
  await redis?.flushdb();
  redis?.disconnect();
  await db?.drop();
});

// --- helpers ---

/** The point `distanceM` metres from `from` on `bearingDeg` (spherical, same radius as the haversine). */
function destination(from: { lat: number; lon: number }, distanceM: number, bearingDeg: number) {
  const R = 6_371_008.8;
  const rad = Math.PI / 180;
  const d = distanceM / R;
  const b = bearingDeg * rad;
  const lat1 = from.lat * rad;
  const lon1 = from.lon * rad;
  const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(b));
  const lon2 = lon1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
  return { lat: Number((lat2 / rad).toFixed(7)), lon: Number((lon2 / rad).toFixed(7)) };
}

async function drainFleet() {
  while ((await relay.runOnce()) > 0);
}

interface TestDriver {
  userId: string;
  driverId: string;
  sessionId: string;
  generation: number;
}

/** Registers, approves and puts online drivers through the real driver service; waits until location has them. */
async function onlineDrivers(count: number, category = "STANDARD"): Promise<TestDriver[]> {
  const created = await Promise.all(
    Array.from({ length: count }, async () => {
      const userId = randomUUID();
      const driver = await drivers.register({ userId, category, seats: 4, plateRef: "plate-ref" }, "it-location");
      await drivers.changeEligibility(driver.id, "ELIGIBLE", "it-location");
      const result = await drivers.setAvailability(userId, true, undefined, "it-location");
      assert.ok(result.ok && result.driver.sessionId);
      return { userId, driverId: driver.id, sessionId: result.driver.sessionId, generation: result.driver.sessionGeneration };
    }),
  );
  await drainFleet();
  await waitFor("presence projection", async () => {
    const { rows } = await db.admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM location.driver_presence WHERE driver_id = ANY($1) AND online AND eligibility = 'ELIGIBLE' AND session_id IS NOT NULL",
      [created.map((driver) => driver.driverId)],
    );
    return rows[0]!.n === count;
  });
  return created;
}

function gpsPoint(sequence: number, at: { lat: number; lon: number }, overrides: Partial<GpsPoint> = {}, nowMs = Date.now()): GpsPoint {
  return {
    eventId: randomUUID(),
    sequence,
    observedAt: new Date(nowMs - 500).toISOString(),
    latitude: at.lat,
    longitude: at.lon,
    accuracyM: 8,
    speedMps: 0,
    headingDeg: 90,
    ...overrides,
  };
}

const ingestion = (nowShiftMs = 0) =>
  createIngestion({ pool: db.pools.location, redis, producer: async () => producer, zones: () => zones, config, now: () => Date.now() + nowShiftMs });

/** Waits until the projection applied a driver's fix with at least this sequence. */
async function projected(driverId: string, sequence: number) {
  await waitFor(`projection of ${driverId}#${sequence}`, async () => Number(await redis.hget(SHARD.driver(driverId), "seq")) >= sequence);
}

/** A telemetry record exactly as ingestion would produce it, for direct index calls. */
function telemetry(driver: TestDriver, sequence: number, at: { lat: number; lon: number }, overrides: Partial<GpsTelemetry> = {}): GpsTelemetry {
  const nowIso = new Date().toISOString();
  return {
    eventId: randomUUID(),
    driverId: driver.driverId,
    sessionId: driver.sessionId,
    sessionGeneration: driver.generation,
    sequence,
    observedAt: nowIso,
    receivedAt: nowIso,
    latitude: at.lat,
    longitude: at.lon,
    accuracyM: 8,
    speedMps: 0,
    headingDeg: null,
    mocked: false,
    regionId: REGION,
    s2Token: pointToS2Token(at.lat, at.lon),
    h3Cell: marketCell(at.lat, at.lon),
    ...overrides,
  };
}

function rideEvent(eventType: string, rideId: string, version: number, driverId?: string): EventEnvelope {
  return {
    eventId: randomUUID(),
    eventType,
    schemaVersion: 1,
    aggregateType: "ride",
    aggregateId: rideId,
    aggregateVersion: version,
    occurredAt: new Date().toISOString(),
    producer: "ride-service",
    correlationId: "it-location",
    causationId: null,
    regionId: "global-sandbox",
    payload: { rideId, ...(driverId ? { driverId } : {}) },
  };
}

const holds = () => createRideHoldHandler({ index });
const applyRide = (event: EventEnvelope) => withTransaction(db.pools.location, (client) => holds()(client, event));
const inGeo = async (driverId: string) => (await redis.geopos(SHARD.geo, driverId))[0] !== null;

let first: TestDriver;
const FIRST_AT = destination(CENTER, 250, 45);

// --- tests ---

test("presence and GPS travel through Kafka into the live index: S2/H3, TTL, freshness, supply, snapshot", async () => {
  [first] = await onlineDrivers(1);
  const route = [destination(FIRST_AT, 20, 0), destination(FIRST_AT, 10, 0), FIRST_AT];
  const batch = { sessionId: first.sessionId, points: route.map((at, i) => gpsPoint(i + 1, at)) };
  const result = await ingestion().ingest(first.driverId, batch);
  assert.equal(result.accepted, 3);
  assert.equal(result.highestSequence, 3);
  assert.deepEqual(result.rejected, []);
  assert.equal(result.durability, "kafka_acked");

  // A resend of the same batch (app retry after a timeout) is answered as duplicate, not produced again.
  const again = await ingestion().ingest(first.driverId, batch);
  assert.equal(again.accepted, 0);
  assert.deepEqual(again.rejected.map((r) => r.reason), ["duplicate", "duplicate", "duplicate"]);

  const messages = await readTopic(LOCATION_GPS_TOPIC, (read) => read.filter((m) => m.key === first.driverId).length >= 3);
  const mine = messages.filter((m) => m.key === first.driverId).map((m) => JSON.parse(m.value!) as GpsTelemetry);
  assert.equal(mine.length, 3, "acked once per fix");
  for (const fix of mine) {
    const at = route[fix.sequence - 1]!;
    assert.equal(fix.regionId, REGION);
    assert.equal(fix.s2Token, pointToS2Token(at.lat, at.lon));
    assert.equal(fix.h3Cell, marketCell(at.lat, at.lon));
    assert.equal(fix.sessionGeneration, first.generation);
  }

  await projected(first.driverId, 3);
  const hash = await redis.hgetall(SHARD.driver(first.driverId));
  assert.equal(hash.online, "1");
  assert.equal(hash.cat, "STANDARD");
  assert.equal(hash.h3, marketCell(FIRST_AT.lat, FIRST_AT.lon));
  assert.equal(hash.s2, pointToS2Token(FIRST_AT.lat, FIRST_AT.lon));
  const ttl = await redis.ttl(SHARD.driver(first.driverId));
  assert.ok(ttl > 0 && ttl <= config.live.hashTtlSec, `hash TTL ${ttl}`);
  assert.equal(await redis.get(pointerKey(first.driverId)), "bursa-0");
  assert.ok(await inGeo(first.driverId));
  assert.equal(Number(await redis.zscore(SHARD.fresh, first.driverId)), Number(hash.rcv));
  assert.equal(await redis.hget(SHARD.supply, `STANDARD|${hash.h3}`), "1");

  const snapshot = await waitFor("snapshot", async () => {
    const { rows } = await db.admin.query("SELECT sequence::int, h3_cell, s2_token, region_id FROM location.driver_location_snapshots WHERE driver_id = $1", [first.driverId]);
    return rows[0];
  });
  assert.equal(snapshot.region_id, REGION);
  assert.equal(snapshot.h3_cell, marketCell(route[snapshot.sequence - 1]!.lat, route[snapshot.sequence - 1]!.lon));
});

test("out-of-order, duplicate and old-session fixes never move a driver back", async () => {
  const p10 = destination(FIRST_AT, 30, 90);
  const [applied] = await index.applyFixes([telemetry(first, 10, p10)]);
  assert.equal(applied!.status, "applied");
  assert.equal((await index.applyFixes([telemetry(first, 7, destination(FIRST_AT, 500, 0))]))[0]!.status, "stale");
  assert.equal((await index.applyFixes([telemetry(first, 10, destination(FIRST_AT, 500, 0))]))[0]!.status, "stale");
  assert.equal(await redis.hget(SHARD.driver(first.driverId), "seq"), "10");

  // Offline and online again: a new server-issued session (generation + 1).
  assert.ok((await drivers.setAvailability(first.userId, false, undefined, "it-location")).ok);
  const online = await drivers.setAvailability(first.userId, true, undefined, "it-location");
  assert.ok(online.ok && online.driver.sessionId);
  await drainFleet();
  const next: TestDriver = { ...first, sessionId: online.driver.sessionId, generation: online.driver.sessionGeneration };
  await waitFor("new session in Redis", async () => (await redis.hget(SHARD.driver(first.driverId), "gen")) === String(next.generation));
  assert.equal(await inGeo(first.driverId), false, "no position of the new session yet");

  assert.equal((await index.applyFixes([telemetry(first, 99, destination(FIRST_AT, 900, 0))]))[0]!.status, "session_mismatch");
  await assert.rejects(
    ingestion().ingest(first.driverId, { sessionId: first.sessionId, points: [gpsPoint(100, FIRST_AT)] }),
    (error: unknown) => error instanceof IngestionError && error.code === "session_mismatch",
  );
  const fresh = await index.applyFixes([telemetry(next, 1, FIRST_AT)]);
  assert.equal(fresh[0]!.status, "applied", "sequence starts over with the new generation");
  assert.ok(await inGeo(first.driverId));
  first = next;
});

test("ride holds keep a driver busy across rides whose events arrive out of order", async () => {
  await index.applyFixes([telemetry(first, 2, FIRST_AT)]);
  const rideA = randomUUID();
  const rideB = randomUUID();
  const busy = async () => (await db.admin.query("SELECT busy_ride_id FROM location.driver_presence WHERE driver_id = $1", [first.driverId])).rows[0].busy_ride_id;

  await applyRide(rideEvent("DriverAssigned", rideA, 5, first.driverId));
  assert.equal(await busy(), rideA);
  assert.equal(await redis.hget(SHARD.driver(first.driverId), "busy"), rideA);
  assert.equal(await inGeo(first.driverId), false, "a busy driver leaves the GEO index at once");

  await applyRide(rideEvent("DriverReserved", rideB, 2, first.driverId));
  await applyRide(rideEvent("RideCompleted", rideA, 9, first.driverId));
  assert.equal(await busy(), rideB, "still held by ride B");
  await applyRide(rideEvent("DriverArrived", rideA, 7, first.driverId)); // late event of a finished ride
  assert.equal(await busy(), rideB, "an older event of ride A changes nothing");

  await applyRide(rideEvent("OfferReleased", rideB, 3, first.driverId));
  assert.equal(await busy(), null);
  assert.equal(await redis.hget(SHARD.driver(first.driverId), "busy"), "");
  assert.ok(await inGeo(first.driverId), "free and fresh: back in the index");

  // Off duty for the rest of the file (its later fixes were index-only, without durable snapshots).
  assert.ok((await drivers.setAvailability(first.userId, false, undefined, "it-location")).ok);
  await drainFleet();
  await waitFor("first driver offline", async () => (await redis.hget(SHARD.driver(first.driverId), "online")) === "0");
  assert.equal(await inGeo(first.driverId), false);
});

let eligibleIds: string[] = [];

test("nearby search equals a brute-force oracle and PostGIS; unavailable drivers never come back", async () => {
  // 30 matchable drivers between 150 m and 7.7 km, plus six that must never be matched close to the center.
  const eligible = await onlineDrivers(30);
  const special = await onlineDrivers(6);
  const [comfort] = await onlineDrivers(1, "COMFORT");
  const positions = new Map<string, { lat: number; lon: number }>();
  eligible.forEach((driver, i) => positions.set(driver.driverId, destination(CENTER, 150 + i * 260, (i * 137.5) % 360)));
  special.forEach((driver, i) => positions.set(driver.driverId, destination(CENTER, 120 + i * 40, i * 60)));
  positions.set(comfort!.driverId, destination(CENTER, 300, 200));
  const [offline, busy, mocked, inaccurate, stale, unflagged] = special as [TestDriver, TestDriver, TestDriver, TestDriver, TestDriver, TestDriver];

  const send = (driver: TestDriver, overrides: Partial<GpsPoint> = {}, shiftMs = 0) =>
    ingestion(shiftMs).ingest(driver.driverId, { sessionId: driver.sessionId, points: [gpsPoint(1, positions.get(driver.driverId)!, overrides, Date.now() + shiftMs)] });
  for (const driver of [...eligible, offline, busy, unflagged, comfort!]) assert.equal((await send(driver)).accepted, 1);
  assert.equal((await send(mocked, { mocked: true })).accepted, 1);
  assert.equal((await send(inaccurate, { accuracyM: 150 })).accepted, 1, "accepted, but too inaccurate to match");
  assert.equal((await send(stale, {}, -60_000)).accepted, 1, "received a minute ago");
  for (const driver of [...eligible, ...special, comfort!]) await projected(driver.driverId, 1);

  assert.ok((await drivers.setAvailability(offline.userId, false, undefined, "it-location")).ok);
  await drainFleet();
  await waitFor("offline in Redis", async () => (await redis.hget(SHARD.driver(offline.driverId), "online")) === "0");
  await applyRide(rideEvent("DriverReserved", randomUUID(), 2, busy.driverId));
  await assert.rejects(
    ingestion().ingest(offline.driverId, { sessionId: offline.sessionId, points: [gpsPoint(2, CENTER)] }),
    (error: unknown) => error instanceof IngestionError && error.code === "driver_offline",
  );

  const oracle = [...eligible, unflagged]
    .map((driver) => ({ id: driver.driverId, distanceM: haversineMeters(CENTER, positions.get(driver.driverId)!) }))
    .filter((row) => row.distanceM <= 8_000)
    .sort((a, b) => a.distanceM - b.distanceM || (a.id < b.id ? -1 : 1));
  eligibleIds = oracle.map((row) => row.id);

  for (const limit of [1, 10, 100]) {
    const result = await search({ ...CENTER, category: "STANDARD", limit, freshSec: config.live.matchFreshSec });
    assert.equal(result.status, "ok");
    const expected = oracle.slice(0, limit);
    assert.deepEqual(result.candidates.map((c) => c.driverId), expected.map((row) => row.id), `top ${limit}`);
    result.candidates.forEach((candidate, i) => assert.ok(Math.abs(candidate.distanceM - expected[i]!.distanceM) < 1, "distance"));
  }
  const excluded = new Set(eligibleIds.slice(0, 3));
  const rest = await search({ ...CENTER, category: "STANDARD", limit: 5, freshSec: config.live.matchFreshSec, exclude: excluded });
  assert.deepEqual(rest.candidates.map((c) => c.driverId), eligibleIds.slice(3, 8), "tried drivers are skipped");
  const comfortOnly = await search({ ...CENTER, category: "COMFORT", limit: 10, freshSec: config.live.matchFreshSec });
  assert.deepEqual(comfortOnly.candidates.map((c) => c.driverId), [comfort!.driverId], "category filter");
  // A full raw window reads deeper at the same radius: with a window of one, the nearest STANDARD
  // driver (150 m) fills it every round, and the COMFORT driver (300 m) must still be found.
  const narrow = createNearbySearch({ redis, index, zones: () => zones, config: { ...config, nearby: { ...config.nearby, rawCount: 1 } } });
  const deeper = await narrow({ ...CENTER, category: "COMFORT", limit: 10, freshSec: config.live.matchFreshSec });
  assert.deepEqual(deeper.candidates.map((c) => c.driverId), [comfort!.driverId], "a full raw window does not hide a minority category");
  const outside = await search({ lat: 41.01, lon: 28.97, category: "STANDARD", limit: 10, freshSec: config.live.matchFreshSec });
  assert.equal(outside.status, "outside_service_area");

  for (const driver of [offline, busy, mocked, inaccurate, stale]) assert.equal(await inGeo(driver.driverId), false, `not indexed: ${driver.driverId}`);
  const risk = await db.admin.query("SELECT reason FROM location.driver_risk_events WHERE driver_id = $1 AND session_id = $2", [mocked.driverId, mocked.sessionId]);
  assert.deepEqual(risk.rows.map((row) => row.reason), ["mock_provider"], "a mock-provider fix is flagged for review");

  // PostGIS cross-check of the durable snapshots: same distances (sphere), all inside the zone polygon.
  const { rows } = await db.admin.query<{ driver_id: string; meters: number; covered: boolean }>(
    `SELECT s.driver_id, ST_Distance(s.location, ST_SetSRID(ST_MakePoint($2, $1), 4326)::geography, false) AS meters,
            ST_Covers(z.geometry, s.location) AS covered
     FROM location.driver_location_snapshots s JOIN location.service_zones z ON z.region_id = 'bursa'
     WHERE s.driver_id = ANY($3) AND ST_DWithin(s.location, ST_SetSRID(ST_MakePoint($2, $1), 4326)::geography, 8000, false)`,
    [CENTER.lat, CENTER.lon, eligibleIds],
  );
  assert.equal(rows.length, eligibleIds.length);
  for (const row of rows) {
    const expected = oracle.find((o) => o.id === row.driver_id)!;
    assert.ok(row.covered, "inside the service zone");
    assert.ok(Math.abs(row.meters - expected.distanceM) < 1, `PostGIS ${row.meters} vs haversine ${expected.distanceM}`);
  }
});

test("a Redis loss fails closed (503) until the shard is rebuilt from PostgreSQL", async () => {
  const before = await search({ ...CENTER, category: "STANDARD", limit: 100, freshSec: config.live.displayFreshSec });
  assert.deepEqual(before.candidates.map((c) => c.driverId), eligibleIds);

  await redis.flushdb();
  await assert.rejects(search({ ...CENTER, category: "STANDARD", limit: 10, freshSec: 30 }), LocationIndexNotReadyError);
  const token = signGateway({ audience: "marketplace", scope: "user", clerkSubject: "user_it", userId: randomUUID(), requestId: "it-location" });
  const closed = await call(marketplaceUrl, `/v1/nearby-drivers?lat=${CENTER.lat}&lon=${CENTER.lon}`, { headers: { [INTERNAL_TOKEN_HEADER]: token } });
  assert.equal(closed.status, 503);
  assert.equal(closed.body.code, "location_index_rebuilding");
  assert.equal(closed.headers.get("retry-after"), "5");

  assert.equal(await index.ensureReady(REGION), "rebuilt");
  assert.equal(await index.ensureReady(REGION), "ready");
  const rebuilt = await search({ ...CENTER, category: "STANDARD", limit: 100, freshSec: config.live.displayFreshSec });
  assert.deepEqual(rebuilt.candidates.map((c) => c.driverId), eligibleIds, "same answer from the rebuilt index (busy, offline, flagged, stale stay out)");

  const open = await call(marketplaceUrl, `/v1/nearby-drivers?lat=${CENTER.lat}&lon=${CENTER.lon}`, { headers: { [INTERNAL_TOKEN_HEADER]: token } });
  assert.equal(open.status, 200);
  assert.equal(open.body.status, "ok");
  assert.equal(open.body.drivers.length, Math.min(config.nearby.displayLimit, eligibleIds.length));
  for (const marker of open.body.drivers) {
    assert.ok(!eligibleIds.includes(marker.markerId), "no driver id on the map");
    assert.ok(Math.abs(marker.lat / 0.0005 - Math.round(marker.lat / 0.0005)) < 1e-6, "quantized to the 0.0005° grid");
  }
});

test("the janitor removes drivers whose last fix is older than the cutoff", async () => {
  const later = createLiveIndex({ redis, pool: db.pools.location, config, now: () => Date.now() + (config.live.janitorCutoffSec + 5) * 1000 });
  const removed = await later.janitor("bursa-0");
  assert.ok(removed >= eligibleIds.length, `removed ${removed}`);
  assert.equal(await redis.zcard(SHARD.geo), 0);
  assert.equal(await redis.hlen(SHARD.supply), 0, "supply counters follow the GEO index");
  const result = await search({ ...CENTER, category: "STANDARD", limit: 10, freshSec: config.live.matchFreshSec });
  assert.deepEqual(result.candidates, []);
});
