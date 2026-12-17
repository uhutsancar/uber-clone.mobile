import type pg from "pg";

import { withTransaction } from "./pool.ts";

/** One bounded clean-up statement: it removes or erases at most $1 rows. */
export interface RetentionTask {
  name: string;
  sql: string;
}

interface RetentionLog {
  info(details: object, message: string): void;
  warn(details: object, message: string): void;
}

/**
 * Relay and dedup rows of one domain. Kafka keeps the events themselves;
 * processed_events must outlive the longest topic retention (30 days), so a
 * replay of a whole topic is still recognised.
 */
export function eventLogRetention(schema: string): RetentionTask[] {
  return [
    {
      name: "published events",
      sql: `DELETE FROM ${schema}.outbox_events WHERE event_id IN (
              SELECT event_id FROM ${schema}.outbox_events
              WHERE status = 'PUBLISHED' AND published_at < now() - interval '7 days' LIMIT $1)`,
    },
    {
      name: "processed events",
      sql: `DELETE FROM ${schema}.processed_events WHERE (consumer_name, event_id) IN (
              SELECT consumer_name, event_id FROM ${schema}.processed_events
              WHERE processed_at < now() - interval '45 days' LIMIT $1)`,
    },
  ];
}

const BATCH = 1_000;
const MAX_BATCHES = 100;

/**
 * Runs a domain's retention tasks in small transactions. An advisory lock makes
 * one replica do the work; the others find it taken and skip the batch.
 */
export async function runRetention(pool: pg.Pool, schema: string, tasks: RetentionTask[]): Promise<Record<string, number>> {
  const removed: Record<string, number> = {};
  for (const task of tasks) {
    for (let batch = 0; batch < MAX_BATCHES; batch++) {
      const count = await withTransaction(pool, async (client) => {
        const { rows } = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked", [
          `retention:${schema}`,
        ]);
        return rows[0]?.locked ? ((await client.query(task.sql, [BATCH])).rowCount ?? 0) : 0;
      });
      if (count > 0) removed[task.name] = (removed[task.name] ?? 0) + count;
      if (count < BATCH) break;
    }
  }
  return removed;
}

/** Runs the tasks at once and then every hour. Returns a function that stops the schedule. */
export function scheduleRetention(options: { pool: pg.Pool; schema: string; tasks: RetentionTask[]; log: RetentionLog; intervalMs?: number }): () => void {
  const tasks = [...options.tasks, ...eventLogRetention(options.schema)];
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      const removed = await runRetention(options.pool, options.schema, tasks);
      if (Object.keys(removed).length > 0) options.log.info({ schema: options.schema, removed }, "retention applied");
    } catch (error) {
      options.log.warn({ schema: options.schema, err: (error as Error).message }, "retention failed; retrying at the next run");
    } finally {
      busy = false;
    }
  };
  void run();
  const timer = setInterval(() => void run(), options.intervalMs ?? 3_600_000);
  timer.unref();
  return () => clearInterval(timer);
}
