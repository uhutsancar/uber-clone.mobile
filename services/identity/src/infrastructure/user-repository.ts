import type pg from "pg";

import type { ProfileChange, User } from "../domain/user.ts";

// version is bigint: read as text, then a safe integer (Clerk ms timestamps fit).
const COLUMNS = `id, email, display_name AS "displayName", state, version::text AS version`;

type UserRow = Omit<User, "version"> & { version: string };

const toUser = (row: UserRow | undefined): User | null => (row ? { ...row, version: Number(row.version) } : null);

/** Race-safe just-in-time row for a verified subject; null when it already exists. */
export async function insertProvisionedUser(client: pg.ClientBase, subject: string): Promise<User | null> {
  const { rows } = await client.query<UserRow>(
    `INSERT INTO identity.users (clerk_subject) VALUES ($1)
     ON CONFLICT (clerk_subject) DO NOTHING
     RETURNING ${COLUMNS}`,
    [subject],
  );
  return toUser(rows[0]);
}

export async function findBySubject(client: pg.ClientBase, subject: string): Promise<User | null> {
  const { rows } = await client.query<UserRow>(`SELECT ${COLUMNS} FROM identity.users WHERE clerk_subject = $1`, [subject]);
  return toUser(rows[0]);
}

export async function findById(client: pg.ClientBase | pg.Pool, id: string): Promise<User | null> {
  const { rows } = await client.query<UserRow>(`SELECT ${COLUMNS} FROM identity.users WHERE id = $1`, [id]);
  return toUser(rows[0]);
}

/**
 * Applies a Clerk change if it is newer than the stored version and the user is
 * not deleted. Deletion always wins, erases the profile fields and leaves a
 * tombstone so a later sign-in cannot recreate the user. Returns null when the
 * change was stale.
 */
export async function applyChange(client: pg.ClientBase, change: ProfileChange): Promise<User | null> {
  if (change.state === "DELETED") {
    const { rows } = await client.query<UserRow>(
      `INSERT INTO identity.users (clerk_subject, state, version) VALUES ($1, 'DELETED', $2)
       ON CONFLICT (clerk_subject) DO UPDATE
         SET email = NULL, display_name = NULL, state = 'DELETED',
             version = GREATEST(identity.users.version + 1, EXCLUDED.version), updated_at = now()
         WHERE identity.users.state <> 'DELETED'
       RETURNING ${COLUMNS}`,
      [change.subject, change.sourceVersion],
    );
    return toUser(rows[0]);
  }
  const { rows } = await client.query<UserRow>(
    `INSERT INTO identity.users (clerk_subject, email, display_name, state, version) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (clerk_subject) DO UPDATE
       SET email = EXCLUDED.email, display_name = EXCLUDED.display_name, state = EXCLUDED.state,
           version = EXCLUDED.version, updated_at = now()
       WHERE identity.users.version < EXCLUDED.version AND identity.users.state <> 'DELETED'
     RETURNING ${COLUMNS}`,
    [change.subject, change.email, change.displayName, change.state, change.sourceVersion],
  );
  return toUser(rows[0]);
}

/** Inbox dedup on (provider, event id). False means this delivery was already recorded. */
export async function recordWebhook(
  client: pg.ClientBase,
  eventId: string,
  eventType: string,
  summary: Record<string, unknown>,
): Promise<boolean> {
  const { rowCount } = await client.query(
    `INSERT INTO identity.webhook_inbox (provider, event_id, event_type, payload)
     VALUES ('clerk', $1, $2, $3) ON CONFLICT DO NOTHING`,
    [eventId, eventType, summary],
  );
  return rowCount === 1;
}

export async function markWebhookProcessed(client: pg.ClientBase, eventId: string): Promise<void> {
  await client.query(
    `UPDATE identity.webhook_inbox SET status = 'PROCESSED', processed_at = now()
     WHERE provider = 'clerk' AND event_id = $1`,
    [eventId],
  );
}
