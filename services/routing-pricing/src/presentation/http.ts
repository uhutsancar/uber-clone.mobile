import { QuoteRequestSchema } from "@uber-clone/contracts";
import {
  HttpError,
  createServiceApp,
  parseBody,
  requireUser,
  type InternalTokenVerifier,
} from "@uber-clone/service-kit";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";

import { QuoteError, type QuoteService } from "../application/quotes.ts";

export interface RoutingPricingAppDeps {
  /** Built with the app's logger, which the route provider adapter logs to. */
  createQuotes: (log: FastifyBaseLogger) => QuoteService;
  verifyInternal: InternalTokenVerifier;
  ready?: () => Promise<void>;
  logLevel?: string;
}

const QUOTE_ERRORS = {
  route_unavailable: () =>
    new HttpError(503, "route_provider_unavailable", "Routing is temporarily unavailable; no price can be quoted", {
      headers: { "retry-after": "30" },
    }),
  route_not_found: () => new HttpError(422, "route_not_found", "No drivable route between pickup and dropoff"),
  route_too_long: () => new HttpError(422, "route_too_long", "The trip is longer than the service allows"),
};

export function buildRoutingPricingApp(deps: RoutingPricingAppDeps) {
  const app = createServiceApp({ name: "routing-pricing", logLevel: deps.logLevel, readiness: deps.ready });
  const quotes = deps.createQuotes(app.log);

  app.post("/v1/quotes", async (request, reply) => {
    const { userId } = await requireUser(request, deps.verifyInternal);
    const body = parseBody(QuoteRequestSchema, request.body ?? {});
    try {
      return reply.code(201).send(await quotes.create(userId, body, request.id));
    } catch (error) {
      if (error instanceof QuoteError) throw QUOTE_ERRORS[error.code]();
      throw error;
    }
  });

  // Ride -> pricing, with the gateway's delegated token of the same user.
  app.get<{ Params: { quoteId: string } }>("/internal/v1/quotes/:quoteId", async (request) => {
    const { userId } = await requireUser(request, deps.verifyInternal, "quotes:read");
    const quoteId = request.params.quoteId;
    const quote = z.uuid().safeParse(quoteId).success ? await quotes.findForRider(quoteId, userId) : null;
    if (!quote) throw new HttpError(404, "quote_not_found", "Quote not found");
    return quote;
  });

  return app;
}
