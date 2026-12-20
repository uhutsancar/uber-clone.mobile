import type { InternalQuote } from "@uber-clone/service-kit";
import type pg from "pg";

import type { PaymentState } from "@uber-clone/contracts";

import type { ActorType, RideState } from "../domain/ride.ts";

type Db = pg.Pool | pg.ClientBase;

export interface RideRecord {
  id: string;
  riderId: string;
  quoteId: string;
  state: RideState;
  version: number;
  regionId: string;
  category: string;
  pickup: { lat: number; lon: number; address: string | null };
  dropoff: { lat: number; lon: number; address: string | null };
  assignedDriverId: string | null;
  amountMinor: number;
  currency: string;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
  /** created_at in UTC with microseconds: the exact keyset position for history pagination. */
  position: string;
  /** Projection of the payment service's state (payments.lifecycle.v1); null until the first payment event. */
  payment: { id: string; state: PaymentState; version: number; authorizedUntil: Date | null } | null;
  /** When the paid ride entered SEARCHING (start of the dispatch deadline). */
  searchStartedAt: Date | null;
}

const COLUMNS = `id, rider_id, quote_id, state, version::text AS version, region_id, category,
  pickup_lat, pickup_lon, pickup_address, dropoff_lat, dropoff_lon, dropoff_address, assigned_driver_id,
  amount_minor::text AS amount_minor, currency, created_at, updated_at, completed_at,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS position,
  payment_id, payment_state, payment_version::text AS payment_version, payment_authorized_until, search_started_at`;

const toRide = (row: Record<string, any>): RideRecord => ({
  id: row.id,
  riderId: row.rider_id,
  quoteId: row.quote_id,
  state: row.state,
  version: Number(row.version),
  regionId: row.region_id,
  category: row.category,
  pickup: { lat: row.pickup_lat, lon: row.pickup_lon, address: row.pickup_address },
  dropoff: { lat: row.dropoff_lat, lon: row.dropoff_lon, address: row.dropoff_address },
  assignedDriverId: row.assigned_driver_id,
  amountMinor: Number(row.amount_minor),
  currency: row.currency,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  completedAt: row.completed_at,
  position: row.position,
  payment: row.payment_id
    ? { id: row.payment_id, state: row.payment_state, version: Number(row.payment_version), authorizedUntil: row.payment_authorized_until }
    : null,
  searchStartedAt: row.search_started_at,
});

/** `forUpdate` serialises every command on one ride (row lock, then version check). */
export async function findRide(db: Db, rideId: string, forUpdate = false): Promise<RideRecord | null> {
  const { rows } = await db.query(`SELECT ${COLUMNS} FROM rides.rides WHERE id = $1 ${forUpdate ? "FOR UPDATE" : ""}`, [rideId]);
  return rows[0] ? toRide(rows[0]) : null;
}

/** Everything but the rider comes from the quote; the quote id is unique, so a quote books one ride only. */
export async function insertRide(client: pg.ClientBase, riderId: string, quote: InternalQuote): Promise<RideRecord> {
  const { rows } = await client.query(
    `INSERT INTO rides.rides
       (rider_id, quote_id, state, region_id, category, pickup_lat, pickup_lon, pickup_address,
        dropoff_lat, dropoff_lon, dropoff_address, amount_minor, currency)
     VALUES ($1, $2, 'AWAITING_PAYMENT', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING ${COLUMNS}`,
    [
      riderId,
      quote.quoteId,
      quote.regionId,
      quote.category,
      quote.pickup.lat,
      quote.pickup.lon,
      quote.pickup.address,
      quote.dropoff.lat,
      quote.dropoff.lon,
      quote.dropoff.address,
      quote.amountMinor,
      quote.currency,
    ],
  );
  return toRide(rows[0]!);
}

/** Newest first, strictly after the cursor position; fetch limit + 1 to know whether a next page exists. */
export async function listForRider(
  db: Db,
  riderId: string,
  after: { position: string; id: string } | null,
  limit: number,
): Promise<RideRecord[]> {
  const { rows } = after
    ? await db.query(
        `SELECT ${COLUMNS} FROM rides.rides
         WHERE rider_id = $1 AND (created_at, id) < ($2::timestamptz, $3::uuid)
         ORDER BY created_at DESC, id DESC LIMIT $4`,
        [riderId, after.position, after.id, limit],
      )
    : await db.query(`SELECT ${COLUMNS} FROM rides.rides WHERE rider_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`, [
        riderId,
        limit,
      ]);
  return rows.map(toRide);
}

export interface MonthStats {
  month: string;
  trips: number;
  completed: number;
  spent: { currency: string; amountMinor: number }[];
}

/**
 * Trips per calendar month in the rider's time zone, oldest first, with empty
 * months included, and the charged (captured) amount per currency. An unknown
 * time zone is a Postgres 22023 error, which the caller reports as invalid input.
 */
export async function monthlyStats(db: Db, riderId: string, months: number, timeZone: string): Promise<MonthStats[]> {
  const window = `WITH bounds AS (SELECT date_trunc('month', now() AT TIME ZONE $3) AS last),
       months AS (SELECT generate_series((SELECT last FROM bounds) - make_interval(months => $2::int - 1), (SELECT last FROM bounds), interval '1 month') AS month),
       since AS (SELECT (min(month) AT TIME ZONE $3) AS at FROM months)`;
  const counts = await db.query<{ month: string; trips: number; completed: number }>(
    `${window}
     SELECT to_char(m.month, 'YYYY-MM') AS month,
            count(r.id)::int AS trips,
            (count(r.id) FILTER (WHERE r.state = 'COMPLETED'))::int AS completed
       FROM months m
       LEFT JOIN rides.rides r
         ON r.rider_id = $1 AND r.created_at >= (SELECT at FROM since)
        AND date_trunc('month', r.created_at AT TIME ZONE $3) = m.month
      GROUP BY m.month ORDER BY m.month`,
    [riderId, months, timeZone],
  );
  const spent = await db.query<{ month: string; currency: string; amount: string }>(
    `${window}
     SELECT to_char(date_trunc('month', created_at AT TIME ZONE $3), 'YYYY-MM') AS month, currency, sum(amount_minor)::text AS amount
       FROM rides.rides
      WHERE rider_id = $1 AND payment_state = 'CAPTURED' AND created_at >= (SELECT at FROM since)
      GROUP BY 1, 2`,
    [riderId, months, timeZone],
  );
  return counts.rows.map((row) => ({
    month: row.month,
    trips: row.trips,
    completed: row.completed,
    spent: spent.rows
      .filter((item) => item.month === row.month)
      .map((item) => ({ currency: item.currency.trim(), amountMinor: Number(item.amount) })),
  }));
}

/** Applies only to the version the caller decided on; null when the ride has moved since (it was read without its row lock). */
export async function transition(
  client: pg.ClientBase,
  ride: Pick<RideRecord, "id" | "version">,
  to: RideState,
  assignedDriverId?: string,
): Promise<RideRecord | null> {
  const { rows } = await client.query(
    `UPDATE rides.rides
     SET state = $2, version = version + 1, updated_at = now(),
         assigned_driver_id = COALESCE($3, assigned_driver_id),
         search_started_at = CASE WHEN $2 = 'SEARCHING' AND search_started_at IS NULL THEN now() ELSE search_started_at END,
         completed_at = CASE WHEN $2 = 'COMPLETED' THEN now() ELSE completed_at END
     WHERE id = $1 AND version = $4 RETURNING ${COLUMNS}`,
    [ride.id, to, assignedDriverId ?? null, ride.version],
  );
  return rows[0] ? toRide(rows[0]) : null;
}

/**
 * Stores the payment projection only if the event is newer than the stored
 * one (payment aggregate version), so a redelivered or reordered payment
 * event never rolls the projection back. false = stale event.
 */
export async function updatePaymentProjection(
  client: pg.ClientBase,
  rideId: string,
  payment: { id: string; state: PaymentState; version: number; authorizedUntil: string | null },
): Promise<boolean> {
  const { rowCount } = await client.query(
    `UPDATE rides.rides
     SET payment_id = $2, payment_state = $3, payment_version = $4, payment_authorized_until = $5, updated_at = now()
     WHERE id = $1 AND (payment_version IS NULL OR payment_version < $4)`,
    [rideId, payment.id, payment.state, payment.version, payment.authorizedUntil],
  );
  return rowCount === 1;
}

/** Rides still waiting for their payment after the window, locked for the sweeper (other replicas skip them). */
export async function lockUnpaidRides(client: pg.ClientBase, windowSeconds: number, limit: number): Promise<RideRecord[]> {
  const { rows } = await client.query(
    `SELECT ${COLUMNS} FROM rides.rides
     WHERE state = 'AWAITING_PAYMENT' AND created_at < now() - make_interval(secs => $1)
     ORDER BY created_at LIMIT $2
     FOR UPDATE SKIP LOCKED`,
    [windowSeconds, limit],
  );
  return rows.map(toRide);
}

export async function appendHistory(
  client: pg.ClientBase,
  ride: RideRecord,
  from: RideState | null,
  actor: { type: ActorType; id?: string },
  reason?: string,
) {
  await client.query(
    `INSERT INTO rides.ride_state_history (ride_id, version, from_state, to_state, actor_type, actor_id, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [ride.id, ride.version, from, ride.state, actor.type, actor.id ?? null, reason ?? null],
  );
}

// --- Idempotency-Key (rides.idempotency_requests) ---

export interface IdempotencyRecord {
  requestHash: string;
  status: "IN_PROGRESS" | "COMPLETED" | "FAILED";
  responseStatus: number | null;
  resourceId: string | null;
}

export async function findIdempotency(db: Db, actorId: string, operation: string, key: string): Promise<IdempotencyRecord | null> {
  const { rows } = await db.query(
    `SELECT request_hash, status, response_status, resource_id FROM rides.idempotency_requests
     WHERE actor_id = $1 AND operation = $2 AND idempotency_key = $3 AND expires_at > now()`,
    [actorId, operation, key],
  );
  const row = rows[0];
  return row ? { requestHash: row.request_hash, status: row.status, responseStatus: row.response_status, resourceId: row.resource_id } : null;
}

/**
 * Takes the key for this transaction. A concurrent request with the same key
 * waits on the primary key until this transaction ends, then sees the stored
 * result. An expired record is replaced. false = the key is already used.
 */
export async function claimIdempotency(
  client: pg.ClientBase,
  actorId: string,
  operation: string,
  key: string,
  requestHash: string,
): Promise<boolean> {
  const { rowCount } = await client.query(
    `INSERT INTO rides.idempotency_requests (actor_id, operation, idempotency_key, request_hash, expires_at)
     VALUES ($1, $2, $3, $4, now() + interval '24 hours')
     ON CONFLICT (actor_id, operation, idempotency_key) DO UPDATE
       SET request_hash = EXCLUDED.request_hash, status = 'IN_PROGRESS', response_status = NULL, resource_id = NULL,
           created_at = now(), expires_at = EXCLUDED.expires_at
       WHERE rides.idempotency_requests.expires_at <= now()`,
    [actorId, operation, key, requestHash],
  );
  return rowCount === 1;
}

export async function completeIdempotency(
  client: pg.ClientBase,
  actorId: string,
  operation: string,
  key: string,
  responseStatus: number,
  resourceId: string,
) {
  await client.query(
    `UPDATE rides.idempotency_requests SET status = 'COMPLETED', response_status = $4, resource_id = $5
     WHERE actor_id = $1 AND operation = $2 AND idempotency_key = $3`,
    [actorId, operation, key, responseStatus, resourceId],
  );
}

// --- Offers and the active assignment (one per driver, one per rider) ---

export interface OfferRecord {
  id: string;
  rideId: string;
  driverId: string;
  state: "PENDING" | "ACCEPTED" | "DECLINED" | "EXPIRED" | "CANCELLED";
  expiresAt: Date;
  /** Evaluated with the database clock. */
  expired: boolean;
  pickupEtaSec: number | null;
  pickupDistanceM: number | null;
}

export interface PickupEstimate {
  pickupEtaSec: number | null;
  pickupDistanceM: number | null;
}

export async function findOffer(db: Db, offerId: string, forUpdate = false): Promise<OfferRecord | null> {
  const { rows } = await db.query(
    `SELECT id, ride_id, driver_id, state, expires_at, expires_at <= now() AS expired, pickup_eta_sec, pickup_distance_m
     FROM rides.ride_offers WHERE id = $1 ${forUpdate ? "FOR UPDATE" : ""}`,
    [offerId],
  );
  const row = rows[0];
  return row
    ? {
        id: row.id,
        rideId: row.ride_id,
        driverId: row.driver_id,
        state: row.state,
        expiresAt: row.expires_at,
        expired: row.expired,
        pickupEtaSec: row.pickup_eta_sec,
        pickupDistanceM: row.pickup_distance_m,
      }
    : null;
}

export async function insertOffer(client: pg.ClientBase, rideId: string, driverId: string, ttlSeconds: number, estimate: PickupEstimate) {
  const { rows } = await client.query<{ id: string; expires_at: Date }>(
    `INSERT INTO rides.ride_offers (ride_id, attempt_no, driver_id, expires_at, pickup_eta_sec, pickup_distance_m)
     VALUES ($1, (SELECT COALESCE(max(attempt_no), 0) + 1 FROM rides.ride_offers WHERE ride_id = $1), $2,
             now() + make_interval(secs => $3), $4, $5)
     RETURNING id, expires_at`,
    [rideId, driverId, ttlSeconds, estimate.pickupEtaSec, estimate.pickupDistanceM],
  );
  return { offerId: rows[0]!.id, expiresAt: rows[0]!.expires_at };
}

export async function setOfferState(client: pg.ClientBase, offerId: string, state: OfferRecord["state"]) {
  await client.query("UPDATE rides.ride_offers SET state = $2, responded_at = now() WHERE id = $1", [offerId, state]);
}

export async function cancelPendingOffers(client: pg.ClientBase, rideId: string) {
  await client.query(
    "UPDATE rides.ride_offers SET state = 'CANCELLED', responded_at = now() WHERE ride_id = $1 AND state = 'PENDING'",
    [rideId],
  );
}

/** Fails with unique_violation (23505) when the driver already holds another live ride. */
export async function insertAssignment(
  client: pg.ClientBase,
  input: { rideId: string; driverId: string; riderId: string; offerId: string; leaseUntil: Date; fencingToken: number },
) {
  await client.query(
    `INSERT INTO rides.active_assignments (ride_id, driver_id, rider_id, offer_id, state, lease_until, fencing_token)
     VALUES ($1, $2, $3, $4, 'HELD', $5, $6)`,
    [input.rideId, input.driverId, input.riderId, input.offerId, input.leaseUntil, input.fencingToken],
  );
}

export async function findAssignment(db: Db, rideId: string) {
  const { rows } = await db.query<{ offer_id: string; driver_id: string; state: string; fencing_token: string }>(
    "SELECT offer_id, driver_id, state, fencing_token::text AS fencing_token FROM rides.active_assignments WHERE ride_id = $1",
    [rideId],
  );
  const row = rows[0];
  return row ? { offerId: row.offer_id, driverId: row.driver_id, state: row.state, fencingToken: Number(row.fencing_token) } : null;
}

// --- Driver-side reads and the durable sweepers ---

/** The driver's live hold (at most one: active_assignments.driver_id is unique). */
export async function findDriverAssignment(db: Db, driverId: string) {
  const { rows } = await db.query<{ ride_id: string; offer_id: string; state: string; fencing_token: string }>(
    "SELECT ride_id, offer_id, state, fencing_token::text AS fencing_token FROM rides.active_assignments WHERE driver_id = $1",
    [driverId],
  );
  const row = rows[0];
  return row ? { rideId: row.ride_id, offerId: row.offer_id, state: row.state, fencingToken: Number(row.fencing_token) } : null;
}

/** The driver's trips, newest first (keyset over created_at, id). */
export async function listForDriver(
  db: Db,
  driverId: string,
  after: { position: string; id: string } | null,
  limit: number,
): Promise<RideRecord[]> {
  const { rows } = after
    ? await db.query(
        `SELECT ${COLUMNS} FROM rides.rides
         WHERE assigned_driver_id = $1 AND (created_at, id) < ($2::timestamptz, $3::uuid)
         ORDER BY created_at DESC, id DESC LIMIT $4`,
        [driverId, after.position, after.id, limit],
      )
    : await db.query(
        `SELECT ${COLUMNS} FROM rides.rides WHERE assigned_driver_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
        [driverId, limit],
      );
  return rows.map(toRide);
}

/** Pending offers whose expiry passed (database clock). Each is then expired under the ride lock. */
export async function dueOfferIds(db: Db, limit: number): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    "SELECT id FROM rides.ride_offers WHERE state = 'PENDING' AND expires_at <= now() ORDER BY expires_at LIMIT $1",
    [limit],
  );
  return rows.map((row) => row.id);
}

/** Rides still searching after the deadline (backstop of the dispatcher's own deadline). */
export async function overdueSearchIds(db: Db, deadlineSeconds: number, limit: number): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM rides.rides
     WHERE state IN ('SEARCHING','OFFERED') AND search_started_at < now() - make_interval(secs => $1)
     ORDER BY search_started_at LIMIT $2`,
    [deadlineSeconds, limit],
  );
  return rows.map((row) => row.id);
}

export async function updateAssignment(client: pg.ClientBase, rideId: string, state: "ACCEPTED" | "IN_PROGRESS", fencingToken: number) {
  await client.query(
    "UPDATE rides.active_assignments SET state = $2, lease_until = NULL, fencing_token = $3 WHERE ride_id = $1",
    [rideId, state, fencingToken],
  );
}

export async function releaseAssignment(client: pg.ClientBase, rideId: string) {
  await client.query("DELETE FROM rides.active_assignments WHERE ride_id = $1", [rideId]);
}

// --- Driver availability projection (fleet.driver.events.v1) ---

/** Stores a newer fleet snapshot of the driver. False when the event is not newer than the stored one. */
export async function upsertDriverAvailability(
  client: pg.ClientBase,
  input: { driverId: string; eligible: boolean; online: boolean; sourceVersion: number },
): Promise<boolean> {
  const { rowCount } = await client.query(
    `INSERT INTO rides.driver_availability (driver_id, eligible, online, source_version)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (driver_id) DO UPDATE
       SET eligible = EXCLUDED.eligible, online = EXCLUDED.online, source_version = EXCLUDED.source_version, updated_at = now()
       WHERE rides.driver_availability.source_version < EXCLUDED.source_version`,
    [input.driverId, input.eligible, input.online, input.sourceVersion],
  );
  return rowCount === 1;
}

/** The projected availability, or null when no fleet event of the driver has arrived yet. */
export async function findDriverAvailability(db: Db, driverId: string): Promise<{ eligible: boolean; online: boolean } | null> {
  const { rows } = await db.query<{ eligible: boolean; online: boolean }>(
    "SELECT eligible, online FROM rides.driver_availability WHERE driver_id = $1",
    [driverId],
  );
  return rows[0] ?? null;
}
