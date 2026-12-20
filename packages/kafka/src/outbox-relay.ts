import { randomUUID } from "node:crypto";

import { metrics } from "@opentelemetry/api";
import { OUTBOX_SCHEMAS } from "@uber-clone/db";
import type pg from "pg";

import {
  backoffMs,
  createProducer,
  createSleeper,
  describeError,
  type KafkaClient,
  type Logger,
} from "./client.ts";
import { countPublished, publishEvent } from "./telemetry.ts";

export interface ClaimedEvent {
  eventId: string;
  eventType: string;
  topic: string;
  key: string;
  envelope: Record<string, unknown>;
  attempts: number;
  leaseToken: string;
}

export type PublishOutcome =
  | { event: ClaimedEvent; ok: true }
  | { event: ClaimedEvent; ok: false; poison: boolean; error: string };

export interface OutboxRelayOptions {
  kafka: KafkaClient;
  pool: pg.Pool;
  /** Domain schema whose outbox_events this relay publishes (one relay role per owner service). */
  schema: string;
  log: Logger;
  batchSize?: number;
  leaseMs?: number;
  idleMs?: number;
  maxBackoffMs?: number;
  /** Log a warning while the oldest unpublished event is older than this. */
  alertAfterSec?: number;
}

/** Errors about the message itself: retrying cannot help, so the row is quarantined. */
const POISON = /MSG_SIZE_TOO_LARGE|message size too large|RECORD_LIST_TOO_LARGE|INVALID_RECORD|INVALID_MSG\b/i;

/**
 * Transactional outbox relay.
 *
 * claim: in one statement, leases a bounded batch with FOR UPDATE SKIP LOCKED.
 *   Only the earliest unpublished event of each aggregate is eligible (an
 *   earlier PENDING, LEASED or FAILED event blocks the later ones), so several
 *   relay processes never publish v4 of an aggregate before v3.
 * publish: sends with the partition key and waits for the broker ack (acks=all).
 * settle: marks PUBLISHED only with the matching lease token (fencing); a
 *   transient failure goes back to PENDING with exponential backoff; a poison
 *   message becomes FAILED and waits for an operator, who requeues or skips it
 *   (admin CLI); the row is never deleted.
 *
 * A crash between the ack and the mark publishes the event again after the
 * lease expires, with the same eventId: delivery is at least once and
 * consumers deduplicate (inbox).
 */
export function createOutboxRelay(options: OutboxRelayOptions) {
  if (!OUTBOX_SCHEMAS.has(options.schema)) throw new Error(`Schema ${options.schema} has no outbox`);
  const table = `${options.schema}.outbox_events`;
  const batchSize = options.batchSize ?? 50;
  const leaseMs = options.leaseMs ?? 30_000;
  const idleMs = options.idleMs ?? 500;
  const maxBackoffMs = options.maxBackoffMs ?? 60_000;
  const alertAfterSec = options.alertAfterSec ?? 60;
  const producer = createProducer(options.kafka);
  const sleeper = createSleeper();
  let connected = false;
  let running = false;
  let loop: Promise<void> | null = null;
  let lastAlertCheck = 0;
  // Observed by the outbox gauges (refreshed with the backlog check, one query per 15 s).
  let lastBacklog: { pending: number; failed: number; oldestUnpublishedSec: number } | null = null;
  const meter = metrics.getMeter("@uber-clone/kafka");
  const labels = { schema: options.schema };
  meter.createObservableGauge("outbox.pending", { description: "Unpublished outbox rows (PENDING/LEASED)" }).addCallback((r) => {
    if (lastBacklog) r.observe(lastBacklog.pending, labels);
  });
  meter.createObservableGauge("outbox.failed", { description: "Quarantined outbox rows (FAILED)" }).addCallback((r) => {
    if (lastBacklog) r.observe(lastBacklog.failed, labels);
  });
  meter.createObservableGauge("outbox.oldest_unpublished", { unit: "s", description: "Age of the oldest unpublished outbox row" }).addCallback((r) => {
    if (lastBacklog) r.observe(lastBacklog.oldestUnpublishedSec, labels);
  });

  const claimSql = `
    WITH next AS (
      SELECT e.event_id
      FROM ${table} e
      WHERE ((e.status = 'PENDING' AND e.available_at <= now()) OR (e.status = 'LEASED' AND e.lease_until < now()))
        AND NOT EXISTS (
          SELECT 1 FROM ${table} p
          WHERE p.aggregate_type = e.aggregate_type AND p.aggregate_id = e.aggregate_id
            AND p.status NOT IN ('PUBLISHED', 'SKIPPED')
            AND (p.aggregate_version, p.event_index) < (e.aggregate_version, e.event_index))
      ORDER BY e.created_at, e.aggregate_version, e.event_index
      LIMIT $1
      FOR UPDATE OF e SKIP LOCKED
    )
    UPDATE ${table} o
    SET status = 'LEASED', lease_token = $2, lease_until = now() + make_interval(secs => $3), attempts = o.attempts + 1
    FROM next
    WHERE o.event_id = next.event_id
    RETURNING o.event_id, o.event_type, o.topic, o.partition_key, o.payload, o.attempts`;

  async function connect() {
    if (connected) return;
    await producer.connect();
    connected = true;
  }

  async function claim(): Promise<ClaimedEvent[]> {
    const leaseToken = randomUUID();
    const { rows } = await options.pool.query(claimSql, [batchSize, leaseToken, leaseMs / 1000]);
    return rows.map((row) => ({
      eventId: row.event_id,
      eventType: row.event_type,
      topic: row.topic,
      key: row.partition_key,
      envelope: row.payload,
      attempts: row.attempts,
      leaseToken,
    }));
  }

  async function publish(events: ClaimedEvent[]): Promise<PublishOutcome[]> {
    // One event per aggregate per batch, so parallel sends cannot reorder an aggregate.
    return Promise.all(
      events.map(async (event): Promise<PublishOutcome> => {
        // The stored trace context travels as a header (traceparent), not in the event body.
        const { traceContext, ...envelope } = event.envelope;
        try {
          await publishEvent(event.topic, traceContext, (trace) =>
            producer.send({
              topic: event.topic,
              messages: [
                {
                  key: event.key,
                  value: JSON.stringify(envelope),
                  headers: {
                    ...trace,
                    "event-id": event.eventId,
                    "event-type": event.eventType,
                    "schema-version": String(envelope.schemaVersion),
                    "correlation-id": String(envelope.correlationId),
                  },
                },
              ],
            }),
          );
          countPublished(options.schema, "ok");
          return { event, ok: true };
        } catch (error) {
          const description = describeError(error);
          const poison = POISON.test(description);
          countPublished(options.schema, poison ? "poison" : "retry");
          return { event, ok: false, poison, error: description };
        }
      }),
    );
  }

  async function settle(outcomes: PublishOutcome[]) {
    for (const outcome of outcomes) {
      const { event } = outcome;
      const fence = [event.eventId, event.leaseToken];
      if (outcome.ok) {
        const { rowCount } = await options.pool.query(
          `UPDATE ${table} SET status = 'PUBLISHED', published_at = now(), lease_token = NULL, lease_until = NULL
           WHERE event_id = $1 AND lease_token = $2 AND status = 'LEASED'`,
          fence,
        );
        if (rowCount === 0) {
          options.log.warn({ schema: options.schema, eventId: event.eventId }, "outbox lease was lost before marking; the event may be published twice");
        }
      } else if (outcome.poison) {
        await options.pool.query(
          `UPDATE ${table} SET status = 'FAILED', lease_token = NULL, lease_until = NULL WHERE event_id = $1 AND lease_token = $2`,
          fence,
        );
        options.log.error(
          { schema: options.schema, eventId: event.eventId, eventType: event.eventType, err: outcome.error },
          "outbox event quarantined (FAILED); later events of its aggregate wait for an operator",
        );
      } else {
        const delay = backoffMs(event.attempts, 500, maxBackoffMs);
        await options.pool.query(
          `UPDATE ${table} SET status = 'PENDING', lease_token = NULL, lease_until = NULL,
                  available_at = now() + make_interval(secs => $3)
           WHERE event_id = $1 AND lease_token = $2`,
          [...fence, delay / 1000],
        );
        options.log.warn(
          { schema: options.schema, eventId: event.eventId, attempts: event.attempts, retryInMs: delay, err: outcome.error },
          "outbox publish failed; will retry",
        );
      }
    }
  }

  /** One claim/publish/settle round; returns how many events were claimed. */
  async function runOnce(): Promise<number> {
    await connect();
    const events = await claim();
    if (events.length === 0) return 0;
    await settle(await publish(events));
    return events.length;
  }

  async function backlog() {
    const { rows } = await options.pool.query(
      `SELECT count(*) FILTER (WHERE status IN ('PENDING','LEASED'))::int AS pending,
              count(*) FILTER (WHERE status = 'FAILED')::int AS failed,
              COALESCE(EXTRACT(EPOCH FROM now() - min(created_at)), 0)::float8 AS oldest_sec
       FROM ${table} WHERE status NOT IN ('PUBLISHED', 'SKIPPED')`,
    );
    return { pending: rows[0].pending as number, failed: rows[0].failed as number, oldestUnpublishedSec: rows[0].oldest_sec as number };
  }

  async function alertIfBehind() {
    if (Date.now() - lastAlertCheck < 15_000) return;
    lastAlertCheck = Date.now();
    const state = await backlog();
    lastBacklog = state;
    if (state.failed > 0 || state.oldestUnpublishedSec > alertAfterSec) {
      options.log.warn({ schema: options.schema, ...state }, "outbox backlog needs attention");
    }
  }

  return {
    connect,
    claim,
    publish,
    settle,
    runOnce,
    backlog,

    /** Runs until stop(): polls when idle, backs off on errors (database or broker down). */
    start() {
      if (running) return;
      running = true;
      loop = (async () => {
        let failures = 0;
        while (running) {
          try {
            const claimed = await runOnce();
            failures = 0;
            await alertIfBehind();
            if (claimed === 0 && running) await sleeper.sleep(idleMs);
          } catch (error) {
            failures++;
            options.log.warn({ schema: options.schema, failures, err: describeError(error) }, "outbox relay iteration failed");
            if (running) await sleeper.sleep(backoffMs(failures, 500, maxBackoffMs));
          }
        }
      })();
    },

    async stop() {
      running = false;
      sleeper.cancel();
      await loop;
      loop = null;
      if (connected) {
        connected = false;
        await producer.disconnect();
      }
    },
  };
}

export type OutboxRelay = ReturnType<typeof createOutboxRelay>;
