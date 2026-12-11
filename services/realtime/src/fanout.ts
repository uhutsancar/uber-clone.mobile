import { SOCKET_EVENTS, type EventEnvelope } from "@uber-clone/contracts";
import { z } from "zod";

import { driverRoom, rideRoom } from "./rooms.ts";

/** One socket emission: event to room, volatile when a dropped packet is fine (newer data follows). */
export interface Emission {
  room: string;
  event: string;
  payload: Record<string, unknown>;
  volatile?: boolean;
}

/** What the fanout must also do with its shared Redis state and room membership. */
export type StateChange =
  | { kind: "offer-open"; rideId: string; driverId: string }
  | { kind: "assign"; rideId: string; driverId: string }
  | { kind: "end"; rideId: string };

const RidePayloadSchema = z.object({
  rideId: z.uuid(),
  state: z.string(),
  driverId: z.uuid().optional(),
  offerId: z.uuid().optional(),
  offerExpiresAt: z.iso.datetime().optional(),
});

const TERMINAL = new Set(["RideCompleted", "RideCancelled", "NoDriverFound"]);

/**
 * Maps a ride lifecycle event to socket emissions (pure). `offerDriver` is the
 * driver of the ride's pending offer, if the fanout knows one (cancel and
 * no-driver events do not carry it).
 */
export function rideEmissions(event: EventEnvelope, serverTime: string, offerDriver: string | null): { emissions: Emission[]; changes: StateChange[] } {
  const parsed = RidePayloadSchema.safeParse(event.payload);
  if (!parsed.success || parsed.data.rideId !== event.aggregateId) return { emissions: [], changes: [] };
  const { rideId, state, driverId, offerId } = parsed.data;
  const rideVersion = event.aggregateVersion;
  const emissions: Emission[] = [{ room: rideRoom(rideId), event: SOCKET_EVENTS.rideState, payload: { rideId, state, rideVersion, serverTime } }];
  const changes: StateChange[] = [];
  const closed = (to: string, reason: "accepted" | "released" | "cancelled" | "no_driver") =>
    emissions.push({ room: driverRoom(to), event: SOCKET_EVENTS.driverOfferClosed, payload: { offerId: offerId ?? null, rideId, rideVersion, reason, serverTime } });

  switch (event.eventType) {
    case "DriverReserved":
      if (driverId && offerId && parsed.data.offerExpiresAt) {
        emissions.push({
          room: driverRoom(driverId),
          event: SOCKET_EVENTS.driverOffer,
          payload: { offerId, rideId, rideVersion, expiresAt: parsed.data.offerExpiresAt, serverTime },
        });
        changes.push({ kind: "offer-open", rideId, driverId });
      }
      break;
    case "OfferReleased":
      if (driverId) closed(driverId, "released");
      break;
    case "DriverAssigned":
      if (driverId) {
        closed(driverId, "accepted");
        changes.push({ kind: "assign", rideId, driverId });
      }
      break;
    default:
      if (TERMINAL.has(event.eventType)) {
        if (offerDriver && event.eventType !== "RideCompleted") closed(offerDriver, event.eventType === "NoDriverFound" ? "no_driver" : "cancelled");
        changes.push({ kind: "end", rideId });
      }
  }
  return { emissions, changes };
}

const PaymentPayloadSchema = z.object({ rideId: z.uuid(), state: z.string() });

export function paymentEmissions(event: EventEnvelope, serverTime: string): Emission[] {
  const parsed = PaymentPayloadSchema.safeParse(event.payload);
  if (!parsed.success) return [];
  return [
    {
      room: rideRoom(parsed.data.rideId),
      event: SOCKET_EVENTS.paymentStatus,
      payload: { rideId: parsed.data.rideId, state: parsed.data.state, paymentVersion: event.aggregateVersion, serverTime },
    },
  ];
}

/**
 * Per-driver throttle of trip location emissions (each driver's fixes arrive
 * on one partition, so one replica owns its throttle state).
 */
export function createThrottle(minIntervalMs: number, maxEntries = 100_000) {
  const last = new Map<string, number>();
  return (driverId: string, nowMs: number): boolean => {
    const previous = last.get(driverId);
    if (previous !== undefined && nowMs - previous < minIntervalMs) return false;
    if (last.size >= maxEntries) last.delete(last.keys().next().value!);
    last.delete(driverId);
    last.set(driverId, nowMs);
    return true;
  };
}
