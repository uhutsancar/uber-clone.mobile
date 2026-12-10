import { createHash } from "node:crypto";

import { QuoteSchema, type Quote, type QuoteRequest } from "@uber-clone/contracts";
import { appendOutboxEvent, withTransaction } from "@uber-clone/db";
import type { InternalQuote } from "@uber-clone/service-kit";
import type pg from "pg";

import { MAX_DISTANCE_M, MAX_DURATION_SEC, RATE_CARDS, computeFare } from "../domain/fare.ts";
import { RouteUnavailableError, type RouteProvider } from "../domain/route.ts";
import * as quotes from "../infrastructure/quote-repository.ts";

export type QuoteFailure = "route_unavailable" | "route_not_found" | "route_too_long";

export class QuoteError extends Error {
  override name = "QuoteError";
  readonly code: QuoteFailure;
  constructor(code: QuoteFailure) {
    super(code);
    this.code = code;
  }
}

const coordinate = (value: number) => value.toFixed(6);

/** Hash of the priced trip (spec: pickup/dropoff hash), not the raw coordinates. */
function routeHash(request: QuoteRequest) {
  const { pickup, dropoff } = request;
  return createHash("sha256")
    .update(`${request.category}|${coordinate(pickup.lat)},${coordinate(pickup.lon)}|${coordinate(dropoff.lat)},${coordinate(dropoff.lon)}`)
    .digest("hex");
}

export function createQuoteService(deps: { pool: pg.Pool; routes: RouteProvider | null; ttlSeconds: number }) {
  return {
    /** Prices a real route with the current rate card; the quote and QuoteCreated commit together. */
    async create(riderId: string, request: QuoteRequest, correlationId: string): Promise<Quote> {
      if (!deps.routes) throw new QuoteError("route_unavailable");
      let route;
      try {
        route = await deps.routes.computeRoute(request.pickup, request.dropoff);
      } catch (error) {
        if (error instanceof RouteUnavailableError) throw new QuoteError("route_unavailable");
        throw error;
      }
      if (!route) throw new QuoteError("route_not_found");
      if (route.distanceM > MAX_DISTANCE_M || route.durationSec > MAX_DURATION_SEC) throw new QuoteError("route_too_long");

      const card = RATE_CARDS[request.category];
      const fare = computeFare(card, route.distanceM, route.durationSec);
      const quote: quotes.NewQuote = {
        riderId,
        category: request.category,
        regionId: card.regionId,
        currency: card.currency,
        amountMinor: fare.amountMinor,
        breakdown: fare.breakdown,
        distanceM: route.distanceM,
        durationSec: route.durationSec,
        pricingVersion: card.version,
        surgeVersion: null,
        providerSource: deps.routes.source,
        routeHash: routeHash(request),
        pickup: { lat: request.pickup.lat, lon: request.pickup.lon, address: request.pickup.address ?? null },
        dropoff: { lat: request.dropoff.lat, lon: request.dropoff.lon, address: request.dropoff.address ?? null },
        ttlSeconds: deps.ttlSeconds,
      };
      const saved = await withTransaction(deps.pool, async (client) => {
        const inserted = await quotes.insertQuote(client, quote);
        // Minimal metadata for analytics: no rider id, no coordinates.
        await appendOutboxEvent(client, "pricing", {
          eventType: "QuoteCreated",
          aggregateType: "quote",
          aggregateId: inserted.id,
          aggregateVersion: 0,
          topic: "pricing.quotes.v1",
          partitionKey: inserted.id,
          producer: "routing-pricing",
          correlationId,
          regionId: quote.regionId,
          payload: {
            quoteId: inserted.id,
            category: quote.category,
            amountMinor: quote.amountMinor,
            currency: quote.currency,
            distanceM: quote.distanceM,
            durationSec: quote.durationSec,
            pricingVersion: quote.pricingVersion,
          },
        });
        return inserted;
      });
      return QuoteSchema.parse({
        quoteId: saved.id,
        category: quote.category,
        regionId: quote.regionId,
        amountMinor: quote.amountMinor,
        currency: quote.currency,
        breakdown: quote.breakdown,
        distanceM: quote.distanceM,
        durationSec: quote.durationSec,
        pricingVersion: quote.pricingVersion,
        surgeVersion: quote.surgeVersion,
        expiresAt: saved.expiresAt.toISOString(),
        route: { source: quote.providerSource, polyline: route.polyline },
      });
    },

    /** Only the quote's own rider can read it; anyone else gets null (404). */
    async findForRider(quoteId: string, riderId: string): Promise<InternalQuote | null> {
      const quote = await quotes.findQuote(deps.pool, quoteId);
      if (!quote || quote.riderId !== riderId) return null;
      return {
        quoteId: quote.id,
        riderId: quote.riderId,
        category: quote.category,
        regionId: quote.regionId,
        amountMinor: quote.amountMinor,
        currency: quote.currency,
        pickup: quote.pickup,
        dropoff: quote.dropoff,
        expiresAt: quote.expiresAt.toISOString(),
      };
    },
  };
}

export type QuoteService = ReturnType<typeof createQuoteService>;
