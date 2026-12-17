import type { RetentionTask } from "@uber-clone/db";
import type { AdminPayment, PersonalData } from "@uber-clone/service-kit";
import type pg from "pg";

/** Payments for the operator console: one payment, the payments of one ride, or the review queue. */
export async function adminPayments(
  pool: pg.Pool,
  filter: { paymentId: string } | { rideId: string } | "review",
  limit = 100,
): Promise<AdminPayment[]> {
  const [condition, values] =
    filter === "review"
      ? ["p.review_reason IS NOT NULL OR EXISTS (SELECT 1 FROM payments.payment_operations r WHERE r.payment_id = p.id AND r.state IN ('REQUIRES_REVIEW','UNKNOWN'))", []]
      : "paymentId" in filter
        ? ["p.id = $2", [filter.paymentId]]
        : ["p.ride_id = $2", [filter.rideId]];
  const { rows } = await pool.query(
    `SELECT p.id, p.ride_id, p.state, p.amount_minor::text, p.currency, p.authorized_minor::text, p.captured_minor::text, p.refunded_minor::text,
            p.provider_status, p.review_reason, p.last_error_code, p.updated_at,
            (SELECT COALESCE(json_agg(json_build_object('operation', o.operation, 'state', o.state, 'attempts', o.attempts, 'lastError', o.last_error)
                                      ORDER BY o.created_at, o.id), '[]')
             FROM payments.payment_operations o WHERE o.payment_id = p.id) AS operations,
            (SELECT COALESCE(json_agg(json_build_object('refundId', f.id, 'amountMinor', f.amount_minor, 'currency', f.currency, 'state', f.state,
                                                        'reason', f.reason, 'requestedBy', f.requested_by, 'createdAt', f.created_at)
                                      ORDER BY f.created_at, f.id), '[]')
             FROM payments.refunds f WHERE f.payment_id = p.id) AS refunds
     FROM payments.payments p
     WHERE ${condition}
     ORDER BY p.updated_at LIMIT $1`,
    [limit, ...values],
  );
  return rows.map((row) => ({
    paymentId: row.id,
    rideId: row.ride_id,
    state: row.state,
    amountMinor: Number(row.amount_minor),
    currency: row.currency,
    authorizedMinor: Number(row.authorized_minor),
    capturedMinor: Number(row.captured_minor),
    refundedMinor: Number(row.refunded_minor),
    providerStatus: row.provider_status,
    reviewReason: row.review_reason,
    lastErrorCode: row.last_error_code,
    updatedAt: row.updated_at.toISOString(),
    operations: row.operations,
    refunds: row.refunds.map((refund: AdminPayment["refunds"][number]) => ({ ...refund, createdAt: new Date(refund.createdAt).toISOString() })),
  }));
}

/** Card data is never stored here; the customer id lets Stripe's own export be matched. */
export async function personalData(pool: pg.Pool, userId: string): Promise<PersonalData> {
  const [customer, payments, refunds] = await Promise.all([
    pool.query(`SELECT provider_customer_id AS "stripeCustomerId", created_at AS "createdAt" FROM payments.payment_customers WHERE user_id = $1`, [userId]),
    pool.query(
      `SELECT id AS "paymentId", ride_id AS "rideId", state, amount_minor::text AS "amountMinor", captured_minor::text AS "capturedMinor",
              refunded_minor::text AS "refundedMinor", currency, created_at AS "createdAt"
       FROM payments.payments WHERE user_id = $1 ORDER BY created_at DESC LIMIT 5000`,
      [userId],
    ),
    pool.query(
      `SELECT f.payment_id AS "paymentId", f.amount_minor::text AS "amountMinor", f.currency, f.state, f.created_at AS "createdAt"
       FROM payments.refunds f JOIN payments.payments p ON p.id = f.payment_id WHERE p.user_id = $1 ORDER BY f.created_at DESC LIMIT 5000`,
      [userId],
    ),
  ]);
  return { customer: customer.rows[0] ?? null, payments: payments.rows, refunds: refunds.rows };
}

/** Payments, refunds and the ledger are financial records and are never deleted here. */
export const PAYMENT_RETENTION: RetentionTask[] = [
  {
    name: "stripe webhooks",
    sql: `DELETE FROM payments.webhook_inbox WHERE (provider_account, event_id) IN (
            SELECT provider_account, event_id FROM payments.webhook_inbox
            WHERE status IN ('PROCESSED','IGNORED') AND received_at < now() - interval '30 days' LIMIT $1)`,
  },
];
