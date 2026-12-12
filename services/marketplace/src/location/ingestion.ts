import { metrics } from "@opentelemetry/api";
import {
  LOCATION_GPS_TOPIC,
  type GpsPoint,
  type GpsRejectionReason,
  type GpsTelemetry,
  type LocationBatch,
  type LocationBatchResult,
} from "@uber-clone/contracts";
import { REDIS_GEO_MAX_LAT, findZone, marketCell, normalizeHeading, pointToS2Token, type CompiledZone } from "@uber-clone/geo";
import { traceHeaders, type Producer } from "@uber-clone/kafka";
import type { Redis } from "ioredis";
import type pg from "pg";

import type { MarketplaceConfig } from "../config.ts";
import { highWaterKey } from "./keys.ts";
import * as repo from "./repository.ts";
import { runScript } from "./scripts.ts";

export type IngestionFailure = "driver_offline" | "session_mismatch" | "telemetry_unavailable";

export class IngestionError extends Error {
  override name = "IngestionError";
  readonly code: IngestionFailure;
  constructor(code: IngestionFailure) {
    super(code);
    this.code = code;
  }
}

/** Phones report speeds above this only through errors; the value is dropped, the fix kept. */
const MAX_PLAUSIBLE_SPEED_MPS = 90;

export type PointVerdict = { ok: true } | { ok: false; reason: GpsRejectionReason };

/** Per-fix validation (docs/spec/05a §5.1); 0 is a valid coordinate, NaN and Infinity are not. */
export function checkPoint(point: GpsPoint, nowMs: number, config: MarketplaceConfig["gps"]): PointVerdict {
  const { latitude, longitude, accuracyM } = point;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
    return { ok: false, reason: "out_of_range" };
  }
  // Redis GEO (Web Mercator) cannot index the polar caps: refused explicitly, never clamped.
  if (Math.abs(latitude) > REDIS_GEO_MAX_LAT) return { ok: false, reason: "outside_geo_index" };
  if (!Number.isFinite(accuracyM) || accuracyM < 0 || accuracyM > config.maxAccuracyM) return { ok: false, reason: "invalid_accuracy" };
  const observed = Date.parse(point.observedAt);
  if (observed > nowMs + config.maxClockAheadSec * 1000) return { ok: false, reason: "clock_ahead" };
  if (observed < nowMs - config.maxAgeSec * 1000) return { ok: false, reason: "too_old" };
  return { ok: true };
}

function plausibleSpeed(speed: number | null | undefined): number | null {
  return typeof speed === "number" && Number.isFinite(speed) && speed >= 0 && speed <= MAX_PLAUSIBLE_SPEED_MPS ? speed : null;
}

/**
 * GPS ingestion: HTTP batches and socket frames end here. A batch is checked
 * against the driver's current server-issued session, each fix is validated,
 * enriched with its S2 token, H3 cell and service region, and produced to
 * location.gps.v1 (key = driver id) with acks=all. Only after the broker's
 * acknowledgement is the batch answered (`kafka_acked`); without Kafka the
 * answer is 503 and the app keeps its buffer.
 */
/** GPS points by result and (enumerated) rejection reason: never per driver. */
const gpsPoints = metrics.getMeter("marketplace").createCounter("gps.points", { description: "Ingested GPS points by result" });

export function createIngestion(deps: {
  pool: pg.Pool;
  redis: Redis;
  producer: () => Promise<Producer>;
  zones: () => readonly CompiledZone[];
  config: MarketplaceConfig;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  // Short positive cache of presence: one PostgreSQL read per driver per few seconds, not per batch.
  const presenceCache = new Map<string, { row: repo.PresenceRow; until: number }>();
  const CACHE_MS = 3_000;
  const CACHE_MAX = 50_000;

  async function presenceOf(driverId: string, sessionId: string): Promise<repo.PresenceRow | null> {
    const cached = presenceCache.get(driverId);
    if (cached && cached.until > now() && cached.row.sessionId === sessionId) return cached.row;
    const [row] = await repo.findPresence(deps.pool, [driverId]);
    if (!row) return null;
    if (presenceCache.size >= CACHE_MAX) presenceCache.delete(presenceCache.keys().next().value!);
    presenceCache.set(driverId, { row, until: now() + CACHE_MS });
    return row;
  }

  async function highWater(driverId: string): Promise<{ gen: number; seq: number } | null> {
    try {
      const [gen, seq] = await deps.redis.hmget(highWaterKey(driverId), "gen", "seq");
      return gen && seq ? { gen: Number(gen), seq: Number(seq) } : null;
    } catch {
      // Only an early duplicate answer: the projection drops duplicates by sequence anyway.
      return null;
    }
  }

  return {
    async ingest(driverId: string, batch: LocationBatch): Promise<LocationBatchResult> {
      const presence = await presenceOf(driverId, batch.sessionId);
      if (!presence || !presence.sessionId || presence.sessionId !== batch.sessionId) {
        throw new IngestionError(presence?.online || presence?.busyRideId ? "session_mismatch" : "driver_offline");
      }
      // A driver on a trip keeps sending (the rider follows the car) even after going offline.
      if (!presence.online && !presence.busyRideId) throw new IngestionError("driver_offline");

      const nowMs = now();
      const receivedAt = new Date(nowMs).toISOString();
      const mark = await highWater(driverId);
      const generation = presence.sessionGeneration;
      const rejected: LocationBatchResult["rejected"] = [];
      const accepted: GpsTelemetry[] = [];
      const seen = new Set<number>();
      const zones = deps.zones();
      for (const point of [...batch.points].sort((a, b) => a.sequence - b.sequence)) {
        if (seen.has(point.sequence) || (mark && mark.gen === generation && point.sequence <= mark.seq)) {
          rejected.push({ sequence: point.sequence, reason: "duplicate" });
          continue;
        }
        seen.add(point.sequence);
        const verdict = checkPoint(point, nowMs, deps.config.gps);
        if (!verdict.ok) {
          rejected.push({ sequence: point.sequence, reason: verdict.reason });
          continue;
        }
        accepted.push({
          eventId: point.eventId,
          driverId,
          sessionId: batch.sessionId,
          sessionGeneration: generation,
          sequence: point.sequence,
          observedAt: new Date(Date.parse(point.observedAt)).toISOString(),
          receivedAt,
          latitude: point.latitude,
          longitude: point.longitude,
          accuracyM: point.accuracyM,
          speedMps: plausibleSpeed(point.speedMps),
          headingDeg: normalizeHeading(point.headingDeg),
          mocked: point.mocked === true,
          regionId: findZone(zones, point.latitude, point.longitude)?.regionId ?? null,
          s2Token: pointToS2Token(point.latitude, point.longitude),
          h3Cell: marketCell(point.latitude, point.longitude),
        });
      }

      if (accepted.length > 0) {
        try {
          const producer = await deps.producer();
          await producer.send({
            topic: LOCATION_GPS_TOPIC,
            messages: accepted.map((fix) => ({ key: driverId, value: JSON.stringify(fix), headers: { ...traceHeaders(), "event-id": fix.eventId } })),
          });
        } catch {
          throw new IngestionError("telemetry_unavailable");
        }
        const highest = accepted.at(-1)!.sequence;
        await runScript(deps.redis, "mktHighWater", [highWaterKey(driverId)], [generation, highest, 6 * 3600]).catch(() => undefined);
      }
      if (accepted.length > 0) gpsPoints.add(accepted.length, { result: "accepted", reason: "none" });
      for (const rejection of rejected) gpsPoints.add(1, { result: "rejected", reason: rejection.reason });
      const highestSequence = accepted.length > 0 ? accepted.at(-1)!.sequence : null;
      return { accepted: accepted.length, highestSequence, rejected, durability: "kafka_acked", serverTime: receivedAt };
    },
  };
}

export type Ingestion = ReturnType<typeof createIngestion>;
