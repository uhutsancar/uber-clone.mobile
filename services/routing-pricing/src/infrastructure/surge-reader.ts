import { metrics } from "@opentelemetry/api";
import { SURGE_HEALTH_KEY, surgeKey } from "@uber-clone/service-kit";
import type { Redis } from "ioredis";

export type SurgeSource = "applied" | "fresh_base" | "stale" | "unavailable" | "disabled";

export interface SurgeReading {
  multiplierMilli: number;
  /** Policy version and window priced with; null when the base policy was used without fresh analytics. */
  version: string | null;
  source: SurgeSource;
}

const BASE = (source: SurgeSource): SurgeReading => ({ multiplierMilli: 1000, version: null, source });
/** Never trust more than this from Redis, whatever the stored value (guard against bad data). */
const HARD_CAP_MILLI = 3_000;

/**
 * Reads the analytics worker's multiplier for the pickup cell (docs/spec/06
 * §7.3). Stale aggregates, a missing worker or a slow/down Redis give the base
 * policy (x1.0), never a failed quote and never an invented surge. A quote is
 * priced once: later multipliers never change it.
 */
export function createSurgeReader(deps: { redis: Redis | null; now?: () => number }) {
  const now = deps.now ?? Date.now;
  const quotes = metrics.getMeter("routing-pricing").createCounter("pricing.quotes", { description: "Quotes by surge source" });
  return async function surgeFor(category: string, cell: string): Promise<SurgeReading> {
    const reading = await read(category, cell);
    quotes.add(1, { surge: reading.source, category });
    return reading;
  };

  async function read(category: string, cell: string): Promise<SurgeReading> {
    if (!deps.redis) return BASE("disabled");
    try {
      const replies = await deps.redis.pipeline().hgetall(SURGE_HEALTH_KEY).hgetall(surgeKey(category, cell)).exec();
      if (!replies || replies.some(([error]) => error)) return BASE("unavailable");
      const health = replies[0]![1] as Record<string, string>;
      const surge = replies[1]![1] as Record<string, string>;
      const freshUntil = Number(health.fu);
      if (!Number.isFinite(freshUntil) || now() > freshUntil || !health.v || !health.we) return BASE("stale");
      const version = `${health.v}@${new Date(Number(health.we)).toISOString()}`;
      const multiplier = Number(surge.m);
      if (!Number.isSafeInteger(multiplier) || multiplier <= 1000 || surge.we !== health.we || surge.v !== health.v) {
        return { multiplierMilli: 1000, version, source: "fresh_base" };
      }
      return { multiplierMilli: Math.min(multiplier, HARD_CAP_MILLI), version, source: "applied" };
    } catch {
      return BASE("unavailable");
    }
  }
}

export type SurgeReader = ReturnType<typeof createSurgeReader>;
