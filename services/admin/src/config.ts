import { loadClerkAuthConfig, type ClerkAuthConfig } from "@uber-clone/clerk-auth";
import { boolFromEnv, intFromEnv, originFromEnv, type Env } from "@uber-clone/service-kit";

import type { UpstreamClients } from "./application/upstreams.ts";

const UPSTREAM_ENV: Record<keyof UpstreamClients, string> = {
  identity: "IDENTITY_URL",
  driver: "DRIVER_URL",
  ride: "RIDE_URL",
  payment: "PAYMENT_URL",
  marketplace: "MARKETPLACE_URL",
  "routing-pricing": "ROUTING_PRICING_URL",
};

export interface AdminConfig {
  port: number;
  /** null: no Clerk key configured, every API route answers 503. */
  clerk: ClerkAuthConfig | null;
  requireMfa: boolean;
  upstreams: Record<keyof UpstreamClients, string>;
  /** Readiness probes shown on the overview: the upstreams and the services this one never calls. */
  health: Record<string, string>;
  upstreamTimeoutMs: number;
  logLevel?: string;
}

export function loadAdminConfig(env: Env): AdminConfig {
  const upstreams = Object.fromEntries(
    Object.entries(UPSTREAM_ENV).map(([name, variable]) => [name, originFromEnv(env, variable)]),
  ) as AdminConfig["upstreams"];
  return {
    port: intFromEnv(env, "PORT", 8088, 1, 65535),
    clerk: loadClerkAuthConfig(env),
    requireMfa: boolFromEnv(env, "ADMIN_REQUIRE_MFA", true),
    upstreams,
    health: {
      "api-gateway": originFromEnv(env, "API_GATEWAY_URL"),
      ...upstreams,
      realtime: originFromEnv(env, "REALTIME_URL"),
      analytics: originFromEnv(env, "ANALYTICS_URL"),
    },
    upstreamTimeoutMs: intFromEnv(env, "UPSTREAM_TIMEOUT_MS", 8_000, 100, 30_000),
    logLevel: env.LOG_LEVEL,
  };
}

/**
 * Clerk's publishable key is the instance's Frontend API host in base64, so the
 * panel needs no second setting. It is public by design.
 */
export function publishableKeyOf(issuer: string): string {
  const { host } = new URL(issuer);
  const environment = host.endsWith(".accounts.dev") ? "test" : "live";
  return `pk_${environment}_${Buffer.from(`${host}$`).toString("base64")}`;
}
