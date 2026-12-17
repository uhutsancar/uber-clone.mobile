import { MeSchema } from "@uber-clone/contracts";
import {
  HttpError,
  createServiceApp,
  requireInternalAuth,
  requireUser,
  type InternalTokenVerifier,
} from "@uber-clone/service-kit";
import type pg from "pg";

import type { UserService } from "../application/users.ts";
import { toProfileChange, verifyClerkWebhook } from "../infrastructure/clerk-webhook.ts";
import { registerAdminRoutes } from "./admin-routes.ts";

export interface IdentityAppDeps {
  users: UserService;
  verifyInternal: InternalTokenVerifier;
  /** Account lookup for the admin service; absent: the route does not exist. */
  admin?: { pool: pg.Pool; verifyAdmin: InternalTokenVerifier | null };
  /** Without it the webhook route fails closed with 503. */
  webhookSigningSecret: string | null;
  ready?: () => Promise<void>;
  logLevel?: string;
}

export function buildIdentityApp(deps: IdentityAppDeps) {
  const app = createServiceApp({ name: "identity", logLevel: deps.logLevel, readiness: deps.ready });

  app.post("/internal/v1/users/resolve", async (request) => {
    const claims = await requireInternalAuth(request, deps.verifyInternal, "users:resolve");
    return deps.users.resolve(claims.clerkSubject, request.id);
  });

  // The user comes only from the gateway-signed token: no id in the path or query.
  app.get("/v1/me", async (request) => {
    const { userId } = await requireUser(request, deps.verifyInternal);
    const user = await deps.users.profile(userId);
    if (!user) throw new HttpError(404, "not_found", "User not found");
    return MeSchema.parse({ id: user.id, email: user.email, displayName: user.displayName, state: user.state });
  });

  if (deps.admin) registerAdminRoutes(app, deps.admin);

  // The signature covers the exact bytes, so this route keeps the raw body.
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "string" }, (_request, body, done) => done(null, body));

    scope.post("/v1/webhooks/clerk", async (request) => {
      if (!deps.webhookSigningSecret) {
        throw new HttpError(503, "webhook_not_configured", "Clerk webhooks are not configured");
      }
      const rawBody = typeof request.body === "string" ? request.body : "";
      const event = await verifyClerkWebhook(request.headers, rawBody, deps.webhookSigningSecret);
      if (!event) throw new HttpError(400, "invalid_signature", "Webhook signature verification failed");

      let change;
      try {
        change = toProfileChange(event);
      } catch {
        // Signed but not the shape we know: the provider retries and shows the failure.
        throw new HttpError(422, "invalid_payload", "Unsupported webhook payload");
      }
      const outcome = await deps.users.applyWebhook(event.id, event.type, change, request.id);
      request.log.info({ eventType: event.type, outcome }, "clerk webhook");
      return { received: true };
    });
  });

  return app;
}
