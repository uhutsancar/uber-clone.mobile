import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import Stripe from "stripe";

import { loadStripeConfig } from "../src/config.ts";
import {
  IDEMPOTENCY_WINDOW_MS,
  acceptsSnapshot,
  derivePaymentState,
  eventForState,
  intentMismatch,
  operationKey,
  unchargeableReason,
  withinIdempotencyWindow,
  type OperationKind,
  type StateFacts,
} from "../src/domain/payment.ts";
import { WebhookSignatureError, type IntentSnapshot } from "../src/domain/provider.ts";
import { createStripeProvider, providerError } from "../src/infrastructure/stripe-provider.ts";

const facts = (overrides: Omit<Partial<StateFacts>, "open"> & { open?: OperationKind[] } = {}): StateFacts => ({
  current: "CREATED",
  providerStatus: null,
  capturedMinor: 0,
  refundedMinor: 0,
  unresolved: false,
  ...overrides,
  open: new Set(overrides.open ?? []),
});

test("payment state follows the canonical intent status and the open operations", () => {
  assert.equal(derivePaymentState(facts()), "CREATED");
  assert.equal(derivePaymentState(facts({ unresolved: true })), "UNKNOWN_RECONCILE");
  assert.equal(derivePaymentState(facts({ current: "FAILED" })), "FAILED");
  assert.equal(derivePaymentState(facts({ current: "CANCELLED", unresolved: true })), "CANCELLED");
  assert.equal(derivePaymentState(facts({ open: ["CANCEL"] })), "CANCEL_PENDING");
  assert.equal(derivePaymentState(facts({ providerStatus: "requires_payment_method" })), "CREATED");
  assert.equal(derivePaymentState(facts({ providerStatus: "requires_action" })), "REQUIRES_ACTION");
  assert.equal(derivePaymentState(facts({ providerStatus: "processing" })), "AUTHORIZATION_PENDING");
  assert.equal(derivePaymentState(facts({ providerStatus: "requires_capture" })), "AUTHORIZED");
  assert.equal(derivePaymentState(facts({ providerStatus: "requires_capture", open: ["CAPTURE"] })), "CAPTURE_PENDING");
  assert.equal(derivePaymentState(facts({ providerStatus: "requires_capture", open: ["CANCEL", "CAPTURE"] })), "CANCEL_PENDING");
  assert.equal(derivePaymentState(facts({ providerStatus: "canceled" })), "CANCELLED");
  assert.equal(derivePaymentState(facts({ providerStatus: "succeeded", capturedMinor: 1995 })), "CAPTURED");
  assert.equal(derivePaymentState(facts({ providerStatus: "succeeded", capturedMinor: 1995, open: ["REFUND"] })), "REFUND_PENDING");
  assert.equal(derivePaymentState(facts({ providerStatus: "succeeded", capturedMinor: 1995, refundedMinor: 500 })), "PARTIALLY_REFUNDED");
  assert.equal(derivePaymentState(facts({ providerStatus: "succeeded", capturedMinor: 1995, refundedMinor: 1995 })), "REFUNDED");
});

test("an older or lower provider status never overwrites a newer one", () => {
  const t0 = new Date("2026-12-10T10:00:00Z");
  const t1 = new Date("2026-12-10T10:00:05Z");
  const stored = (providerStatus: string | null, providerSyncedAt: Date | null = t1) => ({ providerStatus, providerSyncedAt });
  assert.equal(acceptsSnapshot(stored(null, null), { status: "requires_payment_method", readAt: t0 }), true);
  assert.equal(acceptsSnapshot(stored("requires_payment_method"), { status: "requires_capture", readAt: t0 }), true, "forward even if read earlier");
  assert.equal(acceptsSnapshot(stored("requires_capture"), { status: "requires_payment_method", readAt: t1 }), false, "payment_failed after authorization");
  assert.equal(acceptsSnapshot(stored("succeeded"), { status: "canceled", readAt: t1 }), false, "final statuses never change");
  assert.equal(acceptsSnapshot(stored("canceled"), { status: "requires_capture", readAt: t1 }), false);
  assert.equal(acceptsSnapshot(stored("succeeded"), { status: "succeeded", readAt: t1 }), true);
  assert.equal(acceptsSnapshot(stored("requires_action"), { status: "requires_payment_method", readAt: t0 }), false, "older read in the same rank");
  assert.equal(acceptsSnapshot(stored("requires_action", t0), { status: "requires_payment_method", readAt: t1 }), true);
  assert.equal(acceptsSnapshot(stored(null, null), { status: "some_future_status", readAt: t1 }), false);
});

const intent = (overrides: Partial<IntentSnapshot> = {}): IntentSnapshot => ({
  id: "pi_test_1",
  status: "requires_capture",
  amount: 1995,
  amountCapturable: 1995,
  amountReceived: 0,
  currency: "USD",
  livemode: false,
  captureMethod: "manual",
  metadata: { paymentId: "p1", rideId: "r1" },
  customerId: "cus_1",
  latestChargeId: "ch_1",
  captureBefore: null,
  lastErrorCode: null,
  cancellationReason: null,
  ...overrides,
});

test("a provider object must match the payment's id, metadata, amount, currency, mode and capture method", () => {
  const expected = { paymentId: "p1", rideId: "r1", amountMinor: 1995, currency: "USD", intentId: null };
  assert.equal(intentMismatch(expected, intent()), null);
  assert.equal(intentMismatch({ ...expected, intentId: "pi_other" }, intent()), "intent_id");
  assert.equal(intentMismatch(expected, intent({ livemode: true })), "livemode");
  assert.equal(intentMismatch(expected, intent({ metadata: {} })), "metadata_payment", "a metadata-less fixture event never matches");
  assert.equal(intentMismatch(expected, intent({ metadata: { paymentId: "p1", rideId: "r2" } })), "metadata_ride");
  assert.equal(intentMismatch(expected, intent({ amount: 1994 })), "amount");
  assert.equal(intentMismatch(expected, intent({ currency: "EUR" })), "currency");
  assert.equal(intentMismatch(expected, intent({ captureMethod: "automatic" })), "capture_method");
});

test("stable provider keys come from the business operation, and the key window is enforced", () => {
  const paymentId = randomUUID();
  assert.equal(operationKey.intent(paymentId, 1), `payment:${paymentId}:intent:1`);
  assert.equal(operationKey.capture(paymentId), `payment:${paymentId}:capture:v1`);
  assert.equal(operationKey.refund(paymentId, "r"), `payment:${paymentId}:refund:r`);
  assert.equal(operationKey.customer("u"), "customer:u:create:v1");
  const now = new Date("2026-12-10T12:00:00Z");
  assert.equal(withinIdempotencyWindow(null, now), true);
  assert.equal(withinIdempotencyWindow(new Date(now.getTime() - IDEMPOTENCY_WINDOW_MS + 1000), now), true);
  assert.equal(withinIdempotencyWindow(new Date(now.getTime() - IDEMPOTENCY_WINDOW_MS), now), false);
});

test("amounts below the currency minimum, above the provider maximum or in other currencies are not chargeable", () => {
  assert.equal(unchargeableReason(1995, "USD"), null);
  assert.equal(unchargeableReason(49, "USD"), "amount_below_minimum");
  assert.equal(unchargeableReason(100_000_000, "USD"), "amount_out_of_range");
  assert.equal(unchargeableReason(1995, "TRY"), "unsupported_currency");
  assert.equal(eventForState("AUTHORIZED"), "PaymentAuthorized");
  assert.equal(eventForState("CAPTURE_PENDING"), null);
});

test("live-mode guard: only Stripe test-mode keys are accepted", () => {
  assert.equal(loadStripeConfig({}).secretKey, null);
  assert.equal(loadStripeConfig({ STRIPE_SECRET_KEY: "sk_test_abc123" }).secretKey, "sk_test_abc123");
  assert.equal(loadStripeConfig({ STRIPE_SECRET_KEY: "rk_test_abc123" }).secretKey, "rk_test_abc123");
  assert.throws(() => loadStripeConfig({ STRIPE_SECRET_KEY: "sk_live_abc123" }), /test-mode/);
  assert.throws(() => loadStripeConfig({ STRIPE_SECRET_KEY: "pk_test_abc123" }), /test-mode/);
  assert.throws(() => loadStripeConfig({ STRIPE_WEBHOOK_SECRET: "not-a-secret" }), /whsec_/);
});

test("Stripe SDK errors map to outcomes: decline, rejection, retry, uncertain, key conflict", () => {
  const raw = (type: string, extra: Record<string, unknown> = {}) => ({ type, message: "x", ...extra }) as never;
  assert.equal(providerError(new Stripe.errors.StripeCardError(raw("card_error", { decline_code: "insufficient_funds" }))).kind, "declined");
  assert.equal(providerError(new Stripe.errors.StripeCardError(raw("card_error", { decline_code: "insufficient_funds" }))).code, "insufficient_funds");
  assert.equal(providerError(new Stripe.errors.StripeInvalidRequestError(raw("invalid_request_error", { code: "payment_intent_unexpected_state" }))).kind, "rejected");
  assert.equal(providerError(new Stripe.errors.StripeRateLimitError(raw("rate_limit_error"))).kind, "retryable");
  assert.equal(providerError(new Stripe.errors.StripeInvalidRequestError(raw("invalid_request_error", { code: "idempotency_key_in_use" }))).kind, "retryable");
  assert.equal(providerError(new Stripe.errors.StripeIdempotencyError(raw("idempotency_error"))).kind, "conflict");
  assert.equal(providerError(new Stripe.errors.StripeConnectionError(raw("api_connection_error"))).kind, "uncertain");
  assert.equal(providerError(new Stripe.errors.StripeAPIError(raw("api_error"))).kind, "uncertain");
  assert.equal(providerError(new TypeError("socket hang up")).kind, "uncertain");
});

test("webhook signatures are verified over the raw bytes with a timestamp tolerance", () => {
  const secret = "whsec_unitTestSecret";
  const provider = createStripeProvider({ secretKey: "sk_test_unit", webhookSecret: secret });
  const payload = JSON.stringify({
    id: "evt_1",
    object: "event",
    type: "payment_intent.amount_capturable_updated",
    livemode: false,
    created: Math.floor(Date.now() / 1000),
    api_version: "2026-11-18.endive",
    data: { object: { id: "pi_1", object: "payment_intent" } },
  });
  const header = Stripe.webhooks.generateTestHeaderString({ payload, secret });
  const event = provider.verifyWebhook(Buffer.from(payload), header);
  assert.deepEqual(event.object, { id: "pi_1", object: "payment_intent", paymentIntent: "pi_1" });
  assert.equal(event.account, null);

  const refund = JSON.stringify({ ...JSON.parse(payload), id: "evt_2", type: "refund.updated", data: { object: { id: "re_1", object: "refund", payment_intent: "pi_1" } } });
  assert.equal(provider.verifyWebhook(Buffer.from(refund), Stripe.webhooks.generateTestHeaderString({ payload: refund, secret })).object.paymentIntent, "pi_1");

  assert.throws(() => provider.verifyWebhook(Buffer.from(payload.replace("1995", "1")+" "), header), WebhookSignatureError, "modified body");
  assert.throws(() => provider.verifyWebhook(Buffer.from(payload), Stripe.webhooks.generateTestHeaderString({ payload, secret: "whsec_other" })), WebhookSignatureError);
  const stale = Stripe.webhooks.generateTestHeaderString({ payload, secret, timestamp: Math.floor(Date.now() / 1000) - 3600 });
  assert.throws(() => provider.verifyWebhook(Buffer.from(payload), stale), WebhookSignatureError, "replay outside the tolerance");
  assert.throws(() => createStripeProvider({ secretKey: "sk_test_unit", webhookSecret: null }).verifyWebhook(Buffer.from(payload), header), WebhookSignatureError);
});
