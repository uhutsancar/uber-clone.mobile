// Faz 3A: gateway + identity + driver over real HTTP, on a disposable PostGIS
// (own database per run, dropped afterwards) and a disposable Redis
// (compose profile "test"). Each service connects with its own login role.
import assert from "node:assert/strict";
import { createHmac, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { EventEnvelopeSchema } from "@uber-clone/contracts";
import { createPool, loadDbConfig, loadMigrations, migrate, provisionServiceLogin } from "@uber-clone/db";
import { createInternalTokenSigner, createInternalTokenVerifier } from "@uber-clone/service-kit";
import type { FastifyInstance } from "fastify";
import { Redis } from "ioredis";
import type pg from "pg";

import { buildGateway, type GatewayDeps } from "../../../services/api-gateway/src/app.ts";
import { createClerkVerifier } from "../../../services/api-gateway/src/clerk-auth.ts";
import { createRedisRateLimiter } from "../../../services/api-gateway/src/rate-limit.ts";
import { ROUTES } from "../../../services/api-gateway/src/routes.ts";
import { createDriverResolver } from "../../../services/api-gateway/src/driver-resolver.ts";
import { createUserResolver } from "../../../services/api-gateway/src/user-resolver.ts";
import { createDriverService, type DriverService } from "../../../services/driver/src/application/drivers.ts";
import { buildDriverApp } from "../../../services/driver/src/presentation/http.ts";
import { createUserService } from "../../../services/identity/src/application/users.ts";
import { buildIdentityApp } from "../../../services/identity/src/presentation/http.ts";

const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error("TEST_DATABASE_URL is required; run `npm run test:services`");
if (process.env.DATABASE_URL) throw new Error("Refusing to run while DATABASE_URL is set");
if (!new URL(testUrl).pathname.endsWith("_test")) throw new Error("TEST_DATABASE_URL must name a *_test database");

const ISSUER = "https://clerk.integration.test";
const runDb = `uber_clone_svc_${Date.now()}_test`;
const clerkKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const strangerKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const internalKeys = generateKeyPairSync("ed25519");
const webhookSecret = `whsec_${randomBytes(32).toString("base64")}`;
const password = () => randomBytes(24).toString("hex");

let admin: pg.Pool;
let identityPool: pg.Pool;
let driverPool: pg.Pool;
let redis: Redis;
let drivers: DriverService;
let deps: GatewayDeps;
let gatewayUrl = "";
let identityUrl = "";
const apps: FastifyInstance[] = [];

function poolAs(database: string, credentials?: { user: string; password: string }) {
  const url = new URL(testUrl!);
  url.pathname = `/${database}`;
  if (credentials) {
    url.username = credentials.user;
    url.password = credentials.password;
  }
  return createPool(loadDbConfig({ ...process.env, DATABASE_URL: url.toString() }, { applicationName: "int-test", poolMax: 5 }));
}

async function listen(app: FastifyInstance) {
  apps.push(app);
  await app.listen({ host: "127.0.0.1", port: 0 });
  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function clerkToken(sub: string, overrides: Record<string, unknown> = {}, key = clerkKeys.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "RS256", typ: "JWT", kid: "ins_test", cat: "cl_B7d4PD111AAA" })}.${b64({ iss: ISSUER, sub, sid: "sess_1", iat: now, nbf: now, exp: now + 60, ...overrides })}`;
  return `${body}.${createSign("RSA-SHA256").update(body).sign(key).toString("base64url")}`;
}

function svixHeaders(id: string, body: string, secret = webhookSecret) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  const signature = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  return { "svix-id": id, "svix-timestamp": timestamp, "svix-signature": `v1,${signature}`, "content-type": "application/json" };
}

async function call(path: string, init: RequestInit & { token?: string; base?: string } = {}) {
  const headers = new Headers(init.headers);
  if (init.token) headers.set("authorization", `Bearer ${init.token}`);
  const response = await fetch(`${init.base ?? gatewayUrl}${path}`, { ...init, headers });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

async function outbox(schema: "identity" | "fleet", aggregateId: string) {
  const { rows } = await admin.query(
    `SELECT event_type, aggregate_version::float8 AS version, event_index, topic, partition_key, payload
     FROM ${schema}.outbox_events WHERE aggregate_id = $1 ORDER BY aggregate_version, event_index`,
    [aggregateId],
  );
  for (const row of rows) EventEnvelopeSchema.parse(row.payload);
  return rows;
}

const userCount = async (subject: string) =>
  (await admin.query("SELECT count(*)::int AS n FROM identity.users WHERE clerk_subject = $1", [subject])).rows[0].n;

before(async () => {
  const bootstrap = poolAs(new URL(testUrl).pathname.slice(1));
  await bootstrap.query(`CREATE DATABASE ${runDb}`);
  await bootstrap.end();

  admin = poolAs(runDb);
  const client = await admin.connect();
  const logins = { identity: { user: "uber_identity_svc", password: password() }, driver: { user: "uber_driver_svc", password: password() } };
  try {
    await migrate(client, loadMigrations(fileURLToPath(new URL("../../../packages/db/migrations/", import.meta.url))));
    for (const service of ["identity", "driver"] as const) {
      const url = new URL(testUrl);
      url.pathname = `/${runDb}`;
      url.username = logins[service].user;
      url.password = logins[service].password;
      await provisionServiceLogin(client, service, url.toString(), 10);
    }
  } finally {
    client.release();
  }
  identityPool = poolAs(runDb, logins.identity);
  driverPool = poolAs(runDb, logins.driver);

  redis = new Redis({
    host: process.env.TEST_REDIS_HOST ?? "test-redis",
    password: process.env.TEST_REDIS_PASSWORD ?? "test",
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });
  await new Promise((resolve) => redis.once("ready", resolve));

  const publicJwk = JSON.stringify(internalKeys.publicKey.export({ format: "jwk" }));
  const signInternal = await createInternalTokenSigner(JSON.stringify(internalKeys.privateKey.export({ format: "jwk" })));
  identityUrl = await listen(
    buildIdentityApp({
      users: createUserService(identityPool),
      verifyInternal: await createInternalTokenVerifier(publicJwk, "identity"),
      webhookSigningSecret: webhookSecret,
      logLevel: "warn",
    }),
  );
  drivers = createDriverService(driverPool);
  const driverUrl = await listen(
    buildDriverApp({ drivers, verifyInternal: await createInternalTokenVerifier(publicJwk, "driver"), logLevel: "warn" }),
  );

  deps = {
    // ride, routing-pricing and payment are covered by their own suites; here they point at a closed port.
    config: { upstreams: { identity: identityUrl, driver: driverUrl, ride: "http://127.0.0.1:9", "routing-pricing": "http://127.0.0.1:9", payment: "http://127.0.0.1:9", marketplace: "http://127.0.0.1:9" }, limits: { perIpPerMinute: 10_000, perUserPerMinute: 10_000 }, upstreamTimeoutMs: 3_000, logLevel: "warn" },
    verifyClerk: createClerkVerifier({ jwtKey: clerkKeys.publicKey.export({ type: "spki", format: "pem" }).toString(), issuer: ISSUER }),
    rateLimit: createRedisRateLimiter(redis),
    resolveUser: createUserResolver({ identityOrigin: identityUrl, sign: signInternal, timeoutMs: 3_000 }),
    resolveDriver: createDriverResolver({ driverOrigin: driverUrl, sign: signInternal, timeoutMs: 3_000 }),
    signInternal,
  };
  gatewayUrl = await listen(buildGateway(deps));
});

after(async () => {
  for (const app of apps) await app.close();
  await Promise.all([identityPool?.end(), driverPool?.end(), admin?.end()]);
  redis?.disconnect();
  const bootstrap = poolAs(new URL(testUrl).pathname.slice(1));
  await bootstrap.query(`DROP DATABASE IF EXISTS ${runDb} WITH (FORCE)`);
  await bootstrap.end();
});

test("missing, forged, foreign or expired session tokens get 401 and provision nothing", async () => {
  const now = Math.floor(Date.now() / 1000);
  for (const token of [
    undefined,
    "garbage",
    clerkToken("user_forged", {}, strangerKey.privateKey),
    clerkToken("user_forged", { iss: "https://another-instance.test" }),
    clerkToken("user_forged", { exp: now - 30, iat: now - 90, nbf: now - 90 }),
  ]) {
    const response = await call("/v1/me", { token });
    assert.equal(response.status, 401);
    assert.equal(response.body.code, "unauthenticated");
    assert.ok(response.body.requestId);
  }
  assert.equal(await userCount("user_forged"), 0);
});

test("the first /v1/me provisions exactly one user even under concurrency, with one outbox event", async () => {
  const token = clerkToken("user_concurrent");
  const responses = await Promise.all(Array.from({ length: 10 }, () => call("/v1/me", { token })));
  assert.deepEqual(new Set(responses.map((response) => response.status)), new Set([200]));
  const ids = new Set(responses.map((response) => response.body.id));
  assert.equal(ids.size, 1);
  assert.equal(await userCount("user_concurrent"), 1);
  assert.equal(responses[0]!.headers.get("cache-control"), "no-store");

  const events = await outbox("identity", [...ids][0]);
  assert.equal(events.length, 1);
  assert.deepEqual(
    { type: events[0].event_type, version: events[0].version, topic: events[0].topic, state: events[0].payload.payload.state },
    { type: "UserSynced", version: 0, topic: "identity.user.events.v1", state: "ACTIVE" },
  );
  assert.equal(events[0].partition_key, [...ids][0]);
});

test("IDOR: query, identity headers and forged internal tokens cannot select another user", async () => {
  const a = await call("/v1/me", { token: clerkToken("user_a") });
  const b = await call("/v1/me", { token: clerkToken("user_b") });
  const attempt = await call(`/v1/me?userId=${b.body.id}`, {
    token: clerkToken("user_a"),
    headers: { "x-user-id": b.body.id, "x-internal-token": "forged", "x-clerk-subject": "user_b" },
  });
  assert.equal(attempt.status, 200);
  assert.equal(attempt.body.id, a.body.id);

  // Services are not reachable around the gateway without a valid, audience-bound token.
  const wrongAudience = await createInternalTokenSigner(JSON.stringify(internalKeys.privateKey.export({ format: "jwk" })));
  const driverToken = await wrongAudience({ audience: "driver", scope: "user", clerkSubject: "user_b", userId: b.body.id, requestId: "req-direct-1" });
  const strangerSigner = await createInternalTokenSigner(JSON.stringify(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" })));
  const foreignToken = await strangerSigner({ audience: "identity", scope: "user", clerkSubject: "user_b", userId: b.body.id, requestId: "req-direct-2" });
  const attempts: Record<string, string>[] = [{}, { "x-user-id": b.body.id }, { "x-internal-token": driverToken }, { "x-internal-token": foreignToken }];
  for (const headers of attempts) {
    const direct = await call("/v1/me", { base: identityUrl, headers });
    assert.equal(direct.status, 401);
  }
});

test("Clerk webhooks: signature, inbox dedup, out-of-order delivery and deletion", async () => {
  const user = (updatedAt: number, extra: object = {}) => ({
    id: "user_hook",
    first_name: "Hook",
    last_name: "User",
    primary_email_address_id: "idn_1",
    email_addresses: [{ id: "idn_1", email_address: "hook@example.test" }],
    updated_at: updatedAt,
    ...extra,
  });
  const send = (id: string, event: object, secret?: string) => {
    const body = JSON.stringify({ object: "event", timestamp: Date.now(), ...event });
    return call("/v1/webhooks/clerk", { method: "POST", body, headers: svixHeaders(id, body, secret) });
  };

  const created = { type: "user.created", data: user(1_000) };
  assert.equal((await send("msg_bad", created, `whsec_${randomBytes(32).toString("base64")}`)).status, 400);
  const unsigned = await call("/v1/webhooks/clerk", { method: "POST", body: JSON.stringify(created), headers: { "content-type": "application/json" } });
  assert.equal(unsigned.status, 400);
  assert.equal(await userCount("user_hook"), 0);

  assert.deepEqual((await send("msg_1", created)).body, { received: true });
  assert.equal((await send("msg_1", created)).status, 200); // redelivery
  assert.equal((await send("msg_2", { type: "user.updated", data: user(900, { first_name: "Stale" }) })).status, 200);
  const stored = (await admin.query("SELECT id, email, display_name, state, version::int AS version FROM identity.users WHERE clerk_subject = 'user_hook'")).rows[0];
  assert.deepEqual({ ...stored, id: undefined }, { id: undefined, email: "hook@example.test", display_name: "Hook User", state: "ACTIVE", version: 1_000 });
  assert.equal((await outbox("identity", stored.id)).length, 1);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM identity.webhook_inbox WHERE status = 'PROCESSED'")).rows[0].n, 2);

  const token = clerkToken("user_hook");
  await send("msg_3", { type: "user.updated", data: user(2_000, { banned: true }) });
  const banned = await call("/v1/me", { token });
  assert.equal(banned.status, 403);
  assert.equal(banned.body.code, "account_disabled");

  await send("msg_4", { type: "user.deleted", data: { id: "user_hook", deleted: true, object: "user" } });
  await send("msg_5", { type: "user.updated", data: user(9_999_999_999_999) });
  assert.equal((await call("/v1/me", { token })).status, 403);
  const deleted = (await admin.query("SELECT email, display_name, state FROM identity.users WHERE clerk_subject = 'user_hook'")).rows[0];
  assert.deepEqual(deleted, { email: null, display_name: null, state: "DELETED" });
  assert.deepEqual(
    (await outbox("identity", stored.id)).map((event) => event.event_type),
    ["UserSynced", "UserDisabled", "UserDisabled"],
  );
});

test("driver routes: role, eligibility, mass assignment, versioning, idempotency and outbox", async () => {
  const rider = clerkToken("user_rider");
  assert.equal((await call("/v1/driver/me", { token: rider })).body.code, "not_a_driver");
  assert.equal((await call("/v1/driver/online", { method: "POST", token: rider })).status, 403);

  const token = clerkToken("user_driver");
  const me = await call("/v1/me", { token });
  const registered = await drivers.register({ userId: me.body.id, category: "STANDARD", seats: 4, plateRef: "vault:plate/1" }, "test");
  const post = (path: string, body: object = {}) =>
    call(path, { method: "POST", token, body: JSON.stringify(body), headers: { "content-type": "application/json" } });

  assert.equal((await post("/v1/driver/online")).body.code, "driver_not_eligible");
  const selfApproval = await post("/v1/driver/online", { eligibility: "ELIGIBLE", online: true });
  assert.equal(selfApproval.status, 422);
  assert.deepEqual(selfApproval.body.fieldErrors, { eligibility: ["Field is not allowed"], online: ["Field is not allowed"] });
  assert.equal((await post("/v1/driver/online", { expectedVersion: "1" })).status, 422);

  await drivers.changeEligibility(registered.id, "ELIGIBLE", "test");
  const profile = (await call("/v1/driver/me", { token })).body;
  assert.equal(profile.eligibility, "ELIGIBLE");
  const online = await post("/v1/driver/online", { expectedVersion: profile.version });
  assert.equal(online.status, 200);
  assert.deepEqual({ online: online.body.online, version: online.body.version }, { online: true, version: profile.version + 1 });
  const retry = await post("/v1/driver/online", { expectedVersion: profile.version });
  assert.deepEqual(retry.body, online.body);
  assert.equal((await post("/v1/driver/offline", { expectedVersion: 0 })).body.code, "version_conflict");

  const concurrent = await Promise.all(Array.from({ length: 5 }, () => post("/v1/driver/offline")));
  assert.deepEqual(new Set(concurrent.map((response) => response.body.version)), new Set([online.body.version + 1]));

  await post("/v1/driver/online");
  const suspended = await drivers.changeEligibility(registered.id, "SUSPENDED", "test");
  assert.equal(suspended?.online, false);

  const events = await outbox("fleet", registered.id);
  assert.deepEqual(
    events.map((event) => [event.event_type, event.version, event.event_index]),
    [
      ["DriverEligibilityChanged", 0, 0],
      ["DriverEligibilityChanged", 1, 0],
      ["DriverOnlineChanged", 2, 0],
      ["DriverOnlineChanged", 3, 0],
      ["DriverOnlineChanged", 4, 0],
      ["DriverEligibilityChanged", 5, 0],
      ["DriverOnlineChanged", 5, 1],
    ],
  );
  assert.ok(events.every((event) => event.topic === "fleet.driver.events.v1" && event.partition_key === registered.id));
});

test("realtime tickets and driver-only routes: the driver id comes from the driver service, never from the client", async () => {
  const publicJwk = JSON.stringify(internalKeys.publicKey.export({ format: "jwk" }));
  const verifyTicket = await createInternalTokenVerifier(publicJwk, "realtime");
  const rider = clerkToken("user_ticket_rider");
  await call("/v1/me", { token: rider });
  const riderTicket = await call("/v1/realtime/ticket", { method: "POST", token: rider });
  assert.equal(riderTicket.status, 201);
  assert.equal(riderTicket.headers.get("cache-control"), "no-store");
  const riderClaims = await verifyTicket(riderTicket.body.ticket);
  assert.equal(riderClaims?.scope, "realtime:connect");
  assert.equal(riderClaims?.driverId, undefined);
  assert.ok(Date.parse(riderTicket.body.expiresAt) <= Date.now() + 30_000);
  // A ticket opens a socket only: no other service accepts it.
  assert.equal(await (await createInternalTokenVerifier(publicJwk, "ride"))(riderTicket.body.ticket), null);

  const driverOnly = { method: "POST", token: rider, headers: { "content-type": "application/json", "x-driver-id": "0190f5d2-7b9a-7cc1-9f43-5e2d4a6b8c0d" } };
  assert.equal((await call("/v1/driver/offers/current", { token: rider })).body.code, "not_a_driver");
  assert.equal((await call("/v1/driver/location/batch", { ...driverOnly, body: JSON.stringify({ sessionId: "0190f5d2-7b9a-7cc1-9f43-5e2d4a6b8c0e", points: [] }) })).body.code, "not_a_driver");
  const forged = await call("/v1/driver/rides/current", { token: rider, headers: { "x-driver-id": "0190f5d2-7b9a-7cc1-9f43-5e2d4a6b8c0d" } });
  assert.equal(forged.status, 403, "an identity header does not make a driver");

  const driverToken = clerkToken("user_ticket_driver");
  const me = await call("/v1/me", { token: driverToken });
  const registered = await drivers.register({ userId: me.body.id, category: "STANDARD", seats: 4, plateRef: "vault:plate/2" }, "test");
  const driverTicket = await call("/v1/realtime/ticket", { method: "POST", token: driverToken });
  assert.equal((await verifyTicket(driverTicket.body.ticket))?.driverId, registered.id);
  // Two tickets in one second differ (single use per socket).
  const again = await call("/v1/realtime/ticket", { method: "POST", token: driverToken });
  assert.notEqual(again.body.ticket, driverTicket.body.ticket);
  // The driver route passes the role check and goes upstream (the ride service is a closed port here).
  assert.notEqual((await call("/v1/driver/offers/current", { token: driverToken })).status, 403);
});

test("each service login reaches only its own schema", async () => {
  await assert.rejects(identityPool.query("SELECT 1 FROM fleet.drivers LIMIT 1"), { code: "42501" });
  await assert.rejects(driverPool.query("SELECT 1 FROM identity.users LIMIT 1"), { code: "42501" });
  await assert.rejects(driverPool.query("SELECT 1 FROM rides.rides LIMIT 1"), { code: "42501" });
  const { rows } = await admin.query(
    "SELECT rolname, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname IN ('uber_identity_svc','uber_driver_svc') ORDER BY 1",
  );
  assert.ok(rows.length === 2 && rows.every((row) => !row.rolsuper && !row.rolcreaterole && !row.rolcreatedb));
});

test("rate limits, fail-closed dependencies, body limit and the OpenAPI route list", async () => {
  const limited = await listen(buildGateway({ ...deps, config: { ...deps.config, limits: { perIpPerMinute: 10_000, perUserPerMinute: 2 } } }));
  const token = clerkToken("user_limited");
  const statuses = [];
  for (let i = 0; i < 3; i++) statuses.push(await call("/v1/me", { token, base: limited }));
  assert.deepEqual(statuses.map((response) => response.status), [200, 200, 429]);
  assert.ok(Number(statuses[2]!.headers.get("retry-after")) >= 1);

  const noRedis = await listen(buildGateway({ ...deps, rateLimit: async () => Promise.reject(new Error("down")) }));
  assert.equal((await call("/v1/me", { token, base: noRedis })).body.code, "rate_limit_unavailable");
  const noClerk = await listen(buildGateway({ ...deps, verifyClerk: null }));
  assert.equal((await call("/v1/me", { token, base: noClerk })).status, 503);
  const noDriver = await listen(buildGateway({ ...deps, config: { ...deps.config, upstreams: { ...deps.config.upstreams, driver: "http://127.0.0.1:9" } } }));
  assert.equal((await call("/v1/driver/me", { token, base: noDriver })).body.code, "dependency_unavailable");

  const huge = await call("/v1/driver/online", { method: "POST", token, body: "x".repeat(70_000), headers: { "content-type": "application/json" } });
  assert.equal(huge.status, 413);
  assert.equal((await call("/v1/admin/users", { token })).status, 404);

  const openapi = await call("/v1/openapi.json");
  const listed = Object.entries(openapi.body.paths).flatMap(([path, ops]) => Object.keys(ops as object).map((method) => `${method.toUpperCase()} ${path}`));
  assert.deepEqual(listed.sort(), ROUTES.map((route) => `${route.method} ${route.path.replace(/:([A-Za-z]+)/g, "{$1}")}`).sort());
});
