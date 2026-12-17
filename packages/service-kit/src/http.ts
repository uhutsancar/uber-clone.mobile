import { randomUUID } from "node:crypto";

import { context } from "@opentelemetry/api";
import { RPCType, getRPCMetadata } from "@opentelemetry/core";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { z } from "zod";

import {
  INTERNAL_TOKEN_HEADER,
  type InternalClaims,
  type InternalScope,
  type InternalTokenVerifier,
} from "./internal-token.ts";

/** An expected failure, sent as the JSON error body every service shares. */
export class HttpError extends Error {
  override name = "HttpError";
  readonly status: number;
  readonly code: string;
  readonly fieldErrors?: Record<string, string[]>;
  readonly headers?: Record<string, string>;

  constructor(
    status: number,
    code: string,
    message: string,
    extra: { fieldErrors?: Record<string, string[]>; headers?: Record<string, string> } = {},
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.fieldErrors = extra.fieldErrors;
    this.headers = extra.headers;
  }
}

const REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/;

const CLIENT_ERRORS: Record<number, [string, string]> = {
  400: ["bad_request", "The request is malformed"],
  404: ["not_found", "Route not found"],
  413: ["payload_too_large", "The request body is too large"],
  415: ["unsupported_media_type", "Unsupported content type"],
};

export interface ServiceAppOptions {
  name: string;
  logLevel?: string;
  bodyLimit?: number;
  /** GET /readyz answers 503 while this throws. */
  readiness?: () => Promise<void>;
  /** Comma-separated IPs/CIDRs of the load balancers in front; only behind them is request.ip read from x-forwarded-for. */
  trustedProxies?: string;
}

/** API responses are never rendered; a page (the admin panel) replaces the policy on its own routes. */
const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

/**
 * Fastify with the shared defaults: bounded body and timeouts, request id
 * propagation (x-request-id), JSON errors without internal details, health and
 * readiness probes. The default request logger does not log headers, so tokens
 * and signatures never reach the logs.
 */
export function createServiceApp(options: ServiceAppOptions): FastifyInstance {
  const app = Fastify({
    logger: { level: options.logLevel ?? "info", base: { service: options.name } },
    bodyLimit: options.bodyLimit ?? 64 * 1024,
    connectionTimeout: 10_000,
    requestTimeout: 15_000,
    keepAliveTimeout: 5_000,
    return503OnClosing: true,
    trustProxy: options.trustedProxies || false,
    requestIdHeader: false,
    genReqId: (req) => {
      const header = req.headers["x-request-id"];
      return typeof header === "string" && REQUEST_ID.test(header) ? header : randomUUID();
    },
  });

  // The route template (never the raw path) labels the HTTP span and latency histogram.
  app.addHook("onRequest", async (request) => {
    const rpc = getRPCMetadata(context.active());
    if (rpc?.type === RPCType.HTTP && request.routeOptions.url) rpc.route = request.routeOptions.url;
  });

  app.addHook("onSend", async (request, reply) => {
    reply.header("x-request-id", request.id);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      if (!reply.hasHeader(name)) reply.header(name, value);
    }
  });

  app.setNotFoundHandler((request, reply) =>
    reply.code(404).send({ code: "not_found", message: "Route not found", requestId: request.id }),
  );

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) {
      if (error.headers) reply.headers(error.headers);
      return reply.code(error.status).send({
        code: error.code,
        message: error.message,
        requestId: request.id,
        fieldErrors: error.fieldErrors,
      });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      const [code, message] = CLIENT_ERRORS[status] ?? ["client_error", "The request was rejected"];
      return reply.code(status).send({ code, message, requestId: request.id });
    }
    request.log.error({ err: error }, "unhandled error");
    return reply.code(500).send({ code: "internal_error", message: "Unexpected error", requestId: request.id });
  });

  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (request, reply) => {
    try {
      await options.readiness?.();
      return { status: "ready" };
    } catch (error) {
      request.log.warn({ err: (error as Error).name }, "not ready");
      return reply.code(503).send({ code: "not_ready", message: "A dependency is unavailable", requestId: request.id });
    }
  });

  return app;
}

/** Parses a request body; failures become 422 with per-field messages. Unknown fields are reported by name. */
export function parseBody<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const fieldErrors: Record<string, string[]> = {};
  for (const issue of result.error.issues) {
    const unknownKeys = issue.code === "unrecognized_keys";
    for (const key of unknownKeys ? issue.keys : [issue.path.join(".") || "_"]) {
      (fieldErrors[key] ??= []).push(unknownKeys ? "Field is not allowed" : issue.message);
    }
  }
  throw new HttpError(422, "validation_failed", "The request body is invalid", { fieldErrors });
}

/** Verifies the gateway-signed token for one scope. Anything else is 401. */
export async function requireInternalAuth(
  request: FastifyRequest,
  verify: InternalTokenVerifier,
  scope: InternalScope,
): Promise<InternalClaims> {
  const token = request.headers[INTERNAL_TOKEN_HEADER];
  const claims = typeof token === "string" ? await verify(token) : null;
  if (!claims || claims.scope !== scope) {
    throw new HttpError(401, "unauthenticated", "Missing or invalid service credentials");
  }
  return claims;
}

/** A call from another service, which signs with its own key; without that key configured here it is 401. */
export async function requireServiceAuth(
  request: FastifyRequest,
  verify: InternalTokenVerifier | null | undefined,
  scope: InternalScope,
): Promise<InternalClaims> {
  return requireInternalAuth(request, verify ?? (async () => null), scope);
}

/** A user call: the token must carry the local user id resolved by the gateway. */
export async function requireUser(request: FastifyRequest, verify: InternalTokenVerifier, scope: InternalScope = "user") {
  const claims = await requireInternalAuth(request, verify, scope);
  if (!claims.userId) throw new HttpError(401, "unauthenticated", "Missing or invalid service credentials");
  return { ...claims, userId: claims.userId };
}

/**
 * A driver call: the gateway resolved the user's fleet driver id and signed it
 * into the token (driver routes only). The id is never taken from the request.
 */
export async function requireDriver(request: FastifyRequest, verify: InternalTokenVerifier) {
  const claims = await requireUser(request, verify);
  if (!claims.driverId) throw new HttpError(403, "not_a_driver", "This account is not registered as a driver");
  return { ...claims, driverId: claims.driverId };
}

/** Listens on all interfaces and closes the app (then `cleanup`) on SIGTERM/SIGINT. */
export async function startService(app: FastifyInstance, port: number, cleanup: () => Promise<void>) {
  app.addHook("onClose", async () => {
    await cleanup();
  });
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      app.log.info({ signal }, "shutting down");
      // Then flush buffered telemetry (bounded: never blocks the shutdown for long).
      const flush = () => {
        const shutdown = (globalThis as Record<symbol, (() => Promise<void>) | undefined>)[Symbol.for("uber-clone.telemetry.shutdown")];
        return shutdown ? Promise.race([shutdown(), new Promise((resolve) => setTimeout(resolve, 3_000))]) : Promise.resolve();
      };
      app.close().then(
        () => flush().finally(() => process.exit(0)),
        () => flush().finally(() => process.exit(1)),
      );
    });
  }
  await app.listen({ host: "0.0.0.0", port });
}
