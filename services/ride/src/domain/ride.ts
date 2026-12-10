import type { RideState } from "@uber-clone/contracts";

export type { RideState };
export type ActorType = "RIDER" | "DRIVER" | "SYSTEM" | "OPERATOR";

export type RideCommand =
  | "PAYMENT_AUTHORIZED"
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
 * Booking emits RideCreated (AWAITING_PAYMENT); the authorized payment emits
 * RideRequested, the dispatch trigger (docs/spec/04 §8.1). A failed or
 * cancelled payment cancels the ride through CANCEL (actor SYSTEM).
 */
export const RULES: Readonly<Record<RideCommand, Rule>> = {
  PAYMENT_AUTHORIZED: { from: ["AWAITING_PAYMENT"], to: "SEARCHING", actors: ["SYSTEM"], event: "RideRequested", repeatable: true },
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

/** Payment states that let a trip start (the hold exists and has not been released or captured). */
export const START_PAYMENT_STATE = "AUTHORIZED";
/** A trip does not start on an authorization that expires within this margin (card holds last about 7 days). */
export const START_AUTHORIZATION_MARGIN_MS = 2 * 60 * 60 * 1000;

/** The ride's payment projection allows START: authorized, and not about to expire. */
export function paymentAllowsStart(payment: { state: string | null; authorizedUntil: Date | null }, now: Date): boolean {
  if (payment.state !== START_PAYMENT_STATE) return false;
  return payment.authorizedUntil === null || payment.authorizedUntil.getTime() - now.getTime() > START_AUTHORIZATION_MARGIN_MS;
}
