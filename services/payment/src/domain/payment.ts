import { CURRENCIES, MAX_AMOUNT_MINOR, isSupportedCurrency, type PaymentState } from "@uber-clone/contracts";

import type { IntentSnapshot } from "./provider.ts";

export type { PaymentState };
export type OperationKind = "AUTHORIZE" | "CAPTURE" | "CANCEL" | "REFUND";
export type OperationState = "PENDING" | "UNKNOWN" | "SUCCEEDED" | "FAILED" | "REQUIRES_REVIEW";

/** An operation still in flight or waiting for an operator: it shapes the payment state. */
export const OPEN_OPERATION_STATES: readonly OperationState[] = ["PENDING", "UNKNOWN", "REQUIRES_REVIEW"];

/*
 * Stable provider idempotency keys, derived from the business operation
 * (docs/spec/04 §8.2 level 3). A retry always sends the same key and the same
 * stored request; a new key is never minted for an unresolved outcome.
 */
export const operationKey = {
  intent: (paymentId: string, attempt: number) => `payment:${paymentId}:intent:${attempt}`,
  capture: (paymentId: string) => `payment:${paymentId}:capture:v1`,
  cancel: (paymentId: string) => `payment:${paymentId}:cancel:v1`,
  refund: (paymentId: string, refundId: string) => `payment:${paymentId}:refund:${refundId}`,
  customer: (userId: string) => `customer:${userId}:create:v1`,
};

/**
 * Stripe prunes idempotency keys after at least 24 hours. Past this age the
 * same key could create a second object, so the worker reconciles by
 * retrieval instead of resending (and escalates when it cannot prove the
 * outcome).
 */
export const IDEMPOTENCY_WINDOW_MS = 23 * 60 * 60 * 1000;

export function withinIdempotencyWindow(firstAttemptedAt: Date | null, now: Date): boolean {
  return firstAttemptedAt === null || now.getTime() - firstAttemptedAt.getTime() < IDEMPOTENCY_WINDOW_MS;
}

/** Why an amount cannot be charged at all (fails the payment before any provider call). */
export function unchargeableReason(amountMinor: number, currency: string): string | null {
  if (!isSupportedCurrency(currency)) return "unsupported_currency";
  if (!Number.isSafeInteger(amountMinor) || amountMinor > MAX_AMOUNT_MINOR) return "amount_out_of_range";
  if (amountMinor < CURRENCIES[currency].minChargeMinor) return "amount_below_minimum";
  return null;
}

/*
 * Canonical provider status ordering. A PaymentIntent only moves forward:
 * pre-authorization statuses may alternate (a declined card returns to
 * requires_payment_method), requires_capture only ends in succeeded or
 * canceled, and those two are final. A webhook or a slow read can arrive out
 * of order, so an older or lower status never overwrites a newer one.
 */
const RANK: Record<string, number> = {
  requires_payment_method: 1,
  requires_confirmation: 1,
  requires_action: 1,
  processing: 1,
  requires_capture: 2,
  succeeded: 3,
  canceled: 3,
};

export function isKnownIntentStatus(status: string): boolean {
  return status in RANK;
}

/**
 * Whether a canonical snapshot read at `readAt` may replace the stored one.
 * Final statuses never change; a lower rank is stale; within the
 * pre-authorization rank the later read wins.
 */
export function acceptsSnapshot(
  stored: { providerStatus: string | null; providerSyncedAt: Date | null },
  next: { status: string; readAt: Date },
): boolean {
  if (!isKnownIntentStatus(next.status)) return false;
  if (stored.providerStatus === null) return true;
  const before = RANK[stored.providerStatus] ?? 0;
  const after = RANK[next.status]!;
  if (before === 3) return next.status === stored.providerStatus;
  if (after !== before) return after > before;
  return stored.providerSyncedAt === null || next.readAt.getTime() >= stored.providerSyncedAt.getTime();
}

export interface StateFacts {
  current: PaymentState;
  providerStatus: string | null;
  capturedMinor: number;
  refundedMinor: number;
  /** Kinds of this payment's PENDING, UNKNOWN or REQUIRES_REVIEW operations. */
  open: ReadonlySet<OperationKind>;
  /** The intent create outcome is unknown, or the provider object did not match: an operator or the reconciler must decide. */
  unresolved: boolean;
}

/**
 * The payment state follows from the canonical provider status and the open
 * operations, so every path (worker, webhook, reconciler) computes the same
 * answer. FAILED and CANCELLED without any provider object are local final
 * outcomes (rejected before a call, or cancelled before the first attempt).
 */
export function derivePaymentState(facts: StateFacts): PaymentState {
  const { open } = facts;
  switch (facts.providerStatus) {
    case null:
      if (facts.current === "FAILED" || facts.current === "CANCELLED") return facts.current;
      if (facts.unresolved) return "UNKNOWN_RECONCILE";
      return open.has("CANCEL") ? "CANCEL_PENDING" : "CREATED";
    case "succeeded":
      if (open.has("REFUND")) return "REFUND_PENDING";
      if (facts.refundedMinor > 0) return facts.refundedMinor >= facts.capturedMinor ? "REFUNDED" : "PARTIALLY_REFUNDED";
      return "CAPTURED";
    case "canceled":
      return "CANCELLED";
    case "requires_capture":
      if (open.has("CANCEL")) return "CANCEL_PENDING";
      if (open.has("CAPTURE")) return "CAPTURE_PENDING";
      return facts.unresolved ? "UNKNOWN_RECONCILE" : "AUTHORIZED";
    default:
      if (open.has("CANCEL")) return "CANCEL_PENDING";
      if (facts.unresolved) return "UNKNOWN_RECONCILE";
      if (facts.providerStatus === "processing") return "AUTHORIZATION_PENDING";
      if (facts.providerStatus === "requires_action") return "REQUIRES_ACTION";
      return "CREATED";
  }
}

/** States in which the rider may still confirm the intent in PaymentSheet. */
export const PAYABLE_STATES: ReadonlySet<PaymentState> = new Set(["CREATED", "REQUIRES_ACTION"]);

/** States before an authorization: the provider status is read again when a client polls or a sweep runs. */
export const PRE_AUTHORIZATION_STATES: ReadonlySet<PaymentState> = new Set([
  "CREATED",
  "REQUIRES_ACTION",
  "AUTHORIZATION_PENDING",
  "UNKNOWN_RECONCILE",
]);

export interface ExpectedIntent {
  paymentId: string;
  rideId: string;
  amountMinor: number;
  currency: string;
  intentId: string | null;
}

/**
 * Validates a provider object against the payment it claims to belong to:
 * id, internal metadata, amount, currency, test mode and manual capture
 * (docs/spec/04 §8.1). Returns the first mismatch, or null.
 */
export function intentMismatch(expected: ExpectedIntent, intent: IntentSnapshot): string | null {
  if (expected.intentId !== null && intent.id !== expected.intentId) return "intent_id";
  if (intent.livemode) return "livemode";
  if (intent.metadata.paymentId !== expected.paymentId) return "metadata_payment";
  if (intent.metadata.rideId !== expected.rideId) return "metadata_ride";
  if (intent.amount !== expected.amountMinor) return "amount";
  if (intent.currency !== expected.currency) return "currency";
  if (intent.captureMethod !== "manual") return "capture_method";
  return null;
}

/** Event emitted when a payment reaches a state (none for intermediate ones). */
export function eventForState(state: PaymentState): string | null {
  switch (state) {
    case "AUTHORIZED":
      return "PaymentAuthorized";
    case "CAPTURED":
      return "PaymentCaptured";
    case "CANCELLED":
      return "PaymentCancelled";
    case "FAILED":
      return "PaymentFailed";
    default:
      return null;
  }
}
