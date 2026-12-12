import { setTimeout as sleep } from "node:timers/promises";

import { metrics } from "@opentelemetry/api";
import pg from "pg";

import type { DbConfig } from "./config.ts";

/**
 * One pool per service process. Never create a pool per request.
 * Budget: sum(replicas * poolMax) + migration/admin must stay under ~70% of
 * the server's max_connections (`npm run db:check` prints the current value).
 */
export function createPool(config: DbConfig): pg.Pool {
  const pool = new pg.Pool({
    connectionString: config.connectionString,
    ssl: config.ssl,
    max: config.poolMax,
    connectionTimeoutMillis: config.connectionTimeoutMs,
    idleTimeoutMillis: config.idleTimeoutMs,
    application_name: config.applicationName,
    statement_timeout: config.statementTimeoutMs,
    lock_timeout: config.lockTimeoutMs,
    idle_in_transaction_session_timeout: config.idleInTransactionTimeoutMs,
  });
  // An idle client can fail (server restart, network). Log the code only: the
  // message may contain connection details.
  pool.on("error", (error: Error & { code?: string }) => {
    console.error(JSON.stringify({ level: "error", msg: "idle postgres client error", code: error.code ?? "unknown" }));
  });
  observePool(pool, config.applicationName);
  return pool;
}

/** Pool saturation (semantic-convention names): used vs idle connections and waiting checkouts. */
function observePool(pool: pg.Pool, name: string) {
  const meter = metrics.getMeter("@uber-clone/db");
  meter.createObservableGauge("db.client.connection.count", { description: "Connections by state" }).addCallback((result) => {
    result.observe(pool.totalCount - pool.idleCount, { "db.client.connection.pool.name": name, "db.client.connection.state": "used" });
    result.observe(pool.idleCount, { "db.client.connection.pool.name": name, "db.client.connection.state": "idle" });
  });
  meter.createObservableGauge("db.client.connection.pending_requests", { description: "Checkouts waiting for a connection" }).addCallback((result) => {
    result.observe(pool.waitingCount, { "db.client.connection.pool.name": name });
  });
}

export type IsolationLevel = "READ COMMITTED" | "REPEATABLE READ" | "SERIALIZABLE";

export interface TransactionOptions {
  isolation?: IsolationLevel;
  /** Retries after serialization failures and deadlocks. Default: 3 for SERIALIZABLE, else 0. */
  maxRetries?: number;
}

const RETRYABLE_SQLSTATES = new Set(["40001", "40P01"]);

export function isRetryableTransactionError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && RETRYABLE_SQLSTATES.has(code);
}

/** ROLLBACK itself failed: the connection state is unknown and it must be discarded. */
export class ConnectionStateError extends Error {
  override name = "ConnectionStateError";
}

/** Runs fn inside BEGIN/COMMIT on an already checked-out client. */
export async function runInTransaction<T>(
  client: pg.ClientBase,
  fn: () => Promise<T>,
  isolation: IsolationLevel = "READ COMMITTED",
): Promise<T> {
  await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
  try {
    const result = await fn();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      throw new ConnectionStateError("ROLLBACK failed; discard the connection", { cause: error });
    }
    throw error;
  }
}

/**
 * Checks out a client, runs fn in one transaction and releases the client.
 * fn must be safe to run again: it is retried on 40001/40P01. Never call an
 * external API (Kafka, Stripe) inside fn; write an outbox row instead.
 */
export async function withTransaction<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  const isolation = options.isolation ?? "READ COMMITTED";
  const maxRetries = options.maxRetries ?? (isolation === "SERIALIZABLE" ? 3 : 0);

  for (let attempt = 0; ; attempt++) {
    const client = await pool.connect();
    let broken = false;
    try {
      return await runInTransaction(client, () => fn(client), isolation);
    } catch (error) {
      broken = error instanceof ConnectionStateError;
      if (!broken && attempt < maxRetries && isRetryableTransactionError(error)) {
        await sleep(20 * 2 ** attempt + Math.floor(Math.random() * 20));
        continue;
      }
      throw error;
    } finally {
      client.release(broken);
    }
  }
}
