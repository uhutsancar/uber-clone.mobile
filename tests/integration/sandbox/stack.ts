// Sandbox profile only (`npm run sandbox:up`): the whole Faz 4 backend in one
// process for the device smoke (Expo Go -> adb reverse -> 127.0.0.1:8180), on a
// fresh database of the disposable test PostGIS plus the test Redis and Kafka.
// Real Clerk session verification and real Stripe test mode (the live-key guard
// applies); webhooks arrive from the Stripe CLI listener. Two things are
// labelled test fixtures because their real counterparts do not exist yet:
//   - the route is a straight-line estimate (B-05: no Google Routes key yet);
//   - there is no dispatcher before Faz 5, so booking is allowed without one and
//     a test driver id moves the ride through drive.ts (loopback control port).
// It never reads DATABASE_URL (the harness refuses to run when it is set).
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:http";

import { PAYMENT_EVENT_TYPES, PAYMENTS_TOPIC, RIDES_TOPIC } from "@uber-clone/contracts";
import { createInboxConsumer, createOutboxRelay, describeError, type InboxConsumer, type Logger, type OutboxRelay } from "@uber-clone/kafka";
import { createInternalTokenSigner, createInternalTokenVerifier, intFromEnv, readSecret } from "@uber-clone/service-kit";
import type { FastifyInstance } from "fastify";
import { Redis } from "ioredis";

import { buildGateway } from "../../../services/api-gateway/src/app.ts";
import { createClerkVerifier } from "../../../services/api-gateway/src/clerk-auth.ts";
import { createRedisRateLimiter } from "../../../services/api-gateway/src/rate-limit.ts";
import { createUserResolver } from "../../../services/api-gateway/src/user-resolver.ts";
import { createUserService } from "../../../services/identity/src/application/users.ts";
import { buildIdentityApp } from "../../../services/identity/src/presentation/http.ts";
import { createPaymentJobs } from "../../../services/payment/src/application/jobs.ts";
import { createOperationWorker } from "../../../services/payment/src/application/operations.ts";
import { createPaymentService } from "../../../services/payment/src/application/payments.ts";
import { RIDE_EVENTS_ACCEPTED, handleRideEvent } from "../../../services/payment/src/application/saga.ts";
import { createWebhookIngest, createWebhookWorker } from "../../../services/payment/src/application/webhooks.ts";
import { loadStripeConfig } from "../../../services/payment/src/config.ts";
import { createStripeProvider } from "../../../services/payment/src/infrastructure/stripe-provider.ts";
import { buildPaymentApp } from "../../../services/payment/src/presentation/http.ts";
import { RideFailure, createRideService } from "../../../services/ride/src/application/rides.ts";
import { createPricingClient } from "../../../services/ride/src/infrastructure/pricing-client.ts";
import { buildRideApp } from "../../../services/ride/src/presentation/http.ts";
import { createQuoteService } from "../../../services/routing-pricing/src/application/quotes.ts";
import type { LatLon, RouteProvider } from "../../../services/routing-pricing/src/domain/route.ts";
import { buildRoutingPricingApp } from "../../../services/routing-pricing/src/presentation/http.ts";
import { createTestDatabase, listen } from "../test/harness.ts";
import { kafka } from "../test/kafka-harness.ts";

/** drive.ts calls this port inside the container; compose does not publish it. */
const CONTROL_PORT = 8181;

const env = process.env;
const write = (level: string) => (details: object, msg: string) =>
  console.log(JSON.stringify({ level, time: new Date().toISOString(), service: "sandbox-stack", msg, ...details }));
const log: Logger = { info: write("info"), warn: write("warn"), error: write("error") };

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
const db = await createTestDatabase("sandbox", ["identity", "ride", "pricing", "payment"]);
const apps: FastifyInstance[] = [];
const internalKeys = generateKeyPairSync("ed25519");
const publicJwk = JSON.stringify(internalKeys.publicKey.export({ format: "jwk" }));
const signInternal = await createInternalTokenSigner(JSON.stringify(internalKeys.privateKey.export({ format: "jwk" })));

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
await ensureTopics([RIDES_TOPIC, `${RIDES_TOPIC}.dlq`, PAYMENTS_TOPIC, `${PAYMENTS_TOPIC}.dlq`]);

const redis = new Redis({ host: env.TEST_REDIS_HOST ?? "test-redis", password: env.TEST_REDIS_PASSWORD ?? "test", maxRetriesPerRequest: 1 });

const identityUrl = await listen(
  buildIdentityApp({ users: createUserService(db.pools.identity), verifyInternal: await createInternalTokenVerifier(publicJwk, "identity"), webhookSigningSecret: null, logLevel: "warn" }),
  apps,
);
const pricingUrl = await listen(
  buildRoutingPricingApp({
    createQuotes: () => createQuoteService({ pool: db.pools.pricing, routes: straightLineRoutes, ttlSeconds: 300 }),
    verifyInternal: await createInternalTokenVerifier(publicJwk, "routing-pricing"),
    logLevel: "warn",
  }),
  apps,
);
// Test profile: booking does not need a dispatcher here (drive.ts plays the driver).
const rides = createRideService({ pool: db.pools.ride, pricing: createPricingClient({ origin: pricingUrl, timeoutMs: 5_000 }), dispatchAvailable: true });
const rideUrl = await listen(buildRideApp({ rides, verifyInternal: await createInternalTokenVerifier(publicJwk, "ride"), storeReady: async () => true, logLevel: "warn" }), apps);

const payments = createPaymentService({ pool: db.pools.payment, provider, log });
const operations = createOperationWorker({ pool: db.pools.payment, provider, log });
const webhooks = createWebhookWorker({ pool: db.pools.payment, provider, log });
const jobs = createPaymentJobs({
  runOperations: () => operations.runDue(),
  runWebhooks: () => webhooks.runDue(),
  reconcile: () => payments.reconcileDue(),
  log,
});
const paymentUrl = await listen(
  buildPaymentApp({
    payments,
    ingestWebhook: createWebhookIngest({ pool: db.pools.payment, provider }),
    verifyInternal: await createInternalTokenVerifier(publicJwk, "payment"),
    storeReady: async () => true,
    onWebhookQueued: () => jobs.poke(),
    logLevel: "warn",
  }),
  apps,
);

const gateway = buildGateway({
  config: {
    upstreams: { identity: identityUrl, driver: "http://127.0.0.1:9", ride: rideUrl, "routing-pricing": pricingUrl, payment: paymentUrl },
    limits: { perIpPerMinute: 600, perUserPerMinute: 120 },
    upstreamTimeoutMs: 15_000,
    logLevel: "info",
  },
  verifyClerk: createClerkVerifier({ jwtKey: clerkKey, issuer: clerkIssuer }),
  rateLimit: createRedisRateLimiter(redis),
  resolveUser: createUserResolver({ identityOrigin: identityUrl, sign: signInternal, timeoutMs: 5_000 }),
  signInternal,
});
apps.push(gateway);

const relays: OutboxRelay[] = [
  createOutboxRelay({ kafka, pool: db.pools.ride, schema: "rides", log }),
  createOutboxRelay({ kafka, pool: db.pools.payment, schema: "payments", log }),
];
const consumers: InboxConsumer[] = [
  createInboxConsumer({
    kafka,
    pool: db.pools.payment,
    schema: "payments",
    consumerName: "payments.ride-saga",
    topic: RIDES_TOPIC,
    dlqTopic: `${RIDES_TOPIC}.dlq`,
    accepts: RIDE_EVENTS_ACCEPTED,
    handle: handleRideEvent,
    log,
  }),
  createInboxConsumer({
    kafka,
    pool: db.pools.ride,
    schema: "rides",
    consumerName: "rides.payment-projection",
    topic: PAYMENTS_TOPIC,
    dlqTopic: `${PAYMENTS_TOPIC}.dlq`,
    accepts: Object.fromEntries(PAYMENT_EVENT_TYPES.map((type) => [type, [1]])),
    handle: (client, event) => rides.applyPaymentEvent(client, event),
    log,
  }),
];
for (const relay of relays) relay.start();
for (const consumer of consumers) void consumer.start().catch((error: unknown) => log.error({ err: describeError(error) }, "consumer stopped"));
jobs.start();
const sweeper = setInterval(() => {
  rides.expireUnpaid(intFromEnv(env, "PAYMENT_WINDOW_SECONDS", 900, 60, 3_600)).catch((error: unknown) => log.warn({ err: describeError(error) }, "payment window sweep failed"));
}, 30_000);

// --- loopback control port for drive.ts (not published by compose) ---
/** Test driver of this sandbox run (no driver accounts or dispatcher before Faz 5). */
const TEST_DRIVER_ID = randomUUID();
const NEXT_STEP = {
  DRIVER_ASSIGNED: "DRIVER_ARRIVING",
  DRIVER_ARRIVING: "DRIVER_ARRIVED",
  DRIVER_ARRIVED: "START",
  IN_PROGRESS: "COMPLETE",
} as const;

async function rideState(rideId: string) {
  const { rows } = await db.admin.query<{ state: string; driver: string | null }>(
    "SELECT state, assigned_driver_id AS driver FROM rides.rides WHERE id = $1",
    [rideId],
  );
  if (!rows[0]) throw new RideFailure("ride_not_found");
  return rows[0];
}

async function latestRide(): Promise<string | null> {
  const { rows } = await db.admin.query<{ id: string }>("SELECT id FROM rides.rides ORDER BY created_at DESC LIMIT 1");
  return rows[0]?.id ?? null;
}

async function describe(rideId: string) {
  const { rows } = await db.admin.query(
    `SELECT r.state AS ride, r.payment_state AS projection, p.state AS payment, p.amount_minor::int AS amount, p.currency,
            p.captured_minor::int AS captured, p.refunded_minor::int AS refunded, p.review_reason AS review,
            left(p.provider_intent_id, 6) || '…' || right(p.provider_intent_id, 4) AS intent
     FROM rides.rides r LEFT JOIN payments.payments p ON p.ride_id = r.id WHERE r.id = $1`,
    [rideId],
  );
  return rows[0] ?? null;
}

/** `start`: SEARCHING -> IN_PROGRESS (START needs the AUTHORIZED projection); `complete`: on to COMPLETED (capture). */
async function drive(rideId: string, action: string) {
  if (action === "status") return describe(rideId);
  if (action !== "start" && action !== "complete") throw new RideFailure("invalid_transition");
  const goal = action === "start" ? "IN_PROGRESS" : "COMPLETED";
  for (let ride = await rideState(rideId); ride.state !== goal; ride = await rideState(rideId)) {
    if (ride.state === "SEARCHING") {
      const { offerId } = await rides.reserve(rideId, TEST_DRIVER_ID, "sandbox-drive");
      await rides.acceptOffer(offerId, TEST_DRIVER_ID, "sandbox-drive");
      continue;
    }
    const step = NEXT_STEP[ride.state as keyof typeof NEXT_STEP];
    if (!step || !ride.driver) throw new RideFailure("invalid_transition");
    await rides.advance(rideId, ride.driver, step, undefined, "sandbox-drive");
  }
  return describe(rideId);
}

const control = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const answer = (status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  void (async () => {
    const rideId = url.searchParams.get("ride") === "latest" ? await latestRide() : url.searchParams.get("ride");
    if (!rideId) return answer(404, { error: "no ride yet" });
    answer(200, { rideId, ...(await drive(rideId, url.pathname.slice(1))) });
  })().catch((error: unknown) => answer(409, { error: error instanceof RideFailure ? error.code : describeError(error) }));
});
control.listen(CONTROL_PORT, "127.0.0.1");

await gateway.listen({ host: "0.0.0.0", port });
log.info(
  { port, routes: "straight-line test fixture (B-05)", stripe: "test mode", webhooks: "Stripe CLI listener" },
  "sandbox stack ready",
);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(sweeper);
  control.close();
  await jobs.stop();
  for (const consumer of consumers) await consumer.stop();
  for (const relay of relays) await relay.stop();
  for (const app of apps) await app.close();
  redis.disconnect();
  await db.drop();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
