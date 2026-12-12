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
import { consumeEvent, countConsumed } from "./telemetry.ts";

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

export type InboxResult = "processed" | "duplicate" | "dead-lettered";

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
  /** Attempts per message for transient errors before the consumer gives the message back. */
  maxAttempts?: number;
  maxBackoffMs?: number;
}

type Parsed = { ok: true; event: EventEnvelope } | { ok: false; reason: string };

/**
 * Transactional inbox (docs/spec/03 §9.4): validate, then in one local
 * transaction record (consumer, eventId) in processed_events and apply the
 * event; commit the Kafka offset only after that commit. A duplicate delivery
 * commits nothing new. A malformed or unknown event goes to `<topic>.dlq` with
 * its reason and source position, and the source offset is committed only
 * after the DLQ ack. Transient failures retry the same message with backoff,
 * so a partition never skips ahead (no reordering through a retry topic).
 * Delivery is at least once; effects are applied once per consumer.
 */
export function createInboxConsumer(options: InboxConsumerOptions) {
  if (!OUTBOX_SCHEMAS.has(options.schema)) throw new Error(`Schema ${options.schema} has no inbox`);
  const maxAttempts = options.maxAttempts ?? 8;
  const maxBackoffMs = options.maxBackoffMs ?? 30_000;
  const consumer = options.kafka.consumer({
    kafkaJS: { groupId: options.consumerName, fromBeginning: true, autoCommit: false },
  });
  const dlq = createProducer(options.kafka);
  const sleeper = createSleeper();
  let running = false;
  let dlqConnected = false;
  let consumerConnected = false;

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
    for (let attempt = 1; ; attempt++) {
      try {
        return await withTransaction(options.pool, async (client): Promise<InboxResult> => {
          const { rowCount } = await client.query(
            `INSERT INTO ${options.schema}.processed_events (consumer_name, event_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [options.consumerName, event.eventId],
          );
          if (rowCount === 0) return "duplicate";
          await options.handle(client, event);
          return "processed";
        });
      } catch (error) {
        if (error instanceof PermanentEventError) {
          await deadLetter(message, error.reason, event);
          return "dead-lettered";
        }
        if (attempt >= maxAttempts || !running) throw error;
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
      if (consumerConnected) await consumer.disconnect();
      if (dlqConnected) await dlq.disconnect();
      consumerConnected = dlqConnected = false;
    },
  };
}

export type InboxConsumer = ReturnType<typeof createInboxConsumer>;
