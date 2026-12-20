// The operator console API against the real services that own the data, on a
// disposable PostGIS and Redis: Clerk sessions, roles, the append-only audit
// log, idempotent refunds, the personal data export, and the retention and
// account-deletion clean-up. Stripe is the controlled fake (test code only).
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { createClerkVerifier } from "@uber-clone/clerk-auth";
import { IDENTITY_TOPIC, type EventEnvelope } from "@uber-clone/contracts";
import { appendOutboxEvent, createOutboxAdmin, eventLogRetention, runRetention, withTransaction } from "@uber-clone/db";
import {
  INTERNAL_TOKEN_HEADER,
  createInternalTokenSigner,
  createInternalTokenVerifier,
  createServiceClient,
  type ServiceAudience,
} from "@uber-clone/service-kit";
import type { FastifyInstance } from "fastify";
import { Redis } from "ioredis";

import { createAudit } from "../../../services/admin/src/application/audit.ts";
import { createOutboxDesk } from "../../../services/admin/src/application/outbox.ts";
import { createUpstreamClients, createUpstreams, type UpstreamClients } from "../../../services/admin/src/application/upstreams.ts";
import type { OperatorRole } from "../../../services/admin/src/domain/access.ts";
import { grantOperator, revokeOperator } from "../../../services/admin/src/infrastructure/admin-repository.ts";
import { buildAdminApp, type AdminAppDeps } from "../../../services/admin/src/presentation/http.ts";
import { createDriverService } from "../../../services/driver/src/application/drivers.ts";
import { buildDriverApp } from "../../../services/driver/src/presentation/http.ts";
import { createUserService } from "../../../services/identity/src/application/users.ts";
import { buildIdentityApp } from "../../../services/identity/src/presentation/http.ts";
import { loadMarketplaceConfig } from "../../../services/marketplace/src/config.ts";
import { buildMarketplaceApp } from "../../../services/marketplace/src/presentation/http.ts";
import { createCardService } from "../../../services/payment/src/application/cards.ts";
import { createOperationWorker } from "../../../services/payment/src/application/operations.ts";
import { createPaymentService, type PaymentService } from "../../../services/payment/src/application/payments.ts";
import { handleRideEvent } from "../../../services/payment/src/application/saga.ts";
import { buildPaymentApp } from "../../../services/payment/src/presentation/http.ts";
import { createRideService, type RideService } from "../../../services/ride/src/application/rides.ts";
import { RIDE_RETENTION } from "../../../services/ride/src/infrastructure/admin-queries.ts";
import { createPricingClient } from "../../../services/ride/src/infrastructure/pricing-client.ts";
import { buildRideApp } from "../../../services/ride/src/presentation/http.ts";
import { createQuoteService } from "../../../services/routing-pricing/src/application/quotes.ts";
import { personalData as quotesOf } from "../../../services/routing-pricing/src/infrastructure/quote-repository.ts";
import { createSurgeReader } from "../../../services/routing-pricing/src/infrastructure/surge-reader.ts";
import { buildRoutingPricingApp } from "../../../services/routing-pricing/src/presentation/http.ts";
import { createFakeStripe } from "./fake-stripe.ts";
import { call, createClerkIssuer, createTestDatabase, listen } from "./harness.ts";
import { memoryLog } from "./kafka-harness.ts";

const clerk = createClerkIssuer();
const fake = createFakeStripe("whsec_admin_test");
const keyPair = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateJwk: JSON.stringify(privateKey.export({ format: "jwk" })), publicJwk: JSON.stringify(publicKey.export({ format: "jwk" })) };
};
const gatewayKeys = keyPair();
const adminKeys = keyPair();
const apps: FastifyInstance[] = [];
const log = memoryLog();

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let redis: Redis;
let rides: RideService;
let payments: PaymentService;
let operations: ReturnType<typeof createOperationWorker>;
let users: ReturnType<typeof createUserService>;
let drivers: ReturnType<typeof createDriverService>;
let origins: Record<keyof UpstreamClients, string>;
let deps: AdminAppDeps;
let consoleUrl = "";

const SUBJECTS: Record<OperatorRole, string> = {
  VIEWER: "user_viewer000",
  SUPPORT: "user_support00",
  FINANCE: "user_finance00",
  ADMIN: "user_admin0000",
};
/** fva: minutes since the first and the second factor; -1 = never verified. */
const as = (role: OperatorRole, secondFactorAge = 0) => clerk.token(SUBJECTS[role], { fva: [0, secondFactorAge] });

before(async () => {
  db = await createTestDatabase("admin", ["identity", "driver", "ride", "pricing", "payment", "location", "admin"]);
  redis = new Redis({ host: process.env.TEST_REDIS_HOST ?? "test-redis", password: process.env.TEST_REDIS_PASSWORD ?? "test", db: 9, maxRetriesPerRequest: 1 });
  await redis.flushdb();

  const verifyGateway = (audience: ServiceAudience) => createInternalTokenVerifier(gatewayKeys.publicJwk, audience);
  const verifyAdmin = (audience: ServiceAudience) => createInternalTokenVerifier(adminKeys.publicJwk, audience, "admin");
  users = createUserService(db.pools.identity);
  drivers = createDriverService(db.pools.driver);
  rides = createRideService({ pool: db.pools.ride, pricing: createPricingClient({ origin: "http://127.0.0.1:9", timeoutMs: 1_000 }), dispatchAvailable: true });
  payments = createPaymentService({ pool: db.pools.payment, provider: fake.provider, log: log.log });
  operations = createOperationWorker({ pool: db.pools.payment, provider: fake.provider, log: log.log });

  origins = {
    identity: await listen(
      buildIdentityApp({
        users,
        verifyInternal: await verifyGateway("identity"),
        admin: { pool: db.pools.identity, verifyAdmin: await verifyAdmin("identity") },
        webhookSigningSecret: null,
        logLevel: "error",
      }),
      apps,
    ),
    driver: await listen(
      buildDriverApp({
        drivers,
        verifyInternal: await verifyGateway("driver"),
        admin: { pool: db.pools.driver, verifyAdmin: await verifyAdmin("driver") },
        logLevel: "error",
      }),
      apps,
    ),
    ride: await listen(
      buildRideApp({
        rides,
        verifyInternal: await verifyGateway("ride"),
        admin: { pool: db.pools.ride, verifyAdmin: await verifyAdmin("ride") },
        storeReady: async () => true,
        logLevel: "error",
      }),
      apps,
    ),
    payment: await listen(
      buildPaymentApp({
        payments,
        cards: createCardService({ pool: db.pools.payment, provider: fake.provider }),
        ingestWebhook: null,
        verifyInternal: await verifyGateway("payment"),
        admin: { pool: db.pools.payment, verifyAdmin: await verifyAdmin("payment") },
        storeReady: async () => true,
        logLevel: "error",
      }),
      apps,
    ),
    marketplace: await listen(
      buildMarketplaceApp({
        ingestion: { ingest: () => Promise.reject(new Error("not part of these tests")) } as never,
        search: {} as never,
        config: loadMarketplaceConfig({}),
        verifyGateway: await verifyGateway("marketplace"),
        verifyRealtime: null,
        admin: { redis, pool: db.pools.location, zones: () => [], verifyAdmin: await verifyAdmin("marketplace") },
        logLevel: "error",
      }),
      apps,
    ),
    "routing-pricing": await listen(
      buildRoutingPricingApp({
        createQuotes: () =>
          createQuoteService({
            pool: db.pools.pricing,
            routes: { source: "google_routes", computeRoute: () => Promise.reject(new Error("not part of these tests")) },
            surge: createSurgeReader({ redis: null }),
            ttlSeconds: 300,
          }),
        verifyInternal: await verifyGateway("routing-pricing"),
        createMatrix: () => null,
        takeMatrixBudget: () => true,
        verifyMarketplace: null,
        admin: { verifyAdmin: await verifyAdmin("routing-pricing"), personalData: (userId) => quotesOf(db.pools.pricing, userId), outbox: createOutboxAdmin(db.pools.pricing, "pricing") },
        logLevel: "error",
      }),
      apps,
    ),
  };

  for (const [role, subject] of Object.entries(SUBJECTS) as [OperatorRole, string][]) {
    await withTransaction(db.pools.admin, (client) => grantOperator(client, { subject, name: `Test ${role.toLowerCase()}`, role }));
  }
  deps = {
    pool: db.pools.admin,
    upstreams: createUpstreams(await clientsSignedBy(adminKeys.privateJwk)),
    verifyClerk: createClerkVerifier({ jwtKey: clerk.publicPem, issuer: clerk.issuer }),
    clerkIssuer: clerk.issuer,
    requireMfa: true,
    health: { ride: origins.ride, payment: "http://127.0.0.1:9" },
    logLevel: "error",
  };
  consoleUrl = await listen(buildAdminApp(deps), apps);
});

after(async () => {
  for (const app of apps) await app.close();
  await redis?.flushdb();
  redis?.disconnect();
  await db?.drop();
});

// --- helpers ---

const clientsSignedBy = (privateJwk: string) => createUpstreamClients(origins, privateJwk, 3_000);

const get = (path: string, token?: string) => call(consoleUrl, path, { token });
const post = (path: string, json: unknown, token?: string) => call(consoleUrl, path, { method: "POST", json, token });

const auditOf = async (target: string) =>
  (await db.admin.query("SELECT operator_subject, action, outcome, details FROM admin.audit_log WHERE target = $1 ORDER BY id", [target])).rows;

async function newUser(subject: string, email: string | null = null) {
  const { userId } = await users.resolve(subject, "it-admin");
  if (email) await db.admin.query("UPDATE identity.users SET email = $2, display_name = 'Ada Test' WHERE id = $1", [userId, email]);
  return userId;
}

async function insertRide(riderId: string, options: { state?: string; ageDays?: number } = {}) {
  const { rows } = await db.admin.query<{ id: string; quote_id: string }>(
    `INSERT INTO rides.rides (rider_id, quote_id, state, version, region_id, category, pickup_lat, pickup_lon, pickup_address,
                              dropoff_lat, dropoff_lon, dropoff_address, amount_minor, currency, created_at, updated_at)
     VALUES ($1, gen_random_uuid(), $2, 0, 'bursa', 'STANDARD', 40.19123, 29.06123, 'Pickup street 1', 40.21567, 29.08567, 'Dropoff street 2',
             24500, 'USD', now() - make_interval(days => $3), now() - make_interval(days => $3))
     RETURNING id, quote_id`,
    [riderId, options.state ?? "AWAITING_PAYMENT", options.ageDays ?? 0],
  );
  return { rideId: rows[0]!.id, quoteId: rows[0]!.quote_id };
}

const envelope = (eventType: string, producer: string, aggregateId: string, aggregateVersion: number, payload: Record<string, unknown>): EventEnvelope => ({
  eventId: randomUUID(),
  eventType,
  schemaVersion: 1,
  aggregateType: "test",
  aggregateId,
  aggregateVersion,
  occurredAt: new Date().toISOString(),
  producer,
  correlationId: "it-admin",
  causationId: null,
  regionId: null,
  payload,
});

async function runOperations() {
  while ((await operations.runDue(10)) > 0);
}

/** A completed ride whose card hold was captured, through the payment service's own saga and worker. */
async function capturedPayment(riderId: string) {
  const { rideId, quoteId } = await insertRide(riderId);
  const rideEvent = (type: string, version: number, payload: Record<string, unknown>) =>
    withTransaction(db.pools.payment, (client) => handleRideEvent(client, envelope(type, "ride-service", rideId, version, { rideId, ...payload })));
  await rideEvent("RideCreated", 0, { state: "AWAITING_PAYMENT", riderId, quoteId, category: "STANDARD", amountMinor: 24500, currency: "USD" });
  await runOperations();
  const { rows } = await db.admin.query<{ id: string; provider_intent_id: string }>("SELECT id, provider_intent_id FROM payments.payments WHERE ride_id = $1", [rideId]);
  const { id: paymentId, provider_intent_id: intentId } = rows[0]!;
  fake.confirm(intentId, "authorize");
  await payments.syncPayment(paymentId);
  await rideEvent("RideCompleted", 1, { state: "COMPLETED" });
  await runOperations();
  return { rideId, paymentId };
}

// --- access ---

test("the API needs a Clerk session, a second factor and an active operator role", async () => {
  const anonymous = await get("/api/session");
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get("cache-control"), "no-store");
  assert.equal((await get("/api/session", clerk.token("user_stranger0", { fva: [0, 0] }))).body.code, "not_an_operator");
  assert.equal((await get("/api/session", as("ADMIN", -1))).body.code, "mfa_required");
  assert.equal((await get("/api/session", clerk.token(SUBJECTS.ADMIN))).body.code, "mfa_required", "a token without the claim has no second factor");

  const session = await get("/api/session", as("SUPPORT"));
  assert.equal(session.status, 200);
  assert.deepEqual(session.body, { name: "Test support", role: "SUPPORT", permissions: ["read", "support"] });

  const leaver = clerk.token("user_leaver000", { fva: [0, 0] });
  await withTransaction(db.pools.admin, (client) => grantOperator(client, { subject: "user_leaver000", name: "Leaver", role: "ADMIN" }));
  assert.equal((await get("/api/session", leaver)).status, 200);
  await withTransaction(db.pools.admin, (client) => revokeOperator(client, "user_leaver000"));
  assert.equal((await get("/api/session", leaver)).status, 403, "a revoked operator loses access with the next request");
});

test("each role reaches only its own commands", async () => {
  const id = randomUUID();
  const reason = "role check";
  const forbidden: [OperatorRole, string, unknown][] = [
    ["VIEWER", `/api/payments/${id}/reconcile`, { reason }],
    ["SUPPORT", `/api/payments/${id}/acknowledge`, { reason }],
    ["SUPPORT", `/api/payments/${id}/refund`, { refundId: id, amount: "1.00", currency: "USD", reason }],
    ["VIEWER", `/api/drivers/${id}/eligibility`, { eligibility: "ELIGIBLE", expectedVersion: 0, reason }],
    ["FINANCE", `/api/drivers/${id}/eligibility`, { eligibility: "ELIGIBLE", expectedVersion: 0, reason }],
    ["VIEWER", "/api/users/lookup", { userId: id }],
    ["FINANCE", `/api/users/${id}/export`, { reason }],
  ];
  for (const [role, path, body] of forbidden) assert.equal((await post(path, body, as(role))).body.code, "forbidden", `${role} ${path}`);
  for (const role of ["VIEWER", "SUPPORT", "FINANCE"] as const) {
    assert.equal((await get("/api/audit", as(role))).status, 403);
    assert.equal((await get("/api/rides", as(role))).status, 200);
  }
  assert.deepEqual(await auditOf(id), [], "a refused request is not a command");
});

test("services accept admin routes only with the admin service's own key, audience and scope", async () => {
  const claims = { clerkSubject: "service:admin", requestId: "it-direct-1" };
  const admin = await createInternalTokenSigner(adminKeys.privateJwk, "admin");
  const gateway = await createInternalTokenSigner(gatewayKeys.privateJwk);
  const list = (token?: string) => call(origins.ride, "/internal/v1/admin/rides", { headers: token ? { [INTERNAL_TOKEN_HEADER]: token } : {} });
  assert.equal((await list()).status, 401);
  assert.equal((await list(admin({ audience: "ride", scope: "admin:read", ...claims }))).status, 200);
  assert.equal((await list(admin({ audience: "payment", scope: "admin:read", ...claims }))).status, 401, "another audience");
  assert.equal((await list(gateway({ audience: "ride", scope: "admin:read", ...claims }))).status, 401, "another issuer");
  const write = await call(origins.payment, `/internal/v1/admin/payments/${randomUUID()}/reconcile`, {
    method: "POST",
    json: { operator: "x" },
    headers: { [INTERNAL_TOKEN_HEADER]: admin({ audience: "payment", scope: "admin:read", ...claims }) },
  });
  assert.equal(write.status, 401, "a read token cannot run a command");

  const misconfigured = await listen(buildAdminApp({ ...deps, upstreams: createUpstreams(await clientsSignedBy(keyPair().privateJwk)) }), apps);
  const refused = await call(misconfigured, "/api/rides", { token: as("VIEWER") });
  assert.equal(refused.status, 502, "a wrong key is an unavailable dependency, never a signed-out operator");
});

// --- views ---

test("rides are listed newest first with a cursor, without coordinates or addresses", async () => {
  const riderId = await newUser("user_list_rider");
  const ids: string[] = [];
  for (const ageDays of [3, 2, 1]) ids.push((await insertRide(riderId, { state: "CANCELLED", ageDays })).rideId);
  const idsOf = (page: { body: { items: { rideId: string }[] } }) => page.body.items.map((ride) => ride.rideId);
  const first = await get(`/api/rides?riderId=${riderId}&limit=2`, as("VIEWER"));
  assert.deepEqual(idsOf(first), [ids[2], ids[1]]);
  const second = await get(`/api/rides?riderId=${riderId}&limit=2&cursor=${encodeURIComponent(first.body.nextCursor)}`, as("VIEWER"));
  assert.deepEqual(idsOf(second), [ids[0]]);
  assert.equal(second.body.nextCursor, null);

  const detail = await get(`/api/rides/${ids[0]}`, as("VIEWER"));
  assert.equal(detail.status, 200);
  assert.equal(detail.body.payment, null);
  assert.equal(detail.body.paymentAvailable, true);
  for (const { body } of [first, detail]) assert.doesNotMatch(JSON.stringify(body), /street|40\.19|29\.06/);
  assert.equal((await get(`/api/rides/${randomUUID()}`, as("VIEWER"))).status, 404);
  assert.equal((await get("/api/rides?limit=1000", as("VIEWER"))).status, 422);
});

test("the overview still answers while a service is down", async () => {
  await insertRide(await newUser("user_overview"));
  const overview = await get("/api/overview", as("VIEWER"));
  assert.equal(overview.status, 200);
  assert.deepEqual(overview.body.services, [
    { name: "ride", status: "ready" },
    { name: "payment", status: "unreachable" },
  ]);
  assert.ok(overview.body.rides.live.AWAITING_PAYMENT >= 1);
  assert.deepEqual(overview.body.zones, []);
});

// --- commands ---

test("a refund runs once per refund id, is audited, and never exceeds the captured amount", async () => {
  const { paymentId, rideId } = await capturedPayment(await newUser("user_refund_rider"));
  const path = `/api/payments/${paymentId}/refund`;
  const command = { refundId: randomUUID(), amount: "45.50", currency: "USD", reason: "Driver took a wrong turn" };
  const results = await Promise.all(Array.from({ length: 10 }, () => post(path, command, as("FINANCE"))));
  assert.deepEqual([...new Set(results.map((result) => result.status))], [200]);
  const refunds = (await db.admin.query("SELECT id, amount_minor::int AS amount, reason, requested_by FROM payments.refunds WHERE payment_id = $1", [paymentId])).rows;
  assert.deepEqual(refunds, [{ id: command.refundId, amount: 4550, reason: command.reason, requested_by: `Test finance (${SUBJECTS.FINANCE})` }]);

  const before = fake.created.refunds;
  await runOperations();
  assert.equal(fake.created.refunds - before, 1, "one refund at the provider");

  const another = { ...command, refundId: randomUUID() };
  assert.equal((await post(path, { ...command, amount: "1.00" }, as("FINANCE"))).body.code, "refund_id_reused");
  assert.equal((await post(path, { ...another, amount: "245.00" }, as("FINANCE"))).body.code, "exceeds_captured");
  assert.equal((await post(path, { ...another, currency: "EUR" }, as("FINANCE"))).body.code, "currency_mismatch");
  assert.equal((await post(path, { ...another, amount: "1.005" }, as("FINANCE"))).status, 422, "more decimals than the currency has");

  const rows = await auditOf(paymentId);
  const count = (outcome: string) => rows.filter((row) => row.outcome === outcome).length;
  assert.deepEqual([count("REQUESTED"), count("SUCCEEDED"), count("REJECTED")], [13, 10, 3]);
  assert.deepEqual(rows.filter((row) => row.outcome === "REJECTED").map((row) => row.details.code), ["refund_id_reused", "exceeds_captured", "currency_mismatch"]);
  assert.ok(rows.every((row) => row.operator_subject === SUBJECTS.FINANCE && row.action === "payment.refund"));

  const { payment } = (await get(`/api/rides/${rideId}`, as("VIEWER"))).body;
  assert.equal(payment.refundedMinor, 4550);
  assert.equal(payment.refunds[0].refundId, command.refundId);
});

test("the review queue: reconcile re-reads the provider, acknowledge clears the flag", async () => {
  const { paymentId } = await capturedPayment(await newUser("user_review_rider"));
  await db.admin.query("UPDATE payments.payments SET review_reason = 'ride_cancelled_after_capture' WHERE id = $1", [paymentId]);
  const queue = async () => (await get("/api/payments/review", as("VIEWER"))).body.items.map((item: { paymentId: string }) => item.paymentId);
  assert.ok((await queue()).includes(paymentId));

  const reads = fake.calls.retrieveIntent ?? 0;
  assert.equal((await post(`/api/payments/${paymentId}/reconcile`, { reason: "Checking with Stripe" }, as("FINANCE"))).status, 200);
  assert.equal((fake.calls.retrieveIntent ?? 0) - reads, 1);
  fake.setDown(true);
  const unavailable = await post(`/api/payments/${paymentId}/reconcile`, { reason: "Stripe is down" }, as("FINANCE"));
  fake.setDown(false);
  assert.ok(unavailable.status >= 500, "an unreachable provider is not reported as reconciled");

  assert.equal((await post(`/api/payments/${paymentId}/acknowledge`, {}, as("FINANCE"))).status, 422, "a reason is required");
  assert.equal((await post(`/api/payments/${paymentId}/acknowledge`, { reason: "Refunded by hand" }, as("FINANCE"))).status, 200);
  assert.ok(!(await queue()).includes(paymentId));
  assert.deepEqual(
    (await auditOf(paymentId)).map((row) => `${row.action} ${row.outcome}`),
    [
      "payment.reconcile REQUESTED",
      "payment.reconcile SUCCEEDED",
      "payment.reconcile REQUESTED",
      "payment.reconcile FAILED",
      "payment.acknowledge REQUESTED",
      "payment.acknowledge SUCCEEDED",
    ],
  );
});

test("driver approval writes the state, its event and the audit rows; a stale view changes nothing", async () => {
  const driver = await drivers.register({ userId: await newUser("user_new_driver"), category: "STANDARD", seats: 4, plateRef: "16 IT 01" }, "it-admin");
  const pending = (await get("/api/drivers?eligibility=PENDING", as("VIEWER"))).body.items;
  const listed = pending.find((item: { driverId: string }) => item.driverId === driver.id);
  assert.equal(listed.version, driver.version);

  const approve = { eligibility: "ELIGIBLE", expectedVersion: listed.version, reason: "Documents checked" };
  const approved = await post(`/api/drivers/${driver.id}/eligibility`, approve, as("SUPPORT"));
  assert.equal(approved.status, 200);
  assert.equal(approved.body.eligibility, "ELIGIBLE");
  const stale = await post(`/api/drivers/${driver.id}/eligibility`, { ...approve, eligibility: "REJECTED" }, as("SUPPORT"));
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "version_conflict");

  const { rows } = await db.admin.query(
    "SELECT payload->'payload'->>'eligibility' AS eligibility FROM fleet.outbox_events WHERE aggregate_id = $1 ORDER BY aggregate_version, event_index",
    [driver.id],
  );
  assert.deepEqual(rows.map((row) => row.eligibility), ["PENDING", "ELIGIBLE"]);
  assert.deepEqual((await auditOf(driver.id)).map((row) => row.outcome), ["REQUESTED", "SUCCEEDED", "REQUESTED", "REJECTED"]);
});

test("a command does not run when its audit row cannot be written", async () => {
  const { paymentId } = await capturedPayment(await newUser("user_audit_down"));
  const pool = {
    query: (sql: string, values: unknown[]) => (sql.includes("audit_log") ? Promise.reject(new Error("read-only")) : db.pools.admin.query(sql, values)),
  } as never;
  const broken = await listen(buildAdminApp({ ...deps, pool, logLevel: "silent" }), apps);
  const response = await call(broken, `/api/payments/${paymentId}/refund`, {
    method: "POST",
    token: as("FINANCE"),
    json: { refundId: randomUUID(), amount: "1.00", currency: "USD", reason: "must not run" },
  });
  assert.equal(response.status, 503);
  assert.equal(response.body.code, "audit_unavailable");
  const { rows } = await db.admin.query("SELECT count(*)::int AS n FROM payments.refunds WHERE payment_id = $1", [paymentId]);
  assert.equal(rows[0].n, 0);
});

test("the audit log is append-only for the service's login and for the schema owner", async () => {
  for (const pool of [db.pools.admin, db.admin]) {
    for (const sql of ["UPDATE admin.audit_log SET outcome = 'FAILED'", "DELETE FROM admin.audit_log", "TRUNCATE admin.audit_log"]) {
      await assert.rejects(pool.query(sql), /append-only|permission denied/, sql);
    }
  }
  const page = await get("/api/audit?limit=2", as("ADMIN"));
  assert.equal(page.body.items.length, 2);
  const next = await get(`/api/audit?limit=2&before=${page.body.items[1].id}`, as("ADMIN"));
  assert.ok(next.body.items[0].id < page.body.items[1].id);
});

// --- personal data ---

test("a lookup and an export are recorded; the export covers every service and fails as a whole", async () => {
  const userId = await newUser("user_export_me", "ada.export@example.test");
  await insertRide(userId, { state: "CANCELLED" });
  assert.equal((await post("/api/users/lookup", { email: "ADA.EXPORT@example.test" }, as("SUPPORT"))).body.userId, userId);

  const reason = "Access request 42";
  const exported = await post(`/api/users/${userId}/export`, { reason }, as("SUPPORT"));
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get("content-disposition")!, /^attachment/);
  assert.equal(exported.body.account.email, "ada.export@example.test");
  assert.equal(exported.body.ridesAsRider[0].pickupAddress, "Pickup street 1");
  for (const part of ["payments", "refunds", "quotes", "ridesAsDriver"]) assert.ok(Array.isArray(exported.body[part]), part);

  const rows = await auditOf(userId);
  assert.deepEqual(rows.map((row) => `${row.action} ${row.outcome}`), ["user.lookup SUCCEEDED", "user.export REQUESTED", "user.export SUCCEEDED"]);
  assert.doesNotMatch(JSON.stringify(rows), /example\.test/i, "no e-mail in the audit log");

  const sign = await createInternalTokenSigner(adminKeys.privateJwk, "admin");
  const upstreams = createUpstreams({
    ...(await clientsSignedBy(adminKeys.privateJwk)),
    payment: createServiceClient({ origin: "http://127.0.0.1:9", audience: "payment", sign, caller: "admin", timeoutMs: 500 }),
  });
  const degraded = await listen(buildAdminApp({ ...deps, upstreams }), apps);
  const failed = await call(degraded, `/api/users/${userId}/export`, { method: "POST", token: as("SUPPORT"), json: { reason } });
  assert.equal(failed.status, 502);
});

test("exact ride locations are erased for a deleted account and after the retention period, never for a live ride", async () => {
  const deletedRider = await newUser("user_deleted_one");
  const otherRider = await newUser("user_stays_here");
  const ended = (await insertRide(deletedRider, { state: "CANCELLED" })).rideId;
  const live = (await insertRide(deletedRider, { state: "SEARCHING" })).rideId;
  const recent = (await insertRide(otherRider, { state: "CANCELLED", ageDays: 179 })).rideId;
  const old = (await insertRide(otherRider, { state: "CANCELLED", ageDays: 181 })).rideId;
  const disabled = (state: string, version: number) =>
    withTransaction(db.pools.ride, (client) =>
      rides.applyIdentityEvent(client, envelope("UserDisabled", "identity-service", deletedRider, version, { userId: deletedRider, state })),
    );
  const read = async (rideId: string) =>
    (
      await db.admin.query(
        `SELECT pickup_lat, pickup_lon, pickup_address, dropoff_address, amount_minor::int AS amount, precise_location_erased_at IS NOT NULL AS erased
         FROM rides.rides WHERE id = $1`,
        [rideId],
      )
    ).rows[0];

  await disabled("SUSPENDED", 1);
  await runRetention(db.pools.ride, "rides", RIDE_RETENTION);
  assert.equal((await read(ended)).erased, false, "a suspended account is not deleted");
  assert.deepEqual(await read(old), { pickup_lat: 40.19, pickup_lon: 29.06, pickup_address: null, dropoff_address: null, amount: 24500, erased: true });
  assert.equal((await read(recent)).erased, false);

  await disabled("DELETED", 2);
  await disabled("DELETED", 2);
  await runRetention(db.pools.ride, "rides", RIDE_RETENTION);
  assert.equal((await read(ended)).erased, true);
  assert.equal((await read(live)).pickup_address, "Pickup street 1", "a live ride still needs its pickup");
  await db.admin.query("UPDATE rides.rides SET state = 'NO_DRIVER_FOUND' WHERE id = $1", [live]);
  await runRetention(db.pools.ride, "rides", RIDE_RETENTION);
  assert.equal((await read(live)).erased, true, "erased once it has ended");
});

test("quarantined events: listed from every service, requeued or skipped through their owner, and audited", async () => {
  const quarantine = (pool: typeof db.pools.identity, schema: string, aggregateId: string, aggregateVersion: number) =>
    withTransaction(pool, async (client) => {
      const eventId = await appendOutboxEvent(client, schema, {
        eventType: "Quarantined",
        aggregateType: "test",
        aggregateId,
        aggregateVersion,
        topic: "it.quarantine",
        partitionKey: aggregateId,
        producer: "it-admin",
        correlationId: "it-quarantine",
        payload: {},
      });
      await client.query(`UPDATE ${schema}.outbox_events SET status = 'FAILED' WHERE event_id = $1`, [eventId]);
      return eventId;
    });
  const userEvent = await quarantine(db.pools.identity, "identity", randomUUID(), 1);
  const rideEvent = await quarantine(db.pools.ride, "rides", randomUUID(), 1);
  const quoteEvent = await quarantine(db.pools.pricing, "pricing", randomUUID(), 1);
  const status = async (schema: string, eventId: string) =>
    (await db.admin.query(`SELECT status FROM ${schema}.outbox_events WHERE event_id = $1`, [eventId])).rows[0].status;

  const operator = { subject: "cli", name: "cli", role: "ADMIN" as const };
  const audit = createAudit({ pool: db.pools.admin, log: log.log });
  const desk = createOutboxDesk({ upstreams: deps.upstreams, audit, operator });
  const { events, unreachable } = await desk.listFailed();
  assert.deepEqual(unreachable, []);
  const services = Object.fromEntries(events.map((event) => [event.eventId, event.service]));
  assert.deepEqual([services[userEvent], services[rideEvent], services[quoteEvent]], ["identity", "ride", "routing-pricing"]);

  await desk.requeue(userEvent);
  await desk.skip(rideEvent, "payload can never be published");
  assert.equal(await status("identity", userEvent), "PENDING");
  assert.equal(await status("rides", rideEvent), "SKIPPED");
  assert.equal(await status("pricing", quoteEvent), "FAILED");
  assert.deepEqual((await auditOf(userEvent)).map((row) => [row.action, row.outcome]), [["outbox.requeue", "REQUESTED"], ["outbox.requeue", "SUCCEEDED"]]);
  const [requested] = await auditOf(rideEvent);
  assert.equal(requested.action, "outbox.skip");
  assert.equal(requested.details.reason, "payload can never be published");
  assert.equal(requested.details.service, "ride");

  await assert.rejects(desk.skip(rideEvent, "again"), /no quarantined event/);
  await assert.rejects(deps.upstreams.outboxCommand("ride", rideEvent, "skip", { operator: "cli" }, "it"), { status: 409, code: "event_not_failed" });

  // Signed by someone else's key: nobody answers, and the list says so instead of looking empty.
  const stranger = createOutboxDesk({ upstreams: createUpstreams(await clientsSignedBy(gatewayKeys.privateJwk)), audit, operator });
  assert.deepEqual(await stranger.listFailed(), { events: [], unreachable: ["identity", "driver", "ride", "payment", "routing-pricing"] });
  await db.admin.query("DELETE FROM pricing.outbox_events WHERE event_id = $1", [quoteEvent]);
});

test("published events and dedup rows are removed after their periods; pending events never are", async () => {
  const userId = randomUUID();
  await withTransaction(db.pools.identity, async (client) => {
    for (const aggregateVersion of [0, 1, 2]) {
      await appendOutboxEvent(client, "identity", {
        eventType: "UserSynced",
        aggregateType: "user",
        aggregateId: userId,
        aggregateVersion,
        topic: IDENTITY_TOPIC,
        partitionKey: userId,
        producer: "identity-service",
        correlationId: "it-retention",
        payload: { userId, state: "ACTIVE" },
      });
    }
  });
  for (const [version, age] of [[0, 8], [1, 6]]) {
    await db.admin.query(
      "UPDATE identity.outbox_events SET status = 'PUBLISHED', published_at = now() - make_interval(days => $3) WHERE aggregate_id = $1 AND aggregate_version = $2",
      [userId, version, age],
    );
  }
  assert.equal((await runRetention(db.pools.identity, "identity", eventLogRetention("identity")))["published events"], 1);
  const { rows } = await db.admin.query("SELECT aggregate_version::int AS version FROM identity.outbox_events WHERE aggregate_id = $1 ORDER BY aggregate_version", [userId]);
  assert.deepEqual(rows.map((row) => row.version), [1, 2]);

  await db.admin.query(
    `INSERT INTO rides.processed_events (consumer_name, event_id, processed_at)
     SELECT 'it-retention', gen_random_uuid(), now() - make_interval(days => age) FROM unnest(ARRAY[44, 46]) AS age`,
  );
  assert.deepEqual(await runRetention(db.pools.ride, "rides", eventLogRetention("rides")), { "processed events": 1 });
});
