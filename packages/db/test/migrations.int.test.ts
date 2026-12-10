// Integration tests on a disposable PostGIS (compose profile "test"). Each run
// creates its own database and drops it afterwards; the owner's DATABASE_URL is
// never used here.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import type pg from "pg";

import {
  MigrationBlockedError,
  MigrationIntegrityError,
  createPool,
  loadDbConfig,
  loadMigrations,
  migrate,
  migrationStatus,
  withTransaction,
} from "../src/index.ts";

const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error("TEST_DATABASE_URL is required; run `npm run test:db`");
if (process.env.DATABASE_URL) throw new Error("Refusing to run integration tests while DATABASE_URL is set");
if (!new URL(testUrl).pathname.endsWith("_test")) throw new Error("TEST_DATABASE_URL must name a *_test database");

const MIGRATIONS = loadMigrations(fileURLToPath(new URL("../migrations/", import.meta.url)));
const runDb = `uber_clone_run_${Date.now()}_test`;
let adminPool: pg.Pool;
let pool: pg.Pool;

function poolFor(database: string, poolMax = 5) {
  const url = new URL(testUrl!);
  url.pathname = `/${database}`;
  const config = loadDbConfig(
    { ...process.env, DATABASE_URL: url.toString() },
    { applicationName: "db-integration-test", poolMax, statementTimeoutMs: 120_000 },
  );
  return createPool(config);
}

async function rejectsWithCode(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: { code?: string }) => {
    assert.equal(error.code, code);
    return true;
  });
}

async function insertRide(rider: string, state = "SEARCHING", extra: Record<string, unknown> = {}) {
  const ride = {
    rider_id: rider,
    quote_id: randomUUID(),
    state,
    region_id: "ist",
    category: "STANDARD",
    pickup_lat: 0,
    pickup_lon: 0,
    dropoff_lat: 41.04,
    dropoff_lon: 29.01,
    amount_minor: 1235,
    currency: "USD",
    ...extra,
  };
  const keys = Object.keys(ride);
  const { rows } = await pool.query(
    `INSERT INTO rides.rides (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
    Object.values(ride),
  );
  return rows[0].id as string;
}

before(async () => {
  adminPool = poolFor(new URL(testUrl).pathname.slice(1), 1);
  await adminPool.query(`CREATE DATABASE ${runDb}`);
  pool = poolFor(runDb);
});

after(async () => {
  await pool?.end();
  await adminPool?.query(`DROP DATABASE IF EXISTS ${runDb} WITH (FORCE)`);
  await adminPool?.end();
});

test("two concurrent runners apply every migration exactly once", async () => {
  const [a, b] = [await pool.connect(), await pool.connect()];
  try {
    const [ra, rb] = await Promise.all([migrate(a, MIGRATIONS), migrate(b, MIGRATIONS)]);
    assert.equal(ra.applied.length + rb.applied.length, MIGRATIONS.length);
    assert.equal((await migrate(a, MIGRATIONS)).applied.length, 0);
    const status = await migrationStatus(a, MIGRATIONS);
    assert.ok(status.every((row) => row.state === "applied"));
  } finally {
    a.release();
    b.release();
  }
});

test("refuses edited, missing or extension-blocked migrations without side effects", async () => {
  const client = await pool.connect();
  try {
    const edited = MIGRATIONS.map((m, i) => (i === 1 ? { ...m, checksum: "edited" } : m));
    await assert.rejects(migrate(client, edited), MigrationIntegrityError);
    await assert.rejects(migrate(client, MIGRATIONS.slice(0, -1)), MigrationIntegrityError);

    const blocked = {
      version: "9999",
      name: "needs_missing_extension",
      sql: "CREATE TABLE platform.must_not_exist (id int)",
      checksum: "x",
      requiredExtensions: ["extension_that_is_not_installed"],
    };
    await assert.rejects(migrate(client, [...MIGRATIONS, blocked]), MigrationBlockedError);
    const { rows } = await client.query("SELECT to_regclass('platform.must_not_exist') AS t");
    assert.equal(rows[0].t, null);
  } finally {
    client.release();
  }
});

test("pickup geography is derived from the exact coordinates", async () => {
  const id = await insertRide(randomUUID(), "SEARCHING", { pickup_lat: 41.0082, pickup_lon: 28.9784 });
  const { rows } = await pool.query("SELECT ST_Y(pickup::geometry) AS lat, ST_X(pickup::geometry) AS lon FROM rides.rides WHERE id = $1", [id]);
  assert.deepEqual(rows[0], { lat: 41.0082, lon: 28.9784 });
});

test("ids are UUIDv7 and PostGIS is installed", async () => {
  const { rows } = await pool.query(
    "INSERT INTO identity.users (clerk_subject) VALUES ($1) RETURNING id, (SELECT extversion FROM pg_extension WHERE extname = 'postgis') AS postgis",
    [`user_${randomUUID()}`],
  );
  assert.equal(rows[0].id[14], "7");
  assert.ok(rows[0].postgis);
});

test("a rider has at most one live ride; finished rides do not count", async () => {
  const rider = randomUUID();
  const first = await insertRide(rider);
  await rejectsWithCode(insertRide(rider), "23505");
  await pool.query("UPDATE rides.rides SET state = 'CANCELLED', version = version + 1 WHERE id = $1", [first]);
  await insertRide(rider);
});

test("ride invariants: quote reuse, coordinates, currency, assigned driver, history and offers", async () => {
  const quote = randomUUID();
  await insertRide(randomUUID(), "SEARCHING", { quote_id: quote });
  await rejectsWithCode(insertRide(randomUUID(), "SEARCHING", { quote_id: quote }), "23505");
  // PostGIS alone would wrap latitude 91 to 89; the numeric checks reject it.
  await rejectsWithCode(insertRide(randomUUID(), "SEARCHING", { pickup_lat: 91 }), "23514");
  await rejectsWithCode(insertRide(randomUUID(), "SEARCHING", { pickup_lon: -180.5 }), "23514");
  await rejectsWithCode(insertRide(randomUUID(), "SEARCHING", { dropoff_lat: "NaN" }), "23514");
  await rejectsWithCode(insertRide(randomUUID(), "SEARCHING", { dropoff_lon: "Infinity" }), "23514");
  await rejectsWithCode(insertRide(randomUUID(), "SEARCHING", { currency: "usd" }), "23514");
  await rejectsWithCode(insertRide(randomUUID(), "DRIVER_ASSIGNED"), "23514");
  await rejectsWithCode(insertRide(randomUUID(), "COMPLETED", { assigned_driver_id: randomUUID() }), "23514");

  const ride = await insertRide(randomUUID());
  const history = "INSERT INTO rides.ride_state_history (ride_id, version, to_state, actor_type) VALUES ($1, 1, 'SEARCHING', 'SYSTEM')";
  await pool.query(history, [ride]);
  await rejectsWithCode(pool.query(history, [ride]), "23505");

  const offer = "INSERT INTO rides.ride_offers (ride_id, attempt_no, driver_id, expires_at) VALUES ($1, 1, $2, now() + interval '15 seconds') RETURNING id";
  await pool.query(offer, [ride, randomUUID()]);
  await rejectsWithCode(pool.query(offer, [ride, randomUUID()]), "23505");
});

test("a driver and a rider hold at most one active assignment", async () => {
  const driver = randomUUID();
  const assign = async (rider: string) => {
    const ride = await insertRide(rider);
    const offer = await pool.query(
      "INSERT INTO rides.ride_offers (ride_id, attempt_no, driver_id, expires_at) VALUES ($1, 1, $2, now() + interval '15 seconds') RETURNING id",
      [ride, driver],
    );
    return pool.query(
      "INSERT INTO rides.active_assignments (ride_id, driver_id, rider_id, offer_id, state, fencing_token) VALUES ($1, $2, $3, $4, 'HELD', 1)",
      [ride, driver, rider, offer.rows[0].id],
    );
  };
  await assign(randomUUID());
  await rejectsWithCode(assign(randomUUID()), "23505");
});

test("payment invariants: one payment per ride, unique intent and operation keys, states, refunds <= captures", async () => {
  const insertPayment = (intent: string | null, captured = 0, state = "AUTHORIZED", refunded = 0) =>
    pool.query(
      `INSERT INTO payments.payments (ride_id, user_id, quote_id, amount_minor, currency, state, provider_intent_id,
                                      authorized_minor, captured_minor, refunded_minor)
       VALUES ($1, $2, $3, 1235, 'USD', $4, $5, 1235, $6, $7) RETURNING id`,
      [randomUUID(), randomUUID(), randomUUID(), state, intent, captured, refunded],
    );
  const payment = (await insertPayment("pi_test_1")).rows[0].id;
  await rejectsWithCode(insertPayment("pi_test_1"), "23505");
  await insertPayment(null);
  await insertPayment(null);
  await rejectsWithCode(insertPayment("pi_test_2", 2000), "23514");
  await rejectsWithCode(insertPayment("pi_test_3", 1000, "CAPTURED", 1001), "23514");
  await rejectsWithCode(insertPayment("pi_test_4", 0, "CANCELED"), "23514");
  await insertPayment("pi_test_5", 1235, "UNKNOWN_RECONCILE");

  const op = `INSERT INTO payments.payment_operations (payment_id, operation, operation_key, request_hash)
              VALUES ($1, 'CAPTURE', $2, 'h') RETURNING id`;
  await pool.query(op, [payment, "payment:capture-ride-1"]);
  await rejectsWithCode(pool.query(op, [payment, "payment:capture-ride-1"]), "23505");
  await rejectsWithCode(pool.query(op, [(await insertPayment(null)).rows[0].id, "payment:capture-ride-1"]), "23505");
  // A refund operation must name its refund, and only a refund operation may.
  await rejectsWithCode(
    pool.query("INSERT INTO payments.payment_operations (payment_id, operation, operation_key, request_hash) VALUES ($1, 'REFUND', 'payment:refund-x', 'h')", [payment]),
    "23514",
  );

  const webhook = "INSERT INTO payments.webhook_inbox (provider_account, event_id, event_type, livemode, payload) VALUES ('acct_test', 'evt_1', 'payment_intent.succeeded', false, '{}')";
  await pool.query(webhook);
  await rejectsWithCode(pool.query(webhook), "23505");
});

test("ledger: balanced double entry checked at commit, unique provider reference, refunds <= captures, append-only", async () => {
  const { rows: [{ id: payment }] } = await pool.query(
    `INSERT INTO payments.payments (ride_id, user_id, quote_id, amount_minor, currency, state, authorized_minor, captured_minor)
     VALUES ($1, $2, $3, 1995, 'USD', 'CAPTURED', 1995, 1995) RETURNING id`,
    [randomUUID(), randomUUID(), randomUUID()],
  );
  const post = (kind: "CAPTURE" | "REFUND", ref: string, amount: number, lines: [string, string, number][]) =>
    withTransaction(pool, async (client) => {
      const { rows } = await client.query(
        "INSERT INTO payments.ledger_transactions (payment_id, kind, provider_ref, amount_minor, currency) VALUES ($1, $2, $3, $4, 'USD') RETURNING id",
        [payment, kind, ref, amount],
      );
      for (const [account, direction, value] of lines) {
        await client.query(
          `INSERT INTO payments.ledger_entries (payment_id, transaction_id, entry_type, account, direction, amount_minor, currency)
           VALUES ($1, $2, $3, $4, $5, $6, 'USD')`,
          [payment, rows[0].id, kind, account, direction, value],
        );
      }
      return rows[0].id as string;
    });
  const capture: [string, string, number][] = [["processor_receivable", "DEBIT", 1995], ["rider_payments", "CREDIT", 1995]];

  await rejectsWithCode(post("CAPTURE", "ch_unbalanced", 1995, [["processor_receivable", "DEBIT", 1995], ["rider_payments", "CREDIT", 1990]]), "23514");
  await rejectsWithCode(post("CAPTURE", "ch_no_lines", 1995, []), "23514");
  await rejectsWithCode(post("CAPTURE", "ch_negative", 1995, [["processor_receivable", "DEBIT", -1995], ["rider_payments", "CREDIT", -1995]]), "23514");
  const captureTx = await post("CAPTURE", "ch_1", 1995, capture);
  await rejectsWithCode(post("CAPTURE", "ch_1", 1995, capture), "23505");

  const refund = (amount: number): [string, string, number][] => [["rider_payments", "DEBIT", amount], ["processor_receivable", "CREDIT", amount]];
  await post("REFUND", "re_1", 500, refund(500));
  await rejectsWithCode(post("REFUND", "re_2", 1496, refund(1496)), "23514");
  await post("REFUND", "re_3", 1495, refund(1495));

  const { rows } = await pool.query("SELECT kind, count(*)::int AS n FROM payments.ledger_transactions WHERE payment_id = $1 GROUP BY kind ORDER BY kind", [payment]);
  assert.deepEqual(rows, [{ kind: "CAPTURE", n: 1 }, { kind: "REFUND", n: 2 }], "rejected transactions left nothing behind");
  await rejectsWithCode(pool.query("UPDATE payments.ledger_entries SET amount_minor = 1 WHERE transaction_id = $1", [captureTx]), "P0001");
  await rejectsWithCode(pool.query("DELETE FROM payments.ledger_entries WHERE transaction_id = $1", [captureTx]), "P0001");
  await rejectsWithCode(pool.query("UPDATE payments.ledger_transactions SET amount_minor = 1 WHERE id = $1", [captureTx]), "P0001");
  await rejectsWithCode(pool.query("DELETE FROM payments.ledger_transactions WHERE id = $1", [captureTx]), "P0001");
});

test("outbox ordering key and consumer inbox are unique", async () => {
  const aggregate = randomUUID();
  const outbox = `INSERT INTO rides.outbox_events (event_id, aggregate_type, aggregate_id, aggregate_version, event_type, topic, partition_key, payload)
                  VALUES ($1, 'ride', $2, 1, 'ride.requested', 'rides.lifecycle.v1', $3, '{}')`;
  await pool.query(outbox, [randomUUID(), aggregate, aggregate]);
  await rejectsWithCode(pool.query(outbox, [randomUUID(), aggregate, aggregate]), "23505");

  const event = randomUUID();
  const inbox = "INSERT INTO payments.processed_events (consumer_name, event_id) VALUES ('payment-ride-consumer', $1)";
  await pool.query(inbox, [event]);
  await rejectsWithCode(pool.query(inbox, [event]), "23505");
});

test("domain roles see only their own schema; the ledger role cannot rewrite history", async () => {
  const { rows } = await pool.query(`SELECT
    has_schema_privilege('uber_rides_rw', 'rides', 'USAGE') AS own_schema,
    has_schema_privilege('uber_rides_rw', 'payments', 'USAGE') AS other_schema,
    has_table_privilege('uber_rides_rw', 'rides.rides', 'INSERT') AS own_insert,
    has_table_privilege('uber_payments_rw', 'payments.ledger_entries', 'INSERT') AS ledger_insert,
    has_table_privilege('uber_payments_rw', 'payments.ledger_entries', 'UPDATE') AS ledger_update,
    has_table_privilege('uber_payments_rw', 'payments.ledger_transactions', 'INSERT') AS ledger_tx_insert,
    has_table_privilege('uber_payments_rw', 'payments.ledger_transactions', 'DELETE') AS ledger_tx_delete`);
  assert.deepEqual(rows[0], {
    own_schema: true,
    other_schema: false,
    own_insert: true,
    ledger_insert: true,
    ledger_update: false,
    ledger_tx_insert: true,
    ledger_tx_delete: false,
  });
});

test("radius fallback uses the GiST index and matches a full scan", async () => {
  await pool.query("SELECT setseed(0.42)");
  await pool.query(`
    INSERT INTO location.driver_location_snapshots
      (driver_id, region_id, longitude, latitude, session_id, sequence, observed_at, accuracy_m, h3_cell, s2_token)
    SELECT gen_random_uuid(), 'ist', 28.5 + random(), 40.8 + random(),
           gen_random_uuid(), 1, now(), 5, '8a1f8d2a1a1ffff', '14cab9'
    FROM generate_series(1, 20000)`);
  await pool.query("ANALYZE location.driver_location_snapshots");

  const query = `
    SELECT driver_id, ST_Distance(location, ST_SetSRID(ST_MakePoint(29.0, 41.05), 4326)::geography) AS distance_m
    FROM location.driver_location_snapshots
    WHERE region_id = 'ist'
      AND received_at >= now() - interval '20 seconds'
      AND ST_DWithin(location, ST_SetSRID(ST_MakePoint(29.0, 41.05), 4326)::geography, 2000)
    ORDER BY distance_m, driver_id
    LIMIT 50`;
  const client = await pool.connect();
  try {
    const plan = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`);
    const planText = JSON.stringify(plan.rows[0]["QUERY PLAN"]);
    assert.match(planText, /location_snapshot_geog_idx/);
    const executionMs = plan.rows[0]["QUERY PLAN"][0]["Execution Time"];
    console.log(JSON.stringify({ msg: "gist radius plan", rows: 20000, radius_m: 2000, execution_ms: executionMs }));

    const indexed = (await client.query(query)).rows;
    await client.query("SET enable_indexscan = off; SET enable_bitmapscan = off");
    const scanned = (await client.query(query)).rows;
    await client.query("RESET enable_indexscan; RESET enable_bitmapscan");
    assert.ok(indexed.length > 0);
    assert.deepEqual(indexed, scanned);
  } finally {
    client.release();
  }
});

test("withTransaction rolls back on error and retries serialization failures", async () => {
  const subject = `user_${randomUUID()}`;
  await assert.rejects(
    withTransaction(pool, async (client) => {
      await client.query("INSERT INTO identity.users (clerk_subject) VALUES ($1)", [subject]);
      throw new Error("abort");
    }),
    /abort/,
  );
  const { rowCount } = await pool.query("SELECT 1 FROM identity.users WHERE clerk_subject = $1", [subject]);
  assert.equal(rowCount, 0);

  let attempts = 0;
  const result = await withTransaction(
    pool,
    async (client) => {
      attempts++;
      if (attempts === 1) throw Object.assign(new Error("could not serialize access"), { code: "40001" });
      const { rows } = await client.query("SELECT current_setting('transaction_isolation') AS level");
      return rows[0].level;
    },
    { isolation: "SERIALIZABLE" },
  );
  assert.equal(attempts, 2);
  assert.equal(result, "serializable");
});
