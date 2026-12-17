import type { ClerkVerifier } from "@uber-clone/clerk-auth";
import {
  DELEGATED_TOKEN_HEADER,
  HttpError,
  INTERNAL_TOKEN_HEADER,
  createServiceApp,
  type InternalTokenSigner,
} from "@uber-clone/service-kit";
import type { FastifyReply, FastifyRequest } from "fastify";

import type { GatewayConfig } from "./config.ts";
import type { DriverResolver } from "./driver-resolver.ts";
import { buildOpenApi } from "./openapi.ts";
import type { RateLimiter } from "./rate-limit.ts";
import { ROUTES, type GatewayRoute } from "./routes.ts";
import type { UserResolver } from "./user-resolver.ts";

export interface GatewayDeps {
  config: Pick<GatewayConfig, "upstreams" | "limits" | "upstreamTimeoutMs" | "trustedProxies" | "logLevel">;
  verifyClerk: ClerkVerifier | null;
  rateLimit: RateLimiter;
  resolveUser: UserResolver;
  resolveDriver: DriverResolver;
  signInternal: InternalTokenSigner;
  ready?: () => Promise<void>;
  fetchImpl?: typeof fetch;
}

const RESPONSE_HEADERS = ["content-type", "retry-after", "cache-control", "idempotent-replayed"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Fixed upstream path from the route template; parameters must be UUIDs (or the route's own pattern). Only the route's declared query keys pass. */
function upstreamPath(route: GatewayRoute, request: FastifyRequest): string {
  const params = request.params as Record<string, string>;
  const path = route.path.replace(/:([A-Za-z]+)/g, (_match, name: string) => {
    const value = params[name] ?? "";
    const pattern = route.params?.[name];
    if (pattern) {
      if (!pattern.test(value)) throw new HttpError(404, "not_found", "Not found");
      return value;
    }
    if (!UUID.test(value)) throw new HttpError(404, "not_found", "Not found");
    return value.toLowerCase();
  });
  if (!route.query) return path;
  const source = request.query as Record<string, unknown>;
  const query = new URLSearchParams();
  for (const key of Object.keys(route.query.shape)) {
    const value = source[key];
    if (typeof value === "string") query.set(key, value);
  }
  return query.size > 0 ? `${path}?${query}` : path;
}

export function buildGateway(deps: GatewayDeps) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const app = createServiceApp({
    name: "api-gateway",
    logLevel: deps.config.logLevel,
    readiness: deps.ready,
    trustedProxies: deps.config.trustedProxies,
  });

  // The gateway forwards bytes; owner services parse and validate them.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => done(null, body));

  async function enforce(bucket: string, limit: number) {
    let decision;
    try {
      decision = await deps.rateLimit(bucket, limit);
    } catch {
      // Rate limiting is a protection, not an option: no Redis, no admission.
      throw new HttpError(503, "rate_limit_unavailable", "The service is temporarily unavailable", {
        headers: { "retry-after": "5" },
      });
    }
    if (!decision.allowed) {
      throw new HttpError(429, "rate_limited", "Too many requests", {
        headers: { "retry-after": String(decision.retryAfterSeconds) },
      });
    }
  }

  async function authenticate(request: FastifyRequest): Promise<string> {
    if (!deps.verifyClerk) throw new HttpError(503, "auth_unavailable", "Authentication is not configured");
    const header = request.headers.authorization;
    const token = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const challenge = { headers: { "www-authenticate": "Bearer" } };
    if (!token) throw new HttpError(401, "unauthenticated", "A bearer token is required", challenge);
    const result = await deps.verifyClerk(token);
    if (result.ok) return result.subject;
    if (result.unavailable) throw new HttpError(503, "auth_unavailable", "Authentication is temporarily unavailable");
    throw new HttpError(401, "unauthenticated", "The token is invalid or expired", challenge);
  }

  async function handle(route: GatewayRoute, request: FastifyRequest, reply: FastifyReply) {
    await enforce(`ip:${request.ip}`, deps.config.limits.perIpPerMinute);
    const path = upstreamPath(route, request);

    // Upstream headers are built from scratch: client-sent internal or identity headers never pass.
    const headers: Record<string, string> = { accept: "application/json", "x-request-id": request.id };
    if (route.auth === "user") {
      const subject = await authenticate(request);
      await enforce(`user:${subject}`, deps.config.limits.perUserPerMinute);
      const user = await deps.resolveUser(subject, request.id);
      if (user.state !== "ACTIVE") throw new HttpError(403, "account_disabled", "This account is not active");
      // Driver routes: the driver id is resolved here and signed in, never taken from the client.
      const wantsDriver = route.actor === "driver" || route.upstream === "gateway";
      const driverId = wantsDriver ? await deps.resolveDriver(user.userId, subject, request.id) : null;
      if (route.actor === "driver" && !driverId) throw new HttpError(403, "not_a_driver", "This account is not registered as a driver");
      if (route.upstream === "gateway") {
        // Realtime ticket: a 30 s token for the socket handshake, bound to the user (and driver).
        const ticket = deps.signInternal({
          audience: "realtime",
          scope: "realtime:connect",
          clerkSubject: subject,
          userId: user.userId,
          driverId: driverId ?? undefined,
          requestId: request.id,
        });
        reply.header("cache-control", "no-store");
        return reply.code(201).send({ ticket, expiresAt: new Date(Date.now() + 30_000).toISOString() });
      }
      headers[INTERNAL_TOKEN_HEADER] = deps.signInternal({
        audience: route.upstream,
        scope: "user",
        clerkSubject: subject,
        userId: user.userId,
        driverId: driverId ?? undefined,
        requestId: request.id,
      });
      if (route.delegate) {
        headers[DELEGATED_TOKEN_HEADER] = deps.signInternal({
          audience: route.delegate.audience,
          scope: route.delegate.scope,
          clerkSubject: subject,
          userId: user.userId,
          requestId: request.id,
        });
      }
      reply.header("cache-control", "no-store");
    }
    for (const name of route.forwardHeaders ?? []) {
      const value = request.headers[name];
      if (typeof value === "string") headers[name] = value;
    }
    const body = Buffer.isBuffer(request.body) && request.body.length > 0 ? new Uint8Array(request.body) : undefined;
    if (body) headers["content-type"] = request.headers["content-type"] ?? "application/octet-stream";

    if (route.upstream === "gateway") throw new HttpError(404, "not_found", "Route not found");
    let response: Response;
    try {
      // The client's raw path and query are never forwarded (see upstreamPath).
      response = await fetchImpl(`${deps.config.upstreams[route.upstream]}${path}`, {
        method: route.method,
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(deps.config.upstreamTimeoutMs),
      });
    } catch (error) {
      request.log.warn({ upstream: route.upstream, err: (error as Error).name }, "upstream unavailable");
      throw new HttpError(503, "dependency_unavailable", "A backend service is unavailable", {
        headers: { "retry-after": "5" },
      });
    }
    reply.code(response.status);
    for (const name of RESPONSE_HEADERS) {
      const value = response.headers.get(name);
      if (value) reply.header(name, value);
    }
    return reply.send(Buffer.from(await response.arrayBuffer()));
  }

  const openapi = buildOpenApi(ROUTES);
  app.get("/v1/openapi.json", async () => openapi);
  for (const route of ROUTES) {
    app.route({
      method: route.method,
      url: route.path,
      ...(route.bodyLimit ? { bodyLimit: route.bodyLimit } : {}),
      handler: (request, reply) => handle(route, request, reply),
    });
  }
  return app;
}
