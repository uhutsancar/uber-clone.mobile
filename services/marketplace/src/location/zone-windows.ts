import { createHash } from "node:crypto";

import { H3_MARKET_RES } from "@uber-clone/geo";
import type { Producer } from "@uber-clone/kafka";
import type { Redis } from "ioredis";

import { shardKeys, shardOf } from "./keys.ts";
import { runScript } from "./scripts.ts";

export const ZONE_WINDOWS_TOPIC = "marketplace.zone.windows.v1";
const WINDOW_MS = 60_000;

/** Deterministic id per (region, cell, category, window): a re-published window is the same event. */
function windowEventId(parts: string): string {
  const hex = createHash("sha256").update(parts).digest("hex");
  // RFC 9562 version 8 (custom) layout.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * H3 supply/demand per region + cell + category + one-minute window
 * (docs/spec/05a §5.4): supply = matchable drivers at the window's end (the
 * shard's supply hash), demand = dispatched ride requests in the window. One
 * replica publishes each window (SET NX); the consumers (analytics, surge)
 * dedupe by event id.
 */
export function createZoneWindowPublisher(deps: { redis: Redis; producer: () => Promise<Producer>; regions: () => string[]; now?: () => number }) {
  const now = deps.now ?? Date.now;
  return async function publishClosedWindow(): Promise<number> {
    const windowStart = Math.floor(now() / WINDOW_MS) * WINDOW_MS - WINDOW_MS;
    const windowEnd = windowStart + WINDOW_MS;
    let published = 0;
    for (const regionId of deps.regions()) {
      const keys = shardKeys(shardOf(regionId));
      const lockToken = `${process.pid}:${windowStart}`;
      if ((await deps.redis.set(keys.windowLock(windowStart), lockToken, "EX", 600, "NX")) !== "OK") continue;
      try {
        const [supply, demand] = await Promise.all([deps.redis.hgetall(keys.supply), deps.redis.hgetall(keys.demand(windowStart))]);
        const cells = new Set([...Object.keys(supply), ...Object.keys(demand)]);
        if (cells.size === 0) continue;
        const occurredAt = new Date(windowEnd).toISOString();
        const messages = [...cells].map((field) => {
          const [category, h3Cell] = field.split("|") as [string, string];
          const eventId = windowEventId(`${regionId}|${field}|${windowStart}`);
          return {
            key: `${regionId}:${h3Cell}`,
            value: JSON.stringify({
              eventId,
              eventType: "ZoneWindowClosed",
              schemaVersion: 1,
              aggregateType: "zone_window",
              aggregateId: eventId,
              aggregateVersion: 0,
              occurredAt,
              producer: "marketplace",
              correlationId: `zone-window:${regionId}:${windowStart}`,
              causationId: null,
              regionId,
              payload: {
                regionId,
                h3Cell,
                h3Resolution: H3_MARKET_RES,
                category,
                windowStart: new Date(windowStart).toISOString(),
                windowEnd: occurredAt,
                supply: Number(supply[field] ?? 0),
                demand: Number(demand[field] ?? 0),
              },
            }),
            headers: { "event-id": eventId },
          };
        });
        const producer = await deps.producer();
        await producer.send({ topic: ZONE_WINDOWS_TOPIC, messages });
        published += messages.length;
      } catch (error) {
        // Let another replica (or the next tick) publish this window.
        await runScript(deps.redis, "mktCompareDelete", [keys.windowLock(windowStart)], [lockToken]).catch(() => undefined);
        throw error;
      }
    }
    return published;
  };
}
