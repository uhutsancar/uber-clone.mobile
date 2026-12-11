// Sandbox profile only (`npm run sandbox:up`): the whole Faz 5 backend in one
// process for the device smoke (Expo Go -> adb reverse -> 127.0.0.1:8180 HTTP,
// 127.0.0.1:8190 Socket.IO), on a fresh database of the disposable test PostGIS
// plus the test Redis and Kafka. Real Clerk session verification and real
// Stripe test mode (the live-key guard applies); webhooks arrive from the
// Stripe CLI listener. Labelled test fixtures and simulation:
//   - the route is a straight-line estimate (B-05: no Google Routes key yet),
//     and without a route matrix the dispatcher ranks by great-circle distance;
//   - sim.ts (loopback control port, never published) can approve the device
//     user as a driver, add a service zone around the device, and run
//     SIMULATED drivers whose GPS moves along straight lines. Simulated
//     drivers exist only in this sandbox database and are named as such.
// It never reads DATABASE_URL (the harness refuses to run when it is set).
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:http";

import { createAdapter } from "@socket.io/redis-streams-adapter";
import {
  FLEET_EVENT_TYPES,
  FLEET_TOPIC,
  IDENTITY_TOPIC,
  LOCATION_GPS_TOPIC,
  PAYMENT_EVENT_TYPES,
  PAYMENTS_TOPIC,
  RIDE_EVENT_TYPES,
  RIDES_TOPIC,
} from "@uber-clone/contracts";
import { compileZone, type CompiledZone } from "@uber-clone/geo";
import {
  createInboxConsumer,
  createOutboxRelay,
  createProducer,
  createStreamConsumer,
  describeError,
  type InboxConsumer,
  type Logger,
  type OutboxRelay,
  type StreamConsumer,
  type StreamMessage,
  type StreamRejection,
} from "@uber-clone/kafka";
import {
  createInternalTokenSigner,
  createInternalTokenVerifier,
  createServiceApp,
  createServiceClient,
  intFromEnv,
  readSecret,
} from "@uber-clone/service-kit";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { Redis } from "ioredis";

import { buildGateway } from "../../../services/api-gateway/src/app.ts";
import { createClerkVerifier } from "../../../services/api-gateway/src/clerk-auth.ts";
import { createDriverResolver } from "../../../services/api-gateway/src/driver-resolver.ts";
import { createRedisRateLimiter } from "../../../services/api-gateway/src/rate-limit.ts";
import { createUserResolver } from "../../../services/api-gateway/src/user-resolver.ts";
import { createDriverService } from "../../../services/driver/src/application/drivers.ts";
import { buildDriverApp } from "../../../services/driver/src/presentation/http.ts";
import { createUserService } from "../../../services/identity/src/application/users.ts";
import { buildIdentityApp } from "../../../services/identity/src/presentation/http.ts";
import { loadMarketplaceConfig } from "../../../services/marketplace/src/config.ts";
import { createDispatchEventHandler } from "../../../services/marketplace/src/dispatch/jobs.ts";
import { createDispatchWorker } from "../../../services/marketplace/src/dispatch/worker.ts";
import { createFleetPresenceHandler, createGpsProjection, createRideHoldHandler } from "../../../services/marketplace/src/location/consumers.ts";
import { createIngestion } from "../../../services/marketplace/src/location/ingestion.ts";
import { shardOf } from "../../../services/marketplace/src/location/keys.ts";
import { createLiveIndex } from "../../../services/marketplace/src/location/live-index.ts";
import { createNearbySearch } from "../../../services/marketplace/src/location/nearby.ts";
import { loadZones } from "../../../services/marketplace/src/location/repository.ts";
import { defineScripts } from "../../../services/marketplace/src/location/scripts.ts";
import { buildMarketplaceApp } from "../../../services/marketplace/src/presentation/http.ts";
import { createPaymentJobs } from "../../../services/payment/src/application/jobs.ts";
import { createOperationWorker } from "../../../services/payment/src/application/operations.ts";
import { createCardService } from "../../../services/payment/src/application/cards.ts";
import { createPaymentService } from "../../../services/payment/src/application/payments.ts";
import { RIDE_EVENTS_ACCEPTED, handleRideEvent } from "../../../services/payment/src/application/saga.ts";
import { createWebhookIngest, createWebhookWorker } from "../../../services/payment/src/application/webhooks.ts";
import { loadStripeConfig } from "../../../services/payment/src/config.ts";
import { createStripeProvider } from "../../../services/payment/src/infrastructure/stripe-provider.ts";
import { buildPaymentApp } from "../../../services/payment/src/presentation/http.ts";
import { createRealtimeServer } from "../../../services/realtime/src/server.ts";
import { RideFailure, createRideService } from "../../../services/ride/src/application/rides.ts";
import { createPricingClient } from "../../../services/ride/src/infrastructure/pricing-client.ts";
import { buildRideApp } from "../../../services/ride/src/presentation/http.ts";
import { createQuoteService } from "../../../services/routing-pricing/src/application/quotes.ts";
import type { LatLon, RouteProvider } from "../../../services/routing-pricing/src/domain/route.ts";
import { buildRoutingPricingApp } from "../../../services/routing-pricing/src/presentation/http.ts";
import { createTestDatabase, listen } from "../test/harness.ts";
import { kafka } from "../test/kafka-harness.ts";

/** sim.ts calls this port inside the container; compose does not publish it. */
const CONTROL_PORT = 8181;

const env = process.env;
const write = (level: string) => (details: object, msg: string) =>
  console.log(JSON.stringify({ level, time: new Date().toISOString(), service: "sandbox-stack", msg, ...details }));
const log: Logger = { info: write("info"), warn: write("warn"), error: write("error") };
const serviceLog = { ...log, fatal: write("fatal"), debug() {}, trace() {}, child: () => serviceLog, level: "info", silent() {} } as unknown as FastifyBaseLogger;

// --- configuration: fail closed before anything starts ---
const stripe = loadStripeConfig(env);
if (!stripe.secretKey || !stripe.webhookSecret) {
  throw new Error("The sandbox needs STRIPE_SECRET_KEY (test mode) and STRIPE_WEBHOOK_SECRET (`npm run stripe:webhook-secret`)");
}
const clerkKey = readSecret(env, "CLERK_JWT_KEY")?.replaceAll("\\n", "\n");
const clerkIssuer = env.CLERK_ISSUER?.trim();
if (!clerkKey || !clerkIssuer?.startsWith("https://")) {
  throw new Error("The sandbox verifies real Clerk sessions: set CLERK_JWT_KEY and CLERK_ISSUER");
}
const port = intFromEnv(env, "SANDBOX_PORT", 8180, 1, 65535);
const realtimePort = intFromEnv(env, "SANDBOX_REALTIME_PORT", 8190, 1, 65535);

/** Sandbox test fixture (B-05): great-circle distance with a detour factor, at 30 km/h. The core profile uses Google Routes. */
const straightLineRoutes: RouteProvider = {
  source: "google_routes",
  async computeRoute(from: LatLon, to: LatLon) {
    const rad = (deg: number) => (deg * Math.PI) / 180;
    const a =
      Math.sin(rad(to.lat - from.lat) / 2) ** 2 + Math.cos(rad(from.lat)) * Math.cos(rad(to.lat)) * Math.sin(rad(to.lon - from.lon) / 2) ** 2;
    const distanceM = Math.round(2 * 6_371_000 * Math.asin(Math.sqrt(a)) * 1.3);
    return { distanceM, durationSec: Math.max(60, Math.round(distanceM / (30_000 / 3_600))), polyline: null };
  },
};

const provider = createStripeProvider({ secretKey: stripe.secretKey, webhookSecret: stripe.webhookSecret, timeoutMs: stripe.timeoutMs });
const db = await createTestDatabase("sandbox", ["identity", "driver", "ride", "pricing", "payment", "location", "dispatch"]);
const apps: FastifyInstance[] = [];
const keyPair = async (issuer?: "marketplace" | "realtime") => {
  const keys = generateKeyPairSync("ed25519");
  return {
    publicJwk: JSON.stringify(keys.publicKey.export({ format: "jwk" })),
    sign: await createInternalTokenSigner(JSON.stringify(keys.privateKey.export({ format: "jwk" })), issuer),
  };
};
const gatewayKey = await keyPair();
const marketplaceKey = await keyPair("marketplace");
const realtimeKey = await keyPair("realtime");
const verifier = (audience: Parameters<typeof createInternalTokenVerifier>[1], key = gatewayKey, issuer?: "marketplace" | "realtime") =>
  createInternalTokenVerifier(key.publicJwk, audience, issuer);

async function ensureTopics(names: string[]) {
  const admin = kafka.admin();
  await admin.connect();
  try {
    const existing = new Set(await admin.listTopics());
    const missing = names.filter((name) => !existing.has(name));
    if (missing.length > 0) await admin.createTopics({ topics: missing.map((topic) => ({ topic, numPartitions: 3, replicationFactor: 1 })) });
  } finally {
    await admin.disconnect();
  }
}
const TOPICS = [RIDES_TOPIC, PAYMENTS_TOPIC, FLEET_TOPIC, IDENTITY_TOPIC, LOCATION_GPS_TOPIC];
await ensureTopics([...TOPICS, ...TOPICS.map((topic) => `${topic}.dlq`)]);

const redisOptions = { host: env.TEST_REDIS_HOST ?? "test-redis", password: env.TEST_REDIS_PASSWORD ?? "test" };
const redis = new Redis({ ...redisOptions, maxRetriesPerRequest: 1 });
const adapterRedis = new Redis(redisOptions);
defineScripts(redis);
const producer = createProducer(kafka);
await producer.connect();

// --- services ---
const drivers = createDriverService(db.pools.driver);
const identityUrl = await listen(
  buildIdentityApp({ users: createUserService(db.pools.identity), verifyInternal: await verifier("identity"), webhookSigningSecret: null, logLevel: "warn" }),
  apps,
);
const driverUrl = await listen(buildDriverApp({ drivers, verifyInternal: await verifier("driver"), logLevel: "warn" }), apps);
const pricingUrl = await listen(
  buildRoutingPricingApp({
    createQuotes: () => createQuoteService({ pool: db.pools.pricing, routes: straightLineRoutes, ttlSeconds: 300 }),
    verifyInternal: await verifier("routing-pricing"),
    // No Google key (B-05): the matrix answers 503 and the dispatcher ranks by great-circle distance.
    createMatrix: () => null,
    takeMatrixBudget: () => true,
    verifyMarketplace: await verifier("routing-pricing", marketplaceKey, "marketplace"),
    logLevel: "warn",
  }),
  apps,
);
const rides = createRideService({ pool: db.pools.ride, pricing: createPricingClient({ origin: pricingUrl, timeoutMs: 5_000 }), dispatchAvailable: true, offerTtlSeconds: 20 });
const rideUrl = await listen(
  buildRideApp({
    rides,
    verifyInternal: await verifier("ride"),
    verifyDispatch: await verifier("ride", marketplaceKey, "marketplace"),
    verifyRealtime: await verifier("ride", realtimeKey, "realtime"),
    storeReady: async () => true,
    logLevel: "warn",
  }),
  apps,
);

const payments = createPaymentService({ pool: db.pools.payment, provider, log });
const operations = createOperationWorker({ pool: db.pools.payment, provider, log });
const webhooks = createWebhookWorker({ pool: db.pools.payment, provider, log });
const paymentJobs = createPaymentJobs({
  runOperations: () => operations.runDue(),
  runWebhooks: () => webhooks.runDue(),
  reconcile: () => payments.reconcileDue(),
  log,
});
const paymentUrl = await listen(
  buildPaymentApp({
    payments,
    cards: createCardService({ pool: db.pools.payment, provider }),
    ingestWebhook: createWebhookIngest({ pool: db.pools.payment, provider }),
    verifyInternal: await verifier("payment"),
    storeReady: async () => true,
    onWebhookQueued: () => paymentJobs.poke(),
    logLevel: "warn",
  }),
  apps,
);

// Marketplace: location + dispatch with their own logins.
const config = loadMarketplaceConfig(env);
let zones: CompiledZone[] = [];
async function refreshZones() {
  zones = (await loadZones(db.pools.location)).map((zone) => compileZone(zone));
}
await refreshZones();
const regions = () => [...new Set(zones.map((zone) => zone.regionId))];
const index = createLiveIndex({ redis, pool: db.pools.location, config });
const search = createNearbySearch({ redis, index, zones: () => zones, config });
const ingestion = createIngestion({ pool: db.pools.location, redis, producer: async () => producer, zones: () => zones, config });
const marketplaceUrl = await listen(
  buildMarketplaceApp({
    ingestion,
    search,
    config,
    verifyGateway: await verifier("marketplace"),
    verifyRealtime: await verifier("marketplace", realtimeKey, "realtime"),
    logLevel: "warn",
  }),
  apps,
);
const worker = createDispatchWorker({
  pool: db.pools.dispatch,
  redis,
  search,
  ride: createServiceClient({ origin: rideUrl, audience: "ride", sign: marketplaceKey.sign, caller: "marketplace", timeoutMs: 3_000 }),
  routing: createServiceClient({ origin: pricingUrl, audience: "routing-pricing", sign: marketplaceKey.sign, caller: "marketplace", timeoutMs: 3_000 }),
  config,
  log: serviceLog,
});

const gateway = buildGateway({
  config: {
    upstreams: { identity: identityUrl, driver: driverUrl, ride: rideUrl, "routing-pricing": pricingUrl, payment: paymentUrl, marketplace: marketplaceUrl },
    limits: { perIpPerMinute: 600, perUserPerMinute: 240 },
    upstreamTimeoutMs: 15_000,
    logLevel: "info",
  },
  verifyClerk: createClerkVerifier({ jwtKey: clerkKey, issuer: clerkIssuer }),
  rateLimit: createRedisRateLimiter(redis),
  resolveUser: createUserResolver({ identityOrigin: identityUrl, sign: gatewayKey.sign, timeoutMs: 5_000 }),
  resolveDriver: createDriverResolver({ driverOrigin: driverUrl, sign: gatewayKey.sign, timeoutMs: 5_000 }),
  signInternal: gatewayKey.sign,
});
apps.push(gateway);

// Realtime on its own port (the apps connect with a gateway-issued ticket).
const realtimeApp = createServiceApp({ name: "realtime", logLevel: "warn" });
const realtime = createRealtimeServer({
  httpServer: realtimeApp.server,
  redis,
  adapter: createAdapter(adapterRedis, { streamName: "rt:socket.io", maxLen: 10_000 }),
  verifyTicket: await verifier("realtime"),
  ride: createServiceClient({ origin: rideUrl, audience: "ride", sign: realtimeKey.sign, caller: "realtime", timeoutMs: 3_000 }),
  marketplace: createServiceClient({ origin: marketplaceUrl, audience: "marketplace", sign: realtimeKey.sign, caller: "realtime", timeoutMs: 3_000 }),
  config: { sessionSec: 900, maxSocketsPerUser: 3, maxRideRoomsPerSocket: 4, maxWriteBuffer: 500, gpsMinIntervalMs: 1_000, staleAfterSec: 30, endedRideRoomSec: 600 },
  log: serviceLog,
});
apps.push(realtimeApp);

// --- Kafka: relays, inbox consumers and streams ---
const relays: OutboxRelay[] = [
  createOutboxRelay({ kafka, pool: db.pools.ride, schema: "rides", log }),
  createOutboxRelay({ kafka, pool: db.pools.payment, schema: "payments", log }),
  createOutboxRelay({ kafka, pool: db.pools.driver, schema: "fleet", log }),
  createOutboxRelay({ kafka, pool: db.pools.identity, schema: "identity", log }),
];
const allRideEvents = Object.fromEntries(RIDE_EVENT_TYPES.map((type) => [type, [1]]));
const inbox = (options: Omit<Parameters<typeof createInboxConsumer>[0], "kafka" | "log" | "dlqTopic">) =>
  createInboxConsumer({ ...options, kafka, log, dlqTopic: `${options.topic}.dlq` });
const consumers: InboxConsumer[] = [
  inbox({ pool: db.pools.payment, schema: "payments", consumerName: "payments.ride-saga", topic: RIDES_TOPIC, accepts: RIDE_EVENTS_ACCEPTED, handle: handleRideEvent }),
  inbox({
    pool: db.pools.ride,
    schema: "rides",
    consumerName: "rides.payment-projection",
    topic: PAYMENTS_TOPIC,
    accepts: Object.fromEntries(PAYMENT_EVENT_TYPES.map((type) => [type, [1]])),
    handle: (client, event) => rides.applyPaymentEvent(client, event),
  }),
  inbox({
    pool: db.pools.ride,
    schema: "rides",
    consumerName: "rides.fleet-availability",
    topic: FLEET_TOPIC,
    accepts: Object.fromEntries(FLEET_EVENT_TYPES.map((type) => [type, [1]])),
    handle: (client, event) => rides.applyFleetEvent(client, event),
  }),
  inbox({
    pool: db.pools.driver,
    schema: "fleet",
    consumerName: "fleet.identity-user-projection",
    topic: IDENTITY_TOPIC,
    accepts: { UserSynced: [1], UserDisabled: [1] },
    handle: (client, event) => drivers.applyIdentityEvent(client, event),
  }),
  inbox({
    pool: db.pools.location,
    schema: "location",
    consumerName: "location.fleet-presence",
    topic: FLEET_TOPIC,
    accepts: Object.fromEntries(FLEET_EVENT_TYPES.map((type) => [type, [1]])),
    handle: createFleetPresenceHandler({ index }),
  }),
  inbox({ pool: db.pools.location, schema: "location", consumerName: "location.ride-presence", topic: RIDES_TOPIC, accepts: allRideEvents, handle: createRideHoldHandler({ index }) }),
  inbox({
    pool: db.pools.dispatch,
    schema: "dispatch",
    consumerName: "dispatch.ride-requests",
    topic: RIDES_TOPIC,
    accepts: allRideEvents,
    handle: createDispatchEventHandler({ searchDeadlineSec: config.dispatch.searchDeadlineSec }),
  }),
];
const stream = (groupId: string, topic: string, handleBatch: (messages: StreamMessage[]) => Promise<StreamRejection[]>, dlq = false) =>
  createStreamConsumer({ kafka, groupId, topic, fromBeginning: false, handleBatch, log, ...(dlq ? { dlqTopic: `${topic}.dlq` } : {}) });
const streams: StreamConsumer[] = [
  stream("location.live-projection", LOCATION_GPS_TOPIC, createGpsProjection({ pool: db.pools.location, index }), true),
  stream("realtime.rides", RIDES_TOPIC, (messages) => realtime.handleRides(messages)),
  stream("realtime.payments", PAYMENTS_TOPIC, (messages) => realtime.handlePayments(messages)),
  stream("realtime.identity", IDENTITY_TOPIC, (messages) => realtime.handleIdentity(messages)),
  stream("realtime.trip-location", LOCATION_GPS_TOPIC, (messages) => realtime.handleGps(messages)),
];
for (const relay of relays) relay.start();
for (const consumer of [...consumers, ...streams]) void consumer.start().catch((error: unknown) => log.error({ err: describeError(error) }, "consumer stopped"));
paymentJobs.start();
worker.start();

const timers: NodeJS.Timeout[] = [];
function every(ms: number, name: string, task: () => Promise<unknown>) {
  let busy = false;
  timers.push(
    setInterval(() => {
      if (busy) return;
      busy = true;
      task()
        .catch((error: unknown) => log.warn({ err: describeError(error) }, `${name} failed`))
        .finally(() => (busy = false));
    }, ms),
  );
}
every(30_000, "payment window sweep", () => rides.expireUnpaid(intFromEnv(env, "PAYMENT_WINDOW_SECONDS", 900, 60, 3_600)));
every(1_000, "offer expiry", () => rides.expireDueOffers());
every(10_000, "search deadline", () => rides.sweepOverdueSearches(config.dispatch.searchDeadlineSec + 30));
every(60_000, "zone refresh", refreshZones);
every(2_000, "live index rebuild", () => Promise.all(regions().map((regionId) => index.ensureReady(regionId))));
every(5_000, "live index janitor", () => Promise.all(regions().map((regionId) => index.janitor(shardOf(regionId)))));
every(60_000, "supply reconcile", () => Promise.all(regions().map((regionId) => index.reconcileSupply(shardOf(regionId)))));
every(5_000, "stale trip locations", () => realtime.announceStale());

// --- loopback control port for sim.ts (not published by compose) ---

/** SIMULATED drivers of this sandbox run: their GPS moves on straight lines toward a target. */
interface SimDriver {
  userId: string;
  driverId: string;
  sessionId: string;
  at: { lat: number; lon: number };
  target: { lat: number; lon: number } | null;
  sequence: number;
  seenOffer: string | null;
  timer: NodeJS.Timeout;
}
const simulated = new Map<string, SimDriver>();
const SIM_STEP_SEC = 3;
const SIM_SPEED_MPS = 11; // ~40 km/h

function moveToward(from: { lat: number; lon: number }, to: { lat: number; lon: number }, meters: number) {
  const dy = (to.lat - from.lat) * 111_320;
  const dx = (to.lon - from.lon) * 111_320 * Math.cos((from.lat * Math.PI) / 180);
  const distance = Math.hypot(dx, dy);
  if (distance <= meters) return { ...to };
  const f = meters / distance;
  return { lat: from.lat + (to.lat - from.lat) * f, lon: from.lon + (to.lon - from.lon) * f };
}

async function simTick(sim: SimDriver) {
  if (sim.target) sim.at = moveToward(sim.at, sim.target, SIM_SPEED_MPS * SIM_STEP_SEC);
  const point = {
    eventId: randomUUID(),
    sequence: ++sim.sequence,
    observedAt: new Date().toISOString(),
    latitude: Number(sim.at.lat.toFixed(7)),
    longitude: Number(sim.at.lon.toFixed(7)),
    accuracyM: 5,
    speedMps: sim.target ? SIM_SPEED_MPS : 0,
  };
  await ingestion.ingest(sim.driverId, { sessionId: sim.sessionId, points: [point] });
  // A simulated driver accepts its offer on the tick after it saw it (a few seconds) and drives to the pickup.
  const offer = await rides.currentOffer(sim.driverId);
  if (offer && sim.seenOffer !== offer.offer.id) {
    sim.seenOffer = offer.offer.id;
  } else if (offer) {
    await rides.acceptOffer(offer.offer.id, sim.driverId, "sandbox-sim", offer.fencingToken);
    sim.target = offer.ride.pickup;
    log.info({ driverId: sim.driverId, rideId: offer.ride.id }, "simulated driver accepted the offer");
  }
}

async function startSimDriver(near: { lat: number; lon: number }) {
  const userId = randomUUID(); // no Clerk account: a sandbox-only simulated driver
  const registered = await drivers.register({ userId, category: "STANDARD", seats: 4, plateRef: "SIMULATED" }, "sandbox-sim");
  await drivers.changeEligibility(registered.id, "ELIGIBLE", "sandbox-sim");
  const online = await drivers.setAvailability(userId, true, undefined, "sandbox-sim");
  if (!online.ok || !online.driver.sessionId) throw new Error(`simulated driver could not go online: ${online.ok ? "no session" : online.reason}`);
  // Wait until the location projection has the new session (fleet event over Kafka).
  for (let i = 0; i < 50; i++) {
    const { rows } = await db.admin.query("SELECT session_id FROM location.driver_presence WHERE driver_id = $1", [registered.id]);
    if (rows[0]?.session_id === online.driver.sessionId) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const sim: SimDriver = { userId, driverId: registered.id, sessionId: online.driver.sessionId, at: { ...near }, target: null, sequence: 0, seenOffer: null, timer: undefined as unknown as NodeJS.Timeout };
  sim.timer = setInterval(() => void simTick(sim).catch((error: unknown) => log.warn({ err: describeError(error), driverId: sim.driverId }, "simulated driver tick failed")), SIM_STEP_SEC * 1000);
  simulated.set(sim.driverId, sim);
  await simTick(sim);
  return { driverId: sim.driverId, simulated: true, at: sim.at };
}

async function latestRide(): Promise<string | null> {
  const { rows } = await db.admin.query<{ id: string }>("SELECT id FROM rides.rides ORDER BY created_at DESC LIMIT 1");
  return rows[0]?.id ?? null;
}

async function describeRide(rideId: string) {
  const { rows } = await db.admin.query(
    `SELECT r.state AS ride, r.version::int, r.assigned_driver_id AS driver, r.payment_state AS projection, p.state AS payment,
            p.amount_minor::int AS amount, p.currency, p.captured_minor::int AS captured,
            left(p.provider_intent_id, 6) || '…' || right(p.provider_intent_id, 4) AS intent,
            j.state AS dispatch, j.attempt AS attempts, j.last_error AS "dispatchNote"
     FROM rides.rides r LEFT JOIN payments.payments p ON p.ride_id = r.id LEFT JOIN dispatch.dispatch_jobs j ON j.ride_id = r.id
     WHERE r.id = $1`,
    [rideId],
  );
  return rows[0] ?? null;
}

const STEPS = { arriving: "DRIVER_ARRIVING", arrived: "DRIVER_ARRIVED", start: "START", complete: "COMPLETE" } as const;

async function control(path: string, params: URLSearchParams): Promise<unknown> {
  const point = () => {
    const lat = Number(params.get("lat"));
    const lon = Number(params.get("lon"));
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85 || Math.abs(lon) > 180) throw new RideFailure("invalid_transition");
    return { lat, lon };
  };
  const rideParam = async () => (params.get("ride") === "latest" || !params.get("ride") ? latestRide() : params.get("ride"));
  switch (path) {
    case "/register-driver": {
      // Operator approval of the device user (a real Clerk account that signed in once) as a driver.
      const { rows } = params.get("user")
        ? await db.admin.query("SELECT id FROM identity.users WHERE id = $1", [params.get("user")])
        : await db.admin.query("SELECT id FROM identity.users WHERE state = 'ACTIVE' ORDER BY created_at DESC LIMIT 1");
      if (!rows[0]) return { error: "no signed-in user yet: open an app and sign in first" };
      const userId = rows[0].id as string;
      const existing = await drivers.profile(userId);
      const driver = existing ?? (await drivers.register({ userId, category: "STANDARD", seats: 4, plateRef: "sandbox-plate" }, "sandbox-operator"));
      await drivers.changeEligibility(driver.id, "ELIGIBLE", "sandbox-operator");
      return { userId, driverId: driver.id, eligibility: "ELIGIBLE" };
    }
    case "/zone": {
      // A square sandbox service zone around the device (the seeded market is Bursa).
      const { lat, lon } = point();
      const km = Math.min(30, Math.max(2, Number(params.get("km") ?? 15)));
      const dLat = km / 111.32;
      const dLon = km / (111.32 * Math.cos((lat * Math.PI) / 180));
      const ring = [[lon - dLon, lat - dLat], [lon + dLon, lat - dLat], [lon + dLon, lat + dLat], [lon - dLon, lat + dLat], [lon - dLon, lat - dLat]];
      const wkt = `MULTIPOLYGON(((${ring.map(([x, y]) => `${x!.toFixed(6)} ${y!.toFixed(6)}`).join(", ")})))`;
      const { rows } = await db.admin.query(
        `INSERT INTO location.service_zones (region_id, name, geometry, version)
         VALUES ('sandbox', 'device-area', ST_GeomFromText($1, 4326)::geography,
                 COALESCE((SELECT max(version) + 1 FROM location.service_zones WHERE region_id = 'sandbox' AND name = 'device-area'), 1))
         RETURNING version::int`,
        [wkt],
      );
      await refreshZones();
      await index.ensureReady("sandbox");
      return { regionId: "sandbox", version: rows[0].version, km };
    }
    case "/sim-driver": {
      if (params.get("lat")) return startSimDriver(point());
      const rideId = await rideParam();
      const ride = rideId ? await rides.dispatchContext(rideId) : null;
      if (!ride) return { error: "give lat/lon or book a ride first" };
      // ~600 m from the pickup, so the dispatcher finds it.
      return startSimDriver({ lat: ride.pickup.lat + 0.004, lon: ride.pickup.lon + 0.003 });
    }
    case "/sim-offline": {
      for (const sim of simulated.values()) {
        clearInterval(sim.timer);
        await drivers.setAvailability(sim.userId, false, undefined, "sandbox-sim");
      }
      const count = simulated.size;
      simulated.clear();
      return { offline: count };
    }
    case "/advance": {
      const rideId = await rideParam();
      const step = STEPS[params.get("step") as keyof typeof STEPS];
      if (!rideId || !step) return { error: "usage: advance arriving|arrived|start|complete [rideId|latest]" };
      const ride = await rides.dispatchContext(rideId);
      const sim = ride?.assignedDriverId ? simulated.get(ride.assignedDriverId) : undefined;
      if (!ride || !sim) return { error: "the ride's driver is not a simulated driver of this sandbox" };
      await rides.advance(rideId, sim.driverId, step, undefined, "sandbox-sim");
      if (step === "START") sim.target = ride.dropoff;
      if (step === "COMPLETE") sim.target = null;
      return { rideId, ...(await describeRide(rideId)) };
    }
    case "/status": {
      const rideId = await rideParam();
      if (!rideId) return { error: "no ride yet" };
      return { rideId, ...(await describeRide(rideId)), simulatedDrivers: simulated.size };
    }
    default:
      return { error: "unknown command" };
  }
}

const controlServer = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const answer = (status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  void control(url.pathname, url.searchParams)
    .then((body) => answer(body && typeof body === "object" && "error" in body ? 409 : 200, body))
    .catch((error: unknown) => answer(409, { error: error instanceof RideFailure ? error.code : describeError(error) }));
});
controlServer.listen(CONTROL_PORT, "127.0.0.1");

await realtimeApp.listen({ host: "0.0.0.0", port: realtimePort });
await gateway.listen({ host: "0.0.0.0", port });
log.info(
  { port, realtimePort, regions: regions(), routes: "straight-line test fixture (B-05)", eta: "great-circle (no route matrix key)", stripe: "test mode" },
  "sandbox stack ready",
);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  for (const timer of timers) clearInterval(timer);
  for (const sim of simulated.values()) clearInterval(sim.timer);
  controlServer.close();
  await worker.stop();
  await paymentJobs.stop();
  for (const consumer of [...consumers, ...streams]) await consumer.stop();
  for (const relay of relays) await relay.stop();
  await realtime.close();
  for (const app of apps) await app.close();
  await producer.disconnect();
  redis.disconnect();
  adapterRedis.disconnect();
  await db.drop();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
