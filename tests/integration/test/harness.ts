// Shared setup of the integration tests: one disposable database per test file
// (on the test PostGIS container), real service logins, and helpers for
// Clerk-shaped session tokens and HTTP calls. Never touches DATABASE_URL.
import { createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import { createPool, loadDbConfig, loadMigrations, migrate, provisionServiceLogin, type ServiceName } from "@uber-clone/db";
import type { FastifyInstance } from "fastify";
import type pg from "pg";

const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error("TEST_DATABASE_URL is required; run `npm run test:services`");
if (process.env.DATABASE_URL) throw new Error("Refusing to run while DATABASE_URL is set");
if (!new URL(testUrl).pathname.endsWith("_test")) throw new Error("TEST_DATABASE_URL must name a *_test database");

const LOGIN_NAMES: Record<ServiceName, string> = {
  identity: "uber_identity_svc",
  driver: "uber_driver_svc",
  ride: "uber_rides_svc",
  pricing: "uber_pricing_svc",
  payment: "uber_payments_svc",
  location: "uber_location_svc",
  dispatch: "uber_dispatch_svc",
  admin: "uber_admin_svc",
};

function poolAs(database: string, credentials?: { user: string; password: string }, poolMax = 5) {
  const url = new URL(testUrl!);
  url.pathname = `/${database}`;
  if (credentials) {
    url.username = credentials.user;
    url.password = credentials.password;
  }
  return createPool(loadDbConfig({ ...process.env, DATABASE_URL: url.toString() }, { applicationName: "int-test", poolMax }));
}

/** A fresh migrated database with one login per requested service; `drop()` removes it. */
export async function createTestDatabase(label: string, services: ServiceName[]) {
  const name = `uber_clone_${label}_${Date.now()}_test`;
  const bootstrap = poolAs(new URL(testUrl!).pathname.slice(1));
  await bootstrap.query(`CREATE DATABASE ${name}`);
  await bootstrap.end();

  const admin = poolAs(name);
  const pools = {} as Record<ServiceName, pg.Pool>;
  const urls = {} as Record<ServiceName, string>;
  const client = await admin.connect();
  try {
    await migrate(client, loadMigrations(fileURLToPath(new URL("../../../packages/db/migrations/", import.meta.url))));
    for (const service of services) {
      const credentials = { user: LOGIN_NAMES[service], password: randomBytes(24).toString("hex") };
      const url = new URL(testUrl!);
      url.pathname = `/${name}`;
      url.username = credentials.user;
      url.password = credentials.password;
      await provisionServiceLogin(client, service, url.toString(), 20);
      pools[service] = poolAs(name, credentials, 10);
      urls[service] = url.toString();
    }
  } finally {
    client.release();
  }

  return {
    name,
    admin,
    pools,
    /** Login URLs of the service roles (the perf profile hands them to the real service containers). */
    urls,
    async drop() {
      await Promise.all([...Object.values(pools).map((pool) => pool.end()), admin.end()]);
      const cleanup = poolAs(new URL(testUrl!).pathname.slice(1));
      await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await cleanup.end();
    },
  };
}

export async function listen(app: FastifyInstance, apps: FastifyInstance[]): Promise<string> {
  apps.push(app);
  await app.listen({ host: "127.0.0.1", port: 0 });
  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** Signs Clerk-shaped session tokens with a local RSA key (the gateway verifies them with the official SDK). */
export function createClerkIssuer(issuer = "https://clerk.integration.test") {
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    issuer,
    publicPem: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
    token(subject: string, claims: Record<string, unknown> = {}) {
      const now = Math.floor(Date.now() / 1000);
      const body = `${b64({ alg: "RS256", typ: "JWT", kid: "ins_test", cat: "cl_B7d4PD111AAA" })}.${b64({ iss: issuer, sub: subject, sid: "sess_1", iat: now, nbf: now, exp: now + 60, ...claims })}`;
      return `${body}.${createSign("RSA-SHA256").update(body).sign(keys.privateKey).toString("base64url")}`;
    },
  };
}

export interface CallResult {
  status: number;
  headers: Headers;
  body: any;
}

export async function call(base: string, path: string, init: RequestInit & { token?: string; json?: unknown } = {}): Promise<CallResult> {
  const headers = new Headers(init.headers);
  if (init.token) headers.set("authorization", `Bearer ${init.token}`);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.json);
  }
  const response = await fetch(`${base}${path}`, { ...init, headers, body });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}
