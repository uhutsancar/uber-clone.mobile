import type pg from "pg";

import type { Driver, Eligibility } from "../domain/driver.ts";

interface DriverRow {
  id: string;
  userId: string;
  eligibility: Eligibility;
  online: boolean;
  version: string;
  identityUserVersion: string;
  sessionId: string | null;
  sessionGeneration: string;
  category: string | null;
  seats: number | null;
}

const SELECT = `
  SELECT d.id, d.user_id AS "userId", d.eligibility, d.online_intent AS online, d.version::text AS version,
         d.identity_user_version::text AS "identityUserVersion",
         d.session_id AS "sessionId", d.session_generation::text AS "sessionGeneration",
         v.category, v.seats
  FROM fleet.drivers d
  LEFT JOIN fleet.vehicles v ON v.driver_id = d.id AND v.active`;

const toDriver = (row: DriverRow | undefined): Driver | null =>
  row
    ? {
        id: row.id,
        userId: row.userId,
        eligibility: row.eligibility,
        online: row.online,
        version: Number(row.version),
        vehicle: row.category && row.seats ? { category: row.category, seats: row.seats } : null,
        identityUserVersion: Number(row.identityUserVersion),
        sessionId: row.sessionId,
        sessionGeneration: Number(row.sessionGeneration),
      }
    : null;

/** `forUpdate` serialises concurrent commands on the same driver row. */
export async function findByUserId(client: pg.ClientBase | pg.Pool, userId: string, forUpdate = false): Promise<Driver | null> {
  const { rows } = await client.query<DriverRow>(`${SELECT} WHERE d.user_id = $1 ${forUpdate ? "FOR UPDATE OF d" : ""}`, [userId]);
  return toDriver(rows[0]);
}

export async function findById(client: pg.ClientBase, driverId: string, forUpdate = false): Promise<Driver | null> {
  const { rows } = await client.query<DriverRow>(`${SELECT} WHERE d.id = $1 ${forUpdate ? "FOR UPDATE OF d" : ""}`, [driverId]);
  return toDriver(rows[0]);
}

/**
 * Writes the new state and bumps the aggregate version. Going from offline to
 * online opens a new session: a fresh random id and generation + 1, so GPS of
 * any earlier session can be told apart and refused.
 */
export async function updateState(
  client: pg.ClientBase,
  driverId: string,
  state: { online: boolean; eligibility: Eligibility },
): Promise<{ version: number; sessionId: string | null; sessionGeneration: number }> {
  const { rows } = await client.query<{ version: string; session_id: string | null; session_generation: string }>(
    `UPDATE fleet.drivers
     SET session_id = CASE WHEN $2 AND NOT online_intent THEN gen_random_uuid() ELSE session_id END,
         session_generation = CASE WHEN $2 AND NOT online_intent THEN session_generation + 1 ELSE session_generation END,
         online_intent = $2, eligibility = $3, version = version + 1, updated_at = now()
     WHERE id = $1 RETURNING version::text AS version, session_id, session_generation::text AS session_generation`,
    [driverId, state.online, state.eligibility],
  );
  const row = rows[0]!;
  return { version: Number(row.version), sessionId: row.session_id, sessionGeneration: Number(row.session_generation) };
}

/** New PENDING driver with one active vehicle. Fails on a second registration of the same user (unique user_id). */
export async function insertDriver(
  client: pg.ClientBase,
  input: { userId: string; category: string; seats: number; plateRef: string },
): Promise<string> {
  const { rows } = await client.query<{ id: string }>("INSERT INTO fleet.drivers (user_id) VALUES ($1) RETURNING id", [input.userId]);
  const driverId = rows[0]!.id;
  await client.query("INSERT INTO fleet.vehicles (driver_id, category, seats, plate_ref) VALUES ($1, $2, $3, $4)", [
    driverId,
    input.category,
    input.seats,
    input.plateRef,
  ]);
  return driverId;
}

export async function recordIdentityVersion(client: pg.ClientBase, driverId: string, userVersion: number) {
  await client.query("UPDATE fleet.drivers SET identity_user_version = $2 WHERE id = $1", [driverId, userVersion]);
}
