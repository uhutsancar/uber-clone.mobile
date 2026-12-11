import {
  ConfigError,
  intFromEnv,
  originFromEnv,
  readSecret,
  requireSecret,
  type Env,
} from "@uber-clone/service-kit";

import type { ClerkAuthConfig } from "./clerk-auth.ts";
import type { HttpUpstream } from "./routes.ts";

export interface GatewayConfig {
  port: number;
  /** null: no Clerk key configured, authenticated routes fail closed with 503. */
  clerk: ClerkAuthConfig | null;
  internalPrivateJwk: string;
  upstreams: Record<HttpUpstream, string>;
  redis: { host: string; port: number; username: string; password: string };
  limits: { perIpPerMinute: number; perUserPerMinute: number };
  upstreamTimeoutMs: number;
  logLevel?: string;
}

export function loadGatewayConfig(env: Env): GatewayConfig {
  // A PEM may arrive on one line with escaped newlines (env files, secrets stores).
  const jwtKey = readSecret(env, "CLERK_JWT_KEY")?.replaceAll("\\n", "\n");
  const secretKey = readSecret(env, "CLERK_SECRET_KEY");
  let clerk: ClerkAuthConfig | null = null;
  if (jwtKey || secretKey) {
    const issuer = env.CLERK_ISSUER?.trim();
    if (!issuer || !issuer.startsWith("https://")) {
      throw new ConfigError("CLERK_ISSUER must be the https Frontend API URL of the Clerk instance");
    }
    const parties = env.CLERK_AUTHORIZED_PARTIES?.split(",").map((party) => party.trim()).filter(Boolean);
    clerk = { jwtKey, secretKey, issuer, authorizedParties: parties?.length ? parties : undefined };
  }

  return {
    port: intFromEnv(env, "PORT", 8080, 1, 65535),
    clerk,
    internalPrivateJwk: requireSecret(env, "INTERNAL_TOKEN_PRIVATE_JWK"),
    upstreams: {
      identity: originFromEnv(env, "IDENTITY_URL"),
      driver: originFromEnv(env, "DRIVER_URL"),
      ride: originFromEnv(env, "RIDE_URL"),
      "routing-pricing": originFromEnv(env, "ROUTING_PRICING_URL"),
      payment: originFromEnv(env, "PAYMENT_URL"),
      marketplace: originFromEnv(env, "MARKETPLACE_URL"),
    },
    redis: {
      host: env.REDIS_HOST?.trim() || "redis",
      port: intFromEnv(env, "REDIS_PORT", 6379, 1, 65535),
      username: env.REDIS_USERNAME?.trim() || "app",
      password: requireSecret(env, "REDIS_PASSWORD"),
    },
    limits: {
      perIpPerMinute: intFromEnv(env, "RATE_LIMIT_IP_PER_MINUTE", 300, 1, 100_000),
      perUserPerMinute: intFromEnv(env, "RATE_LIMIT_USER_PER_MINUTE", 120, 1, 100_000),
    },
    upstreamTimeoutMs: intFromEnv(env, "UPSTREAM_TIMEOUT_MS", 5_000, 100, 30_000),
    logLevel: env.LOG_LEVEL,
  };
}
