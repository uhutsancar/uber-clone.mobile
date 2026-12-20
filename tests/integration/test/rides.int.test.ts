// Quotes (routing-pricing), rides and the ride state machine (ride),
// through the gateway over real HTTP, on a disposable PostGIS + Redis. The
// Google route provider is replaced by a test provider (test profile only).
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { EventEnvelopeSchema } from "@uber-clone/contracts";
import { withTransaction } from "@uber-clone/db";
import {
  DELEGATED_TOKEN_HEADER,
  INTERNAL_TOKEN_HEADER,
  createInternalTokenSigner,
  createInternalTokenVerifier,
  type InternalTokenSigner,
} from "@uber-clone/service-kit";
import type { FastifyInstance } from "fastify";
import { Redis } from "ioredis";

import { buildGateway } from "../../../services/api-gateway/src/app.ts";
import { createClerkVerifier } from "@uber-clone/clerk-auth";
import { createRedisRateLimiter } from "../../../services/api-gateway/src/rate-limit.ts";
import { createDriverResolver } from "../../../services/api-gateway/src/driver-resolver.ts";
import { createUserResolver } from "../../../services/api-gateway/src/user-resolver.ts";
import { createUserService } from "../../../services/identity/src/application/users.ts";
import { buildIdentityApp } from "../../../services/identity/src/presentation/http.ts";
import { createRideService, type RideService } from "../../../services/ride/src/application/rides.ts";
import { createPricingClient } from "../../../services/ride/src/infrastructure/pricing-client.ts";
import { transition } from "../../../services/ride/src/infrastructure/ride-repository.ts";
import { buildRideApp } from "../../../services/ride/src/presentation/http.ts";
import { createQuoteService } from "../../../services/routing-pricing/src/application/quotes.ts";
import { createSurgeReader } from "../../../services/routing-pricing/src/infrastructure/surge-reader.ts";
import { RouteUnavailableError, type RouteProvider, type RouteResult } from "../../../services/routing-pricing/src/domain/route.ts";
import { buildRoutingPricingApp } from "../../../services/routing-pricing/src/presentation/http.ts";
import { call, createClerkIssuer, createTestDatabase, listen } from "./harness.ts";

const clerk = createClerkIssuer();
const internalKeys = generateKeyPairSync("ed25519");
const apps: FastifyInstance[] = [];
const PICKUP = { lat: 41.0082, lon: 28.9784, address: "Sultanahmet" };
const DROPOFF = { lat: 41.0422, lon: 29.0083, address: "Besiktas" };
const ROUTE: RouteResult = { distanceM: 12_345, durationSec: 1_499, polyline: "encoded-polyline" };

// Test route provider; the next answer is set per test.
const provider: { next: RouteResult | null | "down" } = { next: ROUTE };
const routes: RouteProvider = {
  source: "google_routes",
  async computeRoute() {
    if (provider.next === "down") throw new RouteUnavailableError("down");
    return provider.next;
  },
};

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let redis: Redis;
let rides: RideService;
let signInternal: InternalTokenSigner;
let gateway = "";
let rideUrl = "";
let pricingUrl = "";

before(async () => {
  db = await createTestDatabase("rides", ["identity", "ride", "pricing"]);
  redis = new Redis({ host: process.env.TEST_REDIS_HOST ?? "test-redis", password: process.env.TEST_REDIS_PASSWORD ?? "test", maxRetriesPerRequest: 1 });
  const publicJwk = JSON.stringify(internalKeys.publicKey.export({ format: "jwk" }));
  signInternal = await createInternalTokenSigner(JSON.stringify(internalKeys.privateKey.export({ format: "jwk" })));

  const identityUrl = await listen(
    buildIdentityApp({
      users: createUserService(db.pools.identity),
      verifyInternal: await createInternalTokenVerifier(publicJwk, "identity"),
      webhookSigningSecret: null,
      logLevel: "warn",
    }),
    apps,
  );
  pricingUrl = await listen(
    buildRoutingPricingApp({
      createQuotes: () => createQuoteService({ pool: db.pools.pricing, routes, surge: createSurgeReader({ redis: null }), ttlSeconds: 120 }),
      verifyInternal: await createInternalTokenVerifier(publicJwk, "routing-pricing"),
      createMatrix: () => null,
      takeMatrixBudget: () => true,
      verifyMarketplace: null,
      logLevel: "warn",
    }),
    apps,
  );
  rides = createRideService({ pool: db.pools.ride, pricing: createPricingClient({ origin: pricingUrl, timeoutMs: 3_000 }), dispatchAvailable: true });
  rideUrl = await listen(
    buildRideApp({ rides, verifyInternal: await createInternalTokenVerifier(publicJwk, "ride"), storeReady: async () => true, logLevel: "warn" }),
    apps,
  );
  gateway = await listen(
    buildGateway({
      config: {
        upstreams: { identity: identityUrl, driver: "http://127.0.0.1:9", ride: rideUrl, "routing-pricing": pricingUrl, payment: "http://127.0.0.1:9", marketplace: "http://127.0.0.1:9" },
        limits: { perIpPerMinute: 10_000, perUserPerMinute: 10_000 },
        upstreamTimeoutMs: 5_000,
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
});

after(async () => {
  for (const app of apps) await app.close();
  redis?.disconnect();
  await db?.drop();
});

const quote = (token: string, body: unknown = { pickup: PICKUP, dropoff: DROPOFF }) => call(gateway, "/v1/quotes", { method: "POST", token, json: body });
const book = (token: string, quoteId: string, key: string = randomUUID(), body: unknown = { quoteId }) =>
  call(gateway, "/v1/rides", { method: "POST", token, json: body, headers: { "idempotency-key": key } });
const cancel = (token: string, rideId: string, key: string = randomUUID(), body: unknown = {}) =>
  call(gateway, `/v1/rides/${rideId}/cancel`, { method: "POST", token, json: body, headers: { "idempotency-key": key } });
const newRide = async (token: string) => (await book(token, (await quote(token)).body.quoteId)).body.rideId as string;
const userId = async (token: string) => (await call(gateway, "/v1/me", { token })).body.id as string;

async function outbox(schema: "rides" | "pricing", aggregateId: string) {
  const { rows } = await db.admin.query(
    `SELECT event_type, aggregate_version::int AS version, topic, partition_key, payload FROM ${schema}.outbox_events
     WHERE aggregate_id = $1 ORDER BY aggregate_version, event_index`,
    [aggregateId],
  );
  for (const row of rows) EventEnvelopeSchema.parse(row.payload);
  return rows;
}

test("quotes: server-side integer price, expiry and QuoteCreated without rider data; failures fail closed", async () => {
  const token = clerk.token("user_quote");
  const created = await quote(token);
  assert.equal(created.status, 201);
  const q = created.body;
  assert.equal(q.amountMinor, 2481);
  assert.equal(q.currency, "USD");
  assert.equal(q.breakdown.reduce((sum: number, line: { amountMinor: number }) => sum + line.amountMinor, 0), q.amountMinor);
  const ttl = Date.parse(q.expiresAt) - Date.now();
  assert.ok(ttl > 100_000 && ttl <= 121_000, `ttl ${ttl}`);
  assert.deepEqual(q.route, { source: "google_routes", polyline: "encoded-polyline" });

  const [event] = await outbox("pricing", q.quoteId);
  assert.equal(event.event_type, "QuoteCreated");
  assert.equal(event.topic, "pricing.quotes.v1");
  assert.equal(event.payload.payload.riderId, undefined);
  assert.equal(JSON.stringify(event.payload).includes("41.0082"), false, "no coordinates on the bus");

  const count = async () => (await db.admin.query("SELECT count(*)::int AS n FROM pricing.fare_quotes")).rows[0].n;
  const before = await count();
  const injected = await quote(token, { pickup: PICKUP, dropoff: DROPOFF, amountMinor: 1, currency: "EUR" });
  assert.equal(injected.status, 422);
  assert.deepEqual(Object.keys(injected.body.fieldErrors).sort(), ["amountMinor", "currency"]);
  assert.equal((await quote(token, { pickup: { lat: 91, lon: 0 }, dropoff: DROPOFF })).body.fieldErrors["pickup.lat"].length, 1);

  for (const [next, status, code] of [
    ["down", 503, "route_provider_unavailable"],
    [null, 422, "route_not_found"],
    [{ distanceM: 400_000, durationSec: 10, polyline: null }, 422, "route_too_long"],
  ] as const) {
    provider.next = next;
    const failed = await quote(token);
    assert.equal(failed.status, status);
    assert.equal(failed.body.code, code);
  }
  provider.next = ROUTE;
  assert.equal(await count(), before, "no quote is stored for a rejected or failed request");
});

test("booking: the quote is authoritative, one quote books one ride, Idempotency-Key replays, ownership and expiry", async () => {
  const token = clerk.token("user_book");
  const q = (await quote(token)).body;
  const key = randomUUID();

  const first = await book(token, q.quoteId, key);
  assert.equal(first.status, 201);
  assert.equal(first.body.state, "AWAITING_PAYMENT");
  assert.equal(first.body.version, 0);
  assert.equal(first.body.amountMinor, q.amountMinor);
  assert.deepEqual(first.body.pickup, PICKUP);

  const replay = await book(token, q.quoteId, key);
  assert.equal(replay.status, 201);
  assert.equal(replay.body.rideId, first.body.rideId);
  assert.equal(replay.headers.get("idempotent-replayed"), "true");

  assert.equal((await book(token, (await quote(token)).body.quoteId, key)).body.code, "idempotency_key_reused");
  assert.equal((await book(token, q.quoteId)).body.code, "quote_already_used");
  assert.equal((await book(token, q.quoteId, "short")).status, 422);
  assert.equal((await call(gateway, "/v1/rides", { method: "POST", token, json: { quoteId: q.quoteId } })).status, 422);
  assert.equal((await book(token, q.quoteId, randomUUID(), { quoteId: q.quoteId, amountMinor: 1 })).body.fieldErrors.amountMinor.length, 1);
  assert.equal((await book(clerk.token("user_book_other"), q.quoteId)).body.code, "quote_not_found");
  assert.equal((await book(token, (await quote(token)).body.quoteId)).body.code, "active_ride_exists");

  // A quote of this user that has already expired (written directly: quotes are immutable).
  const { rows } = await db.admin.query(
    `INSERT INTO pricing.fare_quotes (rider_id, category, region_id, currency, amount_minor, breakdown, distance_m, duration_sec,
       policy_version, provider_source, route_hash, pickup_lat, pickup_lon, dropoff_lat, dropoff_lon, created_at, expires_at)
     VALUES ($1, 'STANDARD', 'global-sandbox', 'USD', 999, '[]', 1, 1, 'v', 'google_routes', 'h', 0, 0, 0, 0,
             now() - interval '5 minutes', now() - interval '1 minute') RETURNING id`,
    [await userId(token)],
  );
  assert.equal((await book(token, rows[0].id)).body.code, "quote_expired");

  const events = await outbox("rides", first.body.rideId);
  assert.deepEqual(events.map((event) => [event.event_type, event.version, event.partition_key]), [["RideCreated", 0, first.body.rideId]]);
  assert.equal(events[0].payload.payload.amountMinor, q.amountMinor);
  assert.equal(JSON.stringify(events[0].payload).includes("Sultanahmet"), false, "no addresses on the bus");
});

test("concurrent identical bookings create one ride; IDOR; cancel rules, versions and replay", async () => {
  const token = clerk.token("user_race");
  const q = (await quote(token)).body;
  const key = randomUUID();
  const results = await Promise.all(Array.from({ length: 8 }, () => book(token, q.quoteId, key)));
  assert.deepEqual([...new Set(results.map((result) => result.status))], [201]);
  const ids = new Set(results.map((result) => result.body.rideId));
  assert.equal(ids.size, 1);
  const [rideId] = [...ids] as string[];

  const stranger = clerk.token("user_stranger");
  assert.equal((await call(gateway, `/v1/rides/${rideId}`, { token: stranger })).status, 404);
  assert.equal((await cancel(stranger, rideId)).status, 404);
  assert.equal((await call(gateway, "/v1/rides/not-a-uuid", { token })).status, 404);

  assert.equal((await cancel(token, rideId, randomUUID(), { expectedVersion: 7 })).body.code, "version_conflict");
  const cancelKey = randomUUID();
  const cancelled = await cancel(token, rideId, cancelKey, { expectedVersion: 0, reason: "changed plans" });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.state, "CANCELLED");
  assert.equal(cancelled.body.version, 1);
  const replay = await cancel(token, rideId, cancelKey, { expectedVersion: 0, reason: "changed plans" });
  assert.equal(replay.headers.get("idempotent-replayed"), "true");
  assert.equal((await cancel(token, rideId)).body.version, 1, "cancelling a cancelled ride changes nothing");

  assert.deepEqual((await outbox("rides", rideId)).map((event) => [event.event_type, event.version]), [["RideCreated", 0], ["RideCancelled", 1]]);
  const history = await db.admin.query("SELECT version::int, from_state, to_state, actor_type, reason FROM rides.ride_state_history WHERE ride_id = $1 ORDER BY version", [rideId]);
  assert.deepEqual(history.rows.map((row) => [row.version, row.from_state, row.to_state, row.actor_type, row.reason]), [
    [0, null, "AWAITING_PAYMENT", "RIDER", null],
    [1, "AWAITING_PAYMENT", "CANCELLED", "RIDER", "changed plans"],
  ]);

  // Even without the row lock, a decision taken on an older version writes nothing.
  assert.equal(await withTransaction(db.pools.ride, (client) => transition(client, { id: rideId!, version: 0 }, "SEARCHING")), null);
  const after = await db.admin.query("SELECT state, version::int FROM rides.rides WHERE id = $1", [rideId]);
  assert.deepEqual(after.rows[0], { state: "CANCELLED", version: 1 });
});

test("without a dispatcher booking fails closed before any quote read or ride (no card hold for an unservable ride)", async () => {
  const token = clerk.token("user_no_dispatch");
  const q = (await quote(token)).body;
  const closed = createRideService({ pool: db.pools.ride, pricing: createPricingClient({ origin: pricingUrl, timeoutMs: 3_000 }), dispatchAvailable: false });
  await assert.rejects(
    closed.create(await userId(token), { quoteId: q.quoteId, idempotencyKey: randomUUID(), delegatedToken: "unused", correlationId: "t" }),
    { code: "dispatch_unavailable" },
  );
  const { rows } = await db.admin.query("SELECT count(*)::int AS n FROM rides.rides WHERE quote_id = $1", [q.quoteId]);
  assert.equal(rows[0].n, 0);
});

test("ride history: keyset pagination, newest first, own rides only, validated cursor and limit", async () => {
  const token = clerk.token("user_history");
  const created: string[] = [];
  for (let i = 0; i < 5; i++) {
    const rideId = await newRide(token);
    await cancel(token, rideId);
    created.push(rideId);
  }
  await newRide(clerk.token("user_history_other"));

  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const page: Awaited<ReturnType<typeof call>> = await call(gateway, `/v1/me/rides?limit=2${cursor ? `&cursor=${cursor}` : ""}`, { token });
    assert.equal(page.status, 200);
    assert.ok(page.body.items.length <= 2);
    seen.push(...page.body.items.map((item: { rideId: string }) => item.rideId));
    cursor = page.body.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, [...created].reverse());

  assert.equal((await call(gateway, "/v1/me/rides?cursor=bogus", { token })).body.code, "invalid_cursor");
  assert.equal((await call(gateway, "/v1/me/rides?limit=51", { token })).status, 422);
  assert.equal((await call(gateway, "/v1/me/rides?limit=0", { token })).status, 422);
});

test("dispatch commands: one active assignment per driver, fenced offers, and the trip to completion", async () => {
  const [riderA, riderB] = [clerk.token("user_dispatch_a"), clerk.token("user_dispatch_b")];
  const rideA = await newRide(riderA);
  const rideB = await newRide(riderB);
  // The payment saga (AWAITING_PAYMENT -> SEARCHING with an AUTHORIZED projection) is covered by the
  // payment tests; a fixture stands in for it here.
  await db.admin.query(
    `UPDATE rides.rides SET state = 'SEARCHING', version = version + 1,
       payment_id = gen_random_uuid(), payment_state = 'AUTHORIZED', payment_version = 1 WHERE id = ANY($1)`,
    [[rideA, rideB]],
  );
  const [driver, driver2] = [randomUUID(), randomUUID()];

  const outcomes = await Promise.allSettled([rides.reserve(rideA, driver, "t"), rides.reserve(rideB, driver, "t")]);
  const won = outcomes.filter((outcome) => outcome.status === "fulfilled");
  const lost = outcomes.filter((outcome) => outcome.status === "rejected");
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  assert.equal((lost[0] as PromiseRejectedResult).reason.code, "driver_unavailable");
  const held = (won[0] as PromiseFulfilledResult<Awaited<ReturnType<RideService["reserve"]>>>).value;
  const heldRide = held.ride.id;
  const otherRide = heldRide === rideA ? rideB : rideA;
  assert.equal(held.ride.state, "OFFERED");

  await assert.rejects(rides.acceptOffer(held.offerId, driver2, "t"), { code: "offer_not_current" });
  const assigned = await rides.acceptOffer(held.offerId, driver, "t");
  assert.equal(assigned.state, "DRIVER_ASSIGNED");
  assert.equal((await rides.acceptOffer(held.offerId, driver, "t")).version, assigned.version, "accept is idempotent");

  const declined = await rides.reserve(otherRide, driver2, "t");
  assert.equal((await rides.releaseOffer(declined.offerId, { kind: "DECLINED", driverId: driver2 }, "t")).state, "SEARCHING");
  const late = await rides.reserve(otherRide, driver2, "t");
  await db.admin.query("UPDATE rides.ride_offers SET expires_at = now() - interval '1 second' WHERE id = $1", [late.offerId]);
  await assert.rejects(rides.acceptOffer(late.offerId, driver2, "t"), { code: "offer_expired" });
  assert.equal((await rides.releaseOffer(late.offerId, { kind: "EXPIRED" }, "t")).state, "SEARCHING");

  for (const command of ["DRIVER_ARRIVING", "DRIVER_ARRIVED", "START"] as const) {
    await rides.advance(heldRide, driver, command, undefined, "t");
  }
  await assert.rejects(rides.advance(heldRide, driver2, "COMPLETE", undefined, "t"), { code: "ride_not_found" });
  const riderOfHeld = heldRide === rideA ? riderA : riderB;
  assert.equal((await cancel(riderOfHeld, heldRide)).body.code, "invalid_transition", "a started trip has no normal cancel");
  const done = await rides.advance(heldRide, driver, "COMPLETE", undefined, "t");
  assert.equal(done.state, "COMPLETED");
  assert.ok(done.completedAt);

  // Completing released the driver: they can be held for the other ride now.
  assert.equal((await rides.reserve(otherRide, driver, "t")).ride.state, "OFFERED");
  const events = await outbox("rides", heldRide);
  // Version 1 is the payment fixture above (no event); every command after it has exactly one event.
  assert.deepEqual(events.map((event) => event.version), [0, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(events.map((event) => event.event_type).slice(-6), [
    "DriverReserved",
    "DriverAssigned",
    "DriverArriving",
    "DriverArrived",
    "RideStarted",
    "RideCompleted",
  ]);
});

test("service boundaries: delegated token, internal quote access, schema isolation, readiness and OpenAPI", async () => {
  const token = clerk.token("user_boundaries");
  const uid = await userId(token);
  const q = (await quote(token)).body;
  const sign = (audience: "ride" | "routing-pricing", scope: "user" | "quotes:read", userId = uid) =>
    signInternal({ audience, scope, clerkSubject: "user_boundaries", userId, requestId: "req-boundary-1" });

  // ride requires the gateway's delegated token to read the quote.
  const direct = await call(rideUrl, "/v1/rides", {
    method: "POST",
    json: { quoteId: q.quoteId },
    headers: { [INTERNAL_TOKEN_HEADER]: sign("ride", "user"), "idempotency-key": randomUUID() },
  });
  assert.equal(direct.status, 401);

  const internalQuote = (headers: Record<string, string>) => call(pricingUrl, `/internal/v1/quotes/${q.quoteId}`, { headers });
  assert.equal((await internalQuote({ [INTERNAL_TOKEN_HEADER]: sign("routing-pricing", "user") })).status, 401);
  assert.equal((await internalQuote({ [INTERNAL_TOKEN_HEADER]: sign("routing-pricing", "quotes:read", randomUUID()) })).status, 404);
  assert.equal((await internalQuote({ [INTERNAL_TOKEN_HEADER]: sign("routing-pricing", "quotes:read") })).body.quoteId, q.quoteId);
  assert.equal((await internalQuote({ [DELEGATED_TOKEN_HEADER]: sign("routing-pricing", "quotes:read") })).status, 401);

  await assert.rejects(db.pools.ride.query("SELECT 1 FROM pricing.fare_quotes LIMIT 1"), { code: "42501" });
  await assert.rejects(db.pools.pricing.query("SELECT 1 FROM rides.rides LIMIT 1"), { code: "42501" });

  const unmigrated = buildRideApp({
    rides,
    verifyInternal: await createInternalTokenVerifier(JSON.stringify(internalKeys.publicKey.export({ format: "jwk" })), "ride"),
    storeReady: async () => false,
    logLevel: "warn",
  });
  const notReady = await call(await listen(unmigrated, apps), "/v1/me/rides", { headers: { [INTERNAL_TOKEN_HEADER]: sign("ride", "user") } });
  assert.equal(notReady.body.code, "rides_unavailable");

  const doc = (await call(gateway, "/v1/openapi.json")).body;
  const get = doc.paths["/v1/rides/{rideId}"].get;
  assert.deepEqual(get.parameters, [{ name: "rideId", in: "path", required: true, schema: { type: "string", format: "uuid" } }]);
  assert.ok(doc.paths["/v1/rides"].post.parameters.some((param: { name: string }) => param.name === "Idempotency-Key"));
  assert.ok(doc.paths["/v1/quotes"].post.responses["201"]);
});
