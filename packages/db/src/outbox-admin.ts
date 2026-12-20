import type pg from "pg";

import { OUTBOX_SCHEMAS } from "./outbox.ts";

/** Operator access to the quarantined (FAILED) outbox rows of one domain. */
export function createOutboxAdmin(pool: pg.Pool, schema: string) {
  if (!OUTBOX_SCHEMAS.has(schema)) throw new Error(`Schema ${schema} has no outbox`);
  const table = `${schema}.outbox_events`;
  const settle = async (eventId: string, set: string) => {
    const { rowCount } = await pool.query(`UPDATE ${table} SET ${set} WHERE event_id = $1 AND status = 'FAILED'`, [eventId]);
    return rowCount === 1;
  };

  return {
    /** Oldest first, without the payload: its size is the usual reason for the quarantine. */
    async listFailed(limit: number) {
      const { rows } = await pool.query(
        `SELECT e.event_id, e.event_type, e.aggregate_type, e.aggregate_id, e.aggregate_version::int AS aggregate_version, e.topic, e.attempts,
                octet_length(e.payload::text) AS payload_bytes, e.created_at,
                (SELECT count(*)::int FROM ${table} w
                 WHERE w.aggregate_type = e.aggregate_type AND w.aggregate_id = e.aggregate_id AND w.status IN ('PENDING', 'LEASED')
                   AND (w.aggregate_version, w.event_index) > (e.aggregate_version, e.event_index)) AS waiting
         FROM ${table} e WHERE e.status = 'FAILED' ORDER BY e.created_at LIMIT $1`,
        [limit],
      );
      return rows.map((row) => ({
        eventId: row.event_id as string,
        eventType: row.event_type as string,
        aggregateType: row.aggregate_type as string,
        aggregateId: row.aggregate_id as string,
        aggregateVersion: row.aggregate_version as number,
        topic: row.topic as string,
        attempts: row.attempts as number,
        payloadBytes: row.payload_bytes as number,
        waitingEvents: row.waiting as number,
        createdAt: row.created_at.toISOString() as string,
      }));
    },

    /** Back to the relay. false: no FAILED event with this id. */
    requeue: (eventId: string) => settle(eventId, "status = 'PENDING', available_at = now()"),

    /** Never published; the events behind it go out. The row stays as the record of the gap. */
    skip: (eventId: string) => settle(eventId, "status = 'SKIPPED'"),
  };
}

export type OutboxAdmin = ReturnType<typeof createOutboxAdmin>;
