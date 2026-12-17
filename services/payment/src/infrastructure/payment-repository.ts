import type pg from "pg";

import type { OperationKind, OperationState, PaymentState } from "../domain/payment.ts";

type Db = pg.Pool | pg.ClientBase;

export interface PaymentRecord {
  id: string;
  rideId: string;
  userId: string;
  quoteId: string;
  amountMinor: number;
  currency: string;
  state: PaymentState;
  providerIntentId: string | null;
  authorizedMinor: number;
  capturedMinor: number;
  refundedMinor: number;
  version: number;
  intentAttempt: number;
  providerStatus: string | null;
  providerSyncedAt: Date | null;
  authorizationExpiresAt: Date | null;
  lastErrorCode: string | null;
  reviewReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const PAYMENT_COLUMNS = `id, ride_id, user_id, quote_id, amount_minor::text AS amount_minor, currency, state, provider_intent_id,
  authorized_minor::text AS authorized_minor, captured_minor::text AS captured_minor, refunded_minor::text AS refunded_minor,
  version::text AS version, intent_attempt, provider_status, provider_synced_at, authorization_expires_at,
  last_error_code, review_reason, created_at, updated_at`;

const toPayment = (row: Record<string, any>): PaymentRecord => ({
  id: row.id,
  rideId: row.ride_id,
  userId: row.user_id,
  quoteId: row.quote_id,
  amountMinor: Number(row.amount_minor),
  currency: row.currency,
  state: row.state,
  providerIntentId: row.provider_intent_id,
  authorizedMinor: Number(row.authorized_minor),
  capturedMinor: Number(row.captured_minor),
  refundedMinor: Number(row.refunded_minor),
  version: Number(row.version),
  intentAttempt: row.intent_attempt,
  providerStatus: row.provider_status,
  providerSyncedAt: row.provider_synced_at,
  authorizationExpiresAt: row.authorization_expires_at,
  lastErrorCode: row.last_error_code,
  reviewReason: row.review_reason,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const lock = (forUpdate: boolean) => (forUpdate ? "FOR UPDATE" : "");

export async function findPayment(db: Db, paymentId: string, forUpdate = false): Promise<PaymentRecord | null> {
  const { rows } = await db.query(`SELECT ${PAYMENT_COLUMNS} FROM payments.payments WHERE id = $1 ${lock(forUpdate)}`, [paymentId]);
  return rows[0] ? toPayment(rows[0]) : null;
}

export async function findPaymentByRide(db: Db, rideId: string, forUpdate = false): Promise<PaymentRecord | null> {
  const { rows } = await db.query(`SELECT ${PAYMENT_COLUMNS} FROM payments.payments WHERE ride_id = $1 ${lock(forUpdate)}`, [rideId]);
  return rows[0] ? toPayment(rows[0]) : null;
}

export async function findPaymentByIntent(db: Db, intentId: string): Promise<PaymentRecord | null> {
  const { rows } = await db.query(`SELECT ${PAYMENT_COLUMNS} FROM payments.payments WHERE provider_intent_id = $1`, [intentId]);
  return rows[0] ? toPayment(rows[0]) : null;
}

/** One payment per ride (ride_id is unique): a replayed RideCreated returns null. */
export async function insertPayment(
  client: pg.ClientBase,
  input: { rideId: string; userId: string; quoteId: string; amountMinor: number; currency: string },
): Promise<PaymentRecord | null> {
  const { rows } = await client.query(
    `INSERT INTO payments.payments (ride_id, user_id, quote_id, amount_minor, currency, state)
     VALUES ($1, $2, $3, $4, $5, 'CREATED')
     ON CONFLICT (ride_id) DO NOTHING
     RETURNING ${PAYMENT_COLUMNS}`,
    [input.rideId, input.userId, input.quoteId, input.amountMinor, input.currency],
  );
  return rows[0] ? toPayment(rows[0]) : null;
}

export interface PaymentPatch {
  state?: PaymentState;
  providerIntentId?: string;
  providerStatus?: string;
  providerSyncedAt?: Date;
  authorizedMinor?: number;
  capturedMinor?: number;
  refundedMinor?: number;
  authorizationExpiresAt?: Date | null;
  lastErrorCode?: string | null;
  reviewReason?: string | null;
}

const PATCH_COLUMNS: Record<keyof PaymentPatch, string> = {
  state: "state",
  providerIntentId: "provider_intent_id",
  providerStatus: "provider_status",
  providerSyncedAt: "provider_synced_at",
  authorizedMinor: "authorized_minor",
  capturedMinor: "captured_minor",
  refundedMinor: "refunded_minor",
  authorizationExpiresAt: "authorization_expires_at",
  lastErrorCode: "last_error_code",
  reviewReason: "review_reason",
};

/** Applies the patch; `bumpVersion` when the change is published (each event needs its own aggregate version). */
export async function updatePayment(client: pg.ClientBase, paymentId: string, patch: PaymentPatch, bumpVersion: boolean): Promise<PaymentRecord> {
  const sets = ["updated_at = now()"];
  const values: unknown[] = [paymentId];
  for (const [key, column] of Object.entries(PATCH_COLUMNS) as [keyof PaymentPatch, string][]) {
    if (patch[key] === undefined) continue;
    values.push(patch[key]);
    sets.push(`${column} = $${values.length}`);
  }
  if (bumpVersion) sets.push("version = version + 1");
  const { rows } = await client.query(`UPDATE payments.payments SET ${sets.join(", ")} WHERE id = $1 RETURNING ${PAYMENT_COLUMNS}`, values);
  return toPayment(rows[0]!);
}

// --- Provider operations ---

export interface OperationRecord {
  id: string;
  paymentId: string;
  operation: OperationKind;
  operationKey: string;
  requestHash: string;
  amountMinor: number | null;
  state: OperationState;
  providerRef: string | null;
  refundId: string | null;
  providerRequest: Record<string, unknown> | null;
  attempts: number;
  firstAttemptedAt: Date | null;
  leaseToken: string | null;
  lastError: string | null;
}

const OP_COLUMNS = `id, payment_id, operation, operation_key, request_hash, amount_minor::text AS amount_minor, state, provider_ref,
  refund_id, provider_request, attempts, first_attempted_at, lease_token, last_error`;

const toOperation = (row: Record<string, any>): OperationRecord => ({
  id: row.id,
  paymentId: row.payment_id,
  operation: row.operation,
  operationKey: row.operation_key,
  requestHash: row.request_hash,
  amountMinor: row.amount_minor === null ? null : Number(row.amount_minor),
  state: row.state,
  providerRef: row.provider_ref,
  refundId: row.refund_id,
  providerRequest: row.provider_request,
  attempts: row.attempts,
  firstAttemptedAt: row.first_attempted_at,
  leaseToken: row.lease_token,
  lastError: row.last_error,
});

/**
 * Records a provider operation under its stable key, before any provider call.
 * The key is globally unique: a repeated command returns the existing operation
 * instead of creating a second one.
 */
export async function insertOperation(
  client: pg.ClientBase,
  input: {
    paymentId: string;
    operation: OperationKind;
    operationKey: string;
    requestHash: string;
    amountMinor?: number;
    refundId?: string;
    providerRequest?: Record<string, unknown>;
  },
): Promise<{ operation: OperationRecord; created: boolean }> {
  const { rows } = await client.query(
    `INSERT INTO payments.payment_operations (payment_id, operation, operation_key, request_hash, amount_minor, refund_id, provider_request)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (operation_key) DO NOTHING
     RETURNING ${OP_COLUMNS}`,
    [
      input.paymentId,
      input.operation,
      input.operationKey,
      input.requestHash,
      input.amountMinor ?? null,
      input.refundId ?? null,
      input.providerRequest ?? null,
    ],
  );
  if (rows[0]) return { operation: toOperation(rows[0]), created: true };
  const existing = await client.query(`SELECT ${OP_COLUMNS} FROM payments.payment_operations WHERE operation_key = $1`, [input.operationKey]);
  return { operation: toOperation(existing.rows[0]!), created: false };
}

export async function findOperation(db: Db, operationId: string, forUpdate = false): Promise<OperationRecord | null> {
  const { rows } = await db.query(`SELECT ${OP_COLUMNS} FROM payments.payment_operations WHERE id = $1 ${lock(forUpdate)}`, [operationId]);
  return rows[0] ? toOperation(rows[0]) : null;
}

export async function operationsOf(db: Db, paymentId: string, forUpdate = false): Promise<OperationRecord[]> {
  const { rows } = await db.query(
    `SELECT ${OP_COLUMNS} FROM payments.payment_operations WHERE payment_id = $1 ORDER BY created_at, id ${lock(forUpdate)}`,
    [paymentId],
  );
  return rows.map(toOperation);
}

/**
 * Leases due operations to this worker: attempts and first_attempted_at are
 * committed before any provider call, so a crash during the call leaves a
 * visible, retryable trace. A new lease token fences out older workers.
 */
export async function claimDueOperations(db: Db, limit: number, leaseSeconds: number): Promise<OperationRecord[]> {
  const { rows } = await db.query(
    `UPDATE payments.payment_operations o
     SET lease_until = now() + make_interval(secs => $2), lease_token = gen_random_uuid(), attempts = attempts + 1,
         first_attempted_at = COALESCE(first_attempted_at, now()), updated_at = now()
     WHERE o.id IN (
       SELECT id FROM payments.payment_operations
       WHERE state IN ('PENDING', 'UNKNOWN') AND next_attempt_at <= now() AND (lease_until IS NULL OR lease_until < now())
       ORDER BY next_attempt_at
       LIMIT $1
       FOR UPDATE SKIP LOCKED)
     RETURNING ${OP_COLUMNS}`,
    [limit, leaseSeconds],
  );
  return rows.map(toOperation);
}

/** Stores the exact provider request once; a concurrent or later worker reads the stored one. */
export async function storeProviderRequest(db: Db, operationId: string, request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { rows } = await db.query<{ provider_request: Record<string, unknown> }>(
    `UPDATE payments.payment_operations SET provider_request = COALESCE(provider_request, $2), updated_at = now()
     WHERE id = $1 RETURNING provider_request`,
    [operationId, request],
  );
  return rows[0]!.provider_request;
}

export async function settleOperation(
  client: pg.ClientBase,
  operationId: string,
  outcome: { state: OperationState; providerRef?: string | null; lastError?: string | null; retryInMs?: number },
) {
  const open = outcome.state === "PENDING" || outcome.state === "UNKNOWN";
  await client.query(
    `UPDATE payments.payment_operations
     SET state = $2, provider_ref = COALESCE($3, provider_ref), last_error = COALESCE($4, last_error),
         next_attempt_at = now() + make_interval(secs => $5), lease_until = NULL, lease_token = NULL, updated_at = now(),
         completed_at = CASE WHEN $6 THEN NULL ELSE now() END
     WHERE id = $1`,
    [operationId, outcome.state, outcome.providerRef ?? null, outcome.lastError?.slice(0, 300) ?? null, (outcome.retryInMs ?? 0) / 1000, open],
  );
}

/** Closes this payment's open operations of one kind (the canonical provider state already shows their effect). */
export async function settleOpenOperations(
  client: pg.ClientBase,
  paymentId: string,
  kind: OperationKind,
  state: OperationState,
  providerRef: string | null,
  lastError: string | null,
): Promise<number> {
  const { rowCount } = await client.query(
    `UPDATE payments.payment_operations
     SET state = $3, provider_ref = COALESCE($4, provider_ref), last_error = COALESCE($5, last_error),
         lease_until = NULL, lease_token = NULL, completed_at = now(), updated_at = now()
     WHERE payment_id = $1 AND operation = $2 AND state IN ('PENDING', 'UNKNOWN', 'REQUIRES_REVIEW')`,
    [paymentId, kind, state, providerRef, lastError],
  );
  return rowCount ?? 0;
}

export async function settleRefundOperation(
  client: pg.ClientBase,
  refundId: string,
  state: OperationState,
  providerRef: string,
  lastError: string | null,
) {
  await client.query(
    `UPDATE payments.payment_operations
     SET state = $2, provider_ref = COALESCE(provider_ref, $3), last_error = COALESCE($4, last_error),
         lease_until = NULL, lease_token = NULL, completed_at = now(), updated_at = now()
     WHERE refund_id = $1 AND state IN ('PENDING', 'UNKNOWN', 'REQUIRES_REVIEW')`,
    [refundId, state, providerRef, lastError],
  );
}

// --- Stripe customer mapping (one per user) ---

export interface CustomerRecord {
  userId: string;
  providerCustomerId: string | null;
  idempotencyKey: string;
  firstAttemptedAt: Date | null;
}

/** Creates the mapping row (with its stable key) if missing and marks the first attempt before any provider call. */
export async function beginCustomerAttempt(db: Db, userId: string, idempotencyKey: string): Promise<CustomerRecord> {
  const { rows } = await db.query(
    `INSERT INTO payments.payment_customers (user_id, idempotency_key, first_attempted_at)
     VALUES ($1, $2, now())
     ON CONFLICT (user_id) DO UPDATE
       SET first_attempted_at = COALESCE(payments.payment_customers.first_attempted_at, now()), updated_at = now()
     RETURNING user_id, provider_customer_id, idempotency_key, first_attempted_at`,
    [userId, idempotencyKey],
  );
  const row = rows[0]!;
  return { userId: row.user_id, providerCustomerId: row.provider_customer_id, idempotencyKey: row.idempotency_key, firstAttemptedAt: row.first_attempted_at };
}

/** First writer wins; returns the stored customer id. */
export async function storeCustomerId(db: Db, userId: string, customerId: string): Promise<string> {
  const { rows } = await db.query<{ provider_customer_id: string }>(
    `UPDATE payments.payment_customers SET provider_customer_id = COALESCE(provider_customer_id, $2), updated_at = now()
     WHERE user_id = $1 RETURNING provider_customer_id`,
    [userId, customerId],
  );
  return rows[0]!.provider_customer_id;
}

// --- Refunds ---

export interface RefundRecord {
  id: string;
  paymentId: string;
  amountMinor: number;
  currency: string;
  state: "PENDING" | "SUCCEEDED" | "FAILED";
  providerRefundId: string | null;
  reason: string;
  requestedBy: string;
  createdAt: Date;
}

const toRefund = (row: Record<string, any>): RefundRecord => ({
  id: row.id,
  paymentId: row.payment_id,
  amountMinor: Number(row.amount_minor),
  currency: row.currency,
  state: row.state,
  providerRefundId: row.provider_refund_id,
  reason: row.reason,
  requestedBy: row.requested_by,
  createdAt: row.created_at,
});

const REFUND_COLUMNS = "id, payment_id, amount_minor::text AS amount_minor, currency, state, provider_refund_id, reason, requested_by, created_at";

export async function insertRefund(
  client: pg.ClientBase,
  input: { id?: string; paymentId: string; amountMinor: number; currency: string; reason: string; requestedBy: string; state?: RefundRecord["state"]; providerRefundId?: string },
): Promise<RefundRecord> {
  const { rows } = await client.query(
    `INSERT INTO payments.refunds (id, payment_id, amount_minor, currency, reason, requested_by, state, provider_refund_id)
     VALUES (COALESCE($8::uuid, uuidv7()), $1, $2, $3, $4, $5, $6, $7) RETURNING ${REFUND_COLUMNS}`,
    [input.paymentId, input.amountMinor, input.currency, input.reason, input.requestedBy, input.state ?? "PENDING", input.providerRefundId ?? null, input.id ?? null],
  );
  return toRefund(rows[0]!);
}

export async function refundsOf(db: Db, paymentId: string): Promise<RefundRecord[]> {
  const { rows } = await db.query(`SELECT ${REFUND_COLUMNS} FROM payments.refunds WHERE payment_id = $1 ORDER BY created_at, id`, [paymentId]);
  return rows.map(toRefund);
}

/** Moves a refund to a final state once; returns true only for the transition that happened now. */
export async function finishRefund(
  client: pg.ClientBase,
  refundId: string,
  state: "SUCCEEDED" | "FAILED",
  providerRefundId: string | null,
): Promise<boolean> {
  const { rowCount } = await client.query(
    `UPDATE payments.refunds SET state = $2, provider_refund_id = COALESCE(provider_refund_id, $3), updated_at = now()
     WHERE id = $1 AND state = 'PENDING'`,
    [refundId, state, providerRefundId],
  );
  return rowCount === 1;
}

export async function setRefundProviderId(client: pg.ClientBase, refundId: string, providerRefundId: string) {
  await client.query("UPDATE payments.refunds SET provider_refund_id = COALESCE(provider_refund_id, $2), updated_at = now() WHERE id = $1", [
    refundId,
    providerRefundId,
  ]);
}

// --- Double-entry ledger ---

const POSTINGS = {
  CAPTURE: { debit: "processor_receivable", credit: "rider_payments" },
  REFUND: { debit: "rider_payments", credit: "processor_receivable" },
} as const;

/**
 * One balanced transaction per provider money movement, keyed by the
 * provider reference (charge for a capture, refund object for a refund).
 * A replay of the same movement inserts nothing: returns false.
 */
export async function recordLedger(
  client: pg.ClientBase,
  input: { paymentId: string; kind: "CAPTURE" | "REFUND"; providerRef: string; amountMinor: number; currency: string },
): Promise<boolean> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO payments.ledger_transactions (payment_id, kind, provider_ref, amount_minor, currency)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (kind, provider_ref) DO NOTHING RETURNING id`,
    [input.paymentId, input.kind, input.providerRef, input.amountMinor, input.currency],
  );
  const transactionId = rows[0]?.id;
  if (!transactionId) return false;
  const postings = POSTINGS[input.kind];
  await client.query(
    `INSERT INTO payments.ledger_entries (payment_id, transaction_id, entry_type, account, direction, amount_minor, currency)
     VALUES ($1, $2, $3, $4, 'DEBIT', $6, $7), ($1, $2, $3, $5, 'CREDIT', $6, $7)`,
    [input.paymentId, transactionId, input.kind, postings.debit, postings.credit, input.amountMinor, input.currency],
  );
  return true;
}

// --- Webhook inbox ---

export interface WebhookRow {
  providerAccount: string;
  eventId: string;
  eventType: string;
  objectId: string | null;
  attempts: number;
  leaseToken: string;
}

/** Durable, deduplicated by (account, event id). Returns false for a duplicate delivery. */
export async function insertWebhook(
  db: Db,
  input: {
    providerAccount: string;
    eventId: string;
    eventType: string;
    livemode: boolean;
    objectId: string | null;
    payload: Record<string, unknown>;
    status: "RECEIVED" | "IGNORED";
    outcome: string | null;
  },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO payments.webhook_inbox (provider_account, event_id, event_type, livemode, payload, status, object_id, outcome, processed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $6 = 'IGNORED' THEN now() END)
     ON CONFLICT (provider_account, event_id) DO NOTHING`,
    [input.providerAccount, input.eventId, input.eventType, input.livemode, input.payload, input.status, input.objectId, input.outcome],
  );
  return rowCount === 1;
}

export async function claimWebhooks(db: Db, limit: number, leaseSeconds: number): Promise<WebhookRow[]> {
  const { rows } = await db.query(
    `UPDATE payments.webhook_inbox w
     SET lease_until = now() + make_interval(secs => $2), lease_token = gen_random_uuid(), attempts = attempts + 1
     WHERE (w.provider_account, w.event_id) IN (
       SELECT provider_account, event_id FROM payments.webhook_inbox
       WHERE status = 'RECEIVED' AND next_attempt_at <= now() AND (lease_until IS NULL OR lease_until < now())
       ORDER BY received_at
       LIMIT $1
       FOR UPDATE SKIP LOCKED)
     RETURNING provider_account, event_id, event_type, object_id, attempts, lease_token`,
    [limit, leaseSeconds],
  );
  return rows.map((row) => ({
    providerAccount: row.provider_account,
    eventId: row.event_id,
    eventType: row.event_type,
    objectId: row.object_id,
    attempts: row.attempts,
    leaseToken: row.lease_token,
  }));
}

/** Final (PROCESSED, IGNORED, FAILED) or retry later (RECEIVED with a delay). Fenced by the lease token. */
export async function finishWebhook(
  db: Db,
  row: WebhookRow,
  status: "PROCESSED" | "IGNORED" | "FAILED" | "RECEIVED",
  outcome: string,
  retryInMs = 0,
): Promise<void> {
  await db.query(
    `UPDATE payments.webhook_inbox
     SET status = $4, outcome = $5, lease_until = NULL, lease_token = NULL,
         next_attempt_at = now() + make_interval(secs => $6),
         processed_at = CASE WHEN $4 = 'RECEIVED' THEN NULL ELSE now() END
     WHERE provider_account = $1 AND event_id = $2 AND lease_token = $3`,
    [row.providerAccount, row.eventId, row.leaseToken, status, outcome.slice(0, 100), retryInMs / 1000],
  );
}

// --- Reconciliation and review ---

/** Payments whose canonical status should be read again: pre-authorization ones often, authorized ones occasionally. */
export async function paymentsDueForSync(db: Db, limit: number): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM payments.payments
     WHERE provider_intent_id IS NOT NULL
       AND ((state IN ('CREATED','REQUIRES_ACTION','AUTHORIZATION_PENDING','UNKNOWN_RECONCILE')
             AND (provider_synced_at IS NULL OR provider_synced_at < now() - interval '2 minutes'))
         OR (state = 'AUTHORIZED'
             AND (provider_synced_at < now() - interval '30 minutes' OR authorization_expires_at < now())))
     ORDER BY provider_synced_at NULLS FIRST
     LIMIT $1`,
    [limit],
  );
  return rows.map((row) => row.id);
}

export interface ReviewItem {
  paymentId: string;
  rideId: string;
  state: PaymentState;
  reviewReason: string | null;
  operations: { id: string; operation: OperationKind; state: OperationState; lastError: string | null }[];
}

/** Payments an operator must look at: a review reason, or an operation waiting for review. */
export async function listReview(db: Db, limit: number): Promise<ReviewItem[]> {
  const { rows } = await db.query(
    `SELECT p.id, p.ride_id, p.state, p.review_reason,
            COALESCE(json_agg(json_build_object('id', o.id, 'operation', o.operation, 'state', o.state, 'lastError', o.last_error))
                     FILTER (WHERE o.id IS NOT NULL), '[]') AS operations
     FROM payments.payments p
     LEFT JOIN payments.payment_operations o ON o.payment_id = p.id AND o.state IN ('REQUIRES_REVIEW', 'UNKNOWN')
     WHERE p.review_reason IS NOT NULL
        OR EXISTS (SELECT 1 FROM payments.payment_operations r WHERE r.payment_id = p.id AND r.state = 'REQUIRES_REVIEW')
     GROUP BY p.id
     ORDER BY p.updated_at
     LIMIT $1`,
    [limit],
  );
  return rows.map((row) => ({ paymentId: row.id, rideId: row.ride_id, state: row.state, reviewReason: row.review_reason, operations: row.operations }));
}
