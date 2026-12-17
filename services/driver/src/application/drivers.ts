import { FLEET_TOPIC, IdentityUserPayloadSchema, type EventEnvelope } from "@uber-clone/contracts";
import { appendOutboxEvent, withTransaction } from "@uber-clone/db";
import { PermanentEventError } from "@uber-clone/kafka";
import type pg from "pg";

import {
  decideAvailability,
  decideIdentityUpdate,
  onlineAfterEligibility,
  presencePayload,
  type AvailabilityRejection,
  type Driver,
  type Eligibility,
} from "../domain/driver.ts";
import * as drivers from "../infrastructure/driver-repository.ts";

const PRODUCER = "driver-service";

export type AvailabilityResult =
  | { ok: true; driver: Driver }
  | { ok: false; reason: AvailabilityRejection | "not_a_driver" };

export class DriverVersionConflictError extends Error {
  override name = "DriverVersionConflictError";
}

function event(
  driver: Driver,
  eventType: string,
  eventIndex: number,
  extra: Record<string, unknown>,
  correlationId: string,
  causationId?: string,
) {
  return {
    eventType,
    eventIndex,
    aggregateType: "driver",
    aggregateId: driver.id,
    aggregateVersion: driver.version,
    topic: FLEET_TOPIC,
    partitionKey: driver.id,
    producer: PRODUCER,
    correlationId,
    causationId,
    payload: { ...presencePayload(driver), ...extra },
  };
}

export function createDriverService(pool: pg.Pool) {
  return {
    async profile(userId: string): Promise<Driver | null> {
      return drivers.findByUserId(pool, userId);
    },

    /** Gateway lookup for driver routes: the immutable user -> driver mapping. */
    async resolve(userId: string): Promise<string | null> {
      return (await drivers.findByUserId(pool, userId))?.id ?? null;
    },

    /** Driver command: state, version and DriverOnlineChanged commit together. */
    async setAvailability(
      userId: string,
      online: boolean,
      expectedVersion: number | undefined,
      correlationId: string,
    ): Promise<AvailabilityResult> {
      return withTransaction(pool, async (client) => {
        const driver = await drivers.findByUserId(client, userId, true);
        if (!driver) return { ok: false, reason: "not_a_driver" };
        const decision = decideAvailability(driver, online, expectedVersion);
        if (decision.kind === "rejected") return { ok: false, reason: decision.reason };
        if (decision.kind === "unchanged") return { ok: true, driver };

        const written = await drivers.updateState(client, driver.id, { online, eligibility: driver.eligibility });
        const updated = { ...driver, online, ...written };
        await appendOutboxEvent(client, "fleet", event(updated, "DriverOnlineChanged", 0, {}, correlationId));
        return { ok: true, driver: updated };
      });
    },

    /** Operator command (backend-managed onboarding; no self-registration). */
    async register(
      input: { userId: string; category: string; seats: number; plateRef: string },
      correlationId: string,
    ): Promise<Driver> {
      return withTransaction(pool, async (client) => {
        const driverId = await drivers.insertDriver(client, input);
        const driver = (await drivers.findById(client, driverId))!;
        await appendOutboxEvent(
          client,
          "fleet",
          event(driver, "DriverEligibilityChanged", 0, {}, correlationId),
        );
        return driver;
      });
    },

    /** Operator command. Losing eligibility also takes the driver offline, as a second event of the same version. */
    async changeEligibility(driverId: string, eligibility: Eligibility, correlationId: string, expectedVersion?: number): Promise<Driver | null> {
      return withTransaction(pool, async (client) => {
        const driver = await drivers.findById(client, driverId, true);
        if (!driver || driver.eligibility === eligibility) return driver;
        if (expectedVersion !== undefined && driver.version !== expectedVersion) throw new DriverVersionConflictError();
        const online = onlineAfterEligibility(driver, eligibility);
        const written = await drivers.updateState(client, driver.id, { online, eligibility });
        const updated = { ...driver, eligibility, online, ...written };
        await appendOutboxEvent(client, "fleet", event(updated, "DriverEligibilityChanged", 0, {}, correlationId));
        if (online !== driver.online) {
          await appendOutboxEvent(client, "fleet", event(updated, "DriverOnlineChanged", 1, {}, correlationId));
        }
        return updated;
      });
    },

    /**
     * Inbox handler for identity.user.events.v1, inside the consumer's inbox
     * transaction: a user who is banned or deleted goes offline, with a
     * DriverOnlineChanged caused by the identity event. Stale events are dropped.
     */
    async applyIdentityEvent(client: pg.PoolClient, identityEvent: EventEnvelope): Promise<void> {
      const payload = IdentityUserPayloadSchema.safeParse(identityEvent.payload);
      if (!payload.success || payload.data.userId !== identityEvent.aggregateId) throw new PermanentEventError("invalid_payload");
      const driver = await drivers.findByUserId(client, payload.data.userId, true);
      if (!driver) return;
      const update = decideIdentityUpdate(driver, identityEvent.aggregateVersion, payload.data.state);
      if (update.kind === "stale") return;
      await drivers.recordIdentityVersion(client, driver.id, identityEvent.aggregateVersion);
      if (update.kind === "force_offline") {
        const written = await drivers.updateState(client, driver.id, { online: false, eligibility: driver.eligibility });
        await appendOutboxEvent(
          client,
          "fleet",
          event({ ...driver, online: false, ...written }, "DriverOnlineChanged", 0, { reason: "account_inactive" }, identityEvent.correlationId, identityEvent.eventId),
        );
      }
    },
  };
}

export type DriverService = ReturnType<typeof createDriverService>;
