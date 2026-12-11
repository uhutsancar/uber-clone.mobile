export type Eligibility = "PENDING" | "ELIGIBLE" | "SUSPENDED" | "REJECTED";

export interface Driver {
  id: string;
  userId: string;
  eligibility: Eligibility;
  online: boolean;
  version: number;
  vehicle: { category: string; seats: number } | null;
  /** Last identity.user.events.v1 version applied to this driver (fleet projection of identity). */
  identityUserVersion: number;
  /** Last online session (kept after going offline so a trip in progress can finish). */
  sessionId: string | null;
  sessionGeneration: number;
}

/** The session the driver app must send GPS with; null while offline. */
export function currentSession(driver: Driver): { sessionId: string; generation: number } | null {
  return driver.online && driver.sessionId ? { sessionId: driver.sessionId, generation: driver.sessionGeneration } : null;
}

/** Payload of every fleet event: the full availability snapshot at the event's version. */
export function presencePayload(driver: Driver): Record<string, unknown> {
  return {
    driverId: driver.id,
    eligibility: driver.eligibility,
    online: driver.online,
    sessionId: driver.sessionId,
    sessionGeneration: driver.sessionGeneration,
    category: driver.vehicle?.category ?? null,
    seats: driver.vehicle?.seats ?? null,
  };
}

export type AvailabilityRejection = "version_conflict" | "driver_not_eligible" | "no_active_vehicle";

export type AvailabilityDecision =
  | { kind: "unchanged" }
  | { kind: "change" }
  | { kind: "rejected"; reason: AvailabilityRejection };

/**
 * Online intent rules (docs/spec/03 §3.1: fleet owns eligibility). Repeating a
 * request that already took effect returns the current state, even with the old
 * expected version, so client retries are safe. Going offline is always allowed.
 */
export function decideAvailability(driver: Driver, online: boolean, expectedVersion?: number): AvailabilityDecision {
  if (driver.online === online) return { kind: "unchanged" };
  if (expectedVersion !== undefined && expectedVersion !== driver.version) {
    return { kind: "rejected", reason: "version_conflict" };
  }
  if (online && driver.eligibility !== "ELIGIBLE") return { kind: "rejected", reason: "driver_not_eligible" };
  if (online && !driver.vehicle) return { kind: "rejected", reason: "no_active_vehicle" };
  return { kind: "change" };
}

/** A driver who loses eligibility is taken offline in the same change. */
export function onlineAfterEligibility(driver: Driver, eligibility: Eligibility): boolean {
  return driver.online && eligibility === "ELIGIBLE";
}

export type IdentityUpdate = { kind: "stale" } | { kind: "record" } | { kind: "force_offline" };

/**
 * Projection of an identity user event onto the driver. An event at or below
 * the version already applied is stale (late or replayed) and changes nothing.
 * A user who is no longer ACTIVE (banned or deleted) cannot stay online.
 */
export function decideIdentityUpdate(driver: Driver, userVersion: number, userState: string): IdentityUpdate {
  if (userVersion <= driver.identityUserVersion) return { kind: "stale" };
  if (userState !== "ACTIVE" && driver.online) return { kind: "force_offline" };
  return { kind: "record" };
}
