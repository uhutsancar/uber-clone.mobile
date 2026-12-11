import { DriverPresencePayloadSchema, GpsTelemetrySchema, type EventEnvelope, type GpsTelemetry } from "@uber-clone/contracts";
import { PermanentEventError, type StreamMessage, type StreamRejection } from "@uber-clone/kafka";
import type pg from "pg";
import { z } from "zod";

import type { LiveIndex } from "./live-index.ts";
import * as repo from "./repository.ts";

/**
 * location.gps.v1 -> Redis live index (group location.live-projection). One
 * partition's batch is coalesced to the newest fix per driver (latest-only;
 * a mock-provider signal of a skipped fix is kept), applied in one pipeline,
 * then the due snapshots and new risk flags go to PostgreSQL in two
 * statements. A replay is harmless: the sequence guard answers "stale".
 */
export function createGpsProjection(deps: { pool: pg.Pool; index: LiveIndex }) {
  return async function handleBatch(messages: StreamMessage[]): Promise<StreamRejection[]> {
    const rejections: StreamRejection[] = [];
    const newest = new Map<string, GpsTelemetry>();
    for (const message of messages) {
      let fix: GpsTelemetry;
      try {
        const parsed = GpsTelemetrySchema.safeParse(JSON.parse(message.value?.toString("utf8") ?? "null"));
        if (!parsed.success || parsed.data.driverId !== message.key?.toString("utf8")) {
          rejections.push({ message, reason: "invalid_telemetry" });
          continue;
        }
        fix = parsed.data;
      } catch {
        rejections.push({ message, reason: "invalid_json" });
        continue;
      }
      const previous = newest.get(fix.driverId);
      if (!previous) {
        newest.set(fix.driverId, fix);
        continue;
      }
      const newer =
        fix.sessionGeneration > previous.sessionGeneration ||
        (fix.sessionGeneration === previous.sessionGeneration && fix.sequence > previous.sequence);
      const keep = newer ? fix : previous;
      const sameSession = fix.sessionGeneration === previous.sessionGeneration;
      newest.set(fix.driverId, { ...keep, mocked: keep.mocked || (sameSession && (fix.mocked || previous.mocked)) });
    }

    const outcomes = await deps.index.applyFixes([...newest.values()]);
    const snapshots = outcomes
      .filter((outcome) => outcome.status === "applied" && outcome.snapshotDue && outcome.fix.regionId !== null)
      .map((outcome) => outcome.fix as GpsTelemetry & { regionId: string });
    const risks = outcomes
      .filter((outcome) => outcome.status === "applied" && outcome.newRisk)
      .map((outcome) => ({ driverId: outcome.fix.driverId, sessionId: outcome.fix.sessionId, reason: outcome.newRisk! }));
    await repo.upsertSnapshots(deps.pool, snapshots);
    await repo.recordRisks(deps.pool, risks);
    return rejections;
  };
}

/** fleet.driver.events.v1 -> location.driver_presence, then Redis (inbox transaction, group location.fleet-presence). */
export function createFleetPresenceHandler(deps: { index: LiveIndex }) {
  return async function handle(client: pg.PoolClient, event: EventEnvelope) {
    if (event.producer !== "driver-service" || event.aggregateType !== "driver") throw new PermanentEventError("unexpected_producer");
    const parsed = DriverPresencePayloadSchema.safeParse(event.payload);
    if (!parsed.success || parsed.data.driverId !== event.aggregateId) throw new PermanentEventError("invalid_payload");
    const row = await repo.applyFleetSnapshot(client, parsed.data, event.aggregateVersion);
    // Written before the inbox commit: a rollback replays the same versioned row, so Redis never gets ahead of a different state.
    if (row) await deps.index.applyPresence([row]);
  };
}

const RideHoldPayloadSchema = z.object({ rideId: z.uuid(), driverId: z.uuid().optional() });

/** Ride events that put a driver on (or keep it on) a ride. */
const HOLDING = new Set(["DriverReserved", "DriverAssigned", "DriverArriving", "DriverArrived", "RideStarted"]);
/** Ride events that end a hold. */
const RELEASING = new Set(["OfferReleased", "RideCompleted", "RideCancelled", "NoDriverFound"]);

/**
 * rides.lifecycle.v1 -> busy/free of drivers (group location.ride-presence).
 * A busy driver leaves the GEO index at once; the ride service's unique
 * active assignment stays the guarantee against double booking.
 */
export function createRideHoldHandler(deps: { index: LiveIndex }) {
  return async function handle(client: pg.PoolClient, event: EventEnvelope) {
    const holding = HOLDING.has(event.eventType);
    if (!holding && !RELEASING.has(event.eventType)) return;
    if (event.producer !== "ride-service" || event.aggregateType !== "ride") throw new PermanentEventError("unexpected_producer");
    const parsed = RideHoldPayloadSchema.safeParse(event.payload);
    if (!parsed.success || parsed.data.rideId !== event.aggregateId) throw new PermanentEventError("invalid_payload");
    if (holding && !parsed.data.driverId) throw new PermanentEventError("missing_driver");
    const drivers = await repo.applyRideHold(client, {
      rideId: parsed.data.rideId,
      driverId: parsed.data.driverId ?? null,
      rideVersion: event.aggregateVersion,
      active: holding,
    });
    const changed: repo.PresenceRow[] = [];
    for (const driverId of drivers) {
      const row = await repo.refreshBusy(client, driverId);
      if (row) changed.push(row);
    }
    await deps.index.applyPresence(changed);
  };
}
