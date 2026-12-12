import { randomUUID } from "node:crypto";

import { context, propagation } from "@opentelemetry/api";
import type pg from "pg";

/** Schemas that own an outbox and inbox table (migration 0007). Also guards the SQL identifier. */
export const OUTBOX_SCHEMAS: ReadonlySet<string> = new Set(["identity", "fleet", "rides", "location", "dispatch", "pricing", "payments"]);

export interface NewOutboxEvent {
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  /** Position when one state change emits several events at the same version. */
  eventIndex?: number;
  topic: string;
  partitionKey: string;
  producer: string;
  correlationId: string;
  causationId?: string | null;
  regionId?: string | null;
  schemaVersion?: number;
  payload: Record<string, unknown>;
}

function traceContext(): { traceContext?: string } {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier.traceparent ? { traceContext: carrier.traceparent } : {};
}

/**
 * Inserts one event into `<schema>.outbox_events` on the caller's transaction
 * client, in the same transaction as the state change it describes
 * (docs/spec/03 §9.3). Nothing is sent to Kafka here: the domain's relay
 * publishes committed rows. The stored payload is the complete envelope, and
 * its eventId is fixed now so every relay retry reuses it.
 */
export async function appendOutboxEvent(
  client: pg.ClientBase,
  schema: string,
  event: NewOutboxEvent,
): Promise<string> {
  if (!OUTBOX_SCHEMAS.has(schema)) throw new Error(`Schema ${schema} has no outbox`);
  const eventId = randomUUID();
  const envelope = {
    eventId,
    eventType: event.eventType,
    schemaVersion: event.schemaVersion ?? 1,
    aggregateType: event.aggregateType,
    aggregateId: event.aggregateId,
    aggregateVersion: event.aggregateVersion,
    occurredAt: new Date().toISOString(),
    producer: event.producer,
    correlationId: event.correlationId,
    causationId: event.causationId ?? null,
    regionId: event.regionId ?? null,
    payload: event.payload,
    // W3C traceparent of the writing request (when traced): the relay sends it as a Kafka header.
    ...traceContext(),
  };
  await client.query(
    `INSERT INTO ${schema}.outbox_events
       (event_id, aggregate_type, aggregate_id, aggregate_version, event_index, event_type, topic, partition_key, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      eventId,
      event.aggregateType,
      event.aggregateId,
      event.aggregateVersion,
      event.eventIndex ?? 0,
      event.eventType,
      event.topic,
      event.partitionKey,
      envelope,
    ],
  );
  return eventId;
}
