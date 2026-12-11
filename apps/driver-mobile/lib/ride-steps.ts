import type { DriverRideStep } from "@uber-clone/api-client";
import type { RideState } from "@uber-clone/contracts";

/** The next command the driver can give in each state, and its button text. */
export const NEXT_STEP: Partial<Record<RideState, { step: DriverRideStep; label: string }>> = {
  DRIVER_ASSIGNED: { step: "arriving", label: "Head to pickup" },
  DRIVER_ARRIVING: { step: "arrived", label: "I've arrived" },
  DRIVER_ARRIVED: { step: "start", label: "Start trip" },
  IN_PROGRESS: { step: "complete", label: "Complete trip" },
};

export const STATE_LABEL: Record<RideState, string> = {
  AWAITING_PAYMENT: "Awaiting payment",
  SEARCHING: "Searching",
  OFFERED: "Offered",
  DRIVER_ASSIGNED: "Assigned to you",
  DRIVER_ARRIVING: "On the way to pickup",
  DRIVER_ARRIVED: "Waiting at pickup",
  IN_PROGRESS: "Trip in progress",
  COMPLETED: "Completed",
  CANCELLED: "Cancelled",
  NO_DRIVER_FOUND: "No driver found",
};

export const placeLabel = (place: { lat: number; lon: number; address: string | null }) =>
  place.address ?? `${place.lat.toFixed(5)}, ${place.lon.toFixed(5)}`;

/** Turn-by-turn in the device's maps app (Google Maps, or the browser). */
export const navigationUrl = (place: { lat: number; lon: number }) =>
  `https://www.google.com/maps/dir/?api=1&destination=${place.lat},${place.lon}&travelmode=driving`;
