import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";

import type pg from "pg";

import { DbConfigError } from "./config.ts";

/**
 * Per-service login users: each service connects with its own LOGIN role that is
 * a member of exactly one NOLOGIN domain role created by the migrations, so it
 * can reach only its own schema. The superuser URL never goes to a
 * service. The URL the service will use is the single source of the login name
 * and password.
 */
export const SERVICE_LOGINS = {
  identity: { envName: "IDENTITY_DATABASE_URL", domainRole: "uber_identity_rw" },
  driver: { envName: "DRIVER_DATABASE_URL", domainRole: "uber_fleet_rw" },
  ride: { envName: "RIDE_DATABASE_URL", domainRole: "uber_rides_rw" },
  pricing: { envName: "PRICING_DATABASE_URL", domainRole: "uber_pricing_rw" },
  payment: { envName: "PAYMENT_DATABASE_URL", domainRole: "uber_payments_rw" },
  // The marketplace deploy unit holds two logins: one per domain it contains.
  location: { envName: "LOCATION_DATABASE_URL", domainRole: "uber_location_rw" },
  dispatch: { envName: "DISPATCH_DATABASE_URL", domainRole: "uber_dispatch_rw" },
  admin: { envName: "ADMIN_DATABASE_URL", domainRole: "uber_admin_rw" },
} as const;

export type ServiceName = keyof typeof SERVICE_LOGINS;

const LOGIN_NAME = /^uber_[a-z]+_svc$/;
const SCRAM_ITERATIONS = 4096;

/**
 * Pre-computes the SCRAM-SHA-256 verifier, so the plaintext password never
 * reaches the server (or its statement log). The password must be ASCII without
 * SASLprep-sensitive characters: generated hex passwords are.
 */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16)): string {
  const salted = pbkdf2Sync(password, salt, SCRAM_ITERATIONS, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

/** Creates or updates the login of one service. Returns the login name only. */
export async function provisionServiceLogin(
  client: pg.ClientBase,
  service: ServiceName,
  serviceUrl: string,
  connectionLimit: number,
): Promise<string> {
  let url: URL;
  try {
    url = new URL(serviceUrl);
  } catch {
    throw new DbConfigError(`${SERVICE_LOGINS[service].envName} is not a valid URL`);
  }
  const login = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  if (!LOGIN_NAME.test(login)) {
    throw new DbConfigError(`${SERVICE_LOGINS[service].envName} must use a login named uber_<service>_svc`);
  }
  if (!/^[A-Za-z0-9]{32,}$/.test(password)) {
    throw new DbConfigError(`${SERVICE_LOGINS[service].envName} needs a random alphanumeric password of 32+ characters`);
  }
  const { rows } = await client.query("SELECT current_database() AS db, EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS exists", [login]);
  if (url.pathname.replace(/^\//, "") !== rows[0].db) {
    throw new DbConfigError(`${SERVICE_LOGINS[service].envName} must point at the migrated database`);
  }

  const role = client.escapeIdentifier(login);
  const attributes = `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT ${connectionLimit} PASSWORD ${client.escapeLiteral(scramVerifier(password))}`;
  await client.query(rows[0].exists ? `ALTER ROLE ${role} WITH ${attributes}` : `CREATE ROLE ${role} WITH ${attributes}`);
  await client.query(`GRANT ${client.escapeIdentifier(SERVICE_LOGINS[service].domainRole)} TO ${role}`);
  await client.query(`GRANT CONNECT ON DATABASE ${client.escapeIdentifier(rows[0].db)} TO ${role}`);
  return login;
}
