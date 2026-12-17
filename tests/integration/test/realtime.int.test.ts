// Socket.IO realtime against a disposable PostGIS, Redis and Kafka
// (test profile). Two replicas share the Redis Streams adapter; ride events
// come from the ride service's outbox over Kafka, trip GPS from a driver socket
// through the marketplace ingestion (broker ack) and back over Kafka. Tickets
// are minted with a test gateway key (the gateway route is tested with the app).
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

import { createAdapter } from "@socket.io/redis-streams-adapter";
import { LOCATION_GPS_TOPIC, PAYMENTS_TOPIC, RIDES_TOPIC, SOCKET_EVENTS, type EventEnvelope } from "@uber-clone/contracts";
import { withTransaction } from "@uber-clone/db";
import { compileZone, type CompiledZone } from "@uber-clone/geo";
import { createOutboxRelay, createProducer, createStreamConsumer, type Producer, type StreamConsumer } from "@uber-clone/kafka";
import { createInternalTokenSigner, createInternalTokenVerifier, createServiceClient } from "@uber-clone/service-kit";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { Redis } from "ioredis";
import { io as connectClient, type Socket } from "socket.io-client";

import { loadMarketplaceConfig } from "../../../services/marketplace/src/config.ts";
import { createFleetPresenceHandler } from "../../../services/marketplace/src/location/consumers.ts";
import { createIngestion } from "../../../services/marketplace/src/location/ingestion.ts";
import { createLiveIndex } from "../../../services/marketplace/src/location/live-index.ts";
import { createNearbySearch } from "../../../services/marketplace/src/location/nearby.ts";
import { loadZones } from "../../../services/marketplace/src/location/repository.ts";
import { defineScripts } from "../../../services/marketplace/src/location/scripts.ts";
import { buildMarketplaceApp } from "../../../services/marketplace/src/presentation/http.ts";
import { createRealtimeServer, type RealtimeConfig, type RealtimeServer } from "../../../services/realtime/src/server.ts";
import { createRideService, type RideService } from "../../../services/ride/src/application/rides.ts";
import { createPricingClient } from "../../../services/ride/src/infrastructure/pricing-client.ts";
import { buildRideApp } from "../../../services/ride/src/presentation/http.ts";
import { createTestDatabase, listen } from "./harness.ts";
import { createTopics, kafka, memoryLog, waitFor } from "./kafka-harness.ts";

const run = Date.now().toString(36);
const STREAM = `rt:socket.io:${run}`;
const redisOptions = { host: process.env.TEST_REDIS_HOST ?? "test-redis", password: process.env.TEST_REDIS_PASSWORD ?? "test", db: 7 };
const DEFAULTS: RealtimeConfig = { sessionSec: 900, maxSocketsPerUser: 3, maxRideRoomsPerSocket: 4, maxWriteBuffer: 500, gpsMinIntervalMs: 1_000, staleAfterSec: 30, endedRideRoomSec: 600 };
const PICKUP = { lat: 40.2, lon: 29.06 };

const silent = { info() {}, warn() {}, error() {}, fatal() {}, debug() {}, trace() {}, child() { return silent; }, level: "silent", silent() {} };
const quietLog = silent as unknown as FastifyBaseLogger;

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let rides: RideService;
let redis: Redis;
let producer: Producer;
let zones: CompiledZone[] = [];
let rideUrl: string;
let marketplaceUrl: string;
let signGateway: Awaited<ReturnType<typeof createInternalTokenSigner>>;
let signRealtime: Awaited<ReturnType<typeof createInternalTokenSigner>>;
let verifyTicket: Awaited<ReturnType<typeof createInternalTokenVerifier>>;
let relay: ReturnType<typeof createOutboxRelay>;
const apps: FastifyInstance[] = [];
const streams: StreamConsumer[] = [];
const sockets: Socket[] = [];

interface Replica {
  url: string;
  realtime: RealtimeServer;
  http: HttpServer;
  adapterRedis: Redis;
}
const replicas: Replica[] = [];

async function replica(config: Partial<RealtimeConfig> = {}, now?: () => number): Promise<Replica> {
  const http = createServer();
  const adapterRedis = new Redis(redisOptions);
  const realtime = createRealtimeServer({
    httpServer: http,
    redis,
    adapter: createAdapter(adapterRedis, { streamName: STREAM, maxLen: 10_000 }),
    verifyTicket,
    ride: createServiceClient({ origin: rideUrl, audience: "ride", sign: signRealtime, caller: "realtime", timeoutMs: 3_000 }),
    marketplace: createServiceClient({ origin: marketplaceUrl, audience: "marketplace", sign: signRealtime, caller: "realtime", timeoutMs: 3_000 }),
    config: { ...DEFAULTS, ...config },
    log: quietLog,
    now,
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const created = { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, realtime, http, adapterRedis };
  replicas.push(created);
  return created;
}

let A: Replica;
let B: Replica;

before(async () => {
  db = await createTestDatabase("realtime", ["ride", "location"]);
  await createTopics([
    [RIDES_TOPIC, 3],
    [`${RIDES_TOPIC}.dlq`, 3],
    [LOCATION_GPS_TOPIC, 6],
    [`${LOCATION_GPS_TOPIC}.dlq`, 3],
  ]);
  redis = new Redis({ ...redisOptions, maxRetriesPerRequest: 1 });
  await redis.flushdb();
  defineScripts(redis);
  producer = createProducer(kafka);
  await producer.connect();
  zones = (await loadZones(db.pools.location)).map((zone) => compileZone(zone));

  const gatewayKeys = generateKeyPairSync("ed25519");
  const realtimeKeys = generateKeyPairSync("ed25519");
  const gatewayPublic = JSON.stringify(gatewayKeys.publicKey.export({ format: "jwk" }));
  const realtimePublic = JSON.stringify(realtimeKeys.publicKey.export({ format: "jwk" }));
  signGateway = await createInternalTokenSigner(JSON.stringify(gatewayKeys.privateKey.export({ format: "jwk" })));
  signRealtime = await createInternalTokenSigner(JSON.stringify(realtimeKeys.privateKey.export({ format: "jwk" })), "realtime");
  verifyTicket = await createInternalTokenVerifier(gatewayPublic, "realtime");

  rides = createRideService({ pool: db.pools.ride, pricing: createPricingClient({ origin: "http://127.0.0.1:9", timeoutMs: 1_000 }), dispatchAvailable: true });
  rideUrl = await listen(
    buildRideApp({
      rides,
      verifyInternal: await createInternalTokenVerifier(gatewayPublic, "ride"),
      verifyRealtime: await createInternalTokenVerifier(realtimePublic, "ride", "realtime"),
      storeReady: async () => true,
      logLevel: "warn",
    }),
    apps,
  );
  const config = loadMarketplaceConfig({});
  const index = createLiveIndex({ redis, pool: db.pools.location, config });
  marketplaceUrl = await listen(
    buildMarketplaceApp({
      ingestion: createIngestion({ pool: db.pools.location, redis, producer: async () => producer, zones: () => zones, config }),
      search: createNearbySearch({ redis, index, zones: () => zones, config }),
      config,
      verifyGateway: await createInternalTokenVerifier(gatewayPublic, "marketplace"),
      verifyRealtime: await createInternalTokenVerifier(realtimePublic, "marketplace", "realtime"),
      logLevel: "warn",
    }),
    apps,
  );

  A = await replica();
  B = await replica();
  // One consumer group per topic (as in production): A consumes, the adapter reaches B's sockets.
  streams.push(
    createStreamConsumer({ kafka, groupId: `realtime.rides.${run}`, topic: RIDES_TOPIC, fromBeginning: true, handleBatch: (m) => A.realtime.handleRides(m), log: memoryLog().log }),
    createStreamConsumer({ kafka, groupId: `realtime.trip-location.${run}`, topic: LOCATION_GPS_TOPIC, fromBeginning: true, handleBatch: (m) => A.realtime.handleGps(m), log: memoryLog().log }),
  );
  for (const stream of streams) void stream.start();
  relay = createOutboxRelay({ kafka, pool: db.pools.ride, schema: "rides", log: memoryLog().log });
  relay.start();
});

after(async () => {
  for (const socket of sockets) socket.close();
  for (const stream of streams) await stream.stop();
  await relay?.stop();
  for (const { realtime, http, adapterRedis } of replicas) {
    await realtime.close();
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
    adapterRedis.disconnect();
  }
  await producer?.disconnect();
  for (const app of apps) await app.close();
  await redis?.flushdb();
  redis?.disconnect();
  await db?.drop();
});

// --- helpers ---

const ticketFor = (userId: string, driverId?: string, audience: "realtime" | "ride" = "realtime") =>
  signGateway({ audience, scope: "realtime:connect", clerkSubject: `user_${userId.slice(0, 8)}`, userId, driverId, requestId: "it-realtime" });

/** Everything a test socket received since it was created, plus its connection trace (for failure messages). */
const recorded = new WeakMap<Socket, { events: Map<string, Record<string, any>[]>; trace: string[] }>();

/** A client that fetches a fresh single-use ticket on every (re)connect, as the apps do. */
function connect(url: string, ticket: () => string | undefined, options: { reconnection?: boolean } = {}): Promise<Socket> {
  const socket = connectClient(url, {
    transports: ["websocket"],
    forceNew: true,
    reconnection: options.reconnection ?? false,
    reconnectionDelay: 100,
    reconnectionDelayMax: 500,
    auth: (callback) => {
      const value = ticket();
      callback(value === undefined ? {} : { ticket: value });
    },
  });
  const record = { events: new Map<string, Record<string, any>[]>(), trace: [] as string[] };
  recorded.set(socket, record);
  // Recorded from the start: an event sent right after the handshake is never missed by a later listener.
  socket.onAny((event: string, payload: Record<string, any>) => {
    const list = record.events.get(event) ?? [];
    list.push(payload);
    record.events.set(event, list);
  });
  socket.on("connect", () => record.trace.push(`connect(${socket.recovered ? "recovered" : "new"})`));
  socket.on("disconnect", (reason) => record.trace.push(`disconnect(${reason})`));
  socket.on("connect_error", (error: Error & { data?: unknown }) => record.trace.push(`connect_error(${error.message} ${JSON.stringify(error.data ?? null)})`));
  sockets.push(socket);
  return new Promise((resolve, reject) => {
    const onConnect = () => {
      socket.off("connect_error", onError);
      resolve(socket);
    };
    const onError = (error: Error) => {
      socket.off("connect", onConnect);
      socket.close();
      reject(error);
    };
    socket.once("connect", onConnect);
    socket.once("connect_error", onError);
  });
}

const userSocket = (replicaUrl: string, userId: string, driverId?: string) => connect(replicaUrl, () => ticketFor(userId, driverId));

/** The live list of one event's payloads received by the socket (including those before this call). */
function collect(socket: Socket, event: string) {
  const record = recorded.get(socket)!;
  if (!record.events.has(event)) record.events.set(event, []);
  return record.events.get(event)!;
}

const traceOf = (socket: Socket) => recorded.get(socket)?.trace.join(" > ") ?? "";

/** waitFor with the sockets' connection traces in the failure message. */
async function waitForSockets<T>(what: string, probe: () => Promise<T | undefined | null | false>, watched: Socket[], timeoutMs = 45_000): Promise<T> {
  try {
    return await waitFor(what, probe, timeoutMs);
  } catch (error) {
    throw new Error(`${(error as Error).message}; sockets: ${watched.map(traceOf).join(" || ")}`);
  }
}

const ack = (socket: Socket, event: string, body: unknown) => socket.timeout(5_000).emitWithAck(event, body) as Promise<Record<string, any>>;

async function searchingRide(): Promise<{ rideId: string; riderId: string }> {
  const { rows } = await db.admin.query(
    `INSERT INTO rides.rides (rider_id, quote_id, state, version, region_id, category, pickup_lat, pickup_lon, dropoff_lat, dropoff_lon,
                              amount_minor, currency, payment_id, payment_state, payment_version, payment_authorized_until, search_started_at)
     VALUES (gen_random_uuid(), gen_random_uuid(), 'SEARCHING', 1, 'global-sandbox', 'STANDARD', $1, $2, 40.215, 29.08, 24500, 'TRY',
             gen_random_uuid(), 'AUTHORIZED', 1, now() + interval '6 days', now())
     RETURNING id, rider_id`,
    [PICKUP.lat, PICKUP.lon],
  );
  return { rideId: rows[0].id, riderId: rows[0].rider_id };
}

async function onlineDriver(driverId: string, sessionId: string) {
  const presence = createFleetPresenceHandler({ index: createLiveIndex({ redis, pool: db.pools.location, config: loadMarketplaceConfig({}) }) });
  const event: EventEnvelope = {
    eventId: randomUUID(),
    eventType: "DriverOnlineChanged",
    schemaVersion: 1,
    aggregateType: "driver",
    aggregateId: driverId,
    aggregateVersion: 3,
    occurredAt: new Date().toISOString(),
    producer: "driver-service",
    correlationId: "it-realtime",
    causationId: null,
    regionId: null,
    payload: { driverId, eligibility: "ELIGIBLE", online: true, sessionId, sessionGeneration: 1, category: "STANDARD", seats: 4 },
  };
  await withTransaction(db.pools.location, (client) => presence(client, event));
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Shared trip of the fanout tests.
let trip: { rideId: string; riderId: string; driverId: string; sessionId: string };
let rider: Socket;
let driver: Socket;
let outsider: Socket;

// --- tests ---

test("tickets: missing, foreign-audience, forged and reused tickets are refused", async () => {
  const refused = async (ticket: () => string | undefined) => {
    const error = await connect(A.url, ticket).then(
      () => assert.fail("connected"),
      (failure: Error & { data?: { code?: string } }) => failure,
    );
    assert.equal(error.message, "unauthorized");
    assert.equal(error.data?.code, "invalid_ticket");
  };
  await refused(() => undefined);
  await refused(() => ticketFor(randomUUID(), undefined, "ride"));
  const forger = await createInternalTokenSigner(JSON.stringify(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" })));
  await refused(() => forger({ audience: "realtime", scope: "realtime:connect", clerkSubject: "user_x", userId: randomUUID(), requestId: "it" }));

  const ticket = ticketFor(randomUUID());
  const first = await connect(A.url, () => ticket);
  assert.ok(first.connected);
  await refused(() => ticket); // same ticket on another replica as well
  first.close();
});

test("ride rooms need the ride service's participant check; offers reach only the driver, across replicas", async () => {
  trip = { ...(await searchingRide()), driverId: randomUUID(), sessionId: randomUUID() };
  rider = await userSocket(A.url, trip.riderId);
  driver = await userSocket(B.url, randomUUID(), trip.driverId);
  outsider = await userSocket(A.url, randomUUID());
  const riderStates = collect(rider, SOCKET_EVENTS.rideState);
  const offers = collect(driver, SOCKET_EVENTS.driverOffer);
  const closed = collect(driver, SOCKET_EVENTS.driverOfferClosed);

  const joined = await ack(rider, SOCKET_EVENTS.rideSubscribe, { rideId: trip.rideId });
  assert.equal(joined.ok, true);
  assert.deepEqual({ ...joined.snapshot, serverTime: undefined }, { rideId: trip.rideId, state: "SEARCHING", rideVersion: 1, role: "rider", serverTime: undefined });
  assert.deepEqual(await ack(outsider, SOCKET_EVENTS.rideSubscribe, { rideId: trip.rideId }), { ok: false, code: "ride_not_found" });
  assert.deepEqual(await ack(driver, SOCKET_EVENTS.rideSubscribe, { rideId: trip.rideId }), { ok: false, code: "ride_not_found" }, "not assigned yet");
  assert.deepEqual(await ack(outsider, SOCKET_EVENTS.rideSubscribe, { rideId: "not-a-uuid" }), { ok: false, code: "validation_failed" });

  // Ride service commands -> outbox -> Kafka -> replica A's consumer -> adapter -> the driver's socket on B.
  const offer = await rides.reserve(trip.rideId, trip.driverId, "it-realtime");
  await waitFor("offer on the driver socket", async () => offers.length > 0);
  assert.equal(offers[0]!.offerId, offer.offerId);
  assert.equal(offers[0]!.rideId, trip.rideId);
  await waitFor("OFFERED to the rider", async () => riderStates.some((event) => event.state === "OFFERED"));

  await rides.acceptOffer(offer.offerId, trip.driverId, "it-realtime", offer.fencingToken);
  await waitFor("offer closed", async () => closed.some((event) => event.reason === "accepted"));
  await waitFor("DRIVER_ASSIGNED to the rider", async () => riderStates.some((event) => event.state === "DRIVER_ASSIGNED"));
  const driverJoined = await ack(driver, SOCKET_EVENTS.rideSubscribe, { rideId: trip.rideId });
  assert.equal(driverJoined.snapshot.role, "driver");
  assert.deepEqual([...recorded.get(outsider)!.events.keys()].filter((event) => collect(outsider, event).length > 0), [], "nothing reaches a socket outside the rooms");
  const versions = riderStates.map((event) => event.rideVersion);
  assert.deepEqual(versions, [...versions].sort((a, b) => a - b), "versions arrive in order");
});

test("trip GPS: driver socket frame -> marketplace (broker ack) -> Kafka -> only the ride room; stale after silence", async () => {
  await onlineDriver(trip.driverId, trip.sessionId);
  const riderFixes = collect(rider, SOCKET_EVENTS.driverLocation);
  const outsiderFixes = collect(outsider, SOCKET_EVENTS.driverLocation);
  await waitFor("trip mapping", async () => (await redis.get(`rt:ride-of:${trip.driverId}`)) === trip.rideId);

  const frame = (sequence: number) => ({
    sessionId: trip.sessionId,
    points: [{ eventId: randomUUID(), sequence, observedAt: new Date().toISOString(), latitude: 40.2011, longitude: 29.0612, accuracyM: 7, headingDeg: 45 }],
  });
  const answer = await ack(driver, SOCKET_EVENTS.driverLocation, frame(1));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.result.durability, "kafka_acked");
  assert.equal(answer.result.accepted, 1);
  assert.deepEqual((await ack(driver, SOCKET_EVENTS.driverLocation, { sessionId: randomUUID(), points: frame(2).points })).code, "session_mismatch");
  assert.deepEqual(await ack(outsider, SOCKET_EVENTS.driverLocation, frame(3)), { ok: false, code: "not_a_driver" });

  await waitFor("trip fix at the rider", async () => riderFixes.length > 0);
  assert.equal(riderFixes[0]!.rideId, trip.rideId);
  assert.equal(riderFixes[0]!.lat, 40.2011);
  assert.equal(riderFixes[0]!.sequence, 1);
  assert.deepEqual(outsiderFixes, []);

  // No fix for longer than staleAfterSec: one stale notice per gap (a replica with a later clock scans).
  const stale = collect(rider, SOCKET_EVENTS.locationStale);
  const later = await replica({}, () => Date.now() + 31_000);
  assert.ok((await later.realtime.announceStale()) >= 1);
  await waitFor("stale notice", async () => stale.length === 1);
  assert.equal(stale[0]!.rideId, trip.rideId);
  await delay(4_100); // the scan lock
  assert.equal(await later.realtime.announceStale(), 0, "announced once until the next fix");
});

test("reconnect: a fresh ticket on every connect; the snapshot closes a gap", async () => {
  const reconnecting = await connect(A.url, () => ticketFor(trip.riderId), { reconnection: true });
  const states = collect(reconnecting, SOCKET_EVENTS.rideState);
  assert.equal((await ack(reconnecting, SOCKET_EVENTS.rideSubscribe, { rideId: trip.rideId })).ok, true);
  const before = await db.admin.query("SELECT version::int FROM rides.rides WHERE id = $1", [trip.rideId]);

  // Network drop, then an event while the phone is away.
  (reconnecting.io.engine as unknown as { close(): void }).close();
  await waitForSockets("disconnected", async () => !reconnecting.connected, [reconnecting]);
  const arriving = await rides.advance(trip.rideId, trip.driverId, "DRIVER_ARRIVING", undefined, "it-realtime");
  assert.ok(arriving.version > before.rows[0].version);
  await waitForSockets("reconnected", async () => reconnecting.connected, [reconnecting, rider]);

  const snapshot = await ack(reconnecting, SOCKET_EVENTS.rideSubscribe, { rideId: trip.rideId });
  assert.equal(snapshot.snapshot.state, "DRIVER_ARRIVING");
  assert.ok(snapshot.snapshot.rideVersion >= arriving.version, "the snapshot is at least as new as the missed event");
  // Recovered or not, the client never applies a version older than its snapshot.
  assert.ok(states.every((event) => event.rideVersion <= snapshot.snapshot.rideVersion));
  reconnecting.close();
});

test("session expiry: session.expiring, auth.refresh with a fresh ticket, disconnect without one", async () => {
  const short = await replica({ sessionSec: 2 });
  const userId = randomUUID();
  const kept = await userSocket(short.url, userId);
  const dropped = await userSocket(short.url, randomUUID());
  const expiring = collect(kept, SOCKET_EVENTS.sessionExpiring);
  await waitForSockets("session.expiring", async () => expiring.length > 0, [kept]);
  assert.deepEqual(await ack(kept, SOCKET_EVENTS.authRefresh, { ticket: ticketFor(randomUUID()) }), { ok: false, code: "invalid_ticket" }, "another user's ticket");
  // Refresh halfway through the 2 s session: the new session runs 2 s from the refresh.
  await delay(1_200);
  const refreshed = await ack(kept, SOCKET_EVENTS.authRefresh, { ticket: ticketFor(userId) });
  assert.equal(refreshed.ok, true);
  assert.ok(Date.parse(refreshed.expiresAt) > Date.now() + 1_500);
  await delay(1_300); // past the first expiry, before the refreshed one
  assert.equal(dropped.connected, false, `expired without a refresh: ${traceOf(dropped)}`);
  assert.equal(kept.connected, true, `refreshed in time: ${traceOf(kept)}`);
  kept.close();
});

test("a slow client is disconnected instead of buffering without bound", async () => {
  const strict = await replica({ maxWriteBuffer: 5 });
  const userId = randomUUID();
  const slow = await userSocket(strict.url, userId);
  // Stop reading: a burst fills the socket buffers, then later packets wait in the server's queue.
  const transport = (slow.io.engine as unknown as { transport: { ws: { pause(): void; terminate(): void } } }).transport;
  transport.ws.pause();
  const room = strict.realtime.io.local.to(`user:${userId}`); // this replica only, nothing through the adapter
  const blob = "x".repeat(60_000);
  for (let i = 0; i < 300; i++) room.emit("load.test", { i, blob });
  for (let i = 0; i < 40 && strict.realtime.io.sockets.sockets.size > 0; i++) {
    room.emit("load.tick", { i });
    await delay(250);
  }
  await waitForSockets("slow socket cut off", async () => strict.realtime.io.sockets.sockets.size === 0, [slow], 10_000);
  transport.ws.terminate();
});

test("a disabled account loses its sockets on every replica", async () => {
  const userId = randomUUID();
  const onA = await userSocket(A.url, userId);
  const onB = await userSocket(B.url, userId);
  const disabled: EventEnvelope = {
    eventId: randomUUID(),
    eventType: "UserDisabled",
    schemaVersion: 1,
    aggregateType: "user",
    aggregateId: userId,
    aggregateVersion: 2,
    occurredAt: new Date().toISOString(),
    producer: "identity-service",
    correlationId: "it-realtime",
    causationId: null,
    regionId: null,
    payload: { userId, state: "SUSPENDED" },
  };
  await B.realtime.handleIdentity([{ topic: "identity.user.events.v1", partition: 0, offset: "0", key: Buffer.from(userId), value: Buffer.from(JSON.stringify(disabled)) }]);
  await waitForSockets("both sockets closed", async () => !onA.connected && !onB.connected, [onA, onB]);
  assert.equal(rider.connected, true, `other users keep their sockets: ${traceOf(rider)}`);
});

test("an ended ride's room stays open for its payment (capture after completion), then closes", async () => {
  const room = `ride:${trip.rideId}`;
  const riderStates = collect(rider, SOCKET_EVENTS.rideState);
  const payments = collect(rider, SOCKET_EVENTS.paymentStatus);
  await rides.advance(trip.rideId, trip.driverId, "DRIVER_ARRIVED", undefined, "it-realtime");
  await rides.advance(trip.rideId, trip.driverId, "START", undefined, "it-realtime");
  await rides.advance(trip.rideId, trip.driverId, "COMPLETE", undefined, "it-realtime");
  await waitForSockets("COMPLETED at the rider", async () => riderStates.some((event) => event.state === "COMPLETED"), [rider]);

  const paymentId = randomUUID();
  const payment = (eventType: string, version: number, state: string) => {
    const envelope: EventEnvelope = {
      eventId: randomUUID(),
      eventType,
      schemaVersion: 1,
      aggregateType: "payment",
      aggregateId: paymentId,
      aggregateVersion: version,
      occurredAt: new Date().toISOString(),
      producer: "payment-service",
      correlationId: "it-realtime",
      causationId: null,
      regionId: null,
      payload: { paymentId, rideId: trip.rideId, state, amountMinor: 24500, currency: "TRY", authorizedUntil: null, reason: null },
    };
    return { topic: PAYMENTS_TOPIC, partition: 0, offset: String(version), key: Buffer.from(paymentId), value: Buffer.from(JSON.stringify(envelope)) };
  };

  // The saga captures only after RideCompleted: the rider's screen must still hear about it.
  await A.realtime.handlePayments([payment("PaymentCaptured", 4, "CAPTURED")]);
  await waitForSockets("capture at the rider after completion", async () => payments.some((event) => event.state === "CAPTURED"), [rider]);

  // A replica with a 1 s grace handles the (redelivered) completion: the room closes on every replica.
  const { rows } = await db.admin.query("SELECT payload FROM rides.outbox_events WHERE aggregate_id = $1 AND event_type = 'RideCompleted'", [trip.rideId]);
  assert.equal(rows.length, 1);
  const short = await replica({ endedRideRoomSec: 1 });
  await short.realtime.handleRides([{ topic: RIDES_TOPIC, partition: 0, offset: "0", key: Buffer.from(trip.rideId), value: Buffer.from(JSON.stringify(rows[0].payload)) }]);
  const inRoom = () => [A.realtime.io.sockets.sockets.get(rider.id!), B.realtime.io.sockets.sockets.get(driver.id!)].some((socket) => socket?.rooms.has(room));
  assert.equal(inRoom(), true, "still open during the grace period");
  await waitForSockets("room closed", async () => !inRoom(), [rider, driver], 10_000);

  await A.realtime.handlePayments([payment("RefundSucceeded", 5, "REFUNDED")]);
  await delay(1_000);
  assert.ok(!payments.some((event) => event.state === "REFUNDED"), "nothing reaches a closed ride room");
  assert.equal(rider.connected, true);
});
