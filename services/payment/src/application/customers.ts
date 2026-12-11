import type pg from "pg";

import { operationKey, withinIdempotencyWindow } from "../domain/payment.ts";
import type { PaymentProvider } from "../domain/provider.ts";
import * as repo from "../infrastructure/payment-repository.ts";

/** One Stripe customer per user, created under its own stable key (or found again past the key window). */
export async function ensureCustomer(pool: pg.Pool, provider: PaymentProvider, userId: string, now: () => Date): Promise<string> {
  const row = await repo.beginCustomerAttempt(pool, userId, operationKey.customer(userId));
  if (row.providerCustomerId) return row.providerCustomerId;
  const found = withinIdempotencyWindow(row.firstAttemptedAt, now()) ? null : await provider.findCustomer(userId);
  const customer = found ?? (await provider.createCustomer(userId, row.idempotencyKey));
  return repo.storeCustomerId(pool, userId, customer.id);
}

/** The user's customer id when one exists; never creates one (listing cards must not create customers). */
export async function existingCustomer(pool: pg.Pool, userId: string): Promise<string | null> {
  const { rows } = await pool.query<{ provider_customer_id: string | null }>(
    "SELECT provider_customer_id FROM payments.payment_customers WHERE user_id = $1",
    [userId],
  );
  return rows[0]?.provider_customer_id ?? null;
}
