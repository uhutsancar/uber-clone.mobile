import { HttpError, ServiceCallError } from "@uber-clone/service-kit";
import type { FastifyBaseLogger } from "fastify";
import type pg from "pg";

import { writeAudit, type AuditEntry } from "../infrastructure/admin-repository.ts";

type AuditContext = Omit<AuditEntry, "outcome">;

/** The upstream's own rejection (4xx) passes through; anything else is an unavailable dependency. */
export function toHttpError(error: unknown): unknown {
  if (!(error instanceof ServiceCallError)) return error;
  if (error.status !== null && error.status >= 400 && error.status < 500 && error.status !== 401 && error.status !== 403) {
    return new HttpError(error.status, error.code ?? "rejected", "The request was rejected by the owning service");
  }
  return new HttpError(502, "dependency_unavailable", "The owning service is unavailable or refused this service's credentials");
}

export function createAudit(deps: { pool: pg.Pool; log: FastifyBaseLogger }) {
  async function record(context: AuditContext, outcome: AuditEntry["outcome"], details = context.details) {
    try {
      await writeAudit(deps.pool, { ...context, outcome, details });
    } catch (error) {
      deps.log.error({ err: (error as Error).message, action: context.action, requestId: context.requestId, outcome }, "audit write failed");
      throw new HttpError(503, "audit_unavailable", "The audit log cannot be written; nothing was done");
    }
  }

  return {
    /** Runs a command only after its intent is stored, then stores how it ended. */
    async command<T>(context: AuditContext, work: () => Promise<T>): Promise<T> {
      await record(context, "REQUESTED");
      try {
        const result = await work();
        // The command has happened: a lost outcome row is logged, never reported as a failed command.
        await record(context, "SUCCEEDED", {}).catch(() => undefined);
        return result;
      } catch (error) {
        const failure = toHttpError(error);
        const rejected = failure instanceof HttpError && failure.status < 500;
        await record(context, rejected ? "REJECTED" : "FAILED", { code: failure instanceof HttpError ? failure.code : "internal_error" }).catch(() => undefined);
        throw failure;
      }
    },

    /** Access to personal data: the row must be stored before the data is returned. */
    access: (context: AuditContext) => record(context, "SUCCEEDED"),
  };
}

export type Audit = ReturnType<typeof createAudit>;
