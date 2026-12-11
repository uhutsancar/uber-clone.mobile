import type { PaymentState, RideState } from "@uber-clone/contracts";

/** What the rider reads for each server ride state. */
export const RIDE_STATE_COPY: Record<RideState, { label: string; detail: string }> = {
  AWAITING_PAYMENT: { label: "Waiting for payment", detail: "Finish the card hold to start looking for a driver." },
  SEARCHING: { label: "Finding your driver", detail: "We are matching you with the nearest suitable driver." },
  OFFERED: { label: "Finding your driver", detail: "A nearby driver is reviewing your request." },
  DRIVER_ASSIGNED: { label: "Driver on the way", detail: "Your driver accepted and is heading to the pickup." },
  DRIVER_ARRIVING: { label: "Driver on the way", detail: "Your driver is approaching the pickup." },
  DRIVER_ARRIVED: { label: "Your driver has arrived", detail: "Meet your driver at the pickup point." },
  IN_PROGRESS: { label: "On your trip", detail: "You are on the way to your destination." },
  COMPLETED: { label: "Trip completed", detail: "Your card is charged the booked price." },
  CANCELLED: { label: "Ride cancelled", detail: "Any hold on your card is released; you have not been charged." },
  NO_DRIVER_FOUND: {
    label: "No driver found",
    detail: "No driver could take this ride. The hold on your card is released; you have not been charged.",
  },
};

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

export const paymentLabel = (state: PaymentState | undefined): { text: string; tone: "good" | "bad" | "neutral" } => {
  switch (state) {
    case undefined:
    case "CREATED":
    case "REQUIRES_ACTION":
    case "AUTHORIZATION_PENDING":
      return { text: "Awaiting payment", tone: "neutral" };
    case "AUTHORIZED":
      return { text: "On hold", tone: "good" };
    case "CAPTURE_PENDING":
      return { text: "Charging", tone: "neutral" };
    case "CAPTURED":
      return { text: "Paid", tone: "good" };
    case "CANCEL_PENDING":
    case "CANCELLED":
      return { text: "Released", tone: "neutral" };
    case "REFUND_PENDING":
      return { text: "Refund pending", tone: "neutral" };
    case "PARTIALLY_REFUNDED":
      return { text: "Partially refunded", tone: "neutral" };
    case "REFUNDED":
      return { text: "Refunded", tone: "neutral" };
    case "FAILED":
      return { text: "Failed", tone: "bad" };
    case "UNKNOWN_RECONCILE":
      return { text: "Being confirmed", tone: "neutral" };
  }
};

export const placeLabel = (place: { lat: number; lon: number; address: string | null }) =>
  place.address ?? `${place.lat.toFixed(5)}, ${place.lon.toFixed(5)}`;
