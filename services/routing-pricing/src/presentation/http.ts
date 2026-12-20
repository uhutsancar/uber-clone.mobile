import { QuoteRequestSchema } from "@uber-clone/contracts";
import {
  HttpError,
  RouteMatrixRequestSchema,
  RouteMatrixResultSchema,
  createServiceApp,
  parseBody,
  registerOutboxAdminRoutes,
  requireInternalAuth,
  requireServiceAuth,
  requireUser,
  type InternalTokenVerifier,
  type OutboxOperations,
} from "@uber-clone/service-kit";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";

import { QuoteError, type QuoteService } from "../application/quotes.ts";
import { RouteUnavailableError, type RouteMatrixProvider } from "../domain/route.ts";

export interface RoutingPricingAppDeps {
  /** Built with the app's logger, which the route provider adapter logs to. */
  createQuotes: (log: FastifyBaseLogger) => QuoteService;
  verifyInternal: InternalTokenVerifier;
  /** Dispatch ETA: null without a Routes key (503). */
  createMatrix: (log: FastifyBaseLogger) => RouteMatrixProvider | null;
  /** Elements per minute of this replica; false = over budget (429). */
  takeMatrixBudget: (elements: number) => boolean;
  /** Verifies marketplace-issued service tokens; null without its key (503). */
  verifyMarketplace: InternalTokenVerifier | null;
  /** Privacy export and quarantined events for the admin service; absent: the routes do not exist. */
  admin?: { verifyAdmin: InternalTokenVerifier | null; personalData: (userId: string) => Promise<Record<string, unknown>>; outbox: OutboxOperations };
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
  const matrix = deps.createMatrix(app.log);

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

  // Dispatch -> routing: traffic-aware pickup ETAs of a bounded candidate list.
  app.post("/internal/v1/route-matrix", async (request) => {
    if (!deps.verifyMarketplace) throw new HttpError(503, "service_unavailable", "Service credentials are not configured");
    await requireInternalAuth(request, deps.verifyMarketplace, "routes:matrix");
    const body = parseBody(RouteMatrixRequestSchema, request.body ?? {});
    if (!matrix) throw QUOTE_ERRORS.route_unavailable();
    if (!deps.takeMatrixBudget(body.origins.length)) {
      throw new HttpError(429, "matrix_quota_exhausted", "The route matrix budget of this minute is used up", {
        headers: { "retry-after": "60" },
      });
    }
    try {
      const elements = await matrix.computeMatrix(body.origins, body.destination);
      return RouteMatrixResultSchema.parse({ source: matrix.source, elements });
    } catch (error) {
      if (error instanceof RouteUnavailableError) throw QUOTE_ERRORS.route_unavailable();
      throw error;
    }
  });

  const admin = deps.admin;
  if (admin) {
    registerOutboxAdminRoutes(app, admin.verifyAdmin, admin.outbox);
    app.get("/internal/v1/admin/personal-data", async (request) => {
      await requireServiceAuth(request, admin.verifyAdmin, "admin:read");
      const { userId } = parseBody(z.strictObject({ userId: z.uuid() }), request.query ?? {});
      return admin.personalData(userId);
    });
  }

  return app;
}
