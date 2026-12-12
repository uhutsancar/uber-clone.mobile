import { intFromEnv } from "@uber-clone/service-kit";

type Env = Record<string, string | undefined>;

/**
 * Tunables of the live index, nearby search and dispatch (docs/spec/05a §5.1,
 * §5.5, 05b §6.1). Starting values from the spec; change them with field data.
 */
export interface MarketplaceConfig {
  gps: {
    /** A fix observed further in the future than this is refused (device clock drift). */
    maxClockAheadSec: number;
    /** A fix older than this is refused for the live state (no offline history replay). */
    maxAgeSec: number;
    /** Fixes less accurate than this are refused outright. */
    maxAccuracyM: number;
    /** Faster than this between two fixes is an impossible jump (risk flag). */
    maxSpeedMps: number;
    /** Kalman process noise (m/s): how fast the true position may drift between fixes. */
    processNoiseMps: number;
    /**
     * Budget for the broker ACK of an upload. Past it the producer drops the message and the
     * driver gets 503 at once (it keeps the fixes and re-sends them; consumers dedup by event id)
     * instead of hanging into the gateway timeout while Kafka is down.
     */
    ackTimeoutMs: number;
  };
  live: {
    /** Freshness of a position for matching (server receive time). */
    matchFreshSec: number;
    /** Freshness of a position for the browse map. */
    displayFreshSec: number;
    /** A position less accurate than this is kept but not matched. */
    matchAccuracyM: number;
    /** Expiry of a driver's live hash; longer than the janitor cutoff so the janitor finds it. */
    hashTtlSec: number;
    /** Stale entries older than this leave the GEO index (janitor). */
    janitorCutoffSec: number;
    /** A durable PostgreSQL snapshot at most this often per driver. */
    snapshotEverySec: number;
  };
  nearby: {
    radiiM: number[];
    rawCount: number;
    budgetMs: number;
    displayLimit: number;
  };
  dispatch: {
    /** Candidates ranked with the ETA matrix (bounded provider cost). */
    etaCandidates: number;
    /** Matching deadline from the first search; then NO_DRIVER_FOUND. */
    searchDeadlineSec: number;
    /** A claimed job is reclaimed by another worker after this. */
    leaseSec: number;
    /** Wait after an offer's expiry before reconciling it (the ride service expires it). */
    offerGraceSec: number;
    /** Jobs worked in parallel by one replica. */
    concurrency: number;
  };
}

export function loadMarketplaceConfig(env: Env): MarketplaceConfig {
  // 500 m first: in dense areas GEOSEARCH cost grows with the members inside the radius
  // (100K-driver benchmark, docs/PROGRESS.md Faz 6C: -40% Redis time per call, same results).
  const radii = (env.NEARBY_RADII_M ?? "500,1000,2000,4000,8000").split(",").map((value) => Number(value.trim()));
  if (radii.length === 0 || radii.length > 5 || radii.some((value, index) => !Number.isInteger(value) || value < 100 || value > 20_000 || (index > 0 && value <= radii[index - 1]!))) {
    throw new Error("NEARBY_RADII_M must be 1-5 increasing integers between 100 and 20000 (metres)");
  }
  const matchFreshSec = intFromEnv(env, "MATCH_FRESHNESS_SECONDS", 20, 5, 120);
  const displayFreshSec = intFromEnv(env, "DISPLAY_FRESHNESS_SECONDS", 30, matchFreshSec, 300);
  const janitorCutoffSec = intFromEnv(env, "LIVE_JANITOR_CUTOFF_SECONDS", 30, displayFreshSec, 600);
  return {
    gps: {
      maxClockAheadSec: intFromEnv(env, "GPS_MAX_CLOCK_AHEAD_SECONDS", 30, 5, 120),
      maxAgeSec: intFromEnv(env, "GPS_MAX_AGE_SECONDS", 120, 10, 900),
      maxAccuracyM: intFromEnv(env, "GPS_MAX_ACCURACY_M", 1_000, 50, 10_000),
      maxSpeedMps: intFromEnv(env, "GPS_MAX_SPEED_MPS", 70, 20, 150),
      processNoiseMps: intFromEnv(env, "GPS_PROCESS_NOISE_MPS", 3, 1, 20),
      ackTimeoutMs: intFromEnv(env, "GPS_ACK_TIMEOUT_MS", 2_000, 500, 10_000),
    },
    live: {
      matchFreshSec,
      displayFreshSec,
      matchAccuracyM: intFromEnv(env, "MATCH_MAX_ACCURACY_M", 75, 10, 500),
      hashTtlSec: Math.max(janitorCutoffSec * 4, intFromEnv(env, "LIVE_HASH_TTL_SECONDS", 120, 30, 3_600)),
      janitorCutoffSec,
      snapshotEverySec: intFromEnv(env, "SNAPSHOT_EVERY_SECONDS", 10, 5, 15),
    },
    nearby: {
      radiiM: radii,
      rawCount: intFromEnv(env, "NEARBY_RAW_COUNT", 100, 60, 200),
      budgetMs: intFromEnv(env, "NEARBY_BUDGET_MS", 1_000, 100, 5_000),
      displayLimit: intFromEnv(env, "NEARBY_DISPLAY_LIMIT", 20, 1, 20),
    },
    dispatch: {
      etaCandidates: intFromEnv(env, "DISPATCH_ETA_CANDIDATES", 10, 1, 20),
      searchDeadlineSec: intFromEnv(env, "DISPATCH_SEARCH_DEADLINE_SECONDS", 90, 30, 300),
      leaseSec: intFromEnv(env, "DISPATCH_LEASE_SECONDS", 30, 10, 300),
      offerGraceSec: intFromEnv(env, "DISPATCH_OFFER_GRACE_SECONDS", 3, 1, 30),
      concurrency: intFromEnv(env, "DISPATCH_CONCURRENCY", 4, 1, 32),
    },
  };
}
