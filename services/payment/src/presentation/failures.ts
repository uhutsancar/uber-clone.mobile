import { HttpError } from "@uber-clone/service-kit";

import { PaymentFailure, type PaymentFailureCode } from "../application/payments.ts";
import { ProviderError } from "../domain/provider.ts";

const FAILURES: Record<PaymentFailureCode, [number, string, string]> = {
  payment_not_found: [404, "payment_not_found", "Payment not found"],
  card_not_found: [404, "card_not_found", "Card not found"],
  provider_unavailable: [503, "payment_provider_unavailable", "Payments are temporarily unavailable"],
  not_refundable: [409, "not_refundable", "This payment cannot be refunded in its current state"],
  currency_mismatch: [409, "currency_mismatch", "The currency does not match the payment"],
  exceeds_captured: [409, "exceeds_captured", "The refunds would exceed the captured amount"],
  refund_id_reused: [409, "refund_id_reused", "This refund id was used for a different amount"],
};

function codeOf(error: unknown): PaymentFailureCode | null {
  if (error instanceof PaymentFailure) return error.code;
  return error instanceof ProviderError && (error.kind === "uncertain" || error.kind === "retryable") ? "provider_unavailable" : null;
}

/** Runs a use case and answers its expected failures with their HTTP status. */
export async function run<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const failure = codeOf(error);
    if (!failure) throw error;
    const [status, code, message] = FAILURES[failure];
    throw new HttpError(status, code, message, status === 503 ? { headers: { "retry-after": "30" } } : {});
  }
}
