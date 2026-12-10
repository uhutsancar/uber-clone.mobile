import { INTERNAL_TOKEN_HEADER, InternalQuoteSchema, type InternalQuote } from "@uber-clone/service-kit";

export class PricingUnavailableError extends Error {
  override name = "PricingUnavailableError";
}

/**
 * Reads a quote from routing-pricing (GET /internal/v1/quotes/:quoteId) with
 * the gateway's delegated token of the requesting user: pricing itself checks
 * that the quote belongs to that user. null = no such quote for this user.
 */
export function createPricingClient(options: { origin: string; timeoutMs: number; fetchImpl?: typeof fetch }) {
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    async fetchQuote(quoteId: string, delegatedToken: string, requestId: string): Promise<InternalQuote | null> {
      let response: Response;
      try {
        response = await fetchImpl(`${options.origin}/internal/v1/quotes/${encodeURIComponent(quoteId)}`, {
          headers: { accept: "application/json", [INTERNAL_TOKEN_HEADER]: delegatedToken, "x-request-id": requestId },
          signal: AbortSignal.timeout(options.timeoutMs),
        });
      } catch {
        throw new PricingUnavailableError("routing-pricing is unreachable");
      }
      if (response.status === 404) return null;
      if (!response.ok) throw new PricingUnavailableError(`routing-pricing answered ${response.status}`);
      const quote = InternalQuoteSchema.safeParse(await response.json().catch(() => null));
      if (!quote.success) throw new PricingUnavailableError("routing-pricing sent an invalid quote");
      return quote.data;
    },
  };
}

export type PricingClient = ReturnType<typeof createPricingClient>;
