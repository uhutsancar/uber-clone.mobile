import { loadClerkAuthConfig, type ClerkAuthConfig } from "@uber-clone/clerk-auth";
import { intFromEnv, originFromEnv, redisOptionsFromEnv, requireSecret, type Env } from "@uber-clone/service-kit";

import type { HttpUpstream } from "./routes.ts";

export interface GatewayConfig {
  port: number;
  /** null: no Clerk key configured, authenticated routes fail closed with 503. */
  clerk: ClerkAuthConfig | null;
  internalPrivateJwk: string;
  upstreams: Record<HttpUpstream, string>;
  redis: ReturnType<typeof redisOptionsFromEnv>;
  limits: { perIpPerMinute: number; perUserPerMinute: number };
  upstreamTimeoutMs: number;
  /** IPs/CIDRs of the load balancers in front; without this every client behind them shares one per-IP limit. */
  trustedProxies?: string;
  logLevel?: string;
}

export function loadGatewayConfig(env: Env): GatewayConfig {
  return {
    port: intFromEnv(env, "PORT", 8080, 1, 65535),
    clerk: loadClerkAuthConfig(env),
    internalPrivateJwk: requireSecret(env, "INTERNAL_TOKEN_PRIVATE_JWK"),
    upstreams: {
      identity: originFromEnv(env, "IDENTITY_URL"),
      driver: originFromEnv(env, "DRIVER_URL"),
      ride: originFromEnv(env, "RIDE_URL"),
      "routing-pricing": originFromEnv(env, "ROUTING_PRICING_URL"),
      payment: originFromEnv(env, "PAYMENT_URL"),
      marketplace: originFromEnv(env, "MARKETPLACE_URL"),
    },
    redis: redisOptionsFromEnv(env),
    limits: {
      perIpPerMinute: intFromEnv(env, "RATE_LIMIT_IP_PER_MINUTE", 300, 1, 100_000),
      perUserPerMinute: intFromEnv(env, "RATE_LIMIT_USER_PER_MINUTE", 120, 1, 100_000),
    },
    upstreamTimeoutMs: intFromEnv(env, "UPSTREAM_TIMEOUT_MS", 5_000, 100, 30_000),
    trustedProxies: env.TRUSTED_PROXIES,
    logLevel: env.LOG_LEVEL,
  };
}
