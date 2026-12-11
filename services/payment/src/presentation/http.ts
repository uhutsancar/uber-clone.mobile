import {
  CardSetupSchema,
  PaymentMethodIdSchema,
  PaymentSessionRequestSchema,
  PaymentSessionSchema,
  PaymentStatusSchema,
  SavedCardListSchema,
} from "@uber-clone/contracts";
import { HttpError, createServiceApp, parseBody, requireUser, type InternalTokenVerifier } from "@uber-clone/service-kit";
import { z } from "zod";

import type { CardService } from "../application/cards.ts";
import { PaymentFailure, type PaymentService } from "../application/payments.ts";
import type { WebhookIngest } from "../application/webhooks.ts";
import { WebhookSignatureError } from "../domain/provider.ts";

export interface PaymentAppDeps {
  payments: PaymentService;
  cards: CardService;
  /** null while no Stripe webhook secret is configured: the webhook route fails closed with 503. */
  ingestWebhook: WebhookIngest | null;
  verifyInternal: InternalTokenVerifier;
  /** false while the payments schema is not migrated: /v1 routes answer 503 instead of failing on SQL. */
  storeReady: () => Promise<boolean>;
  /** Called after a webhook was stored, to process it without waiting for the next poll. */
  onWebhookQueued?: () => void;
  ready?: () => Promise<void>;
  logLevel?: string;
}

/** Stripe events are a few KB; anything far larger is not a Stripe event. */
export const WEBHOOK_BODY_LIMIT = 256 * 1024;

const isUuid = (value: string) => z.uuid().safeParse(value).success;

function rideIdOf(params: { rideId: string }) {
  if (!isUuid(params.rideId)) throw new HttpError(404, "payment_not_found", "Payment not found");
  return params.rideId;
}

function cardIdOf(params: { paymentMethodId: string }) {
  if (!PaymentMethodIdSchema.safeParse(params.paymentMethodId).success) throw new HttpError(404, "card_not_found", "Card not found");
  return params.paymentMethodId;
}

async function run<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof PaymentFailure && error.code === "provider_unavailable") {
      throw new HttpError(503, "payment_provider_unavailable", "Payments are temporarily unavailable", { headers: { "retry-after": "30" } });
    }
    if (error instanceof PaymentFailure && error.code === "card_not_found") throw new HttpError(404, "card_not_found", "Card not found");
    throw error;
  }
}

export function buildPaymentApp(deps: PaymentAppDeps) {
  const app = createServiceApp({ name: "payment", logLevel: deps.logLevel, readiness: deps.ready });

  app.addHook("onRequest", async (request) => {
    if (request.url.startsWith("/v1/") && !(await deps.storeReady())) {
      throw new HttpError(503, "payments_unavailable", "Payments are temporarily unavailable", { headers: { "retry-after": "30" } });
    }
  });

  /**
   * POST /v1/rides/:rideId/payment-session: the ride's one PaymentIntent for
   * PaymentSheet. Repeating it (double tap, retry, app restart) returns the
   * same intent. 202 while the intent is still being created.
   */
  app.post<{ Params: { rideId: string } }>("/v1/rides/:rideId/payment-session", async (request, reply) => {
    const { userId } = await requireUser(request, deps.verifyInternal);
    const rideId = rideIdOf(request.params);
    parseBody(PaymentSessionRequestSchema, request.body ?? {});
    const session = await run(() => deps.payments.session(userId, rideId));
    reply.header("cache-control", "no-store");
    if (!session) return reply.code(202).header("retry-after", "1").send({ rideId, status: "preparing" });
    return PaymentSessionSchema.parse(session);
  });

  app.get<{ Params: { rideId: string } }>("/v1/rides/:rideId/payment-status", async (request, reply) => {
    const { userId } = await requireUser(request, deps.verifyInternal);
    const status = await run(() => deps.payments.status(userId, rideIdOf(request.params)));
    if (!status) throw new HttpError(404, "payment_not_found", "Payment not found");
    reply.header("cache-control", "no-store");
    return PaymentStatusSchema.parse(status);
  });

  /** GET /v1/payment-methods: the caller's saved cards (display fields only), default first. */
  app.get("/v1/payment-methods", async (request, reply) => {
    const { userId } = await requireUser(request, deps.verifyInternal);
    const cards = await run(() => deps.cards.list(userId));
    reply.header("cache-control", "no-store");
    return SavedCardListSchema.parse(cards);
  });

  /** POST /v1/payment-methods/setup: a SetupIntent client secret for PaymentSheet in setup mode. */
  app.post("/v1/payment-methods/setup", async (request, reply) => {
    const { userId } = await requireUser(request, deps.verifyInternal);
    parseBody(z.strictObject({}), request.body ?? {});
    const setup = await run(() => deps.cards.setup(userId));
    reply.header("cache-control", "no-store");
    return CardSetupSchema.parse(setup);
  });

  /** POST /v1/payment-methods/:paymentMethodId/detach: removes an own card (404 for anyone else's). */
  app.post<{ Params: { paymentMethodId: string } }>("/v1/payment-methods/:paymentMethodId/detach", async (request) => {
    const { userId } = await requireUser(request, deps.verifyInternal);
    const cardId = cardIdOf(request.params);
    parseBody(z.strictObject({}), request.body ?? {});
    return SavedCardListSchema.parse(await run(() => deps.cards.remove(userId, cardId)));
  });

  /** POST /v1/payment-methods/:paymentMethodId/default: makes an own card the default. */
  app.post<{ Params: { paymentMethodId: string } }>("/v1/payment-methods/:paymentMethodId/default", async (request) => {
    const { userId } = await requireUser(request, deps.verifyInternal);
    const cardId = cardIdOf(request.params);
    parseBody(z.strictObject({}), request.body ?? {});
    return SavedCardListSchema.parse(await run(() => deps.cards.setDefault(userId, cardId)));
  });

  // Stripe signs the exact bytes: this scope keeps the body as an unparsed Buffer.
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: WEBHOOK_BODY_LIMIT }, (_request, body, done) => done(null, body));

    scope.post("/v1/webhooks/stripe", { bodyLimit: WEBHOOK_BODY_LIMIT }, async (request) => {
      if (!deps.ingestWebhook) throw new HttpError(503, "webhook_not_configured", "Stripe webhooks are not configured");
      const signature = request.headers["stripe-signature"];
      if (typeof signature !== "string" || !Buffer.isBuffer(request.body)) {
        throw new HttpError(400, "invalid_signature", "Webhook signature verification failed");
      }
      let result;
      try {
        result = await deps.ingestWebhook(request.body, signature);
      } catch (error) {
        if (error instanceof WebhookSignatureError) throw new HttpError(400, "invalid_signature", "Webhook signature verification failed");
        throw error;
      }
      if (result.queued) deps.onWebhookQueued?.();
      request.log.info({ duplicate: result.duplicate, queued: result.queued }, "stripe webhook stored");
      return { received: true };
    });
  });

  return app;
}
