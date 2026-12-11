// A controlled PaymentProvider for the Faz 4 integration tests (test code only,
// never imported by a service). It keeps Stripe's idempotency semantics: the
// same key with the same parameters returns the first result, the same key
// with other parameters is a conflict, and an effect happens once per key.
// Faults can be injected per call: an uncertain failure before or after the
// effect (connection drop / timeout), a decline, a rejection or a retryable
// error. Webhook signatures are verified by the real Stripe adapter.
import { randomBytes } from "node:crypto";

import Stripe from "stripe";

import {
  ProviderError,
  type CardSnapshot,
  type IntentRequest,
  type IntentSnapshot,
  type PaymentProvider,
  type RefundRequest,
  type RefundSnapshot,
} from "../../../services/payment/src/domain/provider.ts";
import { createStripeProvider } from "../../../services/payment/src/infrastructure/stripe-provider.ts";

type Method = "createCustomer" | "createIntent" | "captureIntent" | "cancelIntent" | "createRefund" | "retrieveIntent" | "findIntents";
type Fault = "uncertain-before" | "uncertain-after" | "declined" | "rejected" | "retryable";

interface StoredIntent extends IntentSnapshot {
  clientSecret: string;
  chargeRefunds: string[];
}

export function createFakeStripe(webhookSecret: string) {
  const verifier = createStripeProvider({ secretKey: "sk_test_integration", webhookSecret });
  const intents = new Map<string, StoredIntent>();
  const customers = new Map<string, { id: string; userId: string }>();
  const refunds = new Map<string, RefundSnapshot>();
  /** Saved cards by PaymentMethod id, and each customer's default. */
  const cards = new Map<string, CardSnapshot>();
  const defaults = new Map<string, string>();
  const keys = new Map<string, { params: string; result: unknown }>();
  const faults: { method: Method; fault: Fault; code?: string }[] = [];
  /** Calls per method, and objects actually created (the money-relevant count). */
  const calls: Record<string, number> = {};
  const created = { customers: 0, intents: 0, captures: 0, cancels: 0, refunds: 0 };
  let seq = 0;
  let down = false;
  const id = (prefix: string) => `${prefix}_test${(++seq).toString().padStart(6, "0")}${randomBytes(4).toString("hex")}`;
  const snapshot = (intent: StoredIntent): IntentSnapshot => {
    const { clientSecret: _secret, chargeRefunds: _refunds, ...rest } = intent;
    return structuredClone(rest);
  };

  function take(method: Method) {
    calls[method] = (calls[method] ?? 0) + 1;
    if (down) throw new ProviderError("uncertain", null, "network unreachable");
    const index = faults.findIndex((item) => item.method === method);
    return index === -1 ? undefined : faults.splice(index, 1)[0];
  }

  function failBefore(fault: { fault: Fault; code?: string } | undefined) {
    if (!fault) return;
    switch (fault.fault) {
      case "uncertain-before":
        throw new ProviderError("uncertain", null, "connection dropped before the response");
      case "declined":
        throw new ProviderError("declined", fault.code ?? "card_declined", "declined");
      case "rejected":
        throw new ProviderError("rejected", fault.code ?? "parameter_invalid", "rejected");
      case "retryable":
        throw new ProviderError("retryable", fault.code ?? "rate_limit", "rate limited");
    }
  }

  /** Stripe idempotency: one effect per key; a different request under the same key is a conflict. */
  async function idempotent<T>(method: Method, key: string, params: unknown, effect: () => T): Promise<T> {
    const fault = take(method);
    failBefore(fault);
    const serialized = JSON.stringify(params);
    const stored = keys.get(key);
    let result: T;
    if (stored) {
      if (stored.params !== serialized) throw new ProviderError("conflict", "idempotency_key_reused", "different parameters");
      result = stored.result as T;
    } else {
      result = effect();
      keys.set(key, { params: serialized, result });
    }
    if (fault?.fault === "uncertain-after") throw new ProviderError("uncertain", null, "timeout after the provider accepted the request");
    return structuredClone(result);
  }

  function intentOf(intentId: string): StoredIntent {
    const intent = intents.get(intentId);
    if (!intent) throw new ProviderError("rejected", "resource_missing", "no such payment_intent");
    return intent;
  }

  const provider: PaymentProvider = {
    createCustomer: (userId, key) =>
      idempotent("createCustomer", key, { userId }, () => {
        created.customers += 1;
        const customer = { id: id("cus"), userId };
        customers.set(customer.id, customer);
        return { id: customer.id };
      }),
    async findCustomer(userId) {
      const customer = [...customers.values()].find((item) => item.userId === userId);
      return customer ? { id: customer.id } : null;
    },
    createIntent: (request: IntentRequest, key) =>
      idempotent("createIntent", key, request, () => {
        created.intents += 1;
        const intent: StoredIntent = {
          id: id("pi"),
          status: "requires_payment_method",
          amount: request.amount,
          amountCapturable: 0,
          amountReceived: 0,
          currency: request.currency,
          livemode: false,
          captureMethod: "manual",
          metadata: { ...request.metadata },
          customerId: request.customer,
          latestChargeId: null,
          captureBefore: null,
          lastErrorCode: null,
          cancellationReason: null,
          clientSecret: `pi_secret_${randomBytes(12).toString("hex")}`,
          chargeRefunds: [],
        };
        intents.set(intent.id, intent);
        return snapshot(intent);
      }),
    async retrieveIntent(intentId) {
      failBefore(take("retrieveIntent"));
      return snapshot(intentOf(intentId));
    },
    async findIntents(paymentId) {
      failBefore(take("findIntents"));
      return [...intents.values()].filter((intent) => intent.metadata.paymentId === paymentId).map(snapshot);
    },
    async sessionIntent(intentId) {
      if (down) throw new ProviderError("uncertain", null, "network unreachable");
      const intent = intentOf(intentId);
      return { intent: snapshot(intent), clientSecret: intent.clientSecret };
    },
    async captureIntent(intentId, amountToCapture, key) {
      const intent = intentOf(intentId);
      return idempotent("captureIntent", key, { intentId, amountToCapture }, () => {
        if (intent.status !== "requires_capture") throw new ProviderError("rejected", "payment_intent_unexpected_state", "not capturable");
        if (amountToCapture > intent.amountCapturable) throw new ProviderError("rejected", "amount_too_large", "over the authorization");
        created.captures += 1;
        intent.status = "succeeded";
        intent.amountReceived = amountToCapture;
        intent.amountCapturable = 0;
        return snapshot(intent);
      });
    },
    async cancelIntent(intentId, key) {
      const intent = intentOf(intentId);
      return idempotent("cancelIntent", key, { intentId }, () => {
        if (intent.status === "succeeded" || intent.status === "canceled") {
          throw new ProviderError("rejected", "payment_intent_unexpected_state", "cannot cancel");
        }
        created.cancels += 1;
        intent.status = "canceled";
        intent.amountCapturable = 0;
        intent.cancellationReason = "abandoned";
        return snapshot(intent);
      });
    },
    async createRefund(request: RefundRequest, key) {
      const intent = intentOf(request.paymentIntent);
      return idempotent("createRefund", key, request, () => {
        const refunded = intent.chargeRefunds.reduce((sum, refundId) => sum + refunds.get(refundId)!.amount, 0);
        if (intent.status !== "succeeded" || refunded + request.amount > intent.amountReceived) {
          throw new ProviderError("rejected", "charge_already_refunded", "refund exceeds the charge");
        }
        created.refunds += 1;
        const refund: RefundSnapshot = {
          id: id("re"),
          status: "succeeded",
          amount: request.amount,
          currency: intent.currency,
          paymentIntentId: intent.id,
          metadata: { ...request.metadata },
          failureReason: null,
        };
        refunds.set(refund.id, refund);
        intent.chargeRefunds.push(refund.id);
        return structuredClone(refund);
      });
    },
    async retrieveRefund(refundId) {
      const refund = refunds.get(refundId);
      if (!refund) throw new ProviderError("rejected", "resource_missing", "no such refund");
      return structuredClone(refund);
    },
    async listRefunds(intentId) {
      return intentOf(intentId).chargeRefunds.map((refundId) => structuredClone(refunds.get(refundId)!));
    },
    async listCards(customerId) {
      if (down) throw new ProviderError("uncertain", null, "network unreachable");
      const own = [...cards.values()].filter((card) => card.customerId === customerId).reverse();
      return { cards: structuredClone(own), defaultCardId: defaults.get(customerId) ?? null };
    },
    async retrieveCard(paymentMethodId) {
      if (down) throw new ProviderError("uncertain", null, "network unreachable");
      const card = cards.get(paymentMethodId);
      return card ? structuredClone(card) : null;
    },
    async createCardSetup(customerId) {
      if (down) throw new ProviderError("uncertain", null, "network unreachable");
      return { clientSecret: `${id("seti")}_secret_${randomBytes(6).toString("hex")}` };
    },
    async detachCard(paymentMethodId) {
      const card = cards.get(paymentMethodId);
      if (!card) throw new ProviderError("rejected", "resource_missing", "No such PaymentMethod");
      if (defaults.get(card.customerId ?? "") === paymentMethodId) defaults.delete(card.customerId!);
      card.customerId = null;
    },
    async setDefaultCard(customerId, paymentMethodId) {
      defaults.set(customerId, paymentMethodId);
    },
    verifyWebhook: (rawBody, signature) => verifier.verifyWebhook(rawBody, signature),
  };

  return {
    provider,
    /** What PaymentSheet in setup mode does on the device: a test card attached to the customer. */
    attachCard(customerId: string, card: { brand?: string; last4?: string } = {}) {
      const saved: CardSnapshot = { id: id("pm"), brand: card.brand ?? "visa", last4: card.last4 ?? "4242", expMonth: 12, expYear: 2034, customerId };
      cards.set(saved.id, saved);
      return saved.id;
    },
    customerOf(userId: string) {
      return [...customers.values()].find((item) => item.userId === userId)?.id ?? null;
    },
    calls,
    created,
    intents,
    /** Queue a fault for the next call of `method`. */
    fail(method: Method, fault: Fault, code?: string) {
      faults.push({ method, fault, code });
    },
    setDown(value: boolean) {
      down = value;
    },
    /** What PaymentSheet does on the device: confirm with a test card. */
    confirm(intentId: string, outcome: "authorize" | "decline" | "requires_action", captureBefore = new Date(Date.now() + 7 * 24 * 3600_000)) {
      const intent = intentOf(intentId);
      if (outcome === "authorize") {
        intent.status = "requires_capture";
        intent.amountCapturable = intent.amount;
        intent.latestChargeId ??= id("ch");
        intent.captureBefore = captureBefore;
        intent.lastErrorCode = null;
      } else if (outcome === "decline") {
        intent.status = "requires_payment_method";
        intent.lastErrorCode = "card_declined";
      } else {
        intent.status = "requires_action";
      }
    },
    /** The card network let the authorization lapse: Stripe cancels the intent. */
    expire(intentId: string) {
      const intent = intentOf(intentId);
      intent.status = "canceled";
      intent.amountCapturable = 0;
      intent.cancellationReason = "automatic";
    },
    /** An intent not created by the service (e.g. `stripe trigger`), optionally carrying copied metadata. */
    foreignIntent(metadata: Record<string, string>, amount: number, currency = "USD") {
      const intent: StoredIntent = {
        id: id("pi"),
        status: "requires_capture",
        amount,
        amountCapturable: amount,
        amountReceived: 0,
        currency,
        livemode: false,
        captureMethod: "manual",
        metadata,
        customerId: null,
        latestChargeId: id("ch"),
        captureBefore: null,
        lastErrorCode: null,
        cancellationReason: null,
        clientSecret: "unused",
        chargeRefunds: [],
      };
      intents.set(intent.id, intent);
      return intent.id;
    },
    /** A signed Stripe-shaped event for an object, as the Stripe CLI would forward it. */
    signedEvent(type: string, object: { id: string; object: string; payment_intent?: string }, options: { livemode?: boolean; timestamp?: number; secret?: string } = {}) {
      const payload = JSON.stringify({
        id: id("evt"),
        object: "event",
        api_version: "2026-11-18.endive",
        created: Math.floor(Date.now() / 1000),
        livemode: options.livemode ?? false,
        type,
        data: { object },
      });
      const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: options.secret ?? webhookSecret, timestamp: options.timestamp });
      return { payload, signature };
    },
  };
}

export type FakeStripe = ReturnType<typeof createFakeStripe>;
