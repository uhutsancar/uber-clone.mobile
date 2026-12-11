import { ApiErrorSchema } from "@uber-clone/contracts";
import { z } from "zod";

import type { GatewayRoute } from "./routes.ts";

const json = (schema: z.ZodType) => ({ "application/json": { schema: z.toJSONSchema(schema, { io: "input" }) } });

function parameters(route: GatewayRoute) {
  const list: Record<string, unknown>[] = [];
  for (const [, name] of route.path.matchAll(/:([A-Za-z]+)/g)) {
    const pattern = route.params?.[name];
    list.push({ name, in: "path", required: true, schema: pattern ? { type: "string", pattern: pattern.source } : { type: "string", format: "uuid" } });
  }
  if (route.query) {
    const properties = (z.toJSONSchema(route.query, { io: "input" }) as { properties?: Record<string, unknown> }).properties ?? {};
    for (const [name, schema] of Object.entries(properties)) list.push({ name, in: "query", required: false, schema });
  }
  if (route.forwardHeaders?.includes("idempotency-key")) {
    list.push({ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", pattern: "^[A-Za-z0-9_-]{8,128}$" } });
  }
  return list;
}

/** OpenAPI 3.1 document generated from the live route table and the shared zod contracts. */
export function buildOpenApi(routes: readonly GatewayRoute[]) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of routes) {
    const params = parameters(route);
    (paths[route.path.replace(/:([A-Za-z]+)/g, "{$1}")] ??= {})[route.method.toLowerCase()] = {
      summary: route.summary,
      security: route.auth === "user" ? [{ clerkSession: [] }] : [],
      ...(params.length > 0 ? { parameters: params } : {}),
      ...(route.request ? { requestBody: { required: false, content: json(route.request) } } : {}),
      responses: {
        [route.status ?? 200]: { description: route.status === 201 ? "Created" : "OK", content: json(route.response) },
        ...(route.accepted ? { 202: { description: "Accepted: still in progress, retry after Retry-After", content: json(route.accepted) } } : {}),
        default: { description: "Error (401, 403, 404, 409, 422, 429, 503)", content: json(ApiErrorSchema) },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: "uber-clone public API", version: "1" },
    components: { securitySchemes: { clerkSession: { type: "http", scheme: "bearer", bearerFormat: "JWT" } } },
    paths,
  };
}
