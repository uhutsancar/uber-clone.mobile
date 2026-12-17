import { createClerkVerifier } from "@uber-clone/clerk-auth";
import { createInternalTokenSigner, startService } from "@uber-clone/service-kit";
import { Redis } from "ioredis";

import { buildGateway } from "./app.ts";
import { loadGatewayConfig } from "./config.ts";
import { createDriverResolver } from "./driver-resolver.ts";
import { createRedisRateLimiter } from "./rate-limit.ts";
import { createUserResolver } from "./user-resolver.ts";

const config = loadGatewayConfig(process.env);

// Fail fast instead of queueing: a request without Redis is answered 503 at once.
const redis = new Redis({
  ...config.redis,
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  connectTimeout: 2_000,
  commandTimeout: 500,
});
redis.on("error", (error: Error & { code?: string }) => {
  console.error(JSON.stringify({ level: "error", service: "api-gateway", msg: "redis error", code: error.code ?? error.name }));
});

const signInternal = await createInternalTokenSigner(config.internalPrivateJwk);
const app = buildGateway({
  config,
  verifyClerk: config.clerk ? createClerkVerifier(config.clerk) : null,
  rateLimit: createRedisRateLimiter(redis),
  resolveUser: createUserResolver({
    identityOrigin: config.upstreams.identity,
    sign: signInternal,
    timeoutMs: config.upstreamTimeoutMs,
  }),
  resolveDriver: createDriverResolver({
    driverOrigin: config.upstreams.driver,
    sign: signInternal,
    timeoutMs: config.upstreamTimeoutMs,
  }),
  signInternal,
  ready: async () => {
    await redis.ping();
  },
});

if (!config.clerk) app.log.warn("No Clerk key configured: authenticated routes answer 503");

await startService(app, config.port, async () => {
  redis.disconnect();
});
