import { backoffMs, createProducer, createSleeper, describeError, type KafkaClient, type Logger } from "./client.ts";
import { consumeBatch, countConsumed, countRetry } from "./telemetry.ts";

export interface StreamMessage {
  topic: string;
  partition: number;
  offset: string;
  key: Buffer | null;
  value: Buffer | null;
}

export interface StreamRejection {
  message: StreamMessage;
  reason: string;
}

export interface StreamConsumerOptions {
  kafka: KafkaClient;
  groupId: string;
  topic: string;
  /** false: a new group starts at the latest offset (live telemetry, fanout). */
  fromBeginning: boolean;
  /** Where rejected (malformed) messages go; without it they are only logged. */
  dlqTopic?: string;
  /** Partitions handled in parallel by this replica; order within a partition is kept. */
  partitionsConsumedConcurrently?: number;
  /**
   * Applies one batch of a single partition, in offset order, and returns the
   * messages it can never apply. A throw retries the whole batch (handlers must
   * be idempotent: the projection's sequence guard makes a replay a no-op).
   */
  handleBatch: (messages: StreamMessage[]) => Promise<StreamRejection[]>;
  log: Logger;
  maxBackoffMs?: number;
  /**
   * Start positions that override the committed offsets once (a state
   * rebuild replays from a timestamp). Applied when the partition is assigned.
   */
  startAt?: { partition: number; offset: string }[];
}

/** From this attempt on a failing batch is logged as an error: its partition is standing still. */
const STUCK_AFTER_ATTEMPTS = 8;

/**
 * At-least-once consumer for projections that are not in a database
 * transaction (Redis live state, socket fanout). The offset of a batch is
 * committed after the handler has finished it; a failed batch is retried with
 * backoff and never skipped, so a partition does not move past unapplied data.
 */
export function createStreamConsumer(options: StreamConsumerOptions) {
  const maxBackoffMs = options.maxBackoffMs ?? 15_000;
  const consumer = options.kafka.consumer({
    kafkaJS: { groupId: options.groupId, fromBeginning: options.fromBeginning, autoCommit: false },
  });
  const dlq = options.dlqTopic ? createProducer(options.kafka) : null;
  const sleeper = createSleeper();
  let running = false;
  let consumerConnected = false;
  let dlqConnected = false;

  async function reject(rejections: StreamRejection[]) {
    if (rejections.length === 0) return;
    countConsumed(options.groupId, options.topic, "rejected", rejections.length);
    for (const { message, reason } of rejections) {
      options.log.warn({ group: options.groupId, topic: message.topic, partition: message.partition, offset: message.offset, reason }, "stream message rejected");
    }
    if (!dlq || !options.dlqTopic) return;
    if (!dlqConnected) {
      await dlq.connect();
      dlqConnected = true;
    }
    await dlq.send({
      topic: options.dlqTopic,
      messages: rejections.map(({ message, reason }) => ({
        key: message.key,
        value: message.value,
        headers: {
          "dlq-reason": reason,
          "dlq-consumer": options.groupId,
          "dlq-source-topic": message.topic,
          "dlq-source-partition": String(message.partition),
          "dlq-source-offset": message.offset,
        },
      })),
    });
  }

  /** Runs one batch to completion (retrying transient failures); false when stopped first. */
  async function apply(messages: StreamMessage[]): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      try {
        await reject(await options.handleBatch(messages));
        return true;
      } catch (error) {
        if (!running) return false;
        const delay = backoffMs(attempt, 200, maxBackoffMs);
        countRetry(options.groupId, options.topic);
        options.log[attempt < STUCK_AFTER_ATTEMPTS ? "warn" : "error"](
          { group: options.groupId, partition: messages[0]?.partition, size: messages.length, attempt, retryInMs: delay, err: describeError(error) },
          "stream batch failed; retrying",
        );
        await sleeper.sleep(delay);
        if (!running) return false;
      }
    }
  }

  return {
    apply,

    async start() {
      running = true;
      for (let attempt = 1; running; attempt++) {
        try {
          if (!consumerConnected) {
            await consumer.connect();
            consumerConnected = true;
            await consumer.subscribe({ topic: options.topic });
          }
          break;
        } catch (error) {
          const delay = backoffMs(attempt, 1_000, maxBackoffMs);
          options.log.warn({ group: options.groupId, attempt, retryInMs: delay, err: describeError(error) }, "consumer cannot connect; retrying");
          await sleeper.sleep(delay);
        }
      }
      if (!running) return;
      await consumer.run({
        partitionsConsumedConcurrently: options.partitionsConsumedConcurrently ?? 1,
        eachBatchAutoResolve: false,
        eachBatch: async ({ batch, resolveOffset }) => {
          if (batch.messages.length === 0) return;
          const messages = batch.messages.map((message) => ({
            topic: batch.topic,
            partition: batch.partition,
            offset: message.offset,
            key: message.key ?? null,
            value: message.value ?? null,
          }));
          // Stopped mid-batch: nothing is committed, the next owner of the partition replays it.
          const headers = batch.messages.map((message) => message.headers);
          if (!(await consumeBatch(options.groupId, batch.topic, headers, () => apply(messages)))) return;
          countConsumed(options.groupId, batch.topic, "processed", messages.length);
          const last = messages.at(-1)!.offset;
          resolveOffset(last);
          await consumer.commitOffsets([{ topic: batch.topic, partition: batch.partition, offset: (BigInt(last) + 1n).toString() }]);
        },
      });
      // run() returns at once; seeks of partitions not yet assigned are applied on assignment.
      for (const { partition, offset } of options.startAt ?? []) consumer.seek({ topic: options.topic, partition, offset });
    },

    async stop() {
      running = false;
      sleeper.cancel();
      if (consumerConnected) await consumer.disconnect();
      if (dlq && dlqConnected) await dlq.disconnect();
      consumerConnected = dlqConnected = false;
    },
  };
}

export type StreamConsumer = ReturnType<typeof createStreamConsumer>;
