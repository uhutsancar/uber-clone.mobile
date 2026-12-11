import type { RideState } from "@uber-clone/contracts";

/** States the rider can still cancel (a started trip is stopped by an audited operator action). */
export const RIDER_CANCELLABLE: ReadonlySet<RideState> = new Set([
  "AWAITING_PAYMENT",
  "SEARCHING",
  "OFFERED",
  "DRIVER_ASSIGNED",
  "DRIVER_ARRIVING",
  "DRIVER_ARRIVED",
]);

/** States with an assigned driver whose position is shared with the rider. */
export const DRIVER_ON_TRIP: ReadonlySet<RideState> = new Set(["DRIVER_ASSIGNED", "DRIVER_ARRIVING", "DRIVER_ARRIVED", "IN_PROGRESS"]);

/** States while the platform is still looking for a driver. */
export const SEARCHING_STATES: ReadonlySet<RideState> = new Set(["SEARCHING", "OFFERED"]);

/** Position on the requested → assigned → pickup → on trip track; null for rides that ended without a trip. */
export const progressStep = (state: RideState): number | null => {
  switch (state) {
    case "AWAITING_PAYMENT":
    case "SEARCHING":
    case "OFFERED":
      return 0;
    case "DRIVER_ASSIGNED":
    case "DRIVER_ARRIVING":
      return 1;
    case "DRIVER_ARRIVED":
      return 2;
    case "IN_PROGRESS":
      return 3;
    case "COMPLETED":
      return 4;
    case "CANCELLED":
    case "NO_DRIVER_FOUND":
      return null;
  }
};
