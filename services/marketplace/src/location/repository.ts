import type { DriverPresencePayload, GpsTelemetry } from "@uber-clone/contracts";
import type { RetentionTask } from "@uber-clone/db";
import type { ServiceZoneInput } from "@uber-clone/geo";
import type pg from "pg";

type Db = pg.Pool | pg.PoolClient;

/** location.driver_presence: the availability projection (authority of the Redis presence fields). */
export interface PresenceRow {
  driverId: string;
  eligibility: string;
  online: boolean;
  sessionId: string | null;
  sessionGeneration: number;
  category: string | null;
  presenceVersion: number;
  busyRideId: string | null;
  idleSince: Date;
}

const PRESENCE_COLUMNS =
  "driver_id, eligibility, online, session_id, session_generation::text, category, presence_version::text, busy_ride_id, idle_since";

function toPresence(row: Record<string, unknown>): PresenceRow {
  return {
    driverId: row.driver_id as string,
    eligibility: row.eligibility as string,
    online: row.online as boolean,
    sessionId: row.session_id as string | null,
    sessionGeneration: Number(row.session_generation),
    category: row.category as string | null,
    presenceVersion: Number(row.presence_version),
    busyRideId: row.busy_ride_id as string | null,
    idleSince: row.idle_since as Date,
  };
}

export async function findPresence(db: Db, driverIds: string[]): Promise<PresenceRow[]> {
  if (driverIds.length === 0) return [];
  const { rows } = await db.query(`SELECT ${PRESENCE_COLUMNS} FROM location.driver_presence WHERE driver_id = ANY($1::uuid[])`, [driverIds]);
  return rows.map(toPresence);
}

/** Risk reason of each driver's current session, if any (one per driver is enough to keep it unmatched). */
export async function currentRisks(db: Db, drivers: { driverId: string; sessionId: string | null }[]): Promise<Map<string, string>> {
  const withSession = drivers.filter((driver) => driver.sessionId);
  if (withSession.length === 0) return new Map();
  const { rows } = await db.query<{ driver_id: string; reason: string }>(
    `SELECT DISTINCT ON (r.driver_id) r.driver_id, r.reason
     FROM location.driver_risk_events r
     JOIN unnest($1::uuid[], $2::uuid[]) AS s(driver_id, session_id) ON r.driver_id = s.driver_id AND r.session_id = s.session_id
     ORDER BY r.driver_id, r.first_seen`,
    [withSession.map((driver) => driver.driverId), withSession.map((driver) => driver.sessionId)],
  );
  return new Map(rows.map((row) => [row.driver_id, row.reason]));
}

/**
 * Applies a fleet snapshot (DriverOnlineChanged / DriverEligibilityChanged) if
 * it is newer than the one applied. Returns the new row, or null for an older
 * or replayed version. A new row takes its busy ride from the hold table.
 */
export async function applyFleetSnapshot(client: pg.PoolClient, payload: DriverPresencePayload, fleetVersion: number): Promise<PresenceRow | null> {
  const { rows } = await client.query(
    `INSERT INTO location.driver_presence AS p
       (driver_id, eligibility, online, session_id, session_generation, category, seats, fleet_version, busy_ride_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
             (SELECT ride_id FROM location.driver_ride_holds WHERE driver_id = $1 AND active ORDER BY ride_version DESC LIMIT 1))
     ON CONFLICT (driver_id) DO UPDATE SET
       eligibility = EXCLUDED.eligibility,
       online = EXCLUDED.online,
       session_id = EXCLUDED.session_id,
       session_generation = EXCLUDED.session_generation,
       category = EXCLUDED.category,
       seats = EXCLUDED.seats,
       fleet_version = EXCLUDED.fleet_version,
       presence_version = p.presence_version + 1,
       idle_since = CASE WHEN NOT p.online AND EXCLUDED.online THEN now() ELSE p.idle_since END,
       updated_at = now()
     WHERE p.fleet_version < EXCLUDED.fleet_version
     RETURNING ${PRESENCE_COLUMNS}`,
    [
      payload.driverId,
      payload.eligibility,
      payload.online,
      payload.sessionId,
      payload.sessionGeneration,
      payload.category,
      payload.seats,
      fleetVersion,
    ],
  );
  return rows[0] ? toPresence(rows[0]) : null;
}

/**
 * Records one ride's hold of its driver, moving only forward by ride version.
 * Returns the drivers whose busy state must be recomputed (a re-offered ride
 * moves its hold from the previous driver to the new one).
 */
export async function applyRideHold(
  client: pg.PoolClient,
  input: { rideId: string; driverId: string | null; rideVersion: number; active: boolean },
): Promise<string[]> {
  const { rows: before } = await client.query<{ driver_id: string; ride_version: string }>(
    "SELECT driver_id, ride_version::text FROM location.driver_ride_holds WHERE ride_id = $1 FOR UPDATE",
    [input.rideId],
  );
  const previous = before[0];
  if (previous && Number(previous.ride_version) >= input.rideVersion) return [];
  const driverId = input.driverId ?? previous?.driver_id;
  if (!driverId) return [];
  await client.query(
    `INSERT INTO location.driver_ride_holds (ride_id, driver_id, ride_version, active) VALUES ($1, $2, $3, $4)
     ON CONFLICT (ride_id) DO UPDATE SET driver_id = EXCLUDED.driver_id, ride_version = EXCLUDED.ride_version,
       active = EXCLUDED.active, updated_at = now()`,
    [input.rideId, driverId, input.rideVersion, input.active],
  );
  return previous && previous.driver_id !== driverId ? [previous.driver_id, driverId] : [driverId];
}

/** Sets the driver's busy ride from its active holds; returns the row when it changed. */
export async function refreshBusy(client: pg.PoolClient, driverId: string): Promise<PresenceRow | null> {
  const { rows } = await client.query(
    `WITH hold AS (
       SELECT ride_id FROM location.driver_ride_holds WHERE driver_id = $1 AND active ORDER BY ride_version DESC LIMIT 1
     )
     UPDATE location.driver_presence p SET
       busy_ride_id = (SELECT ride_id FROM hold),
       presence_version = p.presence_version + 1,
       -- Idle time (fairness) restarts when a hold or trip ends.
       idle_since = CASE WHEN p.busy_ride_id IS NOT NULL AND (SELECT ride_id FROM hold) IS NULL THEN now() ELSE p.idle_since END,
       updated_at = now()
     WHERE p.driver_id = $1 AND p.busy_ride_id IS DISTINCT FROM (SELECT ride_id FROM hold)
     RETURNING ${PRESENCE_COLUMNS}`,
    [driverId],
  );
  return rows[0] ? toPresence(rows[0]) : null;
}

export interface LiveSnapshotRow extends PresenceRow {
  risk: string | null;
  snapshot: {
    sessionGeneration: number;
    sequence: number;
    latitude: number;
    longitude: number;
    accuracyM: number;
    observedAt: Date;
    receivedAt: Date;
    h3Cell: string;
    s2Token: string;
  };
}

/** Below every real driver id: the keyset cursor of the first page. */
const FIRST_PAGE = "00000000-0000-0000-0000-000000000000";

/**
 * Rebuild input of one region: drivers that are online or on a trip with a
 * snapshot fresh enough for the browse map, in driver id pages (keyset). The
 * cursor bounds both join sides, so every page starts at its cursor in both
 * indexes (an `IS NULL OR >` cursor rescanned from the start: O(n²) at 100K).
 */
export async function liveSnapshotsPage(db: Db, regionId: string, freshSec: number, after: string | null, limit: number): Promise<LiveSnapshotRow[]> {
  const { rows } = await db.query(
    `SELECT ${PRESENCE_COLUMNS.split(", ").map((column) => `p.${column}`).join(", ")},
            s.session_generation::text AS s_generation, s.sequence::text AS s_sequence, s.latitude, s.longitude, s.accuracy_m,
            s.observed_at, s.received_at, s.h3_cell, s.s2_token,
            (SELECT r.reason FROM location.driver_risk_events r
              WHERE r.driver_id = p.driver_id AND r.session_id = p.session_id ORDER BY r.first_seen LIMIT 1) AS risk
     FROM location.driver_presence p
     JOIN location.driver_location_snapshots s ON s.driver_id = p.driver_id
     WHERE (p.online OR p.busy_ride_id IS NOT NULL)
       AND s.region_id = $1 AND s.received_at > now() - make_interval(secs => $2)
       AND p.driver_id > $3::uuid AND s.driver_id > $3::uuid
     ORDER BY p.driver_id
     LIMIT $4`,
    [regionId, freshSec, after ?? FIRST_PAGE, limit],
  );
  return rows.map((row) => ({
    ...toPresence(row),
    risk: row.risk as string | null,
    snapshot: {
      sessionGeneration: Number(row.s_generation),
      sequence: Number(row.s_sequence),
      latitude: row.latitude as number,
      longitude: row.longitude as number,
      accuracyM: Number(row.accuracy_m ?? 0),
      observedAt: row.observed_at as Date,
      receivedAt: row.received_at as Date,
      h3Cell: row.h3_cell as string,
      s2Token: row.s2_token as string,
    },
  }));
}

/** Durable snapshots, each kept only if newer by (session generation, sequence). */
export async function upsertSnapshots(db: Db, fixes: (GpsTelemetry & { regionId: string })[]) {
  if (fixes.length === 0) return;
  await db.query(
    `INSERT INTO location.driver_location_snapshots AS s
       (driver_id, region_id, latitude, longitude, session_id, session_generation, sequence, observed_at, received_at, accuracy_m, h3_cell, s2_token)
     SELECT * FROM unnest($1::uuid[], $2::text[], $3::float8[], $4::float8[], $5::uuid[], $6::int8[], $7::int8[],
                          $8::timestamptz[], $9::timestamptz[], $10::real[], $11::text[], $12::text[])
     ON CONFLICT (driver_id) DO UPDATE SET
       region_id = EXCLUDED.region_id, latitude = EXCLUDED.latitude, longitude = EXCLUDED.longitude,
       session_id = EXCLUDED.session_id, session_generation = EXCLUDED.session_generation, sequence = EXCLUDED.sequence,
       observed_at = EXCLUDED.observed_at, received_at = EXCLUDED.received_at, accuracy_m = EXCLUDED.accuracy_m,
       h3_cell = EXCLUDED.h3_cell, s2_token = EXCLUDED.s2_token
     WHERE (s.session_generation, s.sequence) < (EXCLUDED.session_generation, EXCLUDED.sequence)`,
    [
      fixes.map((fix) => fix.driverId),
      fixes.map((fix) => fix.regionId),
      fixes.map((fix) => fix.latitude),
      fixes.map((fix) => fix.longitude),
      fixes.map((fix) => fix.sessionId),
      fixes.map((fix) => fix.sessionGeneration),
      fixes.map((fix) => fix.sequence),
      fixes.map((fix) => fix.observedAt),
      fixes.map((fix) => fix.receivedAt),
      fixes.map((fix) => fix.accuracyM),
      fixes.map((fix) => fix.h3Cell),
      fixes.map((fix) => fix.s2Token),
    ],
  );
}

/** A risk flag is a signal for review: one row per (driver, session, reason), counted. */
export async function recordRisks(db: Db, risks: { driverId: string; sessionId: string; reason: string }[]) {
  if (risks.length === 0) return;
  await db.query(
    `INSERT INTO location.driver_risk_events (driver_id, session_id, reason)
     SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::text[])
     ON CONFLICT (driver_id, session_id, reason) DO UPDATE SET last_seen = now(),
       occurrences = location.driver_risk_events.occurrences + 1`,
    [risks.map((risk) => risk.driverId), risks.map((risk) => risk.sessionId), risks.map((risk) => risk.reason)],
  );
}

/** The newest active version of every service zone, as GeoJSON (lon, lat). */
export async function loadZones(db: Db): Promise<ServiceZoneInput[]> {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (region_id, name) id, region_id, name, version::int AS version, ST_AsGeoJSON(geometry::geometry)::json AS geometry
     FROM location.service_zones WHERE active ORDER BY region_id, name, version DESC`,
  );
  return rows.map((row) => ({ id: row.id, regionId: row.region_id, name: row.name, version: row.version, geometry: row.geometry }));
}

/** What this domain stores about one driver: the last known position and any risk flags. */
export async function personalData(db: Db, driverId: string): Promise<Record<string, unknown>> {
  const [snapshot, risks] = await Promise.all([
    db.query(
      `SELECT latitude, longitude, observed_at AS "observedAt", received_at AS "receivedAt"
       FROM location.driver_location_snapshots WHERE driver_id = $1`,
      [driverId],
    ),
    db.query(
      `SELECT reason, first_seen AS "firstSeen", last_seen AS "lastSeen", occurrences
       FROM location.driver_risk_events WHERE driver_id = $1 ORDER BY last_seen DESC`,
      [driverId],
    ),
  ]);
  return { lastLocation: snapshot.rows[0] ?? null, riskFlags: risks.rows };
}

/** Positions are kept for a day after the last fix; ended ride holds outlive any event replay. */
export const LOCATION_RETENTION: RetentionTask[] = [
  {
    name: "location snapshots",
    sql: `DELETE FROM location.driver_location_snapshots WHERE driver_id IN (
            SELECT driver_id FROM location.driver_location_snapshots WHERE received_at < now() - interval '24 hours' LIMIT $1)`,
  },
  {
    name: "risk flags",
    sql: `DELETE FROM location.driver_risk_events WHERE (driver_id, session_id, reason) IN (
            SELECT driver_id, session_id, reason FROM location.driver_risk_events WHERE last_seen < now() - interval '90 days' LIMIT $1)`,
  },
  {
    name: "ended ride holds",
    sql: `DELETE FROM location.driver_ride_holds WHERE ride_id IN (
            SELECT ride_id FROM location.driver_ride_holds WHERE NOT active AND updated_at < now() - interval '45 days' LIMIT $1)`,
  },
];
