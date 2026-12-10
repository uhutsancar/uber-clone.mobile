import { createHash } from "node:crypto";

import type { Redis } from "ioredis";

export interface RateDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

export type RateLimiter = (bucket: string, limitPerMinute: number) => Promise<RateDecision>;

const WINDOW_MS = 60_000;

/**
 * Fixed one-minute window shared by every gateway replica (INCR + PEXPIRE NX in
 * one MULTI). Bucket names are hashed, so no raw subject or IP is stored in Redis.
 * Errors propagate: the caller fails closed.
 */
export function createRedisRateLimiter(redis: Redis): RateLimiter {
  return async (bucket, limitPerMinute) => {
    const now = Date.now();
    const window = Math.floor(now / WINDOW_MS);
    const key = `gw:rl:${createHash("sha256").update(bucket).digest("base64url").slice(0, 22)}:${window}`;
    const results = await redis.multi().incr(key).pexpire(key, WINDOW_MS, "NX").exec();
    const [error, count] = results?.[0] ?? [new Error("rate limit transaction aborted"), null];
    if (error || typeof count !== "number") throw error ?? new Error("unexpected rate limit reply");
    return {
      allowed: count <= limitPerMinute,
      retryAfterSeconds: Math.max(1, Math.ceil(((window + 1) * WINDOW_MS - now) / 1000)),
    };
  };
}
