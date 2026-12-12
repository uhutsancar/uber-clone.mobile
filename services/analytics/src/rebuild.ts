import { describeError, type Logger, type StreamMessage, type StreamRejection } from "@uber-clone/kafka";
import type { Redis } from "ioredis";

import type { LagMonitor } from "./lag.ts";
import { KEYS } from "./store.ts";

type BatchHandler = (messages: StreamMessage[]) => Promise<StreamRejection[]>;

/**
 * Rebuild of the Redis state from Kafka when the epoch key is missing: the state is new, was
 * lost, or an earlier rebuild did not finish. Each replica that starts without an epoch seeks its
 * groups back to the horizon and records, in the same Redis as the state, how far every partition
 * has been applied. The epoch is written only when every partition is applied and committed up to
 * the end seen at rebuild start. A crash mid-rebuild (OOM, SIGKILL, native fault) therefore
 * rebuilds again on the next start instead of resuming from offsets the lost state never saw.
 * Replaying over partial state is safe: every handler is idempotent by event id.
 */
export function createRebuild(deps: { redis: Redis; lag: LagMonitor; log: Logger }) {
  const targets: { groupId: string; topic: string; ends: Map<number, bigint> }[] = [];
  let failed = false;
  let done = false;

  return {
    /** Checked once at start: no epoch means the state has to be rebuilt. */
    async needed(): Promise<boolean> {
      return (await deps.redis.exists(KEYS.epoch)) === 0;
    },

    /** Start positions of a group (partitions with data at or after `from`) and its end offsets now. */
    async plan(groupId: string, topic: string, from: number): Promise<{ partition: number; offset: string }[]> {
      try {
        const startAt = await deps.lag.offsetsAt(topic, from);
        const ends = await deps.lag.endOffsets(topic);
        // Only partitions with data left to apply; an empty one never sees a batch to record.
        const pending = startAt.flatMap(({ partition, offset }) => {
          const end = ends.get(partition) ?? 0n;
          return BigInt(offset) < end ? [[partition, end] as const] : [];
        });
        targets.push({ groupId, topic, ends: new Map(pending) });
        return startAt;
      } catch (error) {
        failed = true;
        deps.log.error({ topic, err: describeError(error) }, "rebuild offsets unavailable: the state stays incomplete until the next start");
        return [];
      }
    },

    /** Wraps a batch handler to record how far each partition has been applied. */
    track(groupId: string, handler: BatchHandler): BatchHandler {
      return async (messages) => {
        const rejected = await handler(messages);
        const last = messages.at(-1);
        if (!done && last) await deps.redis.hset(KEYS.rebuild, `${groupId}:${last.partition}`, (BigInt(last.offset) + 1n).toString());
        return rejected;
      };
    },

    /** Writes the epoch once everything planned is applied and committed; true when complete. */
    async complete(): Promise<boolean> {
      if (done) return true;
      if (failed) return false;
      const applied = await deps.redis.hgetall(KEYS.rebuild);
      for (const { groupId, topic, ends } of targets) {
        for (const [partition, end] of ends) if (BigInt(applied[`${groupId}:${partition}`] ?? "-1") < end) return false;
        if (!(await deps.lag.committedPast(groupId, topic, ends))) return false;
      }
      await deps.redis.multi().set(KEYS.epoch, String(Date.now())).del(KEYS.rebuild).exec();
      done = true;
      deps.log.info({ groups: targets.length }, "analytics state rebuilt from Kafka");
      return true;
    },
  };
}
