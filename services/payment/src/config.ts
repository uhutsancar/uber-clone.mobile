import { ConfigError, intFromEnv, readSecret, type Env } from "@uber-clone/service-kit";

export interface StripeConfig {
  /** null: payments fail closed (503) and no provider call is ever made. */
  secretKey: string | null;
  webhookSecret: string | null;
  timeoutMs: number;
}

/**
 * Stripe settings. This phase runs in Stripe test mode only: a live secret
 * key stops the service at startup (live-mode guard), so it can never move
 * real money. Values are never logged; errors name the variable only.
 */
export function loadStripeConfig(env: Env): StripeConfig {
  const secretKey = readSecret(env, "STRIPE_SECRET_KEY") ?? null;
  if (secretKey && !/^(sk|rk)_test_[A-Za-z0-9]+$/.test(secretKey)) {
    throw new ConfigError("STRIPE_SECRET_KEY must be a Stripe test-mode secret or restricted key (sk_test_/rk_test_)");
  }
  const webhookSecret = readSecret(env, "STRIPE_WEBHOOK_SECRET") ?? null;
  if (webhookSecret && !/^whsec_[A-Za-z0-9]+$/.test(webhookSecret)) {
    throw new ConfigError("STRIPE_WEBHOOK_SECRET must be a Stripe webhook signing secret (whsec_)");
  }
  return { secretKey, webhookSecret, timeoutMs: intFromEnv(env, "STRIPE_TIMEOUT_MS", 10_000, 1_000, 30_000) };
}
