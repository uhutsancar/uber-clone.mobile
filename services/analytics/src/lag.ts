import type { KafkaClient, Logger } from "@uber-clone/kafka";
import { backoffMs, describeError } from "@uber-clone/kafka";

type Admin = ReturnType<KafkaClient["admin"]>;

export interface GroupTopic {
  groupId: string;
  topic: string;
}

/**
 * Consumer lag of the analytics groups (committed offsets vs. partition end),
 * all replicas together. Windows are closed only while every group is within
 * maxLag messages and the last check is recent: a lagging stream gives stale
 * aggregates, and pricing then falls back to the base policy.
 */
export function createLagMonitor(deps: { kafka: KafkaClient; groups: GroupTopic[]; maxLag: number; log: Logger; now?: () => number }) {
  const now = deps.now ?? Date.now;
  let admin: Admin | null = null;
  let connecting: Promise<Admin> | null = null;
  let failures = 0;
  let retryAt = 0;
  let lastOkAt = 0;
  let lag = new Map<string, number>();

  /**
   * One admin client for the life of the process. librdkafka reconnects a connected client by
   * itself, so a failed request never replaces it: native clients are not created and destroyed
   * in a loop while the broker is away. Only a client that never connected is closed, and the
   * next attempt waits with backoff.
   */
  function connected(): Promise<Admin> {
    if (admin) return Promise.resolve(admin);
    if (connecting) return connecting;
    if (now() < retryAt) return Promise.reject(new Error("kafka admin not connected yet"));
    const created = deps.kafka.admin();
    connecting = created
      .connect()
      .then(
        () => {
          admin = created;
          failures = 0;
          return created;
        },
        async (error: unknown) => {
          failures++;
          retryAt = now() + backoffMs(failures, 1_000, 30_000);
          await created.disconnect().catch(() => undefined);
          throw error;
        },
      )
      .finally(() => {
        connecting = null;
      });
    return connecting;
  }

  return {
    async check(): Promise<Map<string, number>> {
      try {
        const client = await connected();
        const next = new Map<string, number>();
        for (const { groupId, topic } of deps.groups) {
          const [ends, committed] = await Promise.all([client.fetchTopicOffsets(topic), client.fetchOffsets({ groupId, topics: [topic] })]);
          const done = new Map((committed[0]?.partitions ?? []).map((partition) => [partition.partition, BigInt(partition.offset)]));
          let total = 0n;
          for (const end of ends) {
            const position = done.get(end.partition) ?? -1n;
            // No commit yet: everything from the partition's start is unprocessed.
            const from = position < 0n ? BigInt(end.low) : position;
            if (BigInt(end.high) > from) total += BigInt(end.high) - from;
          }
          next.set(groupId, Number(total));
        }
        lag = next;
        lastOkAt = now();
      } catch (error) {
        deps.log.warn({ err: describeError(error) }, "consumer lag check failed");
      }
      return lag;
    },

    isHealthy(): boolean {
      return now() - lastOkAt < 15_000 && [...lag.values()].every((value) => value <= deps.maxLag);
    },

    /** Offsets at `timestamp` per partition (state rebuild); partitions without newer data are left out. */
    async offsetsAt(topic: string, timestamp: number): Promise<{ partition: number; offset: string }[]> {
      const client = await connected();
      const offsets = await client.fetchTopicOffsetsByTimestamp(topic, timestamp);
      return offsets.filter((entry) => BigInt(entry.offset) >= 0n).map((entry) => ({ partition: entry.partition, offset: entry.offset }));
    },

    /** Partition end offsets now: the point a rebuild has to apply and commit. */
    async endOffsets(topic: string): Promise<Map<number, bigint>> {
      const client = await connected();
      return new Map((await client.fetchTopicOffsets(topic)).map((end) => [end.partition, BigInt(end.high)]));
    },

    /** True once the group has committed at least `ends` on every listed partition. */
    async committedPast(groupId: string, topic: string, ends: Map<number, bigint>): Promise<boolean> {
      const client = await connected();
      const committed = await client.fetchOffsets({ groupId, topics: [topic] });
      const done = new Map((committed[0]?.partitions ?? []).map((partition) => [partition.partition, BigInt(partition.offset)]));
      return [...ends].every(([partition, end]) => (done.get(partition) ?? -1n) >= end);
    },

    async stop() {
      const client = admin ?? (await connecting?.catch(() => null)) ?? null;
      admin = null;
      if (client) await client.disconnect().catch(() => undefined);
    },
  };
}

export type LagMonitor = ReturnType<typeof createLagMonitor>;
