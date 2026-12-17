import type { ClerkVerifier } from "@uber-clone/clerk-auth";
import { DriverEligibilitySchema, MoneyError, RideStateSchema, toMinorUnits } from "@uber-clone/contracts";
import { ADMIN_PAGE_MAX, AdminUserLookupSchema, HttpError, createServiceApp, parseBody } from "@uber-clone/service-kit";
import type { FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";

import { createAudit, toHttpError } from "../application/audit.ts";
import type { Upstreams } from "../application/upstreams.ts";
import { publishableKeyOf } from "../config.ts";
import { PERMISSIONS, can, type Operator, type Permission } from "../domain/access.ts";
import { findOperator, listAudit, listOperators } from "../infrastructure/admin-repository.ts";
import { registerPanel } from "./panel.ts";

export interface AdminAppDeps {
  pool: pg.Pool;
  upstreams: Upstreams;
  /** null while no Clerk key is configured: every API route answers 503. */
  verifyClerk: ClerkVerifier | null;
  clerkIssuer: string | null;
  requireMfa: boolean;
  health: Record<string, string>;
  ready?: () => Promise<void>;
  logLevel?: string;
  fetchImpl?: typeof fetch;
}

const Uuid = z.uuid();
const Reason = z.string().trim().min(3).max(200);
const Limit = z.coerce.number().int().min(1).max(ADMIN_PAGE_MAX).default(50);

const RideListQuerySchema = z.strictObject({
  state: RideStateSchema.optional(),
  riderId: Uuid.optional(),
  driverId: Uuid.optional(),
  cursor: z.string().max(200).optional(),
  limit: Limit,
});
const DriverListQuerySchema = z.strictObject({ eligibility: DriverEligibilitySchema.optional(), driverId: Uuid.optional(), limit: Limit });
const AuditQuerySchema = z.strictObject({
  target: z.string().min(1).max(255).optional(),
  before: z.coerce.number().int().positive().optional(),
  limit: Limit,
});
const ReasonSchema = z.strictObject({ reason: Reason });
const RefundSchema = z.strictObject({
  refundId: Uuid,
  /** Decimal amount in the payment's currency ("5.00"), converted with the same exact rules as fares. */
  amount: z.string().regex(/^\d{1,12}(\.\d{1,3})?$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  reason: Reason,
});
const EligibilitySchema = z.strictObject({ eligibility: DriverEligibilitySchema, expectedVersion: z.number().int().nonnegative(), reason: Reason });

const operatorLabel = (operator: Operator) => `${operator.name} (${operator.subject})`.slice(0, 100);

function idParam(request: FastifyRequest): string {
  const { id } = request.params as { id: string };
  if (!Uuid.safeParse(id).success) throw new HttpError(404, "not_found", "Not found");
  return id.toLowerCase();
}

export function buildAdminApp(deps: AdminAppDeps) {
  const app = createServiceApp({ name: "admin", logLevel: deps.logLevel, readiness: deps.ready, bodyLimit: 16 * 1024 });
  const audit = createAudit({ pool: deps.pool, log: app.log });
  const fetchImpl = deps.fetchImpl ?? fetch;

  app.addHook("onSend", async (request, reply) => {
    if (request.url.startsWith("/api/")) reply.header("cache-control", "no-store");
  });

  /** A Clerk session with a second factor, an active operator and the route's permission. Nothing comes from the request body. */
  async function authorize(request: FastifyRequest, permission: Permission): Promise<Operator> {
    if (!deps.verifyClerk) throw new HttpError(503, "auth_unavailable", "Authentication is not configured");
    const header = request.headers.authorization;
    const token = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const session = token ? await deps.verifyClerk(token) : { ok: false as const, unavailable: false };
    if (!session.ok) {
      if (session.unavailable) throw new HttpError(503, "auth_unavailable", "Authentication is temporarily unavailable");
      throw new HttpError(401, "unauthenticated", "Sign in to continue", { headers: { "www-authenticate": "Bearer" } });
    }
    if (deps.requireMfa && !session.secondFactor) throw new HttpError(403, "mfa_required", "Sign in with a second factor to use this console");
    const operator = await findOperator(deps.pool, session.subject);
    if (!operator) throw new HttpError(403, "not_an_operator", `The account ${session.subject} has no operator role`);
    if (!can(operator, permission)) throw new HttpError(403, "forbidden", "Your role does not allow this");
    return operator;
  }

  async function upstream<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw toHttpError(error);
    }
  }

  async function probe(origin: string): Promise<"ready" | "not_ready" | "unreachable"> {
    try {
      const response = await fetchImpl(`${origin}/readyz`, { signal: AbortSignal.timeout(2_000), redirect: "manual" });
      return response.ok ? "ready" : "not_ready";
    } catch {
      return "unreachable";
    }
  }

  registerPanel(app, deps.clerkIssuer);

  app.get("/api/config", async () => {
    if (!deps.clerkIssuer) throw new HttpError(503, "auth_unavailable", "Authentication is not configured");
    return { clerkOrigin: deps.clerkIssuer, publishableKey: publishableKeyOf(deps.clerkIssuer) };
  });

  app.get("/api/session", async (request) => {
    const operator = await authorize(request, "read");
    return { name: operator.name, role: operator.role, permissions: PERMISSIONS[operator.role] };
  });

  // Each part may be missing on its own: the overview is most useful while something is down.
  app.get("/api/overview", async (request) => {
    await authorize(request, "read");
    const orNull = <T>(work: Promise<T>) => work.catch(() => null);
    const [services, rides, review, zones] = await Promise.all([
      Promise.all(Object.entries(deps.health).map(async ([name, origin]) => ({ name, status: await probe(origin) }))),
      orNull(deps.upstreams.rideStats(request.id)),
      orNull(deps.upstreams.paymentsToReview(request.id)),
      orNull(deps.upstreams.zones(request.id)),
    ]);
    return { services, rides, paymentsToReview: review?.length ?? null, zones: zones?.items ?? null };
  });

  app.get("/api/rides", async (request) => {
    await authorize(request, "read");
    const query = parseBody(RideListQuerySchema, request.query ?? {});
    return upstream(() => deps.upstreams.rides(query, request.id));
  });

  app.get("/api/rides/:id", async (request) => {
    await authorize(request, "read");
    const rideId = idParam(request);
    const [ride, payment] = await upstream(() =>
      Promise.all([deps.upstreams.ride(rideId, request.id), deps.upstreams.paymentOfRide(rideId, request.id).catch(() => undefined)]),
    );
    return { ride, payment: payment ?? null, paymentAvailable: payment !== undefined };
  });

  app.get("/api/payments/review", async (request) => {
    await authorize(request, "read");
    return { items: await upstream(() => deps.upstreams.paymentsToReview(request.id)) };
  });

  for (const [path, command, action] of [
    ["reconcile", "reconcile", "payment.reconcile"],
    ["acknowledge", "acknowledge", "payment.acknowledge"],
  ] as const) {
    app.post(`/api/payments/:id/${path}`, async (request) => {
      const operator = await authorize(request, "finance");
      const paymentId = idParam(request);
      const { reason } = parseBody(ReasonSchema, request.body ?? {});
      return audit.command({ requestId: request.id, operator, action, target: paymentId, details: { reason } }, () =>
        deps.upstreams.paymentCommand(paymentId, command, { operator: operatorLabel(operator) }, request.id),
      );
    });
  }

  app.post("/api/payments/:id/refund", async (request) => {
    const operator = await authorize(request, "finance");
    const paymentId = idParam(request);
    const { amount, ...refund } = parseBody(RefundSchema, request.body ?? {});
    let amountMinor: number;
    try {
      amountMinor = toMinorUnits(amount, refund.currency);
    } catch (error) {
      if (!(error instanceof MoneyError)) throw error;
      throw new HttpError(422, "validation_failed", "The request body is invalid", { fieldErrors: { amount: ["Not a valid amount in this currency"] } });
    }
    return audit.command({ requestId: request.id, operator, action: "payment.refund", target: paymentId, details: { ...refund, amountMinor } }, () =>
      deps.upstreams.paymentCommand(paymentId, "refund", { ...refund, amountMinor, operator: operatorLabel(operator) }, request.id),
    );
  });

  app.get("/api/drivers", async (request) => {
    await authorize(request, "read");
    const query = parseBody(DriverListQuerySchema, request.query ?? {});
    return upstream(() => deps.upstreams.drivers(query, request.id));
  });

  app.post("/api/drivers/:id/eligibility", async (request) => {
    const operator = await authorize(request, "support");
    const driverId = idParam(request);
    const { reason, ...command } = parseBody(EligibilitySchema, request.body ?? {});
    return audit.command(
      { requestId: request.id, operator, action: "driver.eligibility", target: driverId, details: { eligibility: command.eligibility, reason } },
      () => deps.upstreams.changeEligibility(driverId, { ...command, operator: operatorLabel(operator) }, request.id),
    );
  });

  app.post("/api/users/lookup", async (request) => {
    const operator = await authorize(request, "support");
    const by = parseBody(AdminUserLookupSchema, request.body ?? {});
    const user = await upstream(() => deps.upstreams.findUser(by, request.id));
    // The searched e-mail is personal data: only the kind of lookup is recorded.
    await audit.access({ requestId: request.id, operator, action: "user.lookup", target: user.userId, details: { by: "email" in by ? "email" : "userId" } });
    return user;
  });

  app.post("/api/users/:id/export", async (request, reply) => {
    const operator = await authorize(request, "support");
    const userId = idParam(request);
    const { reason } = parseBody(ReasonSchema, request.body ?? {});
    const data = await audit.command({ requestId: request.id, operator, action: "user.export", target: userId, details: { reason } }, () =>
      deps.upstreams.exportUser(userId, request.id),
    );
    reply.header("content-disposition", `attachment; filename="user-${userId}.json"`);
    return data;
  });

  app.get("/api/audit", async (request) => {
    await authorize(request, "audit");
    const { limit, ...filter } = parseBody(AuditQuerySchema, request.query ?? {});
    return { items: await listAudit(deps.pool, filter, limit) };
  });

  app.get("/api/operators", async (request) => {
    await authorize(request, "audit");
    return { items: await listOperators(deps.pool) };
  });

  return app;
}
