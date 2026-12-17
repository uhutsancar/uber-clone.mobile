import type { AdminRideDetail, AdminRideStats, AdminRideSummary, PersonalData } from "@uber-clone/service-kit";
import type { RetentionTask } from "@uber-clone/db";
import type pg from "pg";

import type { HistoryPosition } from "../application/history-cursor.ts";

const SUMMARY = `r.id, r.rider_id, r.assigned_driver_id, r.state, r.version::text AS version, r.region_id, r.category,
  r.amount_minor::text AS amount_minor, r.currency, r.payment_state, r.created_at, r.updated_at`;
const ENDED = "('COMPLETED','CANCELLED','NO_DRIVER_FOUND')";

const iso = (value: Date | null) => value?.toISOString() ?? null;

const toSummary = (row: Record<string, any>): AdminRideSummary => ({
  rideId: row.id,
  riderId: row.rider_id,
  driverId: row.assigned_driver_id,
  state: row.state,
  version: Number(row.version),
  regionId: row.region_id,
  category: row.category,
  amountMinor: Number(row.amount_minor),
  currency: row.currency,
  paymentState: row.payment_state,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});

export interface RideFilter {
  state?: string;
  riderId?: string;
  driverId?: string;
}

/** Newest first; `position` is the exact keyset position of each row. */
export async function listRides(pool: pg.Pool, filter: RideFilter, after: HistoryPosition | null, limit: number) {
  const { rows } = await pool.query(
    `SELECT ${SUMMARY}, to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS position
     FROM rides.rides r
     WHERE ($1::text IS NULL OR r.state = $1)
       AND ($2::uuid IS NULL OR r.rider_id = $2)
       AND ($3::uuid IS NULL OR r.assigned_driver_id = $3)
       AND ($4::timestamptz IS NULL OR (r.created_at, r.id) < ($4, $5::uuid))
     ORDER BY r.created_at DESC, r.id DESC LIMIT $6`,
    [filter.state ?? null, filter.riderId ?? null, filter.driverId ?? null, after?.position ?? null, after?.id ?? null, limit],
  );
  return rows.map((row) => ({ ride: toSummary(row), position: row.position as string }));
}

export async function rideDetail(pool: pg.Pool, rideId: string): Promise<AdminRideDetail | null> {
  const [ride, history, offers] = await Promise.all([
    pool.query(`SELECT ${SUMMARY}, r.completed_at, r.precise_location_erased_at FROM rides.rides r WHERE r.id = $1`, [rideId]),
    pool.query(
      `SELECT version::text AS version, from_state, to_state, actor_type, reason, occurred_at
       FROM rides.ride_state_history WHERE ride_id = $1 ORDER BY ride_state_history.version`,
      [rideId],
    ),
    pool.query("SELECT attempt_no, driver_id, state, created_at, responded_at FROM rides.ride_offers WHERE ride_id = $1 ORDER BY attempt_no", [rideId]),
  ]);
  const row = ride.rows[0];
  if (!row) return null;
  return {
    ...toSummary(row),
    completedAt: iso(row.completed_at),
    locationErasedAt: iso(row.precise_location_erased_at),
    history: history.rows.map((item) => ({
      version: Number(item.version),
      fromState: item.from_state,
      toState: item.to_state,
      actorType: item.actor_type,
      reason: item.reason,
      occurredAt: item.occurred_at.toISOString(),
    })),
    offers: offers.rows.map((item) => ({
      attemptNo: item.attempt_no,
      driverId: item.driver_id,
      state: item.state,
      createdAt: item.created_at.toISOString(),
      respondedAt: iso(item.responded_at),
    })),
  };
}

export async function rideStats(pool: pg.Pool): Promise<AdminRideStats> {
  const { rows } = await pool.query<{ state: string; ended: boolean; n: number }>(
    `SELECT state, state IN ${ENDED} AS ended, count(*)::int AS n FROM rides.rides
     WHERE state NOT IN ${ENDED} OR updated_at > now() - interval '24 hours'
     GROUP BY state`,
  );
  const pick = (ended: boolean) => Object.fromEntries(rows.filter((row) => row.ended === ended).map((row) => [row.state, row.n]));
  return { live: pick(false), endedLast24h: pick(true) };
}

const EXPORT_LIMIT = 5_000;

/** Everything this service stores about one person, as a rider and (with a driver id) as a driver. */
export async function personalData(pool: pg.Pool, userId: string, driverId: string | null): Promise<PersonalData> {
  const asRider = await pool.query(
    `SELECT id AS "rideId", state, category, pickup_lat AS "pickupLat", pickup_lon AS "pickupLon", pickup_address AS "pickupAddress",
            dropoff_lat AS "dropoffLat", dropoff_lon AS "dropoffLon", dropoff_address AS "dropoffAddress",
            amount_minor::text AS "amountMinor", currency, created_at AS "createdAt", completed_at AS "completedAt",
            precise_location_erased_at AS "locationErasedAt"
     FROM rides.rides WHERE rider_id = $1 ORDER BY created_at DESC LIMIT ${EXPORT_LIMIT}`,
    [userId],
  );
  // The rider's addresses are not the driver's personal data.
  const asDriver = driverId
    ? await pool.query(
        `SELECT id AS "rideId", state, category, amount_minor::text AS "amountMinor", currency, created_at AS "createdAt", completed_at AS "completedAt"
         FROM rides.rides WHERE assigned_driver_id = $1 ORDER BY created_at DESC LIMIT ${EXPORT_LIMIT}`,
        [driverId],
      )
    : { rows: [] };
  return { ridesAsRider: asRider.rows, ridesAsDriver: asDriver.rows };
}

/** Recorded once per deleted rider; the retention run erases the rides that have ended by then. */
export async function requestErasure(client: pg.ClientBase, riderId: string): Promise<void> {
  await client.query("INSERT INTO rides.erasure_requests (rider_id) VALUES ($1) ON CONFLICT DO NOTHING", [riderId]);
}

/** Exact locations are kept for 180 days (support, disputes) and then reduced to about 1 km without an address. */
export const RIDE_RETENTION: RetentionTask[] = [
  {
    name: "ride locations",
    sql: `UPDATE rides.rides SET
            pickup_lat = round(pickup_lat::numeric, 2), pickup_lon = round(pickup_lon::numeric, 2), pickup_address = NULL,
            dropoff_lat = round(dropoff_lat::numeric, 2), dropoff_lon = round(dropoff_lon::numeric, 2), dropoff_address = NULL,
            precise_location_erased_at = now()
          WHERE id IN (
            SELECT r.id FROM rides.rides r
            WHERE r.precise_location_erased_at IS NULL AND r.state IN ${ENDED}
              AND (r.created_at < now() - interval '180 days'
                   OR EXISTS (SELECT 1 FROM rides.erasure_requests e WHERE e.rider_id = r.rider_id))
            LIMIT $1 FOR UPDATE SKIP LOCKED)`,
  },
  {
    name: "idempotency keys",
    sql: `DELETE FROM rides.idempotency_requests WHERE (actor_id, operation, idempotency_key) IN (
            SELECT actor_id, operation, idempotency_key FROM rides.idempotency_requests
            WHERE expires_at < now() - interval '1 day' LIMIT $1)`,
  },
];
