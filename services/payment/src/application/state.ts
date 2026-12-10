import { PAYMENTS_TOPIC } from "@uber-clone/contracts";
import { appendOutboxEvent } from "@uber-clone/db";
import type pg from "pg";

import {
  OPEN_OPERATION_STATES,
  acceptsSnapshot,
  derivePaymentState,
  eventForState,
  intentMismatch,
  type OperationKind,
} from "../domain/payment.ts";
import type { IntentSnapshot, RefundSnapshot } from "../domain/provider.ts";
import * as repo from "../infrastructure/payment-repository.ts";
import type { PaymentPatch, PaymentRecord } from "../infrastructure/payment-repository.ts";

/*
 * The shared transactional core. The operation worker, the webhook worker,
 * the reconciler and the ride saga all change a payment through these
 * functions on a transaction that already holds the payment row lock, so
 * every path derives the same state, writes the ledger the same way and
 * emits each event exactly once with the payment's own version.
 */

export interface ChangeContext {
  correlationId: string;
  causationId?: string | null;
}

export interface ExtraEvent {
  type: "PaymentCaptureFailed" | "RefundSucceeded";
  reason: string | null;
  refundedMinor?: number;
}

const PRE_AUTHORIZATION = new Set(["requires_payment_method", "requires_confirmation", "requires_action", "processing"]);

/**
 * Recomputes the state from the canonical provider status and the open
 * operations, stores the patch and publishes the resulting events in the
 * same transaction. `patch.state` only sets the local final outcome
 * (FAILED or CANCELLED without a provider object).
 */
export async function refresh(
  client: pg.ClientBase,
  payment: PaymentRecord,
  patch: PaymentPatch,
  context: ChangeContext & { reason?: string | null; events?: ExtraEvent[] },
): Promise<PaymentRecord> {
  const operations = await repo.operationsOf(client, payment.id);
  const open = operations.filter((operation) => OPEN_OPERATION_STATES.includes(operation.state));
  const merged = { ...payment, ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) } as PaymentRecord;
  const unresolved =
    (merged.providerIntentId === null && open.some((operation) => operation.operation === "AUTHORIZE" && operation.state !== "PENDING")) ||
    (merged.reviewReason?.startsWith("intent_mismatch") ?? false);
  const state = derivePaymentState({
    current: patch.state ?? payment.state,
    providerStatus: merged.providerStatus,
    capturedMinor: merged.capturedMinor,
    refundedMinor: merged.refundedMinor,
    open: new Set<OperationKind>(open.map((operation) => operation.operation)),
    unresolved,
  });

  const stateEvent = state !== payment.state ? eventForState(state) : null;
  const events: { type: string; reason: string | null; refundedMinor?: number }[] = [
    ...(stateEvent ? [{ type: stateEvent, reason: context.reason ?? null }] : []),
    ...(context.events ?? []),
  ];
  const patched = Object.values(patch).some((value) => value !== undefined);
  if (state === payment.state && !patched && events.length === 0) return payment;

  const updated = await repo.updatePayment(client, payment.id, { ...patch, state }, state !== payment.state || events.length > 0);
  for (const [index, event] of events.entries()) {
    await appendOutboxEvent(client, "payments", {
      eventType: event.type,
      aggregateType: "payment",
      aggregateId: updated.id,
      aggregateVersion: updated.version,
      eventIndex: index,
      topic: PAYMENTS_TOPIC,
      partitionKey: updated.rideId,
      producer: "payment-service",
      correlationId: context.correlationId,
      causationId: context.causationId ?? null,
      // Ids, states and server-owned amounts only: no provider ids, secrets or card data on the bus.
      payload: {
        paymentId: updated.id,
        rideId: updated.rideId,
        state: updated.state,
        amountMinor: updated.amountMinor,
        currency: updated.currency,
        authorizedUntil: updated.authorizationExpiresAt?.toISOString() ?? null,
        reason: event.reason?.slice(0, 100) ?? null,
        ...(event.refundedMinor === undefined ? {} : { refundedMinor: event.refundedMinor }),
      },
    });
  }
  return updated;
}

/**
 * Applies a canonical PaymentIntent read at `readAt`. A provider object that
 * does not match the payment (id, metadata, amount, currency, test mode,
 * manual capture) is never applied: the payment goes to review. An older or
 * lower status than the stored one is ignored. A capture is booked in the
 * ledger once per charge; operations whose effect the status proves are
 * closed here, whichever path saw it first.
 */
export async function applyIntent(
  client: pg.ClientBase,
  payment: PaymentRecord,
  intent: IntentSnapshot,
  readAt: Date,
  context: ChangeContext,
): Promise<PaymentRecord> {
  const mismatch = intentMismatch(
    { paymentId: payment.id, rideId: payment.rideId, amountMinor: payment.amountMinor, currency: payment.currency, intentId: payment.providerIntentId },
    intent,
  );
  if (mismatch) {
    const reason = `intent_mismatch:${mismatch}`;
    if (!payment.providerIntentId) await repo.settleOpenOperations(client, payment.id, "AUTHORIZE", "REQUIRES_REVIEW", null, reason);
    return refresh(client, payment, { reviewReason: reason }, context);
  }

  const patch: PaymentPatch = {};
  const events: ExtraEvent[] = [];
  if (!payment.providerIntentId) {
    patch.providerIntentId = intent.id;
    await repo.settleOpenOperations(client, payment.id, "AUTHORIZE", "SUCCEEDED", intent.id, null);
  }
  if (acceptsSnapshot(payment, { status: intent.status, readAt })) {
    patch.providerStatus = intent.status;
    patch.providerSyncedAt = readAt;
    if (PRE_AUTHORIZATION.has(intent.status)) patch.lastErrorCode = intent.lastErrorCode;
    if (intent.status === "requires_capture") {
      patch.authorizedMinor = intent.amountCapturable;
      patch.authorizationExpiresAt = intent.captureBefore;
      patch.lastErrorCode = null;
    }
  }

  // succeeded and canceled are final: any snapshot showing them is authoritative.
  if (intent.status === "succeeded") {
    patch.capturedMinor = intent.amountReceived;
    patch.authorizedMinor = Math.max(payment.authorizedMinor, patch.authorizedMinor ?? 0, intent.amountReceived);
    if (intent.latestChargeId && intent.amountReceived > 0) {
      await repo.recordLedger(client, {
        paymentId: payment.id,
        kind: "CAPTURE",
        providerRef: intent.latestChargeId,
        amountMinor: intent.amountReceived,
        currency: payment.currency,
      });
    }
    await repo.settleOpenOperations(client, payment.id, "CAPTURE", "SUCCEEDED", intent.latestChargeId, null);
    if (await repo.settleOpenOperations(client, payment.id, "CANCEL", "REQUIRES_REVIEW", null, "cancel_after_capture")) {
      patch.reviewReason = "cancel_after_capture";
    }
  }
  if (intent.status === "canceled") {
    await repo.settleOpenOperations(client, payment.id, "CANCEL", "SUCCEEDED", intent.id, null);
    if (await repo.settleOpenOperations(client, payment.id, "CAPTURE", "REQUIRES_REVIEW", null, "capture_impossible:canceled")) {
      patch.reviewReason = "capture_impossible:canceled";
      events.push({ type: "PaymentCaptureFailed", reason: `intent_canceled:${intent.cancellationReason ?? "unknown"}` });
    }
  }

  const reason = intent.status === "canceled" ? (intent.cancellationReason ?? "canceled") : intent.lastErrorCode;
  return refresh(client, payment, patch, { ...context, reason, events });
}

/**
 * Applies the canonical refunds of the payment's intent: our own refunds
 * (matched by provider id or metadata) and ones made outside the service
 * (e.g. the Stripe Dashboard), which are recorded once they succeed. Each
 * successful refund is one ledger transaction and one RefundSucceeded event.
 */
export async function applyRefunds(
  client: pg.ClientBase,
  payment: PaymentRecord,
  refunds: readonly RefundSnapshot[],
  context: ChangeContext,
): Promise<PaymentRecord> {
  const known = await repo.refundsOf(client, payment.id);
  const events: ExtraEvent[] = [];
  let reviewReason: string | undefined;

  for (const refund of refunds) {
    if (refund.paymentIntentId !== payment.providerIntentId) continue;
    if (refund.currency !== payment.currency) {
      reviewReason = "refund_currency_mismatch";
      continue;
    }
    let row = known.find((item) => item.providerRefundId === refund.id) ?? known.find((item) => item.id === refund.metadata.refundId);
    if (row && row.amountMinor !== refund.amount) {
      reviewReason = "refund_amount_mismatch";
      continue;
    }
    if (!row) {
      if (refund.status !== "succeeded") continue;
      row = await repo.insertRefund(client, {
        paymentId: payment.id,
        amountMinor: refund.amount,
        currency: refund.currency,
        reason: "provider_refund",
        requestedBy: "stripe",
        providerRefundId: refund.id,
      });
    } else if (!row.providerRefundId) {
      await repo.setRefundProviderId(client, row.id, refund.id);
    }

    if (refund.status === "succeeded") {
      await repo.recordLedger(client, {
        paymentId: payment.id,
        kind: "REFUND",
        providerRef: refund.id,
        amountMinor: refund.amount,
        currency: payment.currency,
      });
      if (await repo.finishRefund(client, row.id, "SUCCEEDED", refund.id)) {
        events.push({ type: "RefundSucceeded", reason: null, refundedMinor: refund.amount });
      }
      await repo.settleRefundOperation(client, row.id, "SUCCEEDED", refund.id, null);
    } else if (refund.status === "failed" || refund.status === "canceled") {
      if (await repo.finishRefund(client, row.id, "FAILED", refund.id)) reviewReason = `refund_failed:${refund.failureReason ?? refund.status}`;
      await repo.settleRefundOperation(client, row.id, "FAILED", refund.id, refund.failureReason ?? refund.status);
    }
  }

  const refundedMinor = (await repo.refundsOf(client, payment.id))
    .filter((item) => item.state === "SUCCEEDED")
    .reduce((sum, item) => sum + item.amountMinor, 0);
  return refresh(client, payment, { refundedMinor, reviewReason }, { ...context, events });
}
