// Faz 5B: matching and atomic reservation against a disposable PostGIS, Redis
// and Kafka (test profile). The ride service is the only writer of offers and
// assignments; these tests race its commands (reserve, accept, decline,
// expiry, cancel) and run the dispatch worker end to end: RideRequested over
// Kafka -> durable job -> live index search -> route matrix -> ranked reserve.
// The route matrix provider is a labelled test fixture (no Google call); its
// ETAs are chosen so that ETA and straight-line distance disagree.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { RIDE_EVENT_TYPES, RIDES_TOPIC, type EventEnvelope, type GpsTelemetry } from "@uber-clone/contracts";
import { withTransaction } from "@uber-clone/db";
import { compileZone, haversineMeters, marketCell, pointToS2Token, type CompiledZone } from "@uber-clone/geo";
import { createInboxConsumer, createOutboxRelay, type InboxConsumer } from "@uber-clone/kafka";
import { createInternalTokenSigner, createInternalTokenVerifier, createServiceClient } from "@uber-clone/service-kit";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { Redis } from "ioredis";

import { loadMarketplaceConfig } from "../../../services/marketplace/src/config.ts";
import { claimDue, createDispatchEventHandler, markOffered, markRetry } from "../../../services/marketplace/src/dispatch/jobs.ts";
import { createDispatchWorker, type DispatchWorker } from "../../../services/marketplace/src/dispatch/worker.ts";
import { createFleetPresenceHandler } from "../../../services/marketplace/src/location/consumers.ts";
import { createLiveIndex, type LiveIndex } from "../../../services/marketplace/src/location/live-index.ts";
import { createNearbySearch } from "../../../services/marketplace/src/location/nearby.ts";
import { loadZones } from "../../../services/marketplace/src/location/repository.ts";
import { defineScripts } from "../../../services/marketplace/src/location/scripts.ts";
import { RideFailure, createRideService, type RideService } from "../../../services/ride/src/application/rides.ts";
import { createPricingClient } from "../../../services/ride/src/infrastructure/pricing-client.ts";
import { buildRideApp } from "../../../services/ride/src/presentation/http.ts";
import { createQuoteService } from "../../../services/routing-pricing/src/application/quotes.ts";
import { createSurgeReader } from "../../../services/routing-pricing/src/infrastructure/surge-reader.ts";
import { RouteUnavailableError, type LatLon, type MatrixElement, type RouteMatrixProvider } from "../../../services/routing-pricing/src/domain/route.ts";
import { buildRoutingPricingApp } from "../../../services/routing-pricing/src/presentation/http.ts";
import { createTestDatabase, listen } from "./harness.ts";
import { createTopics, kafka, memoryLog, waitFor } from "./kafka-harness.ts";

const run = Date.now().toString(36);
const config = loadMarketplaceConfig({});
const PICKUP = { lat: 40.2, lon: 29.06 };
const DROPOFF = { lat: 40.215, lon: 29.08 };

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let rides: RideService;
let redis: Redis;
let index: LiveIndex;
let zones: CompiledZone[] = [];
let worker: DispatchWorker | null = null;
let rideUrl: string;
let routingUrl: string;
let signMarketplace: Awaited<ReturnType<typeof createInternalTokenSigner>>;
const apps: FastifyInstance[] = [];
const consumers: InboxConsumer[] = [];
let relay: ReturnType<typeof createOutboxRelay>;
let heartbeat: NodeJS.Timeout | null = null;

/** Test fixture of the route matrix (labelled; no Google call): durations by origin, calls recorded. */
const etaByOrigin = new Map<string, number>();
const matrixCalls: number[] = [];
let budgetOpen = true;
const originKey = (point: LatLon) => `${point.lat.toFixed(5)},${point.lon.toFixed(5)}`;
const matrixFixture: RouteMatrixProvider = {
  source: "google_routes",
  async computeMatrix(origins: LatLon[]): Promise<MatrixElement[]> {
    matrixCalls.push(origins.length);
    return origins.map((origin, originIndex) => {
      const durationSec = etaByOrigin.get(originKey(origin));
      return durationSec === undefined
        ? { originIndex, status: "ERROR", durationSec: null, distanceM: null }
        : { originIndex, status: "OK", durationSec, distanceM: Math.round(durationSec * 8) };
    });
  },
};

const silent = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, trace() {}, child() { return silent; }, level: "silent", silent() {} };
const quietLog = silent as unknown as FastifyBaseLogger;

before(async () => {
  db = await createTestDatabase("dsp5b", ["ride", "pricing", "location", "dispatch"]);
  await createTopics([
    [RIDES_TOPIC, 3],
    [`${RIDES_TOPIC}.dlq`, 3],
  ]);
  redis = new Redis({ host: process.env.TEST_REDIS_HOST ?? "test-redis", password: process.env.TEST_REDIS_PASSWORD ?? "test", db: 6, maxRetriesPerRequest: 1 });
  await redis.flushdb();
  defineScripts(redis);
  zones = (await loadZones(db.pools.location)).map((zone) => compileZone(zone));
  index = createLiveIndex({ redis, pool: db.pools.location, config });
  await index.ensureReady("bursa");

  rides = createRideService({ pool: db.pools.ride, pricing: createPricingClient({ origin: "http://127.0.0.1:9", timeoutMs: 1_000 }), dispatchAvailable: true });
  const gatewayKeys = generateKeyPairSync("ed25519");
  const marketplaceKeys = generateKeyPairSync("ed25519");
  const gatewayPublic = JSON.stringify(gatewayKeys.publicKey.export({ format: "jwk" }));
  const marketplacePublic = JSON.stringify(marketplaceKeys.publicKey.export({ format: "jwk" }));
  signMarketplace = await createInternalTokenSigner(JSON.stringify(marketplaceKeys.privateKey.export({ format: "jwk" })), "marketplace");
  rideUrl = await listen(
    buildRideApp({
      rides,
      verifyInternal: await createInternalTokenVerifier(gatewayPublic, "ride"),
      verifyDispatch: await createInternalTokenVerifier(marketplacePublic, "ride", "marketplace"),
      storeReady: async () => true,
      logLevel: "warn",
    }),
    apps,
  );
  routingUrl = await listen(
    buildRoutingPricingApp({
      // Quotes are not part of these tests: a route provider that is down (503) if anything asked.
      createQuotes: () =>
        createQuoteService({
          pool: db.pools.pricing,
          routes: { source: "google_routes", computeRoute: async () => Promise.reject(new RouteUnavailableError("not used in dispatch tests")) },
          surge: createSurgeReader({ redis: null }),
          ttlSeconds: 300,
        }),
      verifyInternal: await createInternalTokenVerifier(gatewayPublic, "routing-pricing"),
      createMatrix: () => matrixFixture,
      takeMatrixBudget: () => budgetOpen,
      verifyMarketplace: await createInternalTokenVerifier(marketplacePublic, "routing-pricing", "marketplace"),
      logLevel: "warn",
    }),
    apps,
  );

  relay = createOutboxRelay({ kafka, pool: db.pools.ride, schema: "rides", log: memoryLog().log });
  const requests = createInboxConsumer({
    kafka,
    pool: db.pools.dispatch,
    schema: "dispatch",
    consumerName: `dispatch.ride-requests.${run}`,
    topic: RIDES_TOPIC,
    dlqTopic: `${RIDES_TOPIC}.dlq`,
    accepts: Object.fromEntries(RIDE_EVENT_TYPES.map((type) => [type, [1]])),
    handle: createDispatchEventHandler({ searchDeadlineSec: config.dispatch.searchDeadlineSec }),
    log: memoryLog().log,
    maxBackoffMs: 1_000,
  });
  consumers.push(requests);
  void requests.start();
});

after(async () => {
  if (heartbeat) clearInterval(heartbeat);
  await worker?.stop();
  for (const consumer of consumers) await consumer.stop();
  await relay?.stop();
  for (const app of apps) await app.close();
  await redis?.flushdb();
  redis?.disconnect();
  await db?.drop();
});

// --- fixtures ---

/** A ride row as the ride service books it (the quote and the card hold are Faz 3/4 and tested there). */
async function insertRide(state: "AWAITING_PAYMENT" | "SEARCHING", pickup = PICKUP): Promise<string> {
  const searching = state === "SEARCHING";
  const { rows } = await db.admin.query<{ id: string }>(
    `INSERT INTO rides.rides (rider_id, quote_id, state, version, region_id, category, pickup_lat, pickup_lon, dropoff_lat, dropoff_lon,
                              amount_minor, currency, payment_id, payment_state, payment_version, payment_authorized_until, search_started_at)
     VALUES (gen_random_uuid(), gen_random_uuid(), $1, $2, 'global-sandbox', 'STANDARD', $3, $4, $5, $6, 24500, 'TRY',
             CASE WHEN $7 THEN gen_random_uuid() END, CASE WHEN $7 THEN 'AUTHORIZED' END, CASE WHEN $7 THEN 1 END,
             CASE WHEN $7 THEN now() + interval '6 days' END, CASE WHEN $7 THEN now() END)
     RETURNING id`,
    [state, searching ? 1 : 0, pickup.lat, pickup.lon, DROPOFF.lat, DROPOFF.lon, searching],
  );
  return rows[0]!.id;
}

/** The payment service's PaymentAuthorized, applied as the ride service's inbox does: SEARCHING + RideRequested. */
async function authorize(rideId: string) {
  const paymentId = randomUUID();
  const event: EventEnvelope = {
    eventId: randomUUID(),
    eventType: "PaymentAuthorized",
    schemaVersion: 1,
    aggregateType: "payment",
    aggregateId: paymentId,
    aggregateVersion: 1,
    occurredAt: new Date().toISOString(),
    producer: "payment-service",
    correlationId: "it-5b",
    causationId: null,
    regionId: null,
    payload: {
      paymentId,
      rideId,
      state: "AUTHORIZED",
      amountMinor: 24500,
      currency: "TRY",
      authorizedUntil: new Date(Date.now() + 6 * 86_400_000).toISOString(),
      reason: null,
    },
  };
  await withTransaction(db.pools.ride, (client) => rides.applyPaymentEvent(client, event));
}

interface LiveDriver {
  driverId: string;
  sessionId: string;
  at: { lat: number; lon: number };
  sequence: number;
}

/** Online, eligible drivers in the location projection (as fleet events put them there; that path is tested in 5A). */
async function liveDrivers(positions: { lat: number; lon: number }[]): Promise<LiveDriver[]> {
  const created = positions.map((at) => ({ driverId: randomUUID(), sessionId: randomUUID(), at, sequence: 0 }));
  const presence = createFleetPresenceHandler({ index });
  for (const driver of created) {
    await withTransaction(db.pools.location, (client) =>
      presence(client, {
        eventId: randomUUID(),
        eventType: "DriverOnlineChanged",
        schemaVersion: 1,
        aggregateType: "driver",
        aggregateId: driver.driverId,
        aggregateVersion: 3,
        occurredAt: new Date().toISOString(),
        producer: "driver-service",
        correlationId: "it-5b",
        causationId: null,
        regionId: null,
        payload: { driverId: driver.driverId, eligibility: "ELIGIBLE", online: true, sessionId: driver.sessionId, sessionGeneration: 1, category: "STANDARD", seats: 4 },
      }),
    );
  }
  return created;
}

/** One GPS batch for all drivers (same receive time, as one projection batch), like the app's periodic upload. */
async function sendFixes(drivers: LiveDriver[]) {
  const nowIso = new Date().toISOString();
  const fixes: GpsTelemetry[] = drivers.map((driver) => ({
    eventId: randomUUID(),
    driverId: driver.driverId,
    sessionId: driver.sessionId,
    sessionGeneration: 1,
    sequence: ++driver.sequence,
    observedAt: nowIso,
    receivedAt: nowIso,
    latitude: driver.at.lat,
    longitude: driver.at.lon,
    accuracyM: 6,
    speedMps: 0,
    headingDeg: null,
    mocked: false,
    regionId: "bursa",
    s2Token: pointToS2Token(driver.at.lat, driver.at.lon),
    h3Cell: marketCell(driver.at.lat, driver.at.lon),
  }));
  const outcomes = await index.applyFixes(fixes);
  assert.ok(outcomes.every((outcome) => outcome.status === "applied"));
}

function destination(from: { lat: number; lon: number }, distanceM: number, bearingDeg: number) {
  const R = 6_371_008.8;
  const rad = Math.PI / 180;
  const d = distanceM / R;
  const b = bearingDeg * rad;
  const lat1 = from.lat * rad;
  const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(b));
  const lon2 = from.lon * rad + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
  return { lat: Number((lat2 / rad).toFixed(7)), lon: Number((lon2 / rad).toFixed(7)) };
}

const rideRow = async (rideId: string) =>
  (await db.admin.query("SELECT state, version::int, assigned_driver_id FROM rides.rides WHERE id = $1", [rideId])).rows[0];
const holdsOf = async (driverId: string) =>
  (await db.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM rides.active_assignments WHERE driver_id = $1", [driverId])).rows[0]!.n;
const failureCode = (outcome: PromiseSettledResult<unknown>) =>
  outcome.status === "rejected" && outcome.reason instanceof RideFailure ? outcome.reason.code : outcome.status;
const jobOf = async (rideId: string) => (await db.admin.query("SELECT * FROM dispatch.dispatch_jobs WHERE ride_id = $1", [rideId])).rows[0];

// --- atomic reservation (ride service) ---

test("100 concurrent reserves of one driver for 100 rides: exactly one hold", async () => {
  const driverId = randomUUID();
  const rideIds = await Promise.all(Array.from({ length: 100 }, () => insertRide("SEARCHING")));
  const outcomes = await Promise.allSettled(rideIds.map((rideId, i) => rides.reserve(rideId, driverId, `race-${i}`, `${rideId}:1:${driverId}`)));
  assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
  assert.deepEqual([...new Set(outcomes.filter((o) => o.status === "rejected").map(failureCode))], ["driver_unavailable"]);
  assert.equal(await holdsOf(driverId), 1);
  const offered = await db.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM rides.rides WHERE id = ANY($1) AND state = 'OFFERED'", [rideIds]);
  assert.equal(offered.rows[0]!.n, 1, "the losers stay SEARCHING (rolled back)");
});

test("20 drivers reserved for one ride at once: one offer; a retried command returns the same offer", async () => {
  const rideId = await insertRide("SEARCHING");
  const driverIds = Array.from({ length: 20 }, () => randomUUID());
  const outcomes = await Promise.allSettled(driverIds.map((driverId) => rides.reserve(rideId, driverId, "race", `${rideId}:1:${driverId}`)));
  const won = outcomes.filter((outcome) => outcome.status === "fulfilled");
  assert.equal(won.length, 1);
  const { offerId } = (won[0] as PromiseFulfilledResult<Awaited<ReturnType<RideService["reserve"]>>>).value;
  const winner = driverIds[outcomes.indexOf(won[0]!)]!;
  const pending = await db.admin.query("SELECT id, driver_id FROM rides.ride_offers WHERE ride_id = $1 AND state = 'PENDING'", [rideId]);
  assert.deepEqual(pending.rows.map((row) => row.driver_id), [winner]);

  // Worker crash or timeout after the commit: the same command key answers the same offer, no second hold.
  const again = await rides.reserve(rideId, winner, "retry", `${rideId}:1:${winner}`);
  assert.equal(again.offerId, offerId);
  await assert.rejects(rides.reserve(rideId, winner, "retry", `${rideId}:1:${driverIds.find((id) => id !== winner)}`), RideFailure);
  assert.equal((await rideRow(rideId)).state, "OFFERED");
});

test("accept races: expiry, cancel, decline and a stale fencing token", async () => {
  const shortOffers = createRideService({ pool: db.pools.ride, pricing: createPricingClient({ origin: "http://127.0.0.1:9", timeoutMs: 1_000 }), dispatchAvailable: true, offerTtlSeconds: 1 });

  // Accept after the deadline (database clock) loses; the sweeper releases the hold once.
  const late = await insertRide("SEARCHING");
  const lateDriver = randomUUID();
  const lateOffer = await shortOffers.reserve(late, lateDriver, "it");
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  const [accepted, expired] = await Promise.allSettled([rides.acceptOffer(lateOffer.offerId, lateDriver, "it"), rides.expireDueOffers()]);
  // Either order of the two transactions ends the same: the late accept is refused.
  assert.ok(["offer_expired", "offer_not_current"].includes(String(failureCode(accepted))), `late accept: ${failureCode(accepted)}`);
  assert.equal(expired.status === "fulfilled" && expired.value >= 1, true);
  assert.equal((await rideRow(late)).state, "SEARCHING");
  assert.equal(await holdsOf(lateDriver), 0);

  // A stale fencing token cannot accept a newer hold.
  const fenced = await insertRide("SEARCHING");
  const fencedDriver = randomUUID();
  const hold = await rides.reserve(fenced, fencedDriver, "it");
  await assert.rejects(rides.acceptOffer(hold.offerId, fencedDriver, "it", hold.fencingToken - 1), (error: RideFailure) => error.code === "stale_fencing_token");
  await assert.rejects(rides.acceptOffer(hold.offerId, randomUUID(), "it", hold.fencingToken), (error: RideFailure) => error.code === "offer_not_current");

  // Accept and decline of one offer at once: one wins, the ride is consistent either way.
  const [acceptOutcome, declineOutcome] = await Promise.allSettled([
    rides.acceptOffer(hold.offerId, fencedDriver, "it", hold.fencingToken),
    rides.releaseOffer(hold.offerId, { kind: "DECLINED", driverId: fencedDriver, fencingToken: hold.fencingToken }, "it"),
  ]);
  assert.equal([acceptOutcome, declineOutcome].filter((outcome) => outcome.status === "fulfilled").length, 1);
  const decided = await rideRow(fenced);
  if (acceptOutcome.status === "fulfilled") {
    assert.equal(decided.state, "DRIVER_ASSIGNED");
    assert.equal(decided.assigned_driver_id, fencedDriver);
    assert.equal(await holdsOf(fencedDriver), 1);
  } else {
    assert.equal(decided.state, "SEARCHING");
    assert.equal(await holdsOf(fencedDriver), 0);
  }

  // Accept and rider cancel at once: whatever the order, the ride ends CANCELLED with no hold left.
  const cancelled = await insertRide("SEARCHING");
  const riderId = (await db.admin.query("SELECT rider_id FROM rides.rides WHERE id = $1", [cancelled])).rows[0].rider_id;
  const cancelDriver = randomUUID();
  const offer = await rides.reserve(cancelled, cancelDriver, "it");
  const [acceptRace] = await Promise.allSettled([
    rides.acceptOffer(offer.offerId, cancelDriver, "it", offer.fencingToken),
    rides.cancel(riderId, cancelled, { idempotencyKey: randomUUID(), correlationId: "it" }),
  ]);
  if (acceptRace.status === "rejected") assert.equal(failureCode(acceptRace), "offer_not_current");
  assert.equal((await rideRow(cancelled)).state, "CANCELLED");
  assert.equal(await holdsOf(cancelDriver), 0);

  // An old offer cannot release a newer hold of the same ride.
  const twice = await insertRide("SEARCHING");
  const firstDriver = randomUUID();
  const firstOffer = await rides.reserve(twice, firstDriver, "it");
  await rides.releaseOffer(firstOffer.offerId, { kind: "DECLINED", driverId: firstDriver }, "it");
  const secondDriver = randomUUID();
  await rides.reserve(twice, secondDriver, "it");
  await rides.releaseOffer(firstOffer.offerId, { kind: "DECLINED", driverId: firstDriver }, "it"); // replayed decline
  assert.equal(await holdsOf(secondDriver), 1);
  assert.equal((await rideRow(twice)).state, "OFFERED");
});

// --- durable jobs ---

function requested(rideId: string, version = 1): EventEnvelope {
  return {
    eventId: randomUUID(),
    eventType: "RideRequested",
    schemaVersion: 1,
    aggregateType: "ride",
    aggregateId: rideId,
    aggregateVersion: version,
    occurredAt: new Date().toISOString(),
    producer: "ride-service",
    correlationId: "it-5b",
    causationId: null,
    regionId: "global-sandbox",
    payload: { rideId, state: "SEARCHING", category: "STANDARD", regionId: "global-sandbox" },
  };
}

/** The driver service's fleet event (full availability snapshot at its aggregate version). */
const fleetEvent = (driverId: string, version: number, eligibility: "ELIGIBLE" | "SUSPENDED", online: boolean): EventEnvelope => ({
  eventId: randomUUID(),
  eventType: eligibility === "ELIGIBLE" ? "DriverOnlineChanged" : "DriverEligibilityChanged",
  schemaVersion: 1,
  aggregateType: "driver",
  aggregateId: driverId,
  aggregateVersion: version,
  occurredAt: new Date().toISOString(),
  producer: "driver-service",
  correlationId: "it-5b-fleet",
  causationId: null,
  regionId: null,
  payload: { driverId, eligibility, online, sessionId: online ? randomUUID() : null, sessionGeneration: 1, category: "STANDARD", seats: 4 },
});
const applyFleet = (event: EventEnvelope) => withTransaction(db.pools.ride, (client) => rides.applyFleetEvent(client, event));

test("fleet availability: a suspended driver's offer is withdrawn at once; offline drivers cannot accept or be held; trips are not touched", async () => {
  // Suspended while the offer waits: withdrawn now (not at expiry), the ride searches again, dispatch is told.
  const rideId = await insertRide("SEARCHING");
  const driver = randomUUID();
  await applyFleet(fleetEvent(driver, 2, "ELIGIBLE", true));
  const hold = await rides.reserve(rideId, driver, "it");
  await applyFleet(fleetEvent(driver, 3, "SUSPENDED", false));
  assert.equal((await rideRow(rideId)).state, "SEARCHING");
  assert.equal(await holdsOf(driver), 0);
  assert.equal((await db.admin.query("SELECT state FROM rides.ride_offers WHERE id = $1", [hold.offerId])).rows[0].state, "CANCELLED");
  const released = await db.admin.query(
    "SELECT payload->'payload'->>'outcome' AS outcome FROM rides.outbox_events WHERE aggregate_id = $1 AND event_type = 'OfferReleased'",
    [rideId],
  );
  assert.deepEqual(released.rows.map((row) => row.outcome), ["WITHDRAWN"]);
  await assert.rejects(rides.acceptOffer(hold.offerId, driver, "it", hold.fencingToken), (error: RideFailure) => error.code === "offer_not_current");

  // A replayed or older fleet event does not bring the driver back; no new hold for them.
  await applyFleet(fleetEvent(driver, 2, "ELIGIBLE", true));
  await assert.rejects(rides.reserve(rideId, driver, "it"), (error: RideFailure) => error.code === "driver_unavailable");
  assert.equal((await rideRow(rideId)).state, "SEARCHING");

  // Accept after the driver went offline (projection already says so): refused, the hold stays for expiry/withdrawal.
  const other = await insertRide("SEARCHING");
  const gone = randomUUID();
  const offer = await rides.reserve(other, gone, "it");
  await db.admin.query("INSERT INTO rides.driver_availability (driver_id, eligible, online, source_version) VALUES ($1, true, false, 9)", [gone]);
  await assert.rejects(rides.acceptOffer(offer.offerId, gone, "it", offer.fencingToken), (error: RideFailure) => error.code === "driver_not_available");
  assert.equal((await rideRow(other)).state, "OFFERED");

  // An accepted trip is left to the rider and operator: a suspension does not cancel it.
  const trip = await insertRide("SEARCHING");
  const busy = randomUUID();
  const tripOffer = await rides.reserve(trip, busy, "it");
  await rides.acceptOffer(tripOffer.offerId, busy, "it", tripOffer.fencingToken);
  await applyFleet(fleetEvent(busy, 5, "SUSPENDED", false));
  assert.equal((await rideRow(trip)).state, "DRIVER_ASSIGNED");
  assert.equal(await holdsOf(busy), 1);

  // A malformed fleet event is a permanent error (DLQ), never a silent change.
  await assert.rejects(applyFleet({ ...fleetEvent(randomUUID(), 1, "ELIGIBLE", true), payload: { driverId: "not-a-uuid" } }), /invalid_payload/);
});

test("a replayed RideRequested creates one job; a reclaimed lease fences the old worker", async () => {
  const handler = createDispatchEventHandler({ searchDeadlineSec: 90 });
  const rideId = randomUUID();
  await withTransaction(db.pools.dispatch, (client) => handler(client, requested(rideId)));
  await withTransaction(db.pools.dispatch, (client) => handler(client, requested(rideId, 3))); // re-authorized ride, new event id
  const jobs = await db.admin.query("SELECT state FROM dispatch.dispatch_jobs WHERE ride_id = $1", [rideId]);
  assert.deepEqual(jobs.rows.map((row) => row.state), ["PENDING"]);

  const [old] = (await claimDue(db.pools.dispatch, 100, 1)).filter((job) => job.rideId === rideId);
  assert.ok(old);
  assert.equal(old.attempt, 1);
  assert.equal((await claimDue(db.pools.dispatch, 100, 1)).some((job) => job.rideId === rideId), false, "leased: nobody else claims it");
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  const [reclaimed] = (await claimDue(db.pools.dispatch, 100, 30)).filter((job) => job.rideId === rideId);
  assert.ok(reclaimed, "an expired lease is due again");
  assert.equal(reclaimed.attempt, 2);
  assert.notEqual(reclaimed.leaseToken, old.leaseToken);

  const before = await jobOf(rideId);
  assert.equal(await markOffered(db.pools.dispatch, old, { offerId: randomUUID(), driverId: randomUUID(), reconcileAt: new Date() }), false);
  await markRetry(db.pools.dispatch, old, 1_000, "late");
  const after = await jobOf(rideId);
  assert.equal(after.version, before.version, "the old lease writes nothing");
  assert.equal(after.lease_token, reclaimed.leaseToken);
  await markRetry(db.pools.dispatch, reclaimed, 3_600_000, "parked by the test"); // keep it away from the worker below
});

// --- worker end to end ---

let fleet: LiveDriver[] = [];
const FAST = 4; // index of the driver with the shortest road ETA (1.3 km away)
const SECOND = 6; // second-best ETA (1.8 km away)

function startWorker() {
  worker = createDispatchWorker({
    pool: db.pools.dispatch,
    redis,
    search: createNearbySearch({ redis, index, zones: () => zones, config }),
    ride: createServiceClient({ origin: rideUrl, audience: "ride", sign: signMarketplace, caller: "marketplace", timeoutMs: 3_000 }),
    routing: createServiceClient({ origin: routingUrl, audience: "routing-pricing", sign: signMarketplace, caller: "marketplace", timeoutMs: 3_000 }),
    config,
    log: quietLog,
  });
  worker.start();
}

async function pendingOffer(rideId: string, notDriver?: string) {
  return waitFor(`offer for ${rideId}`, async () => {
    const { rows } = await db.admin.query(
      "SELECT id, driver_id, pickup_eta_sec, pickup_distance_m FROM rides.ride_offers WHERE ride_id = $1 AND state = 'PENDING'",
      [rideId],
    );
    return rows[0] && rows[0].driver_id !== notDriver ? rows[0] : null;
  });
}

test("worker: Kafka RideRequested -> ranked by road ETA over distance, bounded candidates, next driver after a decline", async () => {
  // 12 drivers 0.3 - 3.05 km from the pickup; the road ETA (fixture) disagrees with the straight-line order.
  fleet = await liveDrivers(Array.from({ length: 12 }, (_, i) => destination(PICKUP, 300 + 250 * i, i * 30)));
  fleet.forEach((driver, i) => {
    const distance = haversineMeters(PICKUP, driver.at);
    etaByOrigin.set(originKey(driver.at), i === FAST ? 60 : i === SECOND ? 120 : Math.round(300 + distance / 5));
  });
  await sendFixes(fleet);
  heartbeat = setInterval(() => void sendFixes(fleet).catch(() => undefined), 3_000);
  relay.start();
  startWorker();

  const rideId = await insertRide("AWAITING_PAYMENT");
  await authorize(rideId); // RideRequested on the outbox -> Kafka -> dispatch inbox -> job
  const offer = await pendingOffer(rideId);
  assert.equal(offer.driver_id, fleet[FAST]!.driverId, "lowest ETA wins over the nearest driver");
  assert.equal(offer.pickup_eta_sec, 60);
  assert.equal(offer.pickup_distance_m, 480, "route distance of the matrix");
  assert.ok(matrixCalls.length >= 1 && matrixCalls.every((origins) => origins <= config.dispatch.etaCandidates), `matrix origins ${matrixCalls}`);
  const job = await waitFor("job OFFERED", async () => {
    const row = await jobOf(rideId);
    return row?.state === "OFFERED" ? row : null;
  });
  assert.equal(job.current_driver_id, fleet[FAST]!.driverId);
  assert.ok(Math.abs(job.pickup_lat - PICKUP.lat) < 1e-9, "pickup copied from the ride service, not from Kafka");

  // The driver declines: OfferReleased over Kafka makes the job due now; the next search skips the tried driver.
  const hold = await db.admin.query("SELECT fencing_token::int FROM rides.active_assignments WHERE ride_id = $1", [rideId]);
  await rides.releaseOffer(offer.id, { kind: "DECLINED", driverId: offer.driver_id, fencingToken: hold.rows[0].fencing_token }, "it");
  const next = await pendingOffer(rideId, offer.driver_id);
  assert.equal(next.driver_id, fleet[SECOND]!.driverId);
  assert.equal(next.pickup_eta_sec, 120);

  const assignment = await db.admin.query("SELECT fencing_token::int FROM rides.active_assignments WHERE ride_id = $1", [rideId]);
  await rides.acceptOffer(next.id, next.driver_id, "it", assignment.rows[0].fencing_token);
  const finished = await waitFor("job ASSIGNED", async () => ((await jobOf(rideId))?.state === "ASSIGNED" ? jobOf(rideId) : null));
  assert.deepEqual(finished.tried_driver_ids, [fleet[FAST]!.driverId, fleet[SECOND]!.driverId]);
  assert.equal((await rideRow(rideId)).state, "DRIVER_ASSIGNED");
});

test("worker: route matrix over quota -> great-circle ranking, no invented ETA; a held driver is skipped", async () => {
  budgetOpen = false;
  try {
    // Pickup 100 m from driver SECOND, who is on the previous trip: the index still lists it (no ride
    // projection runs in this file), the ride service's unique hold answers driver_unavailable.
    const held = fleet[SECOND]!;
    const pickup = destination(held.at, 100, 0);
    const expected = fleet
      .filter((driver) => driver !== held)
      .map((driver) => ({ driver, meters: haversineMeters(pickup, driver.at) }))
      .sort((a, b) => a.meters - b.meters)[0]!;
    const rideId = await insertRide("AWAITING_PAYMENT", pickup);
    await authorize(rideId);
    const offer = await pendingOffer(rideId);
    assert.equal(offer.driver_id, expected.driver.driverId, "the nearest free driver");
    assert.equal(offer.pickup_eta_sec, null, "no ETA without the route matrix");
    assert.ok(Math.abs(offer.pickup_distance_m - expected.meters) <= 1, `great-circle distance ${offer.pickup_distance_m}`);
    assert.equal(await holdsOf(held.driverId), 1, "the trip's hold is untouched");
    await rides.releaseOffer(offer.id, { kind: "DECLINED", driverId: offer.driver_id }, "it");
    await rides.exhaustSearch(rideId, "test_cleanup", "it");
  } finally {
    budgetOpen = true;
  }
});

test("worker: no driver before the deadline -> NoDriverFound; outside the service area ends at once", async () => {
  // 15 km from every test driver, inside the zone.
  const lonely = await insertRide("AWAITING_PAYMENT", { lat: 40.14, lon: 29.22 });
  await authorize(lonely);
  await waitFor("no candidates yet", async () => (await jobOf(lonely))?.last_error === "no_candidates");
  assert.equal((await rideRow(lonely)).state, "SEARCHING", "keeps searching until the deadline");
  // Clock fixture: the deadline passed (the worker reads it from the row, never from memory).
  await db.admin.query("UPDATE dispatch.dispatch_jobs SET expires_at = now() - interval '1 second', next_run_at = now() WHERE ride_id = $1", [lonely]);
  await waitFor("NO_DRIVER_FOUND", async () => (await rideRow(lonely)).state === "NO_DRIVER_FOUND");
  await waitFor("job EXHAUSTED", async () => (await jobOf(lonely))?.state === "EXHAUSTED");
  const event = await db.admin.query(
    "SELECT payload->'payload'->>'reason' AS reason FROM rides.outbox_events WHERE aggregate_id = $1 AND event_type = 'NoDriverFound'",
    [lonely],
  );
  assert.deepEqual(event.rows.map((row) => row.reason), ["dispatch_deadline"]);

  const istanbul = await insertRide("AWAITING_PAYMENT", { lat: 41.01, lon: 28.97 });
  await authorize(istanbul);
  await waitFor("outside area", async () => (await rideRow(istanbul)).state === "NO_DRIVER_FOUND");
  assert.equal((await jobOf(istanbul)).last_error, "outside_service_area");
});
