import { metrics } from "@opentelemetry/api";
import type { EventEnvelope } from "@uber-clone/contracts";
import type { RetentionTask } from "@uber-clone/db";
import { PermanentEventError } from "@uber-clone/kafka";
import type pg from "pg";
import { z } from "zod";

/** Dispatch job transitions (state, reason): match rate, retries and exhaustion on dashboards. */
const transitions = metrics.getMeter("marketplace").createCounter("dispatch.job.transitions", { description: "Dispatch job state changes by reason" });
/** Reasons are codes (no ids); anything unusual is bucketed so the label set stays small. */
const reasonLabel = (reason: string | null) => (reason === null ? "none" : /^[a-z_]{1,40}$/.test(reason) ? reason : "other");

/** A claimed dispatch job (dispatch.dispatch_jobs), leased to one worker. */
export interface ClaimedJob {
  rideId: string;
  regionId: string | null;
  category: string | null;
  pickup: { lat: number; lon: number } | null;
  currentOfferId: string | null;
  triedDriverIds: string[];
  offersMade: number;
  attempt: number;
  leaseToken: string;
  pastDeadline: boolean;
}

const RequestedPayloadSchema = z.object({ rideId: z.uuid(), category: z.string().min(1), regionId: z.string().min(1) });
const OfferPayloadSchema = z.object({ rideId: z.uuid(), offerId: z.uuid().optional() });

/**
 * rides.lifecycle.v1 -> durable jobs (inbox transaction, group
 * dispatch.ride-requests). RideRequested creates the job once (ride_id is
 * the key, a replay inserts nothing); the other events only move a live job.
 */
export function createDispatchEventHandler(deps: { searchDeadlineSec: number }) {
  return async function handle(client: pg.PoolClient, event: EventEnvelope) {
    if (event.producer !== "ride-service" || event.aggregateType !== "ride") throw new PermanentEventError("unexpected_producer");
    const rideId = event.aggregateId;
    switch (event.eventType) {
      case "RideRequested": {
        const parsed = RequestedPayloadSchema.safeParse(event.payload);
        if (!parsed.success || parsed.data.rideId !== rideId) throw new PermanentEventError("invalid_payload");
        await client.query(
          `INSERT INTO dispatch.dispatch_jobs (ride_id, state, region_id, category, expires_at)
           VALUES ($1, 'PENDING', $2, $3, now() + make_interval(secs => $4))
           ON CONFLICT (ride_id) DO NOTHING`,
          [rideId, parsed.data.regionId, parsed.data.category, deps.searchDeadlineSec],
        );
        return;
      }
      case "OfferReleased": {
        const parsed = OfferPayloadSchema.safeParse(event.payload);
        if (!parsed.success || parsed.data.rideId !== rideId) throw new PermanentEventError("invalid_payload");
        // The declined or expired offer is over: search the next driver now (not at the reconcile time).
        await client.query(
          `UPDATE dispatch.dispatch_jobs SET state = 'RETRY', next_run_at = now(), current_offer_id = NULL, current_driver_id = NULL,
                  version = version + 1, updated_at = now()
           WHERE ride_id = $1 AND state = 'OFFERED' AND current_offer_id = $2`,
          [rideId, parsed.data.offerId ?? null],
        );
        return;
      }
      case "DriverAssigned":
        await finish(client, rideId, "ASSIGNED");
        return;
      case "RideCancelled":
        await finish(client, rideId, "CANCELED");
        return;
      case "NoDriverFound":
        await finish(client, rideId, "EXHAUSTED");
        return;
      default:
        return;
    }
  };
}

async function finish(client: pg.ClientBase, rideId: string, state: "ASSIGNED" | "CANCELED" | "EXHAUSTED") {
  await client.query(
    `UPDATE dispatch.dispatch_jobs SET state = $2, lease_token = NULL, lease_until = NULL, version = version + 1, updated_at = now()
     WHERE ride_id = $1 AND state NOT IN ('ASSIGNED','CANCELED','EXHAUSTED')`,
    [rideId, state],
  );
}

/**
 * Claims due jobs with FOR UPDATE SKIP LOCKED: each job goes to one worker,
 * and a crashed worker's job is due again when its lease (next_run_at) ends.
 */
export async function claimDue(pool: pg.Pool, limit: number, leaseSec: number): Promise<ClaimedJob[]> {
  const { rows } = await pool.query(
    `WITH due AS (
       SELECT ride_id FROM dispatch.dispatch_jobs
       WHERE state IN ('PENDING','RETRY','RUNNING','OFFERED') AND next_run_at <= now()
       ORDER BY next_run_at
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     )
     UPDATE dispatch.dispatch_jobs j SET
       state = 'RUNNING', lease_token = gen_random_uuid(), lease_until = now() + make_interval(secs => $2),
       next_run_at = now() + make_interval(secs => $2), attempt = j.attempt + 1, version = j.version + 1, updated_at = now()
     FROM due WHERE j.ride_id = due.ride_id
     RETURNING j.ride_id, j.region_id, j.category, j.pickup_lat, j.pickup_lon, j.current_offer_id, j.tried_driver_ids,
               j.offers_made, j.attempt, j.lease_token, j.expires_at <= now() AS past_deadline`,
    [limit, leaseSec],
  );
  return rows.map((row) => ({
    rideId: row.ride_id,
    regionId: row.region_id,
    category: row.category,
    pickup: row.pickup_lat === null ? null : { lat: row.pickup_lat, lon: row.pickup_lon },
    currentOfferId: row.current_offer_id,
    triedDriverIds: row.tried_driver_ids,
    offersMade: row.offers_made,
    attempt: row.attempt,
    leaseToken: row.lease_token,
    pastDeadline: row.past_deadline,
  }));
}

/** Every write of a worker is fenced by its lease token: a reclaimed job ignores the old worker. */
export async function savePickup(pool: pg.Pool, job: ClaimedJob, pickup: { lat: number; lon: number }, regionId: string, category: string) {
  await pool.query(
    `UPDATE dispatch.dispatch_jobs SET pickup_lat = $3, pickup_lon = $4, region_id = $5, category = $6, updated_at = now()
     WHERE ride_id = $1 AND lease_token = $2`,
    [job.rideId, job.leaseToken, pickup.lat, pickup.lon, regionId, category],
  );
}

export async function markOffered(pool: pg.Pool, job: ClaimedJob, offer: { offerId: string; driverId: string; reconcileAt: Date }) {
  transitions.add(1, { state: "OFFERED", reason: "none" });
  const { rowCount } = await pool.query(
    `UPDATE dispatch.dispatch_jobs SET state = 'OFFERED', current_offer_id = $3, current_driver_id = $4,
       tried_driver_ids = array_append(tried_driver_ids, $4::uuid), offers_made = offers_made + 1, next_run_at = $5,
       lease_token = NULL, lease_until = NULL, last_error = NULL, version = version + 1, updated_at = now()
     WHERE ride_id = $1 AND lease_token = $2`,
    [job.rideId, job.leaseToken, offer.offerId, offer.driverId, offer.reconcileAt],
  );
  return rowCount === 1;
}

/** Waits for a pending offer of the ride (found by reconciliation) without making a new one. */
export async function markWaiting(pool: pg.Pool, job: ClaimedJob, recheckAt: Date) {
  await pool.query(
    `UPDATE dispatch.dispatch_jobs SET state = 'OFFERED', next_run_at = $3, lease_token = NULL, lease_until = NULL, version = version + 1, updated_at = now()
     WHERE ride_id = $1 AND lease_token = $2`,
    [job.rideId, job.leaseToken, recheckAt],
  );
}

export async function markRetry(pool: pg.Pool, job: ClaimedJob, delayMs: number, error: string | null) {
  transitions.add(1, { state: "RETRY", reason: reasonLabel(error) });
  await pool.query(
    `UPDATE dispatch.dispatch_jobs SET state = 'RETRY', next_run_at = now() + make_interval(secs => $3), last_error = $4,
       lease_token = NULL, lease_until = NULL, version = version + 1, updated_at = now()
     WHERE ride_id = $1 AND lease_token = $2`,
    [job.rideId, job.leaseToken, delayMs / 1000, error?.slice(0, 200) ?? null],
  );
}

export async function markFinished(pool: pg.Pool, job: ClaimedJob, state: "ASSIGNED" | "CANCELED" | "EXHAUSTED", error: string | null = null) {
  transitions.add(1, { state, reason: reasonLabel(error) });
  await pool.query(
    `UPDATE dispatch.dispatch_jobs SET state = $3, last_error = $4, lease_token = NULL, lease_until = NULL, version = version + 1, updated_at = now()
     WHERE ride_id = $1 AND lease_token = $2`,
    [job.rideId, job.leaseToken, state, error?.slice(0, 200) ?? null],
  );
}

/** A finished dispatch job still holds the exact pickup. */
export const DISPATCH_RETENTION: RetentionTask[] = [
  {
    name: "finished dispatch jobs",
    sql: `DELETE FROM dispatch.dispatch_jobs WHERE ride_id IN (
            SELECT ride_id FROM dispatch.dispatch_jobs
            WHERE state IN ('ASSIGNED','EXHAUSTED','CANCELED') AND updated_at < now() - interval '7 days' LIMIT $1)`,
  },
];
