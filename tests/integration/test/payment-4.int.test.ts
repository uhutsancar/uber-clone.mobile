// Faz 4A/4B: the ride <-> payment saga over real HTTP (gateway), a real Kafka
// broker and a disposable PostGIS, with every service in-process. The payment
// provider is the controlled fake of fake-stripe.ts (test code only): it keeps
// Stripe's idempotency semantics and injects timeouts, drops and declines, so
// crash and retry paths are deterministic. Webhook signatures are generated
// and verified with the official Stripe SDK. The real Stripe Sandbox run is
// stripe-sandbox.int.test.ts.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { EventEnvelopeSchema, PAYMENT_EVENT_TYPES, PAYMENTS_TOPIC, RIDES_TOPIC } from "@uber-clone/contracts";
import { appendOutboxEvent, createPool, loadDbConfig, withTransaction } from "@uber-clone/db";
import { createInboxConsumer, createOutboxRelay, type InboxConsumer, type OutboxRelay } from "@uber-clone/kafka";
import { createInternalTokenSigner, createInternalTokenVerifier } from "@uber-clone/service-kit";
import type { FastifyInstance } from "fastify";
import { Redis } from "ioredis";

import { buildGateway } from "../../../services/api-gateway/src/app.ts";
import { createClerkVerifier } from "../../../services/api-gateway/src/clerk-auth.ts";
import { createRedisRateLimiter } from "../../../services/api-gateway/src/rate-limit.ts";
import { createDriverResolver } from "../../../services/api-gateway/src/driver-resolver.ts";
import { createUserResolver } from "../../../services/api-gateway/src/user-resolver.ts";
import { createUserService } from "../../../services/identity/src/application/users.ts";
import { buildIdentityApp } from "../../../services/identity/src/presentation/http.ts";
import { createOperationWorker, type OperationWorker } from "../../../services/payment/src/application/operations.ts";
import { createCardService } from "../../../services/payment/src/application/cards.ts";
import { createPaymentService, type PaymentService } from "../../../services/payment/src/application/payments.ts";
import { RIDE_EVENTS_ACCEPTED, handleRideEvent } from "../../../services/payment/src/application/saga.ts";
import { createWebhookIngest, createWebhookWorker, type WebhookWorker } from "../../../services/payment/src/application/webhooks.ts";
import * as paymentRepo from "../../../services/payment/src/infrastructure/payment-repository.ts";
import { buildPaymentApp } from "../../../services/payment/src/presentation/http.ts";
import { createRideService, type RideService } from "../../../services/ride/src/application/rides.ts";
import { createPricingClient } from "../../../services/ride/src/infrastructure/pricing-client.ts";
import { buildRideApp } from "../../../services/ride/src/presentation/http.ts";
import { createQuoteService } from "../../../services/routing-pricing/src/application/quotes.ts";
import { createSurgeReader } from "../../../services/routing-pricing/src/infrastructure/surge-reader.ts";
import type { RouteProvider } from "../../../services/routing-pricing/src/domain/route.ts";
import { buildRoutingPricingApp } from "../../../services/routing-pricing/src/presentation/http.ts";
import { createFakeStripe } from "./fake-stripe.ts";
import { call, createClerkIssuer, createTestDatabase, listen } from "./harness.ts";
import { createTopics, kafka, memoryLog, readTopic, waitFor } from "./kafka-harness.ts";

const WEBHOOK_SECRET = "whsec_integrationTestSecret";
const fake = createFakeStripe(WEBHOOK_SECRET);
const clerk = createClerkIssuer();
const internalKeys = generateKeyPairSync("ed25519");
const apps: FastifyInstance[] = [];
const PICKUP = { lat: 41.0082, lon: 28.9784, address: "Sultanahmet" };
const DROPOFF = { lat: 41.0422, lon: 29.0083, address: "Besiktas" };
// Test route fixture (the Google provider is not called in tests).
const routes: RouteProvider = {
  source: "google_routes",
  async computeRoute() {
    return { distanceM: 12_345, durationSec: 1_499, polyline: null };
  },
};

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let redis: Redis;
let rides: RideService;
let payments: PaymentService;
let operations: OperationWorker;
let webhooks: WebhookWorker;
let gateway = "";
const relays: OutboxRelay[] = [];
const consumers: InboxConsumer[] = [];
let paymentRelay: OutboxRelay;
let rideEventsConsumer: InboxConsumer;
const log = memoryLog();

function startPaymentRelay() {
  paymentRelay = createOutboxRelay({ kafka, pool: db.pools.payment, schema: "payments", log: log.log, idleMs: 100 });
  relays.push(paymentRelay);
  paymentRelay.start();
}

before(async () => {
  db = await createTestDatabase("pay4", ["identity", "ride", "pricing", "payment"]);
  await createTopics([
    [RIDES_TOPIC, 3],
    [`${RIDES_TOPIC}.dlq`, 3],
    [PAYMENTS_TOPIC, 3],
    [`${PAYMENTS_TOPIC}.dlq`, 3],
  ]);
  redis = new Redis({ host: process.env.TEST_REDIS_HOST ?? "test-redis", password: process.env.TEST_REDIS_PASSWORD ?? "test", maxRetriesPerRequest: 1 });
  const publicJwk = JSON.stringify(internalKeys.publicKey.export({ format: "jwk" }));
  const signInternal = await createInternalTokenSigner(JSON.stringify(internalKeys.privateKey.export({ format: "jwk" })));

  const identityUrl = await listen(
    buildIdentityApp({ users: createUserService(db.pools.identity), verifyInternal: await createInternalTokenVerifier(publicJwk, "identity"), webhookSigningSecret: null, logLevel: "warn" }),
    apps,
  );
  const pricingUrl = await listen(
    buildRoutingPricingApp({
      createQuotes: () => createQuoteService({ pool: db.pools.pricing, routes, surge: createSurgeReader({ redis: null }), ttlSeconds: 300 }),
      verifyInternal: await createInternalTokenVerifier(publicJwk, "routing-pricing"),
      createMatrix: () => null,
      takeMatrixBudget: () => true,
      verifyMarketplace: null,
      logLevel: "warn",
    }),
    apps,
  );
  rides = createRideService({ pool: db.pools.ride, pricing: createPricingClient({ origin: pricingUrl, timeoutMs: 3_000 }), dispatchAvailable: true });
  const rideUrl = await listen(buildRideApp({ rides, verifyInternal: await createInternalTokenVerifier(publicJwk, "ride"), storeReady: async () => true, logLevel: "warn" }), apps);

  payments = createPaymentService({ pool: db.pools.payment, provider: fake.provider, log: log.log });
  operations = createOperationWorker({ pool: db.pools.payment, provider: fake.provider, log: log.log });
  webhooks = createWebhookWorker({ pool: db.pools.payment, provider: fake.provider, log: log.log });
  const paymentUrl = await listen(
    buildPaymentApp({
      payments,
      cards: createCardService({ pool: db.pools.payment, provider: fake.provider }),
      ingestWebhook: createWebhookIngest({ pool: db.pools.payment, provider: fake.provider }),
      verifyInternal: await createInternalTokenVerifier(publicJwk, "payment"),
      storeReady: async () => true,
      logLevel: "warn",
    }),
    apps,
  );
  gateway = await listen(
    buildGateway({
      config: {
        upstreams: { identity: identityUrl, driver: "http://127.0.0.1:9", ride: rideUrl, "routing-pricing": pricingUrl, payment: paymentUrl, marketplace: "http://127.0.0.1:9" },
        limits: { perIpPerMinute: 100_000, perUserPerMinute: 100_000 },
        upstreamTimeoutMs: 10_000,
        logLevel: "warn",
      },
      verifyClerk: createClerkVerifier({ jwtKey: clerk.publicPem, issuer: clerk.issuer }),
      rateLimit: createRedisRateLimiter(redis),
      resolveUser: createUserResolver({ identityOrigin: identityUrl, sign: signInternal, timeoutMs: 3_000 }),
      resolveDriver: createDriverResolver({ driverOrigin: "http://127.0.0.1:9", sign: signInternal, timeoutMs: 3_000 }),
      signInternal,
    }),
    apps,
  );

  // The saga's Kafka legs, as each service runs them.
  const rideRelay = createOutboxRelay({ kafka, pool: db.pools.ride, schema: "rides", log: log.log, idleMs: 100 });
  relays.push(rideRelay);
  rideRelay.start();
  startPaymentRelay();
  rideEventsConsumer = createInboxConsumer({
    kafka,
    pool: db.pools.payment,
    schema: "payments",
    consumerName: "payments.ride-saga",
    topic: RIDES_TOPIC,
    dlqTopic: `${RIDES_TOPIC}.dlq`,
    accepts: RIDE_EVENTS_ACCEPTED,
    handle: handleRideEvent,
    log: log.log,
    maxBackoffMs: 1_000,
  });
  const paymentEventsConsumer = createInboxConsumer({
    kafka,
    pool: db.pools.ride,
    schema: "rides",
    consumerName: "rides.payment-projection",
    topic: PAYMENTS_TOPIC,
    dlqTopic: `${PAYMENTS_TOPIC}.dlq`,
    accepts: Object.fromEntries(PAYMENT_EVENT_TYPES.map((type) => [type, [1]])),
    handle: (client, event) => rides.applyPaymentEvent(client, event),
    log: log.log,
    maxBackoffMs: 1_000,
  });
  consumers.push(rideEventsConsumer, paymentEventsConsumer);
  for (const consumer of consumers) void consumer.start();
});

after(async () => {
  for (const consumer of consumers) await consumer.stop();
  for (const relay of relays) await relay.stop();
  for (const app of apps) await app.close();
  redis?.disconnect();
  await db?.drop();
});

// --- helpers ---

const quote = async (token: string) => (await call(gateway, "/v1/quotes", { method: "POST", token, json: { pickup: PICKUP, dropoff: DROPOFF } })).body;
const book = (token: string, quoteId: string, key: string = randomUUID()) =>
  call(gateway, "/v1/rides", { method: "POST", token, json: { quoteId }, headers: { "idempotency-key": key } });
const cancel = (token: string, rideId: string) =>
  call(gateway, `/v1/rides/${rideId}/cancel`, { method: "POST", token, json: {}, headers: { "idempotency-key": randomUUID() } });
const session = (token: string, rideId: string, json: unknown = {}) => call(gateway, `/v1/rides/${rideId}/payment-session`, { method: "POST", token, json });
const status = (token: string, rideId: string) => call(gateway, `/v1/rides/${rideId}/payment-status`, { token });
const rideOf = async (token: string, rideId: string) => (await call(gateway, `/v1/rides/${rideId}`, { token })).body;

/** Runs the payment workers until nothing is due (what the service's background loop does every second). */
async function drain() {
  for (let round = 0; round < 50; round++) {
    if ((await operations.runDue(50)) + (await webhooks.runDue(50)) === 0) return;
  }
}

/** Waits for a condition while the payment workers keep running. */
const settle = <T>(what: string, probe: () => Promise<T | undefined | null | false>, timeoutMs = 45_000) =>
  waitFor(what, async () => {
    await drain();
    return probe();
  }, timeoutMs);

async function paymentRow(rideId: string) {
  const { rows } = await db.admin.query(
    `SELECT id, state, provider_intent_id, amount_minor::int AS amount, captured_minor::int AS captured, refunded_minor::int AS refunded,
            authorized_minor::int AS authorized, version::int, review_reason, last_error_code
     FROM payments.payments WHERE ride_id = $1`,
    [rideId],
  );
  return rows[0] as
    | { id: string; state: string; provider_intent_id: string | null; amount: number; captured: number; refunded: number; authorized: number; version: number; review_reason: string | null; last_error_code: string | null }
    | undefined;
}

const operationsOf = async (paymentId: string) =>
  (await db.admin.query("SELECT operation, state, operation_key, attempts, provider_request, last_error FROM payments.payment_operations WHERE payment_id = $1 ORDER BY created_at", [paymentId])).rows;

async function outboxTypes(schema: "rides" | "payments", aggregateId: string) {
  const { rows } = await db.admin.query(`SELECT event_type, payload FROM ${schema}.outbox_events WHERE aggregate_id = $1 ORDER BY aggregate_version, event_index`, [aggregateId]);
  for (const row of rows) EventEnvelopeSchema.parse(row.payload);
  return rows.map((row) => row.event_type as string);
}

async function ledgerOf(paymentId: string) {
  const { rows } = await db.admin.query(
    `SELECT t.kind, t.provider_ref, t.amount_minor::int AS amount,
            sum(e.amount_minor) FILTER (WHERE e.direction = 'DEBIT')::int AS debits,
            sum(e.amount_minor) FILTER (WHERE e.direction = 'CREDIT')::int AS credits
     FROM payments.ledger_transactions t JOIN payments.ledger_entries e ON e.transaction_id = t.id
     WHERE t.payment_id = $1 GROUP BY t.id ORDER BY t.created_at`,
    [paymentId],
  );
  return rows as { kind: string; provider_ref: string; amount: number; debits: number; credits: number }[];
}

async function postWebhook(event: { payload: string; signature: string | null }) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (event.signature) headers["stripe-signature"] = event.signature;
  return call(gateway, "/v1/webhooks/stripe", { method: "POST", body: event.payload, headers });
}

const intentEvent = (type: string, intentId: string, options?: Parameters<typeof fake.signedEvent>[2]) =>
  fake.signedEvent(type, { id: intentId, object: "payment_intent" }, options);

/** Books a fresh ride and waits until its PaymentIntent exists (RideCreated -> payment -> intent). */
async function bookWithIntent(subject: string) {
  const token = clerk.token(subject);
  const ride = (await book(token, (await quote(token)).quoteId)).body;
  const payment = await settle("the ride's intent", async () => {
    const row = await paymentRow(ride.rideId);
    return row?.provider_intent_id ? row : null;
  });
  return { token, rideId: ride.rideId as string, payment, intentId: payment.provider_intent_id! };
}

/** The rider confirms in PaymentSheet; Stripe's webhook arrives; the ride starts searching. */
async function authorized(subject: string) {
  const booked = await bookWithIntent(subject);
  fake.confirm(booked.intentId, "authorize");
  assert.equal((await postWebhook(intentEvent("payment_intent.amount_capturable_updated", booked.intentId))).status, 200);
  await settle("the ride to search", async () => (await rideOf(booked.token, booked.rideId)).state === "SEARCHING");
  return booked;
}

/** Drives an authorized ride through a driver to the given point (what dispatch and the driver app do in Faz 5). */
async function driveTo(rideId: string, until: "DRIVER_ARRIVED" | "IN_PROGRESS" | "COMPLETED") {
  const driverId = randomUUID();
  const { offerId } = await rides.reserve(rideId, driverId, "it");
  await rides.acceptOffer(offerId, driverId, "it");
  await rides.advance(rideId, driverId, "DRIVER_ARRIVING", undefined, "it");
  await rides.advance(rideId, driverId, "DRIVER_ARRIVED", undefined, "it");
  if (until === "DRIVER_ARRIVED") return driverId;
  await rides.advance(rideId, driverId, "START", undefined, "it");
  if (until === "COMPLETED") await rides.advance(rideId, driverId, "COMPLETE", undefined, "it");
  return driverId;
}

let capturedPayment: { paymentId: string; rideId: string; token: string; intentId: string; amount: number } | null = null;

// --- 4A ---

test("4A: 100 concurrent bookings with one Idempotency-Key make one ride, one payment, one customer and one intent", async () => {
  const token = clerk.token("user_pay_race");
  const q = await quote(token);
  const intentsBefore = fake.created.intents;
  const customersBefore = fake.created.customers;
  const key = randomUUID();
  const results = await Promise.all(Array.from({ length: 100 }, () => book(token, q.quoteId, key)));
  assert.deepEqual([...new Set(results.map((result) => result.status))], [201]);
  const rideIds = new Set(results.map((result) => result.body.rideId));
  assert.equal(rideIds.size, 1);
  const [rideId] = [...rideIds] as string[];
  assert.equal((await book(token, q.quoteId)).body.code, "quote_already_used", "another key for the same quote books nothing");

  const payment = await settle("the intent", async () => {
    const row = await paymentRow(rideId);
    return row?.provider_intent_id ? row : null;
  });
  assert.equal(payment.amount, q.amountMinor, "the quote's integer amount, never a client value");
  const counts = await db.admin.query("SELECT (SELECT count(*) FROM payments.payments WHERE ride_id = $1)::int AS payments, (SELECT count(*) FROM rides.rides WHERE quote_id = $2)::int AS rides", [rideId, q.quoteId]);
  assert.deepEqual(counts.rows[0], { payments: 1, rides: 1 });

  const sessions = await Promise.all(Array.from({ length: 100 }, () => session(token, rideId)));
  assert.deepEqual([...new Set(sessions.map((result) => result.status))], [200]);
  assert.equal(new Set(sessions.map((result) => result.body.clientSecret)).size, 1, "every retry gets the same intent");
  assert.equal(sessions[0]!.headers.get("cache-control"), "no-store");
  assert.deepEqual(Object.keys(sessions[0]!.body).sort(), ["amountMinor", "clientSecret", "currency", "paymentId", "rideId", "state"]);
  assert.equal(fake.created.intents - intentsBefore, 1);
  assert.equal(fake.created.customers - customersBefore, 1);

  const ops = await operationsOf(payment.id);
  assert.equal(ops.length, 1);
  assert.equal(ops[0].operation_key, `payment:${payment.id}:intent:1`);
  assert.equal(ops[0].state, "SUCCEEDED");
  assert.deepEqual(ops[0].provider_request.metadata, { paymentId: payment.id, rideId });
  assert.equal(ops[0].provider_request.amount, q.amountMinor);
  assert.deepEqual(await outboxTypes("rides", rideId), ["RideCreated"]);

  // A second ride of the same rider reuses the Stripe customer (one per user, no e-mail lookups).
  await cancel(token, rideId);
  await bookWithIntent("user_pay_race");
  assert.equal(fake.created.customers - customersBefore, 1);
});

test("4A: no client fare or status authority, owner-only sessions, server-owned status", async () => {
  const { token, rideId } = await bookWithIntent("user_pay_owner");
  const injected = await session(token, rideId, { amountMinor: 1, currency: "EUR", status: "paid", userId: randomUUID() });
  assert.equal(injected.status, 422);
  assert.deepEqual(Object.keys(injected.body.fieldErrors).sort(), ["amountMinor", "currency", "status", "userId"]);

  const stranger = clerk.token("user_pay_stranger");
  const foreign = await session(stranger, rideId);
  assert.equal(foreign.status, 202, "someone else's ride looks like one being prepared: no secret, no existence leak");
  assert.equal(foreign.body.clientSecret, undefined);
  assert.equal((await status(stranger, rideId)).status, 404);
  assert.equal((await session(token, "not-a-uuid")).status, 404);

  const own = await status(token, rideId);
  assert.equal(own.status, 200);
  assert.equal(own.body.state, "CREATED");
  assert.equal(own.body.capturedMinor, 0);
  assert.equal(JSON.stringify(own.body).includes("pi_"), false, "no provider ids in public responses");
});

// --- 4B ---

test("4B: webhooks: invalid signatures are never stored; a valid one is stored once and authorizes once; order and replays change nothing", async () => {
  const { token, rideId, payment, intentId } = await bookWithIntent("user_pay_webhook");
  fake.confirm(intentId, "authorize");
  const good = intentEvent("payment_intent.amount_capturable_updated", intentId);
  const inbox = async () => (await db.admin.query("SELECT event_id, status, outcome FROM payments.webhook_inbox ORDER BY received_at")).rows;
  const before = (await inbox()).length;

  const tampered = { payload: good.payload.replace('"livemode":false', '"livemode":true'), signature: good.signature };
  for (const [event, label] of [
    [tampered, "tampered body"],
    [{ payload: good.payload, signature: null }, "missing signature"],
    [intentEvent("payment_intent.amount_capturable_updated", intentId, { secret: "whsec_someoneElse" }), "other secret"],
    [intentEvent("payment_intent.amount_capturable_updated", intentId, { timestamp: Math.floor(Date.now() / 1000) - 3_600 }), "replay outside tolerance"],
  ] as const) {
    const response = await postWebhook(event);
    assert.equal(response.status, 400, label);
    assert.equal(response.body.code, "invalid_signature");
  }
  assert.equal((await inbox()).length, before, "nothing stored for a rejected signature");

  assert.equal((await postWebhook(good)).status, 200);
  assert.equal((await postWebhook(good)).status, 200, "a duplicate delivery is acknowledged");
  assert.equal((await inbox()).length, before + 1);
  await settle("the ride to search", async () => (await rideOf(token, rideId)).state === "SEARCHING");
  const ride = await rideOf(token, rideId);
  assert.equal(ride.payment.state, "AUTHORIZED");
  assert.ok(Date.parse(ride.payment.authorizedUntil) > Date.now() + 6 * 24 * 3600_000);
  assert.deepEqual(await outboxTypes("payments", payment.id), ["PaymentAuthorized"]);
  assert.deepEqual(await outboxTypes("rides", rideId), ["RideCreated", "RideRequested"]);
  assert.equal((await session(token, rideId)).body.clientSecret, null, "nothing left to confirm");

  // An old payment_failed delivered late: the canonical intent is requires_capture, so nothing moves back.
  assert.equal((await postWebhook(intentEvent("payment_intent.payment_failed", intentId))).status, 200);
  await drain();
  assert.equal((await paymentRow(rideId))!.state, "AUTHORIZED");

  // Live-mode, metadata-less (stripe trigger) and foreign-amount intents never touch this payment.
  await postWebhook(intentEvent("payment_intent.succeeded", intentId, { livemode: true }));
  const fixture = fake.foreignIntent({}, 1_000);
  await postWebhook(intentEvent("payment_intent.succeeded", fixture));
  const copied = fake.foreignIntent({ paymentId: payment.id, rideId }, 1);
  await postWebhook(intentEvent("payment_intent.amount_capturable_updated", copied));
  await drain();
  const outcomes = (await inbox()).slice(-3).map((row) => [row.status, row.outcome]);
  assert.deepEqual(outcomes, [
    ["IGNORED", "livemode"],
    ["IGNORED", "unmapped_intent"],
    ["PROCESSED", "second_intent_flagged"],
  ]);
  const after = (await paymentRow(rideId))!;
  assert.equal(after.state, "AUTHORIZED");
  assert.equal(after.provider_intent_id, intentId);
  assert.equal(after.review_reason, "second_intent_for_payment");
  assert.deepEqual(await outboxTypes("payments", payment.id), ["PaymentAuthorized"]);
});

test("4B: Stripe accepted the create but the response was lost: the same key returns the same intent; a stale worker is fenced", async () => {
  const token = clerk.token("user_pay_crash");
  const intentsBefore = fake.created.intents;
  fake.fail("createIntent", "uncertain-after");
  const { rideId } = (await book(token, (await quote(token)).quoteId)).body;
  const payment = await waitFor("the payment", () => paymentRow(rideId));
  await waitFor("the AUTHORIZE operation", async () => (await operationsOf(payment.id)).length === 1);
  await operations.runDue(10);
  assert.equal(fake.created.intents - intentsBefore, 1, "the provider created the intent");
  const unknown = (await operationsOf(payment.id))[0];
  assert.equal(unknown.state, "UNKNOWN");
  assert.equal((await paymentRow(rideId))!.state, "UNKNOWN_RECONCILE");
  assert.equal((await status(token, rideId)).body.state, "UNKNOWN_RECONCILE", "honest pending state");
  assert.equal((await session(token, rideId)).status, 202);

  await db.admin.query("UPDATE payments.payment_operations SET next_attempt_at = now() WHERE payment_id = $1", [payment.id]);
  await drain();
  const resolved = (await paymentRow(rideId))!;
  assert.equal(resolved.state, "CREATED");
  assert.ok(resolved.provider_intent_id);
  assert.equal(fake.created.intents - intentsBefore, 1, "no second intent");
  assert.equal((await operationsOf(payment.id))[0].state, "SUCCEEDED");

  // A worker that lost its lease (e.g. paused past it) cannot overwrite the newer result.
  const other = clerk.token("user_pay_fence");
  const second = (await book(other, (await quote(other)).quoteId)).body.rideId as string;
  const p2 = await waitFor("the payment", () => paymentRow(second));
  await waitFor("the AUTHORIZE operation", async () => (await operationsOf(p2.id)).length === 1);
  const [stale] = await paymentRepo.claimDueOperations(db.pools.payment, 1, 60);
  assert.equal(stale!.paymentId, p2.id);
  await db.admin.query("UPDATE payments.payment_operations SET lease_until = now() - interval '1 second' WHERE id = $1", [stale!.id]);
  await drain();
  const winner = (await paymentRow(second))!;
  assert.ok(winner.provider_intent_id);
  const intents = fake.created.intents;
  await operations.execute(stale!);
  assert.equal(fake.created.intents, intents, "the stale worker creates nothing");
  assert.equal((await paymentRow(second))!.provider_intent_id, winner.provider_intent_id);
  assert.ok(log.lines.some((line) => line.message.includes("lease lost")));
});

test("4B: no START without a valid authorization; capture only after COMPLETED, once, balanced in the ledger", async () => {
  // A ride whose payment was never authorized cannot start (fixture skips the payment for the search).
  const unpaid = await bookWithIntent("user_pay_unpaid");
  await db.admin.query("UPDATE rides.rides SET state = 'SEARCHING', version = version + 1 WHERE id = $1", [unpaid.rideId]);
  const unpaidDriver = await driveTo(unpaid.rideId, "DRIVER_ARRIVED");
  await assert.rejects(rides.advance(unpaid.rideId, unpaidDriver, "START", undefined, "it"), { code: "payment_not_authorized" });

  // An authorization that expires within the safety margin cannot start a trip either.
  const expiring = await bookWithIntent("user_pay_expiring");
  fake.confirm(expiring.intentId, "authorize", new Date(Date.now() + 30 * 60_000));
  await postWebhook(intentEvent("payment_intent.amount_capturable_updated", expiring.intentId));
  await settle("search", async () => (await rideOf(expiring.token, expiring.rideId)).state === "SEARCHING");
  const expiringDriver = await driveTo(expiring.rideId, "DRIVER_ARRIVED");
  await assert.rejects(rides.advance(expiring.rideId, expiringDriver, "START", undefined, "it"), { code: "payment_not_authorized" });

  const { token, rideId, payment, intentId } = await authorized("user_pay_capture");
  const capturesBefore = fake.created.captures;
  fake.fail("captureIntent", "uncertain-after");
  await driveTo(rideId, "COMPLETED");
  await settle("the capture attempt", async () => (await operationsOf(payment.id)).some((op) => op.operation === "CAPTURE" && op.state === "UNKNOWN"));
  assert.equal((await paymentRow(rideId))!.state, "CAPTURE_PENDING");
  await db.admin.query("UPDATE payments.payment_operations SET next_attempt_at = now() WHERE payment_id = $1", [payment.id]);
  await settle("the capture", async () => (await paymentRow(rideId))!.state === "CAPTURED");
  assert.equal(fake.created.captures - capturesBefore, 1, "captured once despite the lost response");

  const row = (await paymentRow(rideId))!;
  assert.equal(row.captured, row.amount);
  const ledger = await ledgerOf(payment.id);
  assert.equal(ledger.length, 1);
  assert.deepEqual({ ...ledger[0], provider_ref: undefined }, { kind: "CAPTURE", provider_ref: undefined, amount: row.amount, debits: row.amount, credits: row.amount });

  // Duplicate and late webhooks, and a redelivered completion, add nothing.
  for (const type of ["payment_intent.succeeded", "payment_intent.succeeded", "payment_intent.payment_failed", "charge.captured"]) {
    assert.equal((await postWebhook(intentEvent(type, intentId))).status, 200);
  }
  await withTransaction(db.pools.payment, async (client) => {
    await handleRideEvent(client, {
      eventId: randomUUID(),
      eventType: "RideCompleted",
      schemaVersion: 1,
      aggregateType: "ride",
      aggregateId: rideId,
      aggregateVersion: 99,
      occurredAt: new Date().toISOString(),
      producer: "ride-service",
      correlationId: "replay",
      causationId: null,
      regionId: null,
      payload: { rideId, state: "COMPLETED", previousState: "IN_PROGRESS" },
    });
  });
  await drain();
  assert.equal((await ledgerOf(payment.id)).length, 1);
  assert.equal(fake.created.captures - capturesBefore, 1);
  assert.deepEqual(await outboxTypes("payments", payment.id), ["PaymentAuthorized", "PaymentCaptured"]);
  await settle("the ride's projection", async () => (await rideOf(token, rideId)).payment?.state === "CAPTURED");
  assert.equal((await rideOf(token, rideId)).state, "COMPLETED");
  capturedPayment = { paymentId: payment.id, rideId, token, intentId, amount: row.amount };
});

test("4B: a failed capture leaves the ride COMPLETED, goes to review and never charges twice", async () => {
  const { token, rideId, payment, intentId } = await authorized("user_pay_capture_fail");
  await driveTo(rideId, "IN_PROGRESS");
  fake.expire(intentId); // the authorization lapsed during the trip (no webhook seen yet)
  const driver = (await db.admin.query("SELECT assigned_driver_id FROM rides.rides WHERE id = $1", [rideId])).rows[0].assigned_driver_id;
  await rides.advance(rideId, driver, "COMPLETE", undefined, "it");
  const capturesBefore = fake.created.captures;
  await settle("the review", async () => (await operationsOf(payment.id)).some((op) => op.operation === "CAPTURE" && op.state === "REQUIRES_REVIEW"));
  const row = (await paymentRow(rideId))!;
  assert.equal(row.review_reason, "capture_impossible:canceled");
  assert.equal(row.captured, 0);
  assert.equal(fake.created.captures, capturesBefore);
  assert.deepEqual(await outboxTypes("payments", payment.id), ["PaymentAuthorized", "PaymentCancelled", "PaymentCaptureFailed"]);
  assert.equal((await ledgerOf(payment.id)).length, 0);
  await settle("the projection", async () => (await rideOf(token, rideId)).payment?.state === "CANCELLED");
  assert.equal((await rideOf(token, rideId)).state, "COMPLETED", "payment problems never move a finished trip");
  const review = await payments.listReview();
  assert.ok(review.some((item) => item.paymentId === payment.id && item.operations.some((op) => op.operation === "CAPTURE" && op.state === "REQUIRES_REVIEW")));
});

test("4B: holds are released: rider cancel, cancel before the intent exists, no driver found, payment window expiry", async () => {
  const cancelsBefore = fake.created.cancels;
  const held = await authorized("user_pay_release");
  assert.equal((await cancel(held.token, held.rideId)).body.state, "CANCELLED");
  await settle("the release", async () => (await paymentRow(held.rideId))!.state === "CANCELLED");
  assert.equal(fake.intents.get(held.intentId)!.status, "canceled");
  await settle("the projection", async () => (await rideOf(held.token, held.rideId)).payment?.state === "CANCELLED");

  // Cancelled before any provider call: closed locally, the intent is never created.
  const early = clerk.token("user_pay_early");
  const createsBefore = fake.calls.createIntent ?? 0;
  const { rideId: earlyRide } = (await book(early, (await quote(early)).quoteId)).body;
  await cancel(early, earlyRide);
  const closed = await waitFor("the local cancellation", async () => {
    const row = await paymentRow(earlyRide);
    return row?.state === "CANCELLED" ? row : null;
  });
  await drain();
  assert.equal(closed.provider_intent_id, null);
  assert.equal(fake.calls.createIntent ?? 0, createsBefore);
  assert.deepEqual((await operationsOf(closed.id)).map((op) => [op.operation, op.state, op.last_error]), [["AUTHORIZE", "FAILED", "cancelled_before_attempt"]]);

  // No driver found (Faz 5 emits it): the saga releases the hold and the ride is cancelled by the system.
  const lonely = await authorized("user_pay_nodriver");
  const lonelyPayment = (await paymentRow(lonely.rideId))!;
  await withTransaction(db.pools.payment, (client) =>
    handleRideEvent(client, {
      eventId: randomUUID(),
      eventType: "NoDriverFound",
      schemaVersion: 1,
      aggregateType: "ride",
      aggregateId: lonely.rideId,
      aggregateVersion: 5,
      occurredAt: new Date().toISOString(),
      producer: "ride-service",
      correlationId: "no-driver",
      causationId: null,
      regionId: null,
      payload: { rideId: lonely.rideId, state: "NO_DRIVER_FOUND", previousState: "SEARCHING" },
    }),
  );
  await settle("the release", async () => (await paymentRow(lonely.rideId))!.state === "CANCELLED");
  await settle("the ride", async () => (await rideOf(lonely.token, lonely.rideId)).state === "CANCELLED");
  assert.deepEqual(await outboxTypes("payments", lonelyPayment.id), ["PaymentAuthorized", "PaymentCancelled"]);

  // An abandoned PaymentSheet: the ride waits at most the payment window, then the intent is cancelled.
  const abandoned = await bookWithIntent("user_pay_abandoned");
  await db.admin.query("UPDATE rides.rides SET created_at = now() - interval '20 minutes' WHERE id = $1", [abandoned.rideId]);
  assert.ok((await rides.expireUnpaid(900)) >= 1);
  await settle("the intent cancel", async () => (await paymentRow(abandoned.rideId))!.state === "CANCELLED");
  const history = await db.admin.query("SELECT reason FROM rides.ride_state_history WHERE ride_id = $1 AND to_state = 'CANCELLED'", [abandoned.rideId]);
  assert.equal(history.rows[0].reason, "payment_window_expired");
  assert.equal(fake.created.cancels - cancelsBefore, 3);
});

test("4B: a cancel racing the authorization releases the hold; nothing is captured", async () => {
  const { token, rideId, intentId } = await bookWithIntent("user_pay_race_cancel");
  fake.confirm(intentId, "authorize");
  const capturesBefore = fake.created.captures;
  await Promise.all([cancel(token, rideId), postWebhook(intentEvent("payment_intent.amount_capturable_updated", intentId))]);
  await settle("the release", async () => (await paymentRow(rideId))!.state === "CANCELLED");
  await settle("the projection", async () => (await rideOf(token, rideId)).payment?.state === "CANCELLED");
  assert.equal((await rideOf(token, rideId)).state, "CANCELLED");
  assert.equal(fake.intents.get(intentId)!.status, "canceled");
  assert.equal(fake.created.captures, capturesBefore);
});

test("4B: refunds: operator partial refund once, over-refund rejected, dashboard refunds reconciled, ledger balanced", async () => {
  assert.ok(capturedPayment, "runs after the capture test");
  const { paymentId, rideId, intentId, amount } = capturedPayment;
  const refund = await payments.requestRefund({ paymentId, amountMinor: 500, currency: "USD", reason: "late pickup", requestedBy: "it-operator" });
  await assert.rejects(
    payments.requestRefund({ paymentId, amountMinor: amount - 500 + 1, currency: "USD", reason: "too much", requestedBy: "it-operator" }),
    { code: "exceeds_captured" },
  );
  await assert.rejects(payments.requestRefund({ paymentId, amountMinor: 100, currency: "EUR", reason: "x", requestedBy: "it" }), { code: "currency_mismatch" });
  assert.equal((await paymentRow(rideId))!.state, "REFUND_PENDING");
  await settle("the refund", async () => (await paymentRow(rideId))!.state === "PARTIALLY_REFUNDED");
  const refundOp = (await operationsOf(paymentId)).find((op) => op.operation === "REFUND")!;
  assert.equal(refundOp.operation_key, `payment:${paymentId}:refund:${refund.id}`);

  // The refund webhook arrives twice: still one ledger transaction for it.
  const stripeRefund = [...fake.intents.get(intentId)!.chargeRefunds][0]!;
  for (let i = 0; i < 2; i++) await postWebhook(fake.signedEvent("refund.updated", { id: stripeRefund, object: "refund", payment_intent: intentId }));
  await drain();

  // A refund made in the Stripe Dashboard is recorded from the canonical list.
  await fake.provider.createRefund({ paymentIntent: intentId, amount: amount - 500, metadata: { paymentId: "", refundId: "" } }, `dashboard-${randomUUID()}`);
  await postWebhook(intentEvent("charge.refunded", intentId));
  await settle("the full refund", async () => (await paymentRow(rideId))!.state === "REFUNDED");

  const row = (await paymentRow(rideId))!;
  assert.equal(row.refunded, amount);
  const ledger = await ledgerOf(paymentId);
  assert.deepEqual(ledger.map((tx) => [tx.kind, tx.amount]), [["CAPTURE", amount], ["REFUND", 500], ["REFUND", amount - 500]]);
  assert.ok(ledger.every((tx) => tx.debits === tx.amount && tx.credits === tx.amount), "every transaction balances");
  const balances = await db.admin.query(
    `SELECT account, sum(CASE WHEN direction = 'DEBIT' THEN amount_minor ELSE -amount_minor END)::int AS balance
     FROM payments.ledger_entries WHERE payment_id = $1 GROUP BY account ORDER BY account`,
    [paymentId],
  );
  assert.deepEqual(balances.rows, [{ account: "processor_receivable", balance: 0 }, { account: "rider_payments", balance: 0 }]);
  assert.deepEqual((await outboxTypes("payments", paymentId)).filter((type) => type === "RefundSucceeded").length, 2);
});

test("4B: provider unreachable, database down, Kafka outage: no charge without a durable operation, events wait in the outbox", async () => {
  // Database down: the worker cannot claim, so it never calls the provider.
  const deadUrl = new URL(process.env.TEST_DATABASE_URL!);
  deadUrl.port = "1";
  const deadPool = createPool(loadDbConfig({ ...process.env, DATABASE_URL: deadUrl.toString() }, { applicationName: "dead", poolMax: 1 }));
  const callsBefore = JSON.stringify(fake.calls);
  await assert.rejects(createOperationWorker({ pool: deadPool, provider: fake.provider, log: log.log }).runDue(10));
  const deadApp = buildPaymentApp({
    payments: createPaymentService({ pool: deadPool, provider: fake.provider, log: log.log }),
    cards: createCardService({ pool: deadPool, provider: fake.provider }),
    ingestWebhook: createWebhookIngest({ pool: deadPool, provider: fake.provider }),
    verifyInternal: await createInternalTokenVerifier(JSON.stringify(internalKeys.publicKey.export({ format: "jwk" })), "payment"),
    storeReady: async () => true,
    logLevel: "fatal",
  });
  const deadUrlBase = await listen(deadApp, apps);
  const event = intentEvent("payment_intent.succeeded", "pi_any");
  const refused = await call(deadUrlBase, "/v1/webhooks/stripe", { method: "POST", body: event.payload, headers: { "stripe-signature": event.signature, "content-type": "application/json" } });
  assert.equal(refused.status, 500, "no 2xx before the event is durable");
  assert.equal(JSON.stringify(fake.calls), callsBefore);
  await deadPool.end();

  // Provider unreachable: the operation stays open (never FAILED) and resolves to one intent later.
  fake.setDown(true);
  const token = clerk.token("user_pay_outage");
  const { rideId } = (await book(token, (await quote(token)).quoteId)).body;
  const payment = await waitFor("the payment", () => paymentRow(rideId));
  await waitFor("the AUTHORIZE operation", async () => (await operationsOf(payment.id)).length === 1);
  await operations.runDue(10);
  assert.notEqual((await paymentRow(rideId))!.state, "FAILED");
  assert.equal((await operationsOf(payment.id))[0].state, "UNKNOWN");
  fake.setDown(false);
  await db.admin.query("UPDATE payments.payment_operations SET next_attempt_at = now() WHERE payment_id = $1", [payment.id]);
  const intentId = await settle("the intent", async () => (await paymentRow(rideId))!.provider_intent_id);

  // Kafka leg down (relay stopped): the authorization commits with its outbox row and is delivered later.
  await paymentRelay.stop();
  fake.confirm(intentId, "authorize");
  await postWebhook(intentEvent("payment_intent.amount_capturable_updated", intentId));
  await drain();
  assert.equal((await paymentRow(rideId))!.state, "AUTHORIZED");
  const pending = await db.admin.query("SELECT status FROM payments.outbox_events WHERE aggregate_id = $1 AND event_type = 'PaymentAuthorized'", [payment.id]);
  assert.equal(pending.rows[0].status, "PENDING");
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.equal((await rideOf(token, rideId)).state, "AWAITING_PAYMENT");
  startPaymentRelay();
  await settle("eventual delivery", async () => (await rideOf(token, rideId)).state === "SEARCHING");
});

test("4B: past the provider's key window an unknown create is reconciled by search, never blindly created again", async () => {
  const token = clerk.token("user_pay_window");
  fake.fail("createIntent", "uncertain-before");
  const { rideId } = (await book(token, (await quote(token)).quoteId)).body;
  const payment = await waitFor("the payment", () => paymentRow(rideId));
  await waitFor("the AUTHORIZE operation", async () => (await operationsOf(payment.id)).length === 1);
  await operations.runDue(10);
  const createCalls = fake.calls.createIntent ?? 0;
  await db.admin.query("UPDATE payments.payment_operations SET first_attempted_at = now() - interval '24 hours', next_attempt_at = now() WHERE payment_id = $1", [payment.id]);
  await drain();
  assert.equal(fake.calls.createIntent ?? 0, createCalls, "no create past the key window");
  const op = (await operationsOf(payment.id))[0];
  assert.deepEqual([op.state, op.last_error], ["REQUIRES_REVIEW", "intent_unprovable"]);
  assert.equal((await paymentRow(rideId))!.state, "UNKNOWN_RECONCILE");
  assert.ok((await payments.listReview()).some((item) => item.paymentId === payment.id));

  // The same situation where the first attempt did create the intent: it is found by its metadata and adopted.
  const other = clerk.token("user_pay_window_found");
  fake.fail("createIntent", "uncertain-after");
  const intentsBefore = fake.created.intents;
  const { rideId: foundRide } = (await book(other, (await quote(other)).quoteId)).body;
  const found = await waitFor("the payment", () => paymentRow(foundRide));
  await waitFor("the AUTHORIZE operation", async () => (await operationsOf(found.id)).length === 1);
  await operations.runDue(10);
  await db.admin.query("UPDATE payments.payment_operations SET first_attempted_at = now() - interval '24 hours', next_attempt_at = now() WHERE payment_id = $1", [found.id]);
  await drain();
  const adopted = (await paymentRow(foundRide))!;
  assert.ok(adopted.provider_intent_id);
  assert.equal(adopted.state, "CREATED");
  assert.equal(fake.created.intents - intentsBefore, 1);
});

test("4B: poison events are quarantined: a malformed ride event, a payment event with a wrong amount", async () => {
  const badRide = randomUUID();
  await withTransaction(db.pools.ride, (client) =>
    appendOutboxEvent(client, "rides", {
      eventType: "RideCreated",
      aggregateType: "ride",
      aggregateId: badRide,
      aggregateVersion: 0,
      topic: RIDES_TOPIC,
      partitionKey: badRide,
      producer: "ride-service",
      correlationId: "poison",
      payload: { rideId: badRide, state: "AWAITING_PAYMENT", amountMinor: -5 },
    }),
  );
  const dlq = await readTopic(`${RIDES_TOPIC}.dlq`, (messages) => messages.some((message) => message.key === badRide));
  assert.equal(dlq.find((message) => message.key === badRide)!.headers["dlq-reason"], "invalid_payload");
  assert.equal(await paymentRow(badRide), undefined);

  const { token, rideId, payment } = await bookWithIntent("user_pay_poison");
  await withTransaction(db.pools.payment, (client) =>
    appendOutboxEvent(client, "payments", {
      eventType: "PaymentAuthorized",
      aggregateType: "payment",
      aggregateId: payment.id,
      aggregateVersion: 1_000,
      topic: PAYMENTS_TOPIC,
      partitionKey: rideId,
      producer: "payment-service",
      correlationId: "poison",
      payload: { paymentId: payment.id, rideId, state: "AUTHORIZED", amountMinor: 1, currency: "USD", authorizedUntil: null, reason: null },
    }),
  );
  const quarantined = await readTopic(`${PAYMENTS_TOPIC}.dlq`, (messages) => messages.some((message) => message.key === rideId));
  assert.equal(quarantined.find((message) => message.key === rideId)!.headers["dlq-reason"], "amount_mismatch");
  assert.equal((await rideOf(token, rideId)).state, "AWAITING_PAYMENT", "a wrong amount never starts dispatch");
});

test("gateway: payment routes in OpenAPI with the 202 answer; the webhook route has no user auth", async () => {
  const doc = (await call(gateway, "/v1/openapi.json")).body;
  const sessionDoc = doc.paths["/v1/rides/{rideId}/payment-session"].post;
  assert.ok(sessionDoc.responses["200"] && sessionDoc.responses["202"]);
  assert.ok(doc.paths["/v1/rides/{rideId}/payment-status"].get);
  assert.deepEqual(doc.paths["/v1/webhooks/stripe"].post.security, []);
  assert.equal((await call(gateway, `/v1/rides/${randomUUID()}/payment-session`, { method: "POST", json: {} })).status, 401);
});

test("cards: owner-only list/setup/default/detach; listing creates no customer; display fields only; provider down is 503", async () => {
  const token = clerk.token("user_cards_owner");
  const me = (await call(gateway, "/v1/me", { token })).body;
  const customersBefore = fake.created.customers;

  const empty = await call(gateway, "/v1/payment-methods", { token });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.items, []);
  assert.equal(fake.created.customers, customersBefore, "listing never creates a Stripe customer");

  const setup = await call(gateway, "/v1/payment-methods/setup", { method: "POST", token, json: {} });
  assert.equal(setup.status, 200);
  assert.match(setup.body.setupIntentClientSecret, /^seti_/);
  const customerId = fake.customerOf(me.id);
  assert.ok(customerId, "setup creates the user's one customer");
  const visa = fake.attachCard(customerId, { last4: "4242" });
  const mastercard = fake.attachCard(customerId, { brand: "mastercard", last4: "4444" });

  const listed = await call(gateway, "/v1/payment-methods", { token });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.items.map((card: { last4: string }) => card.last4), ["4444", "4242"], "newest first");
  assert.equal(JSON.stringify(listed.body).includes("cus_"), false, "no customer id in public responses");

  const made = await call(gateway, `/v1/payment-methods/${visa}/default`, { method: "POST", token, json: {} });
  assert.equal(made.status, 200);
  assert.deepEqual(
    made.body.items.map((card: { id: string; isDefault: boolean }) => [card.id, card.isDefault]),
    [[visa, true], [mastercard, false]],
    "the default card comes first",
  );

  const stranger = clerk.token("user_cards_stranger");
  for (const action of ["detach", "default"]) {
    const foreign = await call(gateway, `/v1/payment-methods/${visa}/${action}`, { method: "POST", token: stranger, json: {} });
    assert.equal(foreign.status, 404, `someone else's card is not found (${action})`);
  }
  assert.equal((await call(gateway, "/v1/payment-methods/not-a-card/detach", { method: "POST", token, json: {} })).status, 404);
  assert.equal((await call(gateway, `/v1/payment-methods/${visa}/detach`, { method: "POST", token, json: { customer: "cus_x" } })).status, 422);

  const removed = await call(gateway, `/v1/payment-methods/${visa}/detach`, { method: "POST", token, json: {} });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body.items.map((card: { id: string }) => card.id), [mastercard]);

  fake.setDown(true);
  try {
    assert.equal((await call(gateway, "/v1/payment-methods", { token })).status, 503);
    assert.equal((await call(gateway, "/v1/payment-methods/setup", { method: "POST", token, json: {} })).status, 503);
  } finally {
    fake.setDown(false);
  }
});

test("ride stats: months in the rider's time zone, empty months included, owner-only counts, invalid input rejected", async () => {
  const { token } = await bookWithIntent("user_stats_owner");
  const thisMonth = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit" }).format(new Date());

  const stats = await call(gateway, "/v1/me/ride-stats?months=6&tz=Europe/Istanbul", { token });
  assert.equal(stats.status, 200);
  assert.equal(stats.body.months.length, 6);
  const last = stats.body.months.at(-1);
  assert.equal(last.month, thisMonth.slice(0, 7));
  assert.equal(last.trips, 1);
  assert.equal(last.completed, 0);
  assert.deepEqual(last.spent, [], "nothing is charged before capture");
  assert.ok(stats.body.months.slice(0, 5).every((month: { trips: number }) => month.trips === 0));

  const stranger = await call(gateway, "/v1/me/ride-stats?months=3", { token: clerk.token("user_stats_stranger") });
  assert.equal(stranger.status, 200);
  assert.ok(stranger.body.months.every((month: { trips: number }) => month.trips === 0), "another rider's trips are never counted");

  assert.equal((await call(gateway, "/v1/me/ride-stats?months=13", { token })).status, 422);
  assert.equal((await call(gateway, "/v1/me/ride-stats?tz=Mars/Olympus_Mons", { token })).status, 422);
});
