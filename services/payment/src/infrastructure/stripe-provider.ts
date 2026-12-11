import Stripe from "stripe";

import {
  type CardSnapshot,
  ProviderError,
  WebhookSignatureError,
  type IntentRequest,
  type IntentSnapshot,
  type PaymentProvider,
  type RefundRequest,
  type RefundSnapshot,
  type WebhookEvent,
} from "../domain/provider.ts";

/** The API version this adapter was written and tested against (stripe-node 23). */
export const STRIPE_API_VERSION = "2026-11-18.endive";
/** Webhook signature timestamp tolerance (Stripe's default): replays older than this are rejected. */
const WEBHOOK_TOLERANCE_SECONDS = 300;

type StripeIntent = Awaited<ReturnType<Stripe["paymentIntents"]["search"]>>["data"][number];
type StripeRefund = Awaited<ReturnType<Stripe["refunds"]["list"]>>["data"][number];

const INTENT_EXPAND = ["latest_charge"];

const idOf = (value: string | { id: string } | null | undefined) => (typeof value === "string" ? value : (value?.id ?? null));

/** Display fields of a card PaymentMethod; anything that is not a card is skipped. */
function toCard(method: Stripe.PaymentMethod): CardSnapshot | null {
  if (method.type !== "card" || !method.card) return null;
  return {
    id: method.id,
    brand: method.card.brand,
    last4: method.card.last4,
    expMonth: method.card.exp_month,
    expYear: method.card.exp_year,
    customerId: idOf(method.customer as string | { id: string } | null),
  };
}

function toIntent(intent: StripeIntent): IntentSnapshot {
  const charge = typeof intent.latest_charge === "object" ? intent.latest_charge : null;
  const captureBefore = charge?.payment_method_details?.card?.capture_before;
  const error = intent.last_payment_error;
  return {
    id: intent.id,
    status: intent.status,
    amount: intent.amount,
    amountCapturable: intent.amount_capturable,
    amountReceived: intent.amount_received,
    currency: intent.currency.toUpperCase(),
    livemode: intent.livemode,
    captureMethod: intent.capture_method,
    metadata: { ...intent.metadata },
    customerId: idOf(intent.customer as string | { id: string } | null),
    latestChargeId: idOf(intent.latest_charge as string | { id: string } | null),
    captureBefore: captureBefore ? new Date(captureBefore * 1000) : null,
    lastErrorCode: error ? (error.decline_code ?? error.code ?? error.type ?? null) : null,
    cancellationReason: intent.cancellation_reason ?? null,
  };
}

function toRefund(refund: StripeRefund): RefundSnapshot {
  return {
    id: refund.id,
    status: refund.status ?? "pending",
    amount: refund.amount,
    currency: refund.currency.toUpperCase(),
    paymentIntentId: idOf(refund.payment_intent as string | { id: string } | null),
    metadata: { ...(refund.metadata ?? {}) },
    failureReason: refund.failure_reason ?? null,
  };
}

/**
 * Maps a Stripe SDK failure to the port's error kinds. The message kept is
 * Stripe's own (it never contains the secret key or card numbers); callers
 * store only the code.
 */
export function providerError(error: unknown): ProviderError {
  if (!(error instanceof Stripe.errors.StripeError)) {
    return new ProviderError("uncertain", null, error instanceof Error ? error.name : "unknown provider failure");
  }
  const code = error.code ?? null;
  if (code === "idempotency_key_in_use" || code === "lock_timeout") return new ProviderError("retryable", code, error.message);
  switch (error.type) {
    case "StripeCardError":
      return new ProviderError("declined", error.decline_code ?? code, error.message);
    case "StripeInvalidRequestError":
      return new ProviderError("rejected", code, error.message);
    case "StripeIdempotencyError":
      return new ProviderError("conflict", code, error.message);
    case "StripeRateLimitError":
    case "StripeAuthenticationError":
    case "StripePermissionError":
      return new ProviderError("retryable", code, error.message);
    default:
      // StripeConnectionError, StripeAPIError (5xx) and anything new: the request may have run.
      return new ProviderError("uncertain", code, error.message);
  }
}

async function call<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw providerError(error);
  }
}

/**
 * Stripe adapter. Every mutating call carries the operation's stable
 * idempotency key; the SDK's own network retries reuse it. Intents are
 * manual-capture card PaymentIntents: `allowed_payment_method_types` replaced
 * `payment_method_types` in this API version.
 */
export function createStripeProvider(options: { secretKey: string; webhookSecret: string | null; timeoutMs?: number }): PaymentProvider {
  const stripe = new Stripe(options.secretKey, {
    apiVersion: STRIPE_API_VERSION,
    maxNetworkRetries: 2,
    timeout: options.timeoutMs ?? 10_000,
    telemetry: false,
  });

  const retrieveIntent = async (intentId: string) =>
    toIntent(await call(() => stripe.paymentIntents.retrieve(intentId, { expand: INTENT_EXPAND })));

  return {
    async createCustomer(userId, idempotencyKey) {
      const customer = await call(() => stripe.customers.create({ metadata: { userId } }, { idempotencyKey }));
      return { id: customer.id };
    },

    async listCards(customerId) {
      const [methods, customer] = await Promise.all([
        call(() => stripe.customers.listPaymentMethods(customerId, { type: "card", limit: 20 })),
        call(() => stripe.customers.retrieve(customerId)),
      ]);
      const preferred = "deleted" in customer && customer.deleted ? null : customer.invoice_settings?.default_payment_method;
      return {
        cards: methods.data.map(toCard).filter((card): card is CardSnapshot => card !== null),
        defaultCardId: idOf((preferred ?? null) as string | { id: string } | null),
      };
    },

    async retrieveCard(paymentMethodId) {
      try {
        return toCard(await stripe.paymentMethods.retrieve(paymentMethodId));
      } catch (error) {
        if (error instanceof Stripe.errors.StripeError && error.code === "resource_missing") return null;
        throw providerError(error);
      }
    },

    async createCardSetup(customerId, userId, idempotencyKey) {
      const intent = await call(() =>
        stripe.setupIntents.create(
          // Cards only: the saved-card list, booking and the gateway contract are card-shaped.
          { customer: customerId, usage: "on_session", allowed_payment_method_types: ["card"], metadata: { userId } },
          { idempotencyKey },
        ),
      );
      if (!intent.client_secret) throw new ProviderError("uncertain", null, "SetupIntent without a client secret");
      return { clientSecret: intent.client_secret };
    },

    async detachCard(paymentMethodId) {
      await call(() => stripe.paymentMethods.detach(paymentMethodId));
    },

    async setDefaultCard(customerId, paymentMethodId) {
      await call(() => stripe.customers.update(customerId, { invoice_settings: { default_payment_method: paymentMethodId } }));
    },

    async findCustomer(userId) {
      const result = await call(() => stripe.customers.search({ query: `metadata['userId']:'${userId}'`, limit: 2 }));
      return result.data[0] ? { id: result.data[0].id } : null;
    },

    async createIntent(request: IntentRequest, idempotencyKey) {
      const intent = await call(() =>
        stripe.paymentIntents.create(
          {
            amount: request.amount,
            currency: request.currency.toLowerCase(),
            capture_method: "manual",
            allowed_payment_method_types: ["card"],
            customer: request.customer,
            metadata: request.metadata,
            expand: INTENT_EXPAND,
          },
          { idempotencyKey },
        ),
      );
      return toIntent(intent);
    },

    retrieveIntent,

    async findIntents(paymentId) {
      const result = await call(() => stripe.paymentIntents.search({ query: `metadata['paymentId']:'${paymentId}'`, limit: 10 }));
      return Promise.all(result.data.map((intent) => retrieveIntent(intent.id)));
    },

    async sessionIntent(intentId) {
      const intent = await call(() => stripe.paymentIntents.retrieve(intentId, { expand: INTENT_EXPAND }));
      return { intent: toIntent(intent), clientSecret: intent.client_secret ?? null };
    },

    async captureIntent(intentId, amountToCapture, idempotencyKey) {
      const intent = await call(() =>
        stripe.paymentIntents.capture(intentId, { amount_to_capture: amountToCapture, expand: INTENT_EXPAND }, { idempotencyKey }),
      );
      return toIntent(intent);
    },

    async cancelIntent(intentId, idempotencyKey) {
      const intent = await call(() =>
        stripe.paymentIntents.cancel(intentId, { cancellation_reason: "abandoned", expand: INTENT_EXPAND }, { idempotencyKey }),
      );
      return toIntent(intent);
    },

    async createRefund(request: RefundRequest, idempotencyKey) {
      const refund = await call(() =>
        stripe.refunds.create(
          { payment_intent: request.paymentIntent, amount: request.amount, metadata: request.metadata },
          { idempotencyKey },
        ),
      );
      return toRefund(refund);
    },

    async retrieveRefund(refundId) {
      return toRefund(await call(() => stripe.refunds.retrieve(refundId)));
    },

    async listRefunds(intentId) {
      const page = await call(() => stripe.refunds.list({ payment_intent: intentId, limit: 100 }));
      return page.data.map(toRefund);
    },

    verifyWebhook(rawBody, signatureHeader) {
      if (!options.webhookSecret) throw new WebhookSignatureError("no webhook secret configured");
      let event;
      try {
        event = Stripe.webhooks.constructEvent(rawBody, signatureHeader, options.webhookSecret, WEBHOOK_TOLERANCE_SECONDS);
      } catch {
        throw new WebhookSignatureError("invalid signature or payload");
      }
      const object = event.data.object as unknown as { id?: unknown; object?: unknown; payment_intent?: unknown };
      if (typeof object.id !== "string" || typeof object.object !== "string") throw new WebhookSignatureError("event has no object");
      const paymentIntent = object.object === "payment_intent" ? object.id : idOf(object.payment_intent as string | { id: string } | null);
      return {
        id: event.id,
        type: event.type,
        livemode: event.livemode,
        account: event.account ?? null,
        created: event.created,
        apiVersion: event.api_version ?? null,
        object: { id: object.id, object: object.object, paymentIntent },
      } satisfies WebhookEvent;
    },
  };
}
