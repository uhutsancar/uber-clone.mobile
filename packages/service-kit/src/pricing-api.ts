import { z } from "zod";

/**
 * routing-pricing -> ride: GET /internal/v1/quotes/:quoteId. The immutable
 * fields a ride is created from; the client never supplies them.
 */
export const InternalQuoteSchema = z.object({
  quoteId: z.uuid(),
  riderId: z.uuid(),
  category: z.string(),
  regionId: z.string(),
  amountMinor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  currency: z.string().regex(/^[A-Z]{3}$/),
  pickup: z.object({ lat: z.number(), lon: z.number(), address: z.string().nullable() }),
  dropoff: z.object({ lat: z.number(), lon: z.number(), address: z.string().nullable() }),
  expiresAt: z.iso.datetime(),
});

export type InternalQuote = z.infer<typeof InternalQuoteSchema>;
