import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { DbConfigError, describeTarget, loadDbConfig } from "../src/index.ts";

const defaults = { applicationName: "test" };
const dir = mkdtempSync(join(tmpdir(), "db-config-"));
const caFile = join(dir, "ca.pem");
writeFileSync(caFile, "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n");

test("defaults to verify-full and requires a CA file", () => {
  assert.throws(
    () => loadDbConfig({ DATABASE_URL: "postgresql://u:p@db.internal:5432/app" }, defaults),
    /needs DB_CA_FILE/,
  );
  const config = loadDbConfig({ DATABASE_URL: "postgresql://u:p@db.internal:5432/app", DB_CA_FILE: caFile }, defaults);
  assert.equal(config.sslMode, "verify-full");
  assert.deepEqual(config.ssl, { ca: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n", rejectUnauthorized: true });
});

test("refuses TLS parameters in the URL so they cannot override the ssl object", () => {
  for (const query of ["sslmode=disable", "sslmode=require", "ssl=true", "sslrootcert=/x"]) {
    assert.throws(
      () => loadDbConfig({ DATABASE_URL: `postgresql://u:p@localhost/app?${query}`, DB_SSL_MODE: "disable" }, defaults),
      DbConfigError,
    );
  }
});

test("plaintext is allowed only for local hosts and explicit test hosts", () => {
  assert.throws(
    () => loadDbConfig({ DATABASE_URL: "postgresql://u:p@db.example.com/app", DB_SSL_MODE: "disable" }, defaults),
    /only allowed for a local database/,
  );
  assert.equal(loadDbConfig({ DATABASE_URL: "postgresql://u:p@localhost/app", DB_SSL_MODE: "disable" }, defaults).ssl, false);
  const test = loadDbConfig(
    { DATABASE_URL: "postgresql://u:p@test-postgres/app", DB_SSL_MODE: "disable", DB_PLAINTEXT_HOSTS: "test-postgres" },
    defaults,
  );
  assert.equal(test.host, "test-postgres");
});

test("rewrites localhost to the container host alias", () => {
  const config = loadDbConfig(
    { DATABASE_URL: "postgresql://u:p%21@localhost:5432/app", DB_SSL_MODE: "disable", DB_LOCALHOST_ALIAS: "host.docker.internal" },
    defaults,
  );
  assert.equal(config.host, "host.docker.internal");
  assert.match(config.connectionString, /@host\.docker\.internal:5432\/app$/);
});

test("reads DATABASE_URL_FILE and rejects setting both forms", () => {
  const file = join(dir, "url");
  writeFileSync(file, "postgresql://u:p@localhost/app\n");
  assert.equal(loadDbConfig({ DATABASE_URL_FILE: file, DB_SSL_MODE: "disable" }, defaults).database, "app");
  assert.throws(
    () => loadDbConfig({ DATABASE_URL_FILE: file, DATABASE_URL: "postgresql://u:p@localhost/app" }, defaults),
    /not both/,
  );
});

test("errors and log descriptions never contain the password", () => {
  const secret = "S3cret!pw";
  for (const env of [
    { DATABASE_URL: `mysql://u:${secret}@localhost/app` },
    { DATABASE_URL: `postgresql://u:${secret}@db.example.com/app`, DB_SSL_MODE: "disable" },
    { DATABASE_URL: `postgresql://u:${secret}@localhost/`, DB_SSL_MODE: "disable" },
  ]) {
    assert.throws(() => loadDbConfig(env, defaults), (error: Error) => !error.message.includes(secret));
  }
  const config = loadDbConfig({ DATABASE_URL: `postgresql://u:${secret}@localhost/app`, DB_SSL_MODE: "disable" }, defaults);
  assert.ok(!JSON.stringify(describeTarget(config)).includes(secret));
});

test("validates pool and timeout bounds", () => {
  const base = { DATABASE_URL: "postgresql://u:p@localhost/app", DB_SSL_MODE: "disable" };
  assert.equal(loadDbConfig(base, { ...defaults, poolMax: 4 }).poolMax, 4);
  assert.throws(() => loadDbConfig({ ...base, DB_POOL_MAX: "0" }, defaults), /DB_POOL_MAX/);
  assert.throws(() => loadDbConfig({ ...base, DB_STATEMENT_TIMEOUT_MS: "abc" }, defaults), /DB_STATEMENT_TIMEOUT_MS/);
});
