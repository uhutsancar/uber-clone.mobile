import type pg from "pg";

import type { Operator, OperatorRole } from "../domain/access.ts";

export type AuditOutcome = "REQUESTED" | "SUCCEEDED" | "REJECTED" | "FAILED";

export interface AuditEntry {
  requestId: string;
  operator: Operator;
  /** "<area>.<verb>", e.g. payment.refund. */
  action: string;
  target: string | null;
  outcome: AuditOutcome;
  details?: Record<string, unknown>;
}

export async function findOperator(pool: pg.Pool, subject: string): Promise<Operator | null> {
  const { rows } = await pool.query<{ display_name: string; role: OperatorRole }>(
    "SELECT display_name, role FROM admin.operators WHERE clerk_subject = $1 AND active",
    [subject],
  );
  return rows[0] ? { subject, name: rows[0].display_name, role: rows[0].role } : null;
}

export async function listOperators(pool: pg.Pool) {
  const { rows } = await pool.query<{ subject: string; name: string; role: OperatorRole; active: boolean }>(
    `SELECT clerk_subject AS subject, display_name AS name, role, active FROM admin.operators ORDER BY active DESC, display_name`,
  );
  return rows;
}

export async function grantOperator(client: pg.ClientBase, operator: Operator): Promise<void> {
  await client.query(
    `INSERT INTO admin.operators (clerk_subject, display_name, role) VALUES ($1, $2, $3)
     ON CONFLICT (clerk_subject) DO UPDATE
       SET display_name = EXCLUDED.display_name, role = EXCLUDED.role, active = true, updated_at = now()`,
    [operator.subject, operator.name, operator.role],
  );
}

/** false when there was no active operator with this subject. */
export async function revokeOperator(client: pg.ClientBase, subject: string): Promise<boolean> {
  const { rowCount } = await client.query("UPDATE admin.operators SET active = false, updated_at = now() WHERE clerk_subject = $1 AND active", [subject]);
  return rowCount === 1;
}

export async function writeAudit(db: pg.Pool | pg.ClientBase, entry: AuditEntry): Promise<void> {
  await db.query(
    `INSERT INTO admin.audit_log (request_id, operator_subject, operator_name, operator_role, action, target, outcome, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [entry.requestId, entry.operator.subject, entry.operator.name, entry.operator.role, entry.action, entry.target, entry.outcome, entry.details ?? {}],
  );
}

export async function listAudit(pool: pg.Pool, filter: { target?: string; before?: number }, limit: number) {
  const { rows } = await pool.query(
    `SELECT id::text AS id, request_id, operator_name, operator_role, action, target, outcome, details, occurred_at
     FROM admin.audit_log
     WHERE ($1::text IS NULL OR target = $1) AND ($2::bigint IS NULL OR id < $2)
     ORDER BY id DESC LIMIT $3`,
    [filter.target ?? null, filter.before ?? null, limit],
  );
  return rows.map((row) => ({
    id: Number(row.id),
    requestId: row.request_id as string,
    operator: row.operator_name as string,
    role: row.operator_role as string,
    action: row.action as string,
    target: row.target as string | null,
    outcome: row.outcome as AuditOutcome,
    details: row.details as Record<string, unknown>,
    occurredAt: row.occurred_at.toISOString() as string,
  }));
}
