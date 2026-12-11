/*
 * Redis layout of the live index (docs/spec/05a §5.2). One shard per service
 * region to start ("bursa-0"); every key of a shard carries its hash tag, so a
 * Lua script touches one cluster slot. Nothing here is atomic across shards.
 */

export const shardOf = (regionId: string) => `${regionId}-0`;

export interface ShardKeys {
  shard: string;
  /** GEO set of matchable drivers (member = driver id, filtered position). */
  geo: string;
  /** ZSET driver id -> last receive time (ms): the janitor's work list. */
  fresh: string;
  /** HASH "<category>|<h3Cell>" -> matchable drivers (H3 supply). */
  supply: string;
  /** Marker written after a complete rebuild; its value (epoch) salts marker ids. Missing = not ready. */
  ready: string;
  rebuildLock: string;
  /** HASH "<category>|<h3Cell>" -> ride requests of one minute (H3 demand). */
  demand: (windowStartMs: number) => string;
  /** HASH of one driver: presence (pv...) and live position (lgen, seq...) fields. */
  driver: (driverId: string) => string;
  /** One publisher per (shard, window) of the zone window aggregates. */
  windowLock: (windowStartMs: number) => string;
}

export function shardKeys(shard: string): ShardKeys {
  const tag = `{${shard}}`;
  return {
    shard,
    geo: `geo:${tag}:available`,
    fresh: `fresh:${tag}`,
    supply: `supply:${tag}`,
    ready: `ready:${tag}`,
    rebuildLock: `rebuild:${tag}`,
    demand: (windowStartMs) => `demand:${tag}:${windowStartMs}`,
    driver: (driverId) => `driver:${tag}:${driverId}`,
    windowLock: (windowStartMs) => `window:${tag}:${windowStartMs}`,
  };
}

/** Which shard holds a driver's hash (moves between regions are version-checked there). */
export const pointerKey = (driverId: string) => `loc:ptr:${driverId}`;

/** Highest (generation, sequence) the ingestion has had acknowledged by Kafka (duplicate answer only). */
export const highWaterKey = (driverId: string) => `loc:hwm:${driverId}`;
