import { metrics } from "@opentelemetry/api";
import { EventEnvelopeSchema, type EventEnvelope } from "@uber-clone/contracts";
import { OUTBOX_SCHEMAS, withTransaction } from "@uber-clone/db";
import type pg from "pg";

import {
  backoffMs,
  createProducer,
  createSleeper,
  describeError,
  type KafkaClient,
  type Logger,
} from "./client.ts";
import { consumeEvent, countConsumed, countRetry } from "./telemetry.ts";

/** Thrown by a handler for an event that can never be applied (bad payload): it goes to the DLQ. */
export class PermanentEventError extends Error {
  override name = "PermanentEventError";
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

export interface InboxMessage {
  topic: string;
  partition: number;
  offset: string;
  key: Buffer | null;
  value: Buffer | null;
  /** Kafka headers (traceparent continues the producer's trace). */
  headers?: Record<string, string | Buffer | (string | Buffer)[] | undefined>;
}

export type InboxResult = "processed" | "duplicate" | "dead-lettered" | "parked";

export interface InboxConsumerOptions {
  kafka: KafkaClient;
  pool: pg.Pool;
  /** Schema holding this consumer's processed_events inbox (its own domain). */
  schema: string;
  /** Also the Kafka consumer group id. */
  consumerName: string;
  topic: string;
  dlqTopic: string;
  /** Supported event types and their schema versions; anything else is quarantined to the DLQ. */
  accepts: Record<string, readonly number[]>;
  /** Runs inside the inbox transaction; local outbox rows go through the same client. */
  handle: (client: pg.PoolClient, event: EventEnvelope) => Promise<void>;
  log: Logger;
  /** Attempts per message for transient errors before its partition key is parked. */
  maxAttempts?: number;
  maxBackoffMs?: number;
  /** Pause between two passes over the parked events. */
  parkedRetryMs?: number;
  /** Longest pause between two attempts of one parked event. */
  maxParkedBackoffMs?: number;
}

type Parsed = { ok: true; event: EventEnvelope } | { ok: false; reason: string };

/**
 * Transactional inbox: validate, then in one local transaction record
 * (consumer, eventId) in processed_events and apply the event; commit the Kafka
 * offset only after that commit. A duplicate delivery commits nothing new. A
 * malformed or unknown event goes to `<topic>.dlq` with its reason and source
 * position, and the source offset is committed only after the DLQ ack.
 * Transient failures retry the same message with backoff. A message that still
 * fails after maxAttempts is parked in parked_events, and so is every later
 * message of its partition key: the key keeps its order while the other keys of
 * the partition move on. Parked events are retried in order until they succeed.
 * When parking fails too (database down) the message is given back to Kafka and
 * the partition waits. Delivery is at least once; effects are applied once per
 * consumer.
 */
export function createInboxConsumer(options: InboxConsumerOptions) {
  if (!OUTBOX_SCHEMAS.has(options.schema)) throw new Error(`Schema ${options.schema} has no inbox`);
  const maxAttempts = options.maxAttempts ?? 8;
  const maxBackoffMs = options.maxBackoffMs ?? 30_000;
  const parkedRetryMs = options.parkedRetryMs ?? 15_000;
  const maxParkedBackoffMs = options.maxParkedBackoffMs ?? 600_000;
  const inbox = `${options.schema}.processed_events`;
  const parking = `${options.schema}.parked_events`;
  const consumer = options.kafka.consumer({
    kafkaJS: { groupId: options.consumerName, fromBeginning: true, autoCommit: false },
  });
  const dlq = createProducer(options.kafka);
  const sleeper = createSleeper();
  const parkedSleeper = createSleeper();
  let running = false;
  let dlqConnected = false;
  let consumerConnected = false;
  let parkedLoop: Promise<void> | null = null;
  // Observed by the parked gauges (refreshed after every pass over the parked events).
  let parkedState: { count: number; oldestSec: number } | null = null;
  const meter = metrics.getMeter("@uber-clone/kafka");
  const labels = { group: options.consumerName };
  meter.createObservableGauge("inbox.parked", { description: "Events parked behind one the consumer cannot apply" }).addCallback((r) => {
    if (parkedState) r.observe(parkedState.count, labels);
  });
  meter.createObservableGauge("inbox.oldest_parked", { unit: "s", description: "Age of the oldest parked event" }).addCallback((r) => {
    if (parkedState) r.observe(parkedState.oldestSec, labels);
  });

  function parse(message: InboxMessage): Parsed {
    if (!message.value) return { ok: false, reason: "empty_value" };
    let json: unknown;
    try {
      json = JSON.parse(message.value.toString("utf8"));
    } catch {
      return { ok: false, reason: "invalid_json" };
    }
    const envelope = EventEnvelopeSchema.safeParse(json);
    if (!envelope.success) return { ok: false, reason: "invalid_envelope" };
    const versions = options.accepts[envelope.data.eventType];
    if (!versions?.includes(envelope.data.schemaVersion)) return { ok: false, reason: "unsupported_event" };
    return { ok: true, event: envelope.data };
  }

  async function deadLetter(message: InboxMessage, reason: string, event?: EventEnvelope) {
    if (!dlqConnected) {
      await dlq.connect();
      dlqConnected = true;
    }
    await dlq.send({
      topic: options.dlqTopic,
      messages: [
        {
          key: message.key,
          value: message.value,
          headers: {
            "dlq-reason": reason,
            "dlq-consumer": options.consumerName,
            "dlq-source-topic": message.topic,
            "dlq-source-partition": String(message.partition),
            "dlq-source-offset": message.offset,
            ...(event ? { "event-id": event.eventId, "schema-version": String(event.schemaVersion) } : {}),
          },
        },
      ],
    });
    options.log.error(
      { consumer: options.consumerName, topic: message.topic, partition: message.partition, offset: message.offset, reason },
      "event dead-lettered",
    );
  }

  /** What Kafka orders by. Events of other keys never wait for this one. */
  const partitionKey = (message: InboxMessage, event: EventEnvelope) => message.key?.toString("utf8") || event.aggregateId;

  async function park(db: pg.Pool | pg.PoolClient, message: InboxMessage, event: EventEnvelope, error?: string) {
    await db.query(
      `INSERT INTO ${parking} (consumer_name, event_id, partition_key, envelope, source_topic, source_partition, source_offset, last_error, next_attempt_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(secs => $9))
       ON CONFLICT (consumer_name, event_id) DO NOTHING`,
      [
        options.consumerName,
        event.eventId,
        partitionKey(message, event),
        message.value!.toString("utf8"),
        message.topic,
        message.partition,
        message.offset,
        error ?? null,
        error ? parkedRetryMs / 1000 : 0,
      ],
    );
  }

  /**
   * Applies the first due event of a parked key; false when none is due. Only
   * the earliest event of a key is eligible and its row stays locked until it
   * is applied, so replicas share the work without reordering a key.
   */
  async function retryParked(): Promise<boolean> {
    let current: { id: string; attempts: number; message: InboxMessage; event?: EventEnvelope } | null = null;
    try {
      return await withTransaction(options.pool, async (client) => {
        const { rows } = await client.query(
          `SELECT p.id, p.attempts, p.partition_key, p.envelope, p.source_topic, p.source_partition, p.source_offset
           FROM ${parking} p
           WHERE p.consumer_name = $1 AND p.next_attempt_at <= now()
             AND NOT EXISTS (
               SELECT 1 FROM ${parking} e
               WHERE e.consumer_name = p.consumer_name AND e.partition_key = p.partition_key AND e.id < p.id)
           ORDER BY p.next_attempt_at LIMIT 1
           FOR UPDATE OF p SKIP LOCKED`,
          [options.consumerName],
        );
        const row = rows[0];
        if (!row) return false;
        const message: InboxMessage = {
          topic: row.source_topic,
          partition: row.source_partition,
          offset: String(row.source_offset),
          key: Buffer.from(row.partition_key),
          value: Buffer.from(JSON.stringify(row.envelope)),
        };
        current = { id: row.id, attempts: row.attempts + 1, message };
        const parsed = parse(message);
        if (!parsed.ok) throw new PermanentEventError(parsed.reason);
        current.event = parsed.event;
        const { rowCount } = await client.query(
          `INSERT INTO ${inbox} (consumer_name, event_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [options.consumerName, parsed.event.eventId],
        );
        if (rowCount === 1) await options.handle(client, parsed.event);
        await client.query(`DELETE FROM ${parking} WHERE id = $1`, [row.id]);
        countConsumed(options.consumerName, message.topic, "unparked");
        return true;
      });
    } catch (error) {
      const failed = current as { id: string; attempts: number; message: InboxMessage; event?: EventEnvelope } | null;
      if (!failed) throw error;
      if (error instanceof PermanentEventError) {
        await deadLetter(failed.message, error.reason, failed.event);
        await options.pool.query(`DELETE FROM ${parking} WHERE id = $1`, [failed.id]);
        return true;
      }
      countRetry(options.consumerName, failed.message.topic);
      const delay = backoffMs(failed.attempts, parkedRetryMs, maxParkedBackoffMs);
      await options.pool.query(`UPDATE ${parking} SET attempts = $2, last_error = $3, next_attempt_at = now() + make_interval(secs => $4) WHERE id = $1`, [
        failed.id,
        failed.attempts,
        describeError(error),
        delay / 1000,
      ]);
      options.log.warn(
        { consumer: options.consumerName, eventId: failed.event?.eventId, attempts: failed.attempts, retryInMs: delay, err: describeError(error) },
        "parked event failed again",
      );
      return true;
    }
  }

  async function retryParkedUntilStopped() {
    while (running) {
      try {
        while (running && (await retryParked()));
        const { rows } = await options.pool.query(
          `SELECT count(*)::int AS count, COALESCE(EXTRACT(EPOCH FROM now() - min(parked_at)), 0)::float8 AS oldest FROM ${parking} WHERE consumer_name = $1`,
          [options.consumerName],
        );
        parkedState = { count: rows[0].count, oldestSec: rows[0].oldest };
      } catch (error) {
        options.log.warn({ consumer: options.consumerName, err: describeError(error) }, "parked events cannot be read; retrying");
      }
      if (running) await parkedSleeper.sleep(parkedRetryMs);
    }
  }

  /** Applies one message; resolves once its result is durable (DB commit or DLQ ack). */
  async function process(message: InboxMessage): Promise<InboxResult> {
    const result = await consumeEvent(options.consumerName, message.topic, message.headers, () => apply(message));
    countConsumed(options.consumerName, message.topic, result);
    return result;
  }

  async function apply(message: InboxMessage): Promise<InboxResult> {
    const parsed = parse(message);
    if (!parsed.ok) {
      await deadLetter(message, parsed.reason);
      return "dead-lettered";
    }
    const { event } = parsed;
    const key = partitionKey(message, event);
    for (let attempt = 1; ; attempt++) {
      try {
        return await withTransaction(options.pool, async (client): Promise<InboxResult> => {
          const { rowCount } = await client.query(
            `INSERT INTO ${inbox} (consumer_name, event_id)
             SELECT $1::text, $2::uuid WHERE NOT EXISTS (SELECT 1 FROM ${parking} WHERE consumer_name = $1 AND partition_key = $3)
             ON CONFLICT DO NOTHING`,
            [options.consumerName, event.eventId, key],
          );
          if (rowCount === 1) {
            await options.handle(client, event);
            return "processed";
          }
          const seen = await client.query(`SELECT 1 FROM ${inbox} WHERE consumer_name = $1 AND event_id = $2`, [options.consumerName, event.eventId]);
          if (seen.rowCount === 1) return "duplicate";
          // An earlier event of this key is parked: this one queues behind it.
          await park(client, message, event);
          return "parked";
        });
      } catch (error) {
        if (error instanceof PermanentEventError) {
          await deadLetter(message, error.reason, event);
          return "dead-lettered";
        }
        countRetry(options.consumerName, message.topic);
        if (!running) throw error;
        if (attempt >= maxAttempts) {
          const details = { consumer: options.consumerName, topic: message.topic, partition: message.partition, offset: message.offset, eventId: event.eventId, key, attempts: attempt, err: describeError(error) };
          try {
            await park(options.pool, message, event, describeError(error));
          } catch (parkingError) {
            options.log.error({ ...details, parkingErr: describeError(parkingError) }, "event cannot be applied or parked; its partition waits");
            throw error;
          }
          options.log.error(details, "event parked; later events of its key wait for it");
          return "parked";
        }
        const delay = backoffMs(attempt, 250, maxBackoffMs);
        options.log.warn(
          { consumer: options.consumerName, eventId: event.eventId, attempt, retryInMs: delay, err: describeError(error) },
          "event processing failed; retrying",
        );
        await sleeper.sleep(delay);
      }
    }
  }

  return {
    process,

    /**
     * Connects (retrying while the broker is unreachable, so the service keeps
     * serving HTTP), subscribes and processes until stop(). Each offset is
     * committed after its message is durable.
     */
    async start() {
      running = true;
      for (let attempt = 1; running; attempt++) {
        try {
          if (!dlqConnected) {
            await dlq.connect();
            dlqConnected = true;
          }
          if (!consumerConnected) {
            await consumer.connect();
            consumerConnected = true;
            await consumer.subscribe({ topic: options.topic });
          }
          break;
        } catch (error) {
          const delay = backoffMs(attempt, 1_000, maxBackoffMs);
          options.log.warn({ consumer: options.consumerName, attempt, retryInMs: delay, err: describeError(error) }, "consumer cannot connect; retrying");
          await sleeper.sleep(delay);
        }
      }
      if (!running) return;
      parkedLoop = retryParkedUntilStopped();
      await consumer.run({
        eachMessage: async ({ topic, partition, message }) => {
          await process({ topic, partition, offset: message.offset, key: message.key, value: message.value, headers: message.headers });
          await consumer.commitOffsets([{ topic, partition, offset: (BigInt(message.offset) + 1n).toString() }]);
        },
      });
    },

    async stop() {
      running = false;
      sleeper.cancel();
      parkedSleeper.cancel();
      await parkedLoop;
      parkedLoop = null;
      if (consumerConnected) await consumer.disconnect();
      if (dlqConnected) await dlq.disconnect();
      consumerConnected = dlqConnected = false;
    },
  };
}

export type InboxConsumer = ReturnType<typeof createInboxConsumer>;
