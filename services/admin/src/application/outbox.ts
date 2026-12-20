import { randomUUID } from "node:crypto";

import type { AdminFailedEvent } from "@uber-clone/service-kit";

import type { Operator } from "../domain/access.ts";
import type { Audit } from "./audit.ts";
import { OUTBOX_OWNERS, type OutboxOwner, type Upstreams } from "./upstreams.ts";

export type FailedEvent = AdminFailedEvent & { service: OutboxOwner };

/** Quarantined events of every service that publishes, and the two audited ways out. */
export function createOutboxDesk(deps: { upstreams: Upstreams; audit: Audit; operator: Operator }) {
  /** An unreachable service is named, so an empty list never hides one that could not answer. */
  async function listFailed() {
    const requestId = `cli-${randomUUID()}`;
    const answers = await Promise.allSettled(OUTBOX_OWNERS.map((service) => deps.upstreams.failedEvents(service, requestId)));
    const events: FailedEvent[] = [];
    const unreachable: OutboxOwner[] = [];
    answers.forEach((answer, i) => {
      const service = OUTBOX_OWNERS[i]!;
      if (answer.status === "fulfilled") events.push(...answer.value.items.map((event) => ({ service, ...event })));
      else unreachable.push(service);
    });
    return { events, unreachable };
  }

  async function settle(command: "requeue" | "skip", eventId: string, reason?: string) {
    const { events, unreachable } = await listFailed();
    const event = events.find((item) => item.eventId === eventId);
    if (!event) {
      throw new Error(`no quarantined event ${eventId}${unreachable.length > 0 ? ` (no answer from: ${unreachable.join(", ")})` : ""}`);
    }
    const { service, eventType, aggregateType, aggregateId, aggregateVersion } = event;
    const requestId = `cli-${randomUUID()}`;
    await deps.audit.command(
      {
        requestId,
        operator: deps.operator,
        action: `outbox.${command}`,
        target: eventId,
        details: { service, eventType, aggregateType, aggregateId, aggregateVersion, ...(reason ? { reason } : {}) },
      },
      () => deps.upstreams.outboxCommand(service, eventId, command, { operator: deps.operator.name }, requestId),
    );
    return event;
  }

  return {
    listFailed,
    requeue: (eventId: string) => settle("requeue", eventId),
    skip: (eventId: string, reason: string) => settle("skip", eventId, reason),
  };
}
