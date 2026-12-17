import { z } from "zod";

import {
  AmountMinorSchema,
  CurrencySchema,
  DriverEligibilitySchema,
  PaymentStateSchema,
  RideCategorySchema,
  RideStateSchema,
  UserStateSchema,
} from "./v1.ts";

/*
 * Marketplace contracts: driver GPS ingestion, nearby markers, offers,
 * the driver's trip commands and the realtime (socket) events. Shared by the
 * services and both mobile apps, so no server-only dependency here.
 */

export const FLEET_TOPIC = "fleet.driver.events.v1";
export const IDENTITY_TOPIC = "identity.user.events.v1";
/** High-volume GPS telemetry (not an outbox domain event): key = driverId, 12 partitions. */
export const LOCATION_GPS_TOPIC = "location.gps.v1";

/** UserSynced and UserDisabled on identity.user.events.v1: no e-mail or name goes on the bus. */
export const IdentityUserPayloadSchema = z.object({ userId: z.uuid(), state: UserStateSchema });

export const FLEET_EVENT_TYPES = ["DriverEligibilityChanged", "DriverOnlineChanged"] as const;

/**
 * Every fleet event carries the driver's full availability snapshot at its
 * aggregate version, so a projection only keeps the newest version and never
 * has to merge partial events.
 */
export const DriverPresencePayloadSchema = z.object({
  driverId: z.uuid(),
  eligibility: DriverEligibilitySchema,
  online: z.boolean(),
  sessionId: z.uuid().nullable(),
  sessionGeneration: z.number().int().nonnegative(),
  category: z.string().nullable(),
  seats: z.number().int().nullable(),
});

/** Server-issued online session: GPS of any other (older) session is refused. */
export const DriverSessionSchema = z.object({ sessionId: z.uuid(), generation: z.number().int().positive() });

const Latitude = z.number().min(-90).max(90);
const Longitude = z.number().min(-180).max(180);

/**
 * One GPS fix from the driver app. Ranges are not schema errors: the service
 * answers per point with a reason (out_of_range, too_old, ...), so one bad fix
 * does not fail a batch.
 */
export const GpsPointSchema = z.strictObject({
  /** Client-generated, stable across resends of the same fix. */
  eventId: z.uuid(),
  sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  observedAt: z.iso.datetime(),
  latitude: z.number(),
  longitude: z.number(),
  accuracyM: z.number(),
  speedMps: z.number().nullable().optional(),
  headingDeg: z.number().nullable().optional(),
  /** Android reports fixes from a mock provider; such a fix raises a risk flag. */
  mocked: z.boolean().optional(),
});

/** Body of POST /v1/driver/location/batch (and the socket `driver.location.v1` frame). */
export const LocationBatchSchema = z.strictObject({
  sessionId: z.uuid(),
  points: z.array(GpsPointSchema).min(1).max(50),
});

export const GpsRejectionReasonSchema = z.enum([
  "duplicate",
  "out_of_range",
  "outside_geo_index",
  "invalid_accuracy",
  "clock_ahead",
  "too_old",
]);

/** Result after the broker acknowledged the accepted fixes (durable-accepted, not "delivered"). */
export const LocationBatchResultSchema = z.object({
  accepted: z.number().int().nonnegative(),
  highestSequence: z.number().int().nonnegative().nullable(),
  rejected: z.array(z.object({ sequence: z.number().int(), reason: GpsRejectionReasonSchema })),
  durability: z.literal("kafka_acked"),
  serverTime: z.iso.datetime(),
});

/** location.gps.v1 message value. Exact coordinates: this topic is ACL-restricted (precise location is personal data). */
export const GpsTelemetrySchema = z.object({
  eventId: z.uuid(),
  driverId: z.uuid(),
  sessionId: z.uuid(),
  sessionGeneration: z.number().int().positive(),
  sequence: z.number().int().nonnegative(),
  observedAt: z.iso.datetime(),
  receivedAt: z.iso.datetime(),
  latitude: Latitude,
  longitude: Longitude,
  accuracyM: z.number().nonnegative(),
  speedMps: z.number().nonnegative().nullable(),
  headingDeg: z.number().min(0).lt(360).nullable(),
  mocked: z.boolean(),
  regionId: z.string().nullable(),
  s2Token: z.string().regex(/^[0-9a-f]{1,16}$/),
  h3Cell: z.string().regex(/^[0-9a-f]{15}$/),
});

/** Query of GET /v1/nearby-drivers. */
export const NearbyQuerySchema = z.strictObject({
  lat: z.coerce.number().min(-90).max(90),
  lon: z.coerce.number().min(-180).max(180),
  category: RideCategorySchema.default("STANDARD"),
});

/** Browse-map markers: anonymous, quantized (~50 m), bounded in number; never a driver id. */
export const NearbyDriversSchema = z.object({
  status: z.enum(["ok", "outside_service_area"]),
  drivers: z.array(
    z.object({
      markerId: z.string().min(8).max(32),
      lat: Latitude,
      lon: Longitude,
      headingDeg: z.number().nullable(),
      ageSec: z.number().int().nonnegative(),
    }),
  ),
  serverTime: z.iso.datetime(),
});

const PlaceSchema = z.object({ lat: z.number(), lon: z.number(), address: z.string().nullable() });

/** An offer as its driver sees it (GET /v1/driver/offers/current). */
export const DriverOfferSchema = z.object({
  offerId: z.uuid(),
  rideId: z.uuid(),
  rideVersion: z.number().int().nonnegative(),
  /** Echoed on accept/reject: a newer hold of the same ride has a different token. */
  fencingToken: z.number().int().nonnegative(),
  expiresAt: z.iso.datetime(),
  serverTime: z.iso.datetime(),
  category: z.string(),
  pickup: PlaceSchema,
  dropoff: PlaceSchema,
  amountMinor: AmountMinorSchema,
  currency: CurrencySchema,
  /** Traffic-aware route estimate to the pickup (Google route matrix); null when none was available. */
  pickupEtaSec: z.number().int().nonnegative().nullable(),
  pickupDistanceM: z.number().int().nonnegative().nullable(),
});

export const CurrentOfferSchema = z.object({ offer: DriverOfferSchema.nullable() });

/** Body of POST /v1/driver/offers/:offerId/accept|reject. */
export const OfferResponseSchema = z.strictObject({ fencingToken: z.number().int().nonnegative() });

/** A ride as its assigned driver sees it: places and fare, no rider identity. */
export const DriverRideSchema = z.object({
  rideId: z.uuid(),
  state: RideStateSchema,
  version: z.number().int().nonnegative(),
  category: z.string(),
  pickup: PlaceSchema,
  dropoff: PlaceSchema,
  amountMinor: AmountMinorSchema,
  currency: CurrencySchema,
  paymentState: PaymentStateSchema.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
});

export const DriverCurrentRideSchema = z.object({ ride: DriverRideSchema.nullable() });

/** Body of POST /v1/driver/rides/:rideId/arriving|arrived|start|complete. */
export const DriverRideCommandSchema = z.strictObject({ expectedVersion: z.number().int().nonnegative().optional() });

export const DriverRideHistoryPageSchema = z.object({ items: z.array(DriverRideSchema), nextCursor: z.string().nullable() });

/** POST /v1/realtime/ticket: a short-lived socket credential (not the Clerk token). */
export const RealtimeTicketSchema = z.object({ ticket: z.string().min(1), expiresAt: z.iso.datetime() });

/** Socket.IO event names (server -> client unless noted). */
export const SOCKET_EVENTS = {
  rideSnapshot: "ride.snapshot.v1",
  rideState: "ride.state.changed.v1",
  driverOffer: "driver.offer.v1",
  driverOfferClosed: "driver.offer.closed.v1",
  /** Both directions: server -> rider/driver of an assigned ride; driver -> server (ack) as a LocationBatch frame. */
  driverLocation: "driver.location.v1",
  paymentStatus: "payment.status.v1",
  locationStale: "location.stale.v1",
  /** client -> server (ack): join an authorized ride room and receive its snapshot. */
  rideSubscribe: "ride.subscribe",
  rideUnsubscribe: "ride.unsubscribe",
  /** client -> server (ack): present a fresh ticket before the session expires. */
  authRefresh: "auth.refresh",
  /** server -> client: the session must be refreshed before `expiresAt`. */
  sessionExpiring: "session.expiring",
} as const;

export const RideSubscribeSchema = z.strictObject({ rideId: z.uuid() });

export const RideStateEventSchema = z.object({
  rideId: z.uuid(),
  state: RideStateSchema,
  rideVersion: z.number().int().nonnegative(),
  serverTime: z.iso.datetime(),
});

export const DriverLocationEventSchema = z.object({
  rideId: z.uuid(),
  lat: Latitude,
  lon: Longitude,
  headingDeg: z.number().nullable(),
  accuracyM: z.number().nonnegative(),
  sessionGeneration: z.number().int().positive(),
  sequence: z.number().int().nonnegative(),
  observedAt: z.iso.datetime(),
  serverTime: z.iso.datetime(),
});

export const DriverOfferEventSchema = z.object({
  offerId: z.uuid(),
  rideId: z.uuid(),
  rideVersion: z.number().int().nonnegative(),
  expiresAt: z.iso.datetime(),
  serverTime: z.iso.datetime(),
});

export const DriverOfferClosedEventSchema = z.object({
  offerId: z.uuid().nullable(),
  rideId: z.uuid(),
  rideVersion: z.number().int().nonnegative(),
  reason: z.enum(["accepted", "released", "cancelled", "no_driver"]),
  serverTime: z.iso.datetime(),
});

export const PaymentStatusEventSchema = z.object({
  rideId: z.uuid(),
  state: PaymentStateSchema,
  paymentVersion: z.number().int().nonnegative(),
  serverTime: z.iso.datetime(),
});

export const LocationStaleEventSchema = z.object({
  rideId: z.uuid(),
  lastObservedAt: z.iso.datetime().nullable(),
  serverTime: z.iso.datetime(),
});

export type DriverPresencePayload = z.infer<typeof DriverPresencePayloadSchema>;
export type DriverSession = z.infer<typeof DriverSessionSchema>;
export type GpsPoint = z.infer<typeof GpsPointSchema>;
export type LocationBatch = z.infer<typeof LocationBatchSchema>;
export type LocationBatchResult = z.infer<typeof LocationBatchResultSchema>;
export type GpsRejectionReason = z.infer<typeof GpsRejectionReasonSchema>;
export type GpsTelemetry = z.infer<typeof GpsTelemetrySchema>;
export type NearbyQuery = z.infer<typeof NearbyQuerySchema>;
export type NearbyDrivers = z.infer<typeof NearbyDriversSchema>;
export type DriverOffer = z.infer<typeof DriverOfferSchema>;
export type DriverRide = z.infer<typeof DriverRideSchema>;
export type DriverRideHistoryPage = z.infer<typeof DriverRideHistoryPageSchema>;
export type RealtimeTicket = z.infer<typeof RealtimeTicketSchema>;
export type RideStateEvent = z.infer<typeof RideStateEventSchema>;
export type DriverLocationEvent = z.infer<typeof DriverLocationEventSchema>;
export type DriverOfferEvent = z.infer<typeof DriverOfferEventSchema>;
export type DriverOfferClosedEvent = z.infer<typeof DriverOfferClosedEventSchema>;
export type PaymentStatusEvent = z.infer<typeof PaymentStatusEventSchema>;
export type LocationStaleEvent = z.infer<typeof LocationStaleEventSchema>;
