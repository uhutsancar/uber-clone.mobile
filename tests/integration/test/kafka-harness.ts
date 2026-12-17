// Kafka helpers of the integration tests, against the disposable broker of the test
// profile (TEST_KAFKA_BROKERS). Topic data stays only in that container.
import { randomUUID } from "node:crypto";

import { appendOutboxEvent } from "@uber-clone/db";
import { createKafka, type Logger } from "@uber-clone/kafka";
import type pg from "pg";

export const kafka = createKafka((process.env.TEST_KAFKA_BROKERS ?? "test-kafka:29092").split(","), "integration-tests");

export interface ReadMessage {
  partition: number;
  offset: string;
  key: string | null;
  value: string | null;
  headers: Record<string, string>;
}

/** Captures log lines so tests can assert on warnings without printing them. */
export function memoryLog() {
  const lines: { level: string; message: string; details: object }[] = [];
  const at = (level: string) => (details: object, message: string) => void lines.push({ level, message, details });
  const log: Logger = { info: at("info"), warn: at("warn"), error: at("error") };
  return { log, lines };
}

/** Creates the topics that do not exist yet (test files share one broker) and waits until a consumer can see them. */
export async function createTopics(topics: [name: string, partitions: number][]) {
  const admin = kafka.admin();
  await admin.connect();
  try {
    const existing = new Set(await admin.listTopics());
    const missing = topics.filter(([name]) => !existing.has(name));
    if (missing.length > 0) {
      await admin.createTopics({ topics: missing.map(([topic, numPartitions]) => ({ topic, numPartitions, replicationFactor: 1 })) });
      for (const [topic, partitions] of missing) {
        await waitFor(`topic ${topic}`, () => admin.fetchTopicOffsets(topic).then((offsets) => offsets.length === partitions, () => false));
      }
    }
  } finally {
    await admin.disconnect();
  }
}

/** Committed offsets of a group == end offsets of the topic (the group has processed everything). */
export async function groupCaughtUp(groupId: string, topic: string): Promise<boolean> {
  const admin = kafka.admin();
  await admin.connect();
  try {
    const ends = await admin.fetchTopicOffsets(topic);
    const [committed] = await admin.fetchOffsets({ groupId, topics: [topic] });
    return ends.every((end) => {
      const done = committed?.partitions.find((partition) => partition.partition === end.partition);
      return end.offset === "0" || done?.offset === end.offset;
    });
  } finally {
    await admin.disconnect();
  }
}

/** Reads a topic from the beginning with a throwaway group until `enough` holds. */
export async function readTopic(topic: string, enough: (messages: ReadMessage[]) => boolean, timeoutMs = 90_000): Promise<ReadMessage[]> {
  const consumer = kafka.consumer({ kafkaJS: { groupId: `reader-${randomUUID()}`, fromBeginning: true, autoCommit: false } });
  const messages: ReadMessage[] = [];
  await consumer.connect();
  try {
    await consumer.subscribe({ topic });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`read ${messages.length} messages from ${topic} before the timeout`)), timeoutMs);
      consumer
        .run({
          eachMessage: async ({ partition, message }) => {
            const headers: Record<string, string> = {};
            for (const [name, value] of Object.entries(message.headers ?? {})) headers[name] = String(value);
            messages.push({ partition, offset: message.offset, key: message.key?.toString() ?? null, value: message.value?.toString() ?? null, headers });
            if (enough(messages)) {
              clearTimeout(timer);
              resolve();
            }
          },
        })
        .catch(reject);
    });
  } finally {
    await consumer.disconnect();
  }
  return messages;
}

export async function waitFor<T>(what: string, probe: () => Promise<T | undefined | null | false>, timeoutMs = 90_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** An identity user event written by the real outbox writer (as the identity service does). */
export async function identityUserEvent(
  pool: pg.Pool,
  input: { userId: string; version: number; state: "ACTIVE" | "SUSPENDED" | "DELETED"; topic?: string; payload?: Record<string, unknown> },
): Promise<string> {
  const client = await pool.connect();
  try {
    return await appendOutboxEvent(client, "identity", {
      eventType: input.state === "ACTIVE" ? "UserSynced" : "UserDisabled",
      aggregateType: "user",
      aggregateId: input.userId,
      aggregateVersion: input.version,
      topic: input.topic ?? "identity.user.events.v1",
      partitionKey: input.userId,
      producer: "identity-service",
      correlationId: `it-${input.version}`,
      payload: input.payload ?? { userId: input.userId, state: input.state },
    });
  } finally {
    client.release();
  }
}
