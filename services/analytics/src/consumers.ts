import {
  DriverPresencePayloadSchema,
  EventEnvelopeSchema,
  GpsTelemetrySchema,
  RideRequestedPayloadSchema,
  type EventEnvelope,
  type GpsTelemetry,
} from "@uber-clone/contracts";
import type { StreamMessage, StreamRejection } from "@uber-clone/kafka";
import type { Redis } from "ioredis";
import { z } from "zod";

import { DEFAULT_CATEGORY } from "./domain/windows.ts";
import type { AnalyticsMetrics } from "./metrics.ts";
import { KEYS, SEEN_TTL_SECONDS, queue, results } from "./store.ts";

export interface HandlerDeps {
  redis: Redis;
  metrics: AnalyticsMetrics;
  /** End (ms) of the last closed window: events older than this are late for it. */
  closedUntil: () => number;
  now?: () => number;
}

/** Event times further ahead than this are refused (a producer clock problem, not data). */
const MAX_FUTURE_MS = 60_000;

type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

function parseJson<T>(message: StreamMessage, schema: z.ZodType<T>): Parsed<T> {
  try {
    const parsed = schema.safeParse(JSON.parse(message.value?.toString("utf8") ?? "null"));
    return parsed.success ? { ok: true, value: parsed.data } : { ok: false, reason: "invalid_event" };
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
}

function eventTime(deps: HandlerDeps, topic: string, at: number): boolean {
  const now = (deps.now ?? Date.now)();
  if (!Number.isFinite(at) || at > now + MAX_FUTURE_MS) return false;
  // Late for an already closed window: applied to the state (later windows), counted, not re-published.
  if (at < deps.closedUntil()) deps.metrics.event(topic, "late");
  return true;
}

/** Counts each script reply: 1 applied, 0 ignored (older), -1 duplicate event id. */
function count(deps: HandlerDeps, topic: string, replies: unknown[]) {
  for (const reply of replies) deps.metrics.event(topic, reply === -1 ? "duplicate" : reply === 1 ? "applied" : "ignored");
}

/**
 * location.gps.v1 (group analytics.gps): a batch is coalesced to the newest fix
 * per driver, so supply work grows with drivers, not with GPS messages.
 */
export function createGpsHandler(deps: HandlerDeps) {
  return async function handleBatch(messages: StreamMessage[]): Promise<StreamRejection[]> {
    const rejections: StreamRejection[] = [];
    const newest = new Map<string, GpsTelemetry>();
    for (const message of messages) {
      const parsed = parseJson(message, GpsTelemetrySchema);
      if (!parsed.ok || parsed.value.driverId !== message.key?.toString("utf8")) {
        rejections.push({ message, reason: parsed.ok ? "invalid_event" : parsed.reason });
        continue;
      }
      const fix = parsed.value;
      const previous = newest.get(fix.driverId);
      if (!previous || Date.parse(fix.observedAt) > Date.parse(previous.observedAt)) newest.set(fix.driverId, fix);
      else deps.metrics.event(message.topic, "coalesced");
    }
    const pipeline = deps.redis.pipeline();
    let queued = 0;
    for (const fix of newest.values()) {
      const at = Date.parse(fix.observedAt);
      if (!eventTime(deps, "location.gps.v1", at) || fix.regionId === null) {
        deps.metrics.event("location.gps.v1", "ignored");
        continue;
      }
      queue(pipeline, "anFix", [KEYS.drivers], [fix.driverId, fix.h3Cell, fix.regionId, at, fix.mocked ? 1 : 0]);
      queued++;
    }
    if (queued > 0) count(deps, "location.gps.v1", results(await pipeline.exec()));
    return rejections;
  };
}

/** Ride events that put a driver on a ride, and those that free it. */
const HOLDING = new Set(["DriverReserved", "DriverAssigned", "DriverArriving", "DriverArrived", "RideStarted"]);
const RELEASING = new Set(["OfferReleased", "RideCompleted", "RideCancelled", "NoDriverFound"]);
const TERMINAL = new Set(["RideCompleted", "RideCancelled", "NoDriverFound"]);
/** A search ends when a driver accepts, the rider/system cancels, or no driver is found. */
const SEARCH_ENDS = new Set(["DriverAssigned", "RideCancelled", "NoDriverFound"]);

const RideDriverSchema = z.object({ rideId: z.uuid(), driverId: z.uuid().optional() });

/**
 * rides.lifecycle.v1 (group analytics.rides): demand is the set of distinct
 * searching rides (a repeated RideRequested of the same ride is one search);
 * driver holds come from reservation/assignment and end with release or the
 * end of the ride.
 */
export function createRideHandler(deps: HandlerDeps) {
  return async function handleBatch(messages: StreamMessage[]): Promise<StreamRejection[]> {
    const rejections: StreamRejection[] = [];
    const pipeline = deps.redis.pipeline();
    let queued = 0;
    for (const message of messages) {
      const parsed = parseJson<EventEnvelope>(message, EventEnvelopeSchema);
      if (!parsed.ok) {
        rejections.push({ message, reason: parsed.reason });
        continue;
      }
      const event = parsed.value;
      const relevant = event.eventType === "RideRequested" || SEARCH_ENDS.has(event.eventType) || HOLDING.has(event.eventType) || RELEASING.has(event.eventType);
      if (!relevant) continue;
      const at = Date.parse(event.occurredAt);
      if (event.producer !== "ride-service" || event.aggregateType !== "ride" || !eventTime(deps, message.topic, at)) {
        rejections.push({ message, reason: "unexpected_event" });
        continue;
      }
      if (event.eventType === "RideRequested") {
        const payload = RideRequestedPayloadSchema.safeParse(event.payload);
        if (!payload.success || payload.data.rideId !== event.aggregateId) {
          rejections.push({ message, reason: "invalid_payload" });
          continue;
        }
        // Written before Faz 6 (no pickup cell): cannot be placed, so it is not counted.
        if (!payload.data.pickupCell) {
          deps.metrics.event(message.topic, "ignored");
          continue;
        }
        queue(pipeline, "anDemand", [KEYS.demand, KEYS.seen("demand", event.eventId)], [
          event.aggregateId,
          "req",
          at,
          payload.data.pickupCell,
          payload.data.regionId,
          payload.data.category || DEFAULT_CATEGORY,
          SEEN_TTL_SECONDS,
        ]);
        queued++;
      }
      if (SEARCH_ENDS.has(event.eventType)) {
        queue(pipeline, "anDemand", [KEYS.demand, KEYS.seen("demand", event.eventId)], [event.aggregateId, "end", at, "", "", "", SEEN_TTL_SECONDS]);
        queued++;
      }
      if (HOLDING.has(event.eventType) || RELEASING.has(event.eventType)) {
        const payload = RideDriverSchema.safeParse(event.payload);
        if (!payload.success || payload.data.rideId !== event.aggregateId || (HOLDING.has(event.eventType) && !payload.data.driverId)) {
          rejections.push({ message, reason: "invalid_payload" });
          continue;
        }
        queue(pipeline, "anHold", [KEYS.drivers, KEYS.rideDriver, KEYS.seen("hold", event.eventId)], [
          event.aggregateId,
          payload.data.driverId ?? "",
          HOLDING.has(event.eventType) ? 1 : 0,
          event.aggregateVersion,
          at,
          SEEN_TTL_SECONDS,
          TERMINAL.has(event.eventType) ? 1 : 0,
        ]);
        queued++;
      }
    }
    if (queued > 0) count(deps, "rides.lifecycle.v1", results(await pipeline.exec()));
    return rejections;
  };
}

/** fleet.driver.events.v1 (group analytics.fleet): the newest snapshot by aggregate version. */
export function createFleetHandler(deps: HandlerDeps) {
  return async function handleBatch(messages: StreamMessage[]): Promise<StreamRejection[]> {
    const rejections: StreamRejection[] = [];
    const pipeline = deps.redis.pipeline();
    let queued = 0;
    for (const message of messages) {
      const parsed = parseJson<EventEnvelope>(message, EventEnvelopeSchema);
      if (!parsed.ok) {
        rejections.push({ message, reason: parsed.reason });
        continue;
      }
      const event = parsed.value;
      if (event.eventType !== "DriverOnlineChanged" && event.eventType !== "DriverEligibilityChanged") continue;
      const payload = DriverPresencePayloadSchema.safeParse(event.payload);
      const at = Date.parse(event.occurredAt);
      if (!payload.success || payload.data.driverId !== event.aggregateId || !eventTime(deps, message.topic, at)) {
        rejections.push({ message, reason: "invalid_payload" });
        continue;
      }
      const online = payload.data.online && payload.data.eligibility === "ELIGIBLE";
      queue(pipeline, "anFleet", [KEYS.drivers, KEYS.seen("fleet", event.eventId)], [
        event.aggregateId,
        online ? 1 : 0,
        event.aggregateVersion,
        at,
        payload.data.category ?? "",
        SEEN_TTL_SECONDS,
      ]);
      queued++;
    }
    if (queued > 0) count(deps, "fleet.driver.events.v1", results(await pipeline.exec()));
    return rejections;
  };
}
