import { intFromEnv, type Env } from "@uber-clone/service-kit";

import { SANDBOX_SURGE_POLICY } from "./domain/surge.ts";
import type { WindowConfig } from "./window-job.ts";

export interface AnalyticsConfig extends WindowConfig {
  /** Above this many unprocessed messages in any group, windows stop closing (stale -> base price). */
  maxLag: number;
  /** After a loss of the Redis state, consumers replay this far back. */
  rebuildHorizonMs: number;
}

export function loadAnalyticsConfig(env: Env): AnalyticsConfig {
  const windowMs = intFromEnv(env, "ANALYTICS_WINDOW_SECONDS", 30, 30, 60) * 1000;
  const rollingMs = intFromEnv(env, "ANALYTICS_ROLLING_SECONDS", 300, 60, 900) * 1000;
  return {
    windowMs,
    latenessMs: intFromEnv(env, "ANALYTICS_LATENESS_SECONDS", 10, 0, 30) * 1000,
    freshnessMs: intFromEnv(env, "ANALYTICS_SUPPLY_FRESHNESS_SECONDS", 30, 5, 120) * 1000,
    rollingWindows: Math.max(1, Math.round(rollingMs / windowMs)),
    pruneAfterMs: intFromEnv(env, "ANALYTICS_PRUNE_AFTER_SECONDS", 3_600, 600, 86_400) * 1000,
    policy: SANDBOX_SURGE_POLICY,
    maxLag: intFromEnv(env, "ANALYTICS_MAX_LAG_MESSAGES", 5_000, 0, 10_000_000),
    rebuildHorizonMs: intFromEnv(env, "ANALYTICS_REBUILD_HORIZON_SECONDS", 900, 60, 86_400) * 1000,
  };
}
