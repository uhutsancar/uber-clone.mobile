import type { Redis } from "ioredis";

import { BASE_MULTIPLIER_MILLI, computeSurge, type SurgePolicy } from "./domain/surge.ts";
import { aggregateWindow, type DemandState, type DriverState } from "./domain/windows.ts";
import type { AnalyticsMetrics } from "./metrics.ts";
import { KEYS, queue, scanHash } from "./store.ts";

export interface WindowConfig {
  windowMs: number;
  /** Allowed lateness: a window closes this long after its end (the watermark). */
  latenessMs: number;
  /** A driver's latest fix must be at most this old at the window's end. */
  freshnessMs: number;
  /** Closed windows in the rolling aggregate (5 minutes of windows). */
  rollingWindows: number;
  /** Driver/ride state untouched this long is pruned. */
  pruneAfterMs: number;
  policy: SurgePolicy;
}

/** Stored per cell: region, recent [windowStart, demand, supply] and the published multiplier. */
interface CellHistory {
  r: string;
  w: [number, number, number][];
  m: number;
}

export type CloseResult = "closed" | "not_due" | "blocked_lag" | "locked";

/**
 * Closes event-time windows: [start, start + window) is aggregated once now >=
 * end + lateness, by one replica (a Redis lock per window), and only while the
 * consumers are caught up. A blocked or skipped window is not back-filled from
 * current state; its gap shortens the rolling history, which falls back to the
 * cold-start multiplier 1.0. Pricing reads the surge keys and the health key,
 * whose freshUntil expires when the next window is late.
 */
export function createWindowJob(deps: { redis: Redis; config: WindowConfig; metrics: AnalyticsMetrics; isHealthy: () => boolean; now?: () => number }) {
  const { config, redis } = deps;
  const now = deps.now ?? Date.now;
  let closes = 0;

  async function prune(drivers: Map<string, DriverState>, rides: Map<string, DemandState>, at: number) {
    const cutoff = at - config.pruneAfterMs;
    const staleDrivers = [...drivers].filter(([, d]) => Math.max(d.f ?? 0, d.oa ?? 0, d.ba ?? 0) < cutoff).map(([id]) => id);
    const staleRides = [...rides].filter(([, r]) => Math.max(r.q ?? 0, r.e ?? 0) < cutoff).map(([id]) => id);
    for (const [key, stale] of [
      [KEYS.drivers, staleDrivers],
      [KEYS.demand, staleRides],
    ] as const) {
      for (let i = 0; i < stale.length; i += 500) await queue(redis.pipeline(), "anPrune", [key], [cutoff, ...stale.slice(i, i + 500)]).exec();
    }
  }

  return {
    async closeDue(): Promise<CloseResult> {
      const at = now();
      const windowStart = Math.floor((at - config.latenessMs) / config.windowMs) * config.windowMs - config.windowMs;
      const windowEnd = windowStart + config.windowMs;
      const lastRaw = await redis.get(KEYS.closed);
      const last = lastRaw === null ? null : Number(lastRaw);
      if (last !== null && last >= windowStart) return "not_due";
      if (!deps.isHealthy()) {
        deps.metrics.window("blocked_lag");
        return "blocked_lag";
      }
      if ((await redis.set(KEYS.lock(windowStart), String(process.pid), "PX", config.windowMs * 4, "NX")) !== "OK") return "locked";
      const started = performance.now();

      const [drivers, rides, stored] = await Promise.all([
        scanHash<DriverState>(redis, KEYS.drivers),
        scanHash<DemandState>(redis, KEYS.demand),
        redis.hgetall(KEYS.history),
      ]);
      const counts = aggregateWindow(drivers.values(), rides.values(), windowStart, windowEnd, config.freshnessMs);
      const oldest = windowStart - config.rollingWindows * config.windowMs;
      const regions = new Map<string, { demand: number; supply: number; maxMultiplier: number; surgingCells: number }>();
      const tx = redis.multi();
      for (const key of new Set([...counts.keys(), ...Object.keys(stored)])) {
        const previous = stored[key] ? (JSON.parse(stored[key]) as CellHistory) : null;
        const count = counts.get(key);
        const regionId = count?.regionId ?? previous!.r;
        const history = [...(previous?.w ?? []).filter(([start]) => start > oldest && start < windowStart), [windowStart, count?.demand ?? 0, count?.supply ?? 0] as [number, number, number]].slice(
          -config.rollingWindows,
        );
        const decision = computeSurge(
          previous?.m ?? BASE_MULTIPLIER_MILLI,
          history.map(([start, demand, supply]) => ({ windowStart: start, demand, supply })),
          config.policy,
        );
        const category = key.split("|")[0]!;
        const region = regions.get(`${regionId}|${category}`) ?? { demand: 0, supply: 0, maxMultiplier: 1, surgingCells: 0 };
        region.demand += count?.demand ?? 0;
        region.supply += count?.supply ?? 0;
        region.maxMultiplier = Math.max(region.maxMultiplier, decision.multiplierMilli / 1000);
        if (decision.multiplierMilli > BASE_MULTIPLIER_MILLI) region.surgingCells++;
        regions.set(`${regionId}|${category}`, region);

        if (decision.multiplierMilli === BASE_MULTIPLIER_MILLI && history.every(([, demand, supply]) => demand === 0 && supply === 0)) {
          tx.hdel(KEYS.history, key).del(KEYS.surge(key));
          continue;
        }
        tx.hset(KEYS.history, key, JSON.stringify({ r: regionId, w: history, m: decision.multiplierMilli } satisfies CellHistory));
        if (decision.multiplierMilli > BASE_MULTIPLIER_MILLI) {
          tx.hset(KEYS.surge(key), {
            m: decision.multiplierMilli,
            v: config.policy.version,
            we: windowEnd,
            st: decision.state,
            d: decision.meanDemand.toFixed(2),
            s: decision.meanSupply.toFixed(2),
          });
          tx.pexpire(KEYS.surge(key), config.windowMs * 3 + config.latenessMs);
        } else {
          tx.del(KEYS.surge(key));
        }
      }
      // Fresh until the next window is a full window late; then pricing uses the base policy.
      const freshUntil = windowEnd + 2 * config.windowMs + config.latenessMs;
      tx.hset(KEYS.health, { we: windowEnd, fu: freshUntil, v: config.policy.version, at });
      tx.pexpire(KEYS.health, freshUntil - at + 60_000);
      tx.set(KEYS.closed, windowStart);
      await tx.exec();

      if (last !== null && windowStart - last > config.windowMs) deps.metrics.window("skipped", Math.round((windowStart - last) / config.windowMs) - 1);
      deps.metrics.window("closed");
      deps.metrics.windowTook(performance.now() - started);
      deps.metrics.published(windowEnd, regions);
      if (++closes % 10 === 0) await prune(drivers, rides, at);
      return "closed";
    },

    /** End of the last closed window (events before it are late). */
    async closedUntil(): Promise<number> {
      const last = await redis.get(KEYS.closed);
      return last === null ? 0 : Number(last) + config.windowMs;
    },
  };
}

export type WindowJob = ReturnType<typeof createWindowJob>;
