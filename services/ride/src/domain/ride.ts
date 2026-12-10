import type { RideState } from "@uber-clone/contracts";

export type { RideState };
export type ActorType = "RIDER" | "DRIVER" | "SYSTEM" | "OPERATOR";

export type RideCommand =
  | "PAYMENT_AUTHORIZED"
  | "PAYMENT_FAILED"
  | "RESERVE"
  | "RELEASE_OFFER"
  | "ACCEPT_OFFER"
  | "SEARCH_EXHAUSTED"
  | "DRIVER_ARRIVING"
  | "DRIVER_ARRIVED"
  | "START"
  | "COMPLETE"
  | "CANCEL";

interface Rule {
  from: readonly RideState[];
  to: RideState;
  actors: readonly ActorType[];
  /** Event written to rides.lifecycle.v1 when the transition happens. */
  event: string;
  /**
   * Repeating the command after it took effect returns the current ride.
   * Offer commands are not: their repeat is decided per offer (fencing).
   */
  repeatable: boolean;
}

/**
 * The ride state machine of docs/spec/03 §6.4. Payment state is separate and
 * never moves a ride backwards. IN_PROGRESS cannot be cancelled by the normal
 * cancel command: stopping a started trip is a separate audited operation.
 */
export const RULES: Readonly<Record<RideCommand, Rule>> = {
  PAYMENT_AUTHORIZED: { from: ["AWAITING_PAYMENT"], to: "SEARCHING", actors: ["SYSTEM"], event: "RideSearchStarted", repeatable: true },
  PAYMENT_FAILED: { from: ["AWAITING_PAYMENT"], to: "CANCELLED", actors: ["SYSTEM"], event: "RideCancelled", repeatable: true },
  RESERVE: { from: ["SEARCHING"], to: "OFFERED", actors: ["SYSTEM"], event: "DriverReserved", repeatable: false },
  RELEASE_OFFER: { from: ["OFFERED"], to: "SEARCHING", actors: ["DRIVER", "SYSTEM"], event: "OfferReleased", repeatable: false },
  ACCEPT_OFFER: { from: ["OFFERED"], to: "DRIVER_ASSIGNED", actors: ["DRIVER"], event: "DriverAssigned", repeatable: false },
  SEARCH_EXHAUSTED: { from: ["SEARCHING", "OFFERED"], to: "NO_DRIVER_FOUND", actors: ["SYSTEM"], event: "NoDriverFound", repeatable: true },
  DRIVER_ARRIVING: { from: ["DRIVER_ASSIGNED"], to: "DRIVER_ARRIVING", actors: ["DRIVER", "SYSTEM"], event: "DriverArriving", repeatable: true },
  DRIVER_ARRIVED: { from: ["DRIVER_ARRIVING"], to: "DRIVER_ARRIVED", actors: ["DRIVER"], event: "DriverArrived", repeatable: true },
  START: { from: ["DRIVER_ARRIVED"], to: "IN_PROGRESS", actors: ["DRIVER"], event: "RideStarted", repeatable: true },
  COMPLETE: { from: ["IN_PROGRESS"], to: "COMPLETED", actors: ["DRIVER"], event: "RideCompleted", repeatable: true },
  CANCEL: {
    from: ["AWAITING_PAYMENT", "SEARCHING", "OFFERED", "DRIVER_ASSIGNED", "DRIVER_ARRIVING", "DRIVER_ARRIVED"],
    to: "CANCELLED",
    actors: ["RIDER", "SYSTEM", "OPERATOR"],
    event: "RideCancelled",
    repeatable: true,
  },
};

export const TERMINAL_STATES: ReadonlySet<RideState> = new Set(["COMPLETED", "CANCELLED", "NO_DRIVER_FOUND"]);

export type TransitionRejection = "forbidden" | "invalid_transition" | "version_conflict";

export type TransitionDecision =
  | { kind: "apply"; to: RideState; event: string }
  | { kind: "unchanged" }
  | { kind: "rejected"; reason: TransitionRejection };

/**
 * Checks actor, expected version and the allowed source state. A repeatable
 * command that already took effect is "unchanged" (same result, no new
 * version), even with the old expected version, so client retries are safe.
 */
export function decideTransition(
  ride: { state: RideState; version: number },
  command: RideCommand,
  actor: ActorType,
  expectedVersion?: number,
): TransitionDecision {
  const rule = RULES[command];
  if (!rule.actors.includes(actor)) return { kind: "rejected", reason: "forbidden" };
  if (rule.repeatable && ride.state === rule.to) return { kind: "unchanged" };
  if (expectedVersion !== undefined && expectedVersion !== ride.version) return { kind: "rejected", reason: "version_conflict" };
  if (!rule.from.includes(ride.state)) return { kind: "rejected", reason: "invalid_transition" };
  return { kind: "apply", to: rule.to, event: rule.event };
}
