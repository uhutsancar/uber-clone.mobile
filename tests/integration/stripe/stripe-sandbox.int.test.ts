// `npm run test:stripe-sandbox`: the Stripe adapter against the real Stripe API
// in test mode (the live-key guard of loadStripeConfig refuses anything else).
// A few dozen calls; no card data is handled here: confirmation uses Stripe's
// test PaymentMethods (pm_card_visa, pm_card_chargeDeclined), as PaymentSheet
// would after the rider enters a test card. Client secrets and ids are never logged.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import Stripe from "stripe";

import { loadStripeConfig } from "../../../services/payment/src/config.ts";
import type { IntentRequest, PaymentProvider } from "../../../services/payment/src/domain/provider.ts";
import { STRIPE_API_VERSION, createStripeProvider, providerError } from "../../../services/payment/src/infrastructure/stripe-provider.ts";

const config = loadStripeConfig(process.env);
if (!config.secretKey) throw new Error("STRIPE_SECRET_KEY (test mode) is required for the Stripe Sandbox test");
const secretKey = config.secretKey;
const provider: PaymentProvider = createStripeProvider({ secretKey, webhookSecret: null, timeoutMs: 20_000 });
/** Plays the device's PaymentSheet confirmation with a Stripe test PaymentMethod. */
const client = new Stripe(secretKey, { apiVersion: STRIPE_API_VERSION, telemetry: false });

const run = randomUUID();
const userId = `it-${run}`;
let customerId = "";

const rejectsAs = (work: Promise<unknown>, kind: string, code?: string) =>
  assert.rejects(work, (error: { kind?: string; code?: string | null }) => {
    assert.equal(error.kind, kind);
    if (code) assert.equal(error.code, code);
    return true;
  });

async function newIntent(amount: number) {
  const paymentId = randomUUID();
  const request: IntentRequest = { amount, currency: "USD", customer: customerId, metadata: { paymentId, rideId: randomUUID() } };
  return { paymentId, request, intent: await provider.createIntent(request, `payment:${paymentId}:intent:1`) };
}

async function poll<T>(what: string, probe: () => Promise<T | null>, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Stripe search did not index ${what} in time`);
    await new Promise((resolve) => setTimeout(resolve, 6_000));
  }
}

test("customer and intent creation are idempotent per key; another request under the same key is a conflict", async () => {
  const first = await provider.createCustomer(userId, `customer:${userId}:create:v1`);
  const again = await provider.createCustomer(userId, `customer:${userId}:create:v1`);
  assert.equal(again.id, first.id);
  customerId = first.id;

  const { paymentId, request, intent } = await newIntent(1_234);
  const key = `payment:${paymentId}:intent:1`;
  assert.equal((await provider.createIntent(request, key)).id, intent.id, "a retried create returns the same intent");
  await rejectsAs(provider.createIntent({ ...request, amount: 1_235 }, key), "conflict");

  assert.equal(intent.status, "requires_payment_method");
  assert.equal(intent.captureMethod, "manual");
  assert.equal(intent.livemode, false);
  assert.equal(intent.currency, "USD");
  assert.equal(intent.amount, 1_234);
  assert.equal(intent.customerId, customerId);
  assert.deepEqual(intent.metadata, request.metadata);
  const session = await provider.sessionIntent(intent.id);
  assert.match(session.clientSecret ?? "", /_secret_/, "PaymentSheet gets a client secret");
});

test("authorize (manual capture), capture once, refund partially, over-refund rejected", async () => {
  assert.ok(customerId, "runs after the customer test");
  const { paymentId, intent } = await newIntent(2_500);
  await client.paymentIntents.confirm(intent.id, { payment_method: "pm_card_visa" });

  const held = await provider.retrieveIntent(intent.id);
  assert.equal(held.status, "requires_capture");
  assert.equal(held.amountCapturable, 2_500);
  assert.ok(held.captureBefore && held.captureBefore.getTime() > Date.now() + 24 * 3_600_000, "the authorization window is days long");
  assert.ok(held.latestChargeId);

  const captureKey = `payment:${paymentId}:capture:v1`;
  const captured = await provider.captureIntent(intent.id, 2_500, captureKey);
  assert.equal(captured.status, "succeeded");
  assert.equal(captured.amountReceived, 2_500);
  const replay = await provider.captureIntent(intent.id, 2_500, captureKey);
  assert.equal(replay.status, "succeeded", "a retried capture is answered from the key, not charged again");
  await rejectsAs(provider.captureIntent(intent.id, 2_500, `payment:${paymentId}:capture:v2`), "rejected", "payment_intent_unexpected_state");

  const refundId = randomUUID();
  const refundRequest = { paymentIntent: intent.id, amount: 700, metadata: { paymentId, refundId } };
  const refund = await provider.createRefund(refundRequest, `payment:${paymentId}:refund:${refundId}`);
  assert.equal((await provider.createRefund(refundRequest, `payment:${paymentId}:refund:${refundId}`)).id, refund.id);
  assert.equal(refund.amount, 700);
  assert.equal(refund.currency, "USD");
  assert.deepEqual(refund.metadata, { paymentId, refundId });
  assert.equal((await provider.retrieveRefund(refund.id)).paymentIntentId, intent.id);
  assert.deepEqual((await provider.listRefunds(intent.id)).map((item) => item.id), [refund.id]);
  const tooMuch = randomUUID();
  await rejectsAs(
    provider.createRefund({ paymentIntent: intent.id, amount: 1_801, metadata: { paymentId, refundId: tooMuch } }, `payment:${paymentId}:refund:${tooMuch}`),
    "rejected",
  );
});

test("an authorization is released by cancel; cancel is idempotent per key; a canceled intent cannot be captured", async () => {
  const { paymentId, intent } = await newIntent(1_800);
  await client.paymentIntents.confirm(intent.id, { payment_method: "pm_card_visa" });
  const cancelKey = `payment:${paymentId}:cancel:v1`;
  const canceled = await provider.cancelIntent(intent.id, cancelKey);
  assert.equal(canceled.status, "canceled");
  assert.equal(canceled.cancellationReason, "abandoned");
  assert.equal((await provider.cancelIntent(intent.id, cancelKey)).status, "canceled");
  await rejectsAs(provider.captureIntent(intent.id, 1_800, `payment:${paymentId}:capture:v1`), "rejected", "payment_intent_unexpected_state");
});

test("a declined card is a final decline with its code; the intent can be paid again", async () => {
  const { intent } = await newIntent(1_500);
  const declined = await client.paymentIntents.confirm(intent.id, { payment_method: "pm_card_chargeDeclined" }).then(
    () => null,
    (error: unknown) => providerError(error),
  );
  assert.equal(declined?.kind, "declined");
  assert.equal(declined?.code, "generic_decline");
  const after = await provider.retrieveIntent(intent.id);
  assert.equal(after.status, "requires_payment_method");
  assert.equal(after.lastErrorCode, "generic_decline");
});

test("past the key window: intents and the customer are found by metadata search", async () => {
  const { paymentId, intent } = await newIntent(1_100);
  const found = await poll("the intent", async () => {
    const intents = await provider.findIntents(paymentId);
    return intents.length > 0 ? intents : null;
  });
  assert.deepEqual(found.map((item) => item.id), [intent.id]);
  assert.equal((await poll("the customer", () => provider.findCustomer(userId))).id, customerId);
  await provider.cancelIntent(intent.id, `payment:${paymentId}:cancel:v1`);
});

test("error mapping: an unknown object is rejected, a bad key is retryable (never a silent success)", async () => {
  await rejectsAs(provider.retrieveIntent("pi_does_not_exist_000000"), "rejected", "resource_missing");
  const badKey = createStripeProvider({ secretKey: "sk_test_invalidKeyForMappingOnly000000", webhookSecret: null, timeoutMs: 20_000 });
  await rejectsAs(badKey.retrieveIntent("pi_does_not_exist_000000"), "retryable");
});
