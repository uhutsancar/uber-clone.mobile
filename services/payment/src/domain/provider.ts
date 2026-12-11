/*
 * The payment provider port. The Stripe adapter implements it for the
 * service; the integration tests use a controlled implementation with the
 * same idempotency semantics. Snapshots carry only what the service
 * validates or stores: no card data, no client secret (that is read on
 * demand and never persisted).
 */

export interface IntentSnapshot {
  id: string;
  /** Canonical Stripe status: requires_payment_method, requires_action, processing, requires_capture, succeeded, canceled... */
  status: string;
  amount: number;
  amountCapturable: number;
  amountReceived: number;
  /** Upper-case ISO 4217. */
  currency: string;
  livemode: boolean;
  captureMethod: string;
  metadata: Record<string, string>;
  customerId: string | null;
  latestChargeId: string | null;
  /** Card authorizations must be captured before this instant. */
  captureBefore: Date | null;
  /** Decline or error code of the last failed confirmation (never a message). */
  lastErrorCode: string | null;
  cancellationReason: string | null;
}

export interface RefundSnapshot {
  id: string;
  /** pending, requires_action, succeeded, failed, canceled */
  status: string;
  amount: number;
  currency: string;
  paymentIntentId: string | null;
  metadata: Record<string, string>;
  failureReason: string | null;
}

/** The exact PaymentIntent create parameters, stored on the operation before the first call. */
export interface IntentRequest {
  amount: number;
  currency: string;
  customer: string;
  metadata: { paymentId: string; rideId: string };
}

/** A saved card: display fields only (no number, no fingerprint). */
export interface CardSnapshot {
  id: string;
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
  /** The customer the card is attached to, or null once detached. */
  customerId: string | null;
}

export interface RefundRequest {
  paymentIntent: string;
  amount: number;
  metadata: { paymentId: string; refundId: string };
}

export interface WebhookEvent {
  id: string;
  type: string;
  livemode: boolean;
  /** Connected account id, or null for the platform account itself. */
  account: string | null;
  created: number;
  apiVersion: string | null;
  object: { id: string; object: string; paymentIntent: string | null };
}

/**
 * declined: the provider refused the payment method or the money movement (final for this request).
 * rejected: the request was invalid or not allowed in the object's state (nothing happened).
 * retryable: nothing happened and the same request may be sent again later (rate limit, lock, credentials).
 * uncertain: the request may or may not have taken effect (timeout, connection drop, 5xx).
 * conflict: the idempotency key was reused with other parameters, or is still in use.
 */
export type ProviderErrorKind = "declined" | "rejected" | "retryable" | "uncertain" | "conflict";

export class ProviderError extends Error {
  override name = "ProviderError";
  readonly kind: ProviderErrorKind;
  /** Provider error code (e.g. card_declined, payment_intent_unexpected_state); never the message. */
  readonly code: string | null;
  constructor(kind: ProviderErrorKind, code: string | null, message: string) {
    super(message);
    this.kind = kind;
    this.code = code;
  }
}

/** The webhook signature or payload is not acceptable: answer 400, store nothing. */
export class WebhookSignatureError extends Error {
  override name = "WebhookSignatureError";
}

export interface PaymentProvider {
  createCustomer(userId: string, idempotencyKey: string): Promise<{ id: string }>;
  /** Finds the customer created for this user (metadata search), for reconciliation past the key window. */
  findCustomer(userId: string): Promise<{ id: string } | null>;
  createIntent(request: IntentRequest, idempotencyKey: string): Promise<IntentSnapshot>;
  retrieveIntent(intentId: string): Promise<IntentSnapshot>;
  /** Finds intents created for this payment (metadata search). */
  findIntents(paymentId: string): Promise<IntentSnapshot[]>;
  /** The canonical intent plus its client secret for PaymentSheet. The secret is read on demand, never stored or logged. */
  sessionIntent(intentId: string): Promise<{ intent: IntentSnapshot; clientSecret: string | null }>;
  captureIntent(intentId: string, amountToCapture: number, idempotencyKey: string): Promise<IntentSnapshot>;
  cancelIntent(intentId: string, idempotencyKey: string): Promise<IntentSnapshot>;
  createRefund(request: RefundRequest, idempotencyKey: string): Promise<RefundSnapshot>;
  retrieveRefund(refundId: string): Promise<RefundSnapshot>;
  /** Every refund of the intent's charges, for reconciling refunds made outside the service. */
  listRefunds(intentId: string): Promise<RefundSnapshot[]>;
  /** Cards attached to the customer, newest first, and the customer's default card id. */
  listCards(customerId: string): Promise<{ cards: CardSnapshot[]; defaultCardId: string | null }>;
  /** A card PaymentMethod, or null when it does not exist or is not a card. */
  retrieveCard(paymentMethodId: string): Promise<CardSnapshot | null>;
  /** A SetupIntent that attaches the card the rider enters to the customer. The secret is returned, never stored. */
  createCardSetup(customerId: string, userId: string, idempotencyKey: string): Promise<{ clientSecret: string }>;
  detachCard(paymentMethodId: string): Promise<void>;
  setDefaultCard(customerId: string, paymentMethodId: string): Promise<void>;
  /** Verifies the raw body against the Stripe-Signature header; throws WebhookSignatureError. */
  verifyWebhook(rawBody: Buffer, signatureHeader: string): WebhookEvent;
}
