import { z } from "zod";

/*
 * Private contracts of the admin service with the services that own the data
 * (/internal/v1/admin/...). Reads need scope admin:read, commands admin:write.
 * Lists never carry coordinates, addresses or provider secrets.
 */

export const ADMIN_PAGE_MAX = 100;

const Timestamp = z.iso.datetime();
const Minor = z.number().int().nonnegative();
const VersionNumber = z.number().int().nonnegative();

/** Every command names the operator; services store it next to what they change. */
export const AdminCommandSchema = z.strictObject({ operator: z.string().min(1).max(100) });

// --- outbox (every service that publishes events) ---

const AdminFailedEventSchema = z.object({
  eventId: z.uuid(),
  eventType: z.string(),
  aggregateType: z.string(),
  aggregateId: z.uuid(),
  aggregateVersion: VersionNumber,
  topic: z.string(),
  attempts: z.number().int(),
  payloadBytes: z.number().int(),
  /** Later events of the same aggregate that wait behind this one. */
  waitingEvents: z.number().int(),
  createdAt: Timestamp,
});

export const AdminFailedEventListSchema = z.object({ items: z.array(AdminFailedEventSchema) });
export const AdminOutboxCommandResultSchema = z.object({ eventId: z.uuid(), status: z.enum(["PENDING", "SKIPPED"]) });

// --- ride ---

const AdminRideSummarySchema = z.object({
  rideId: z.uuid(),
  riderId: z.uuid(),
  driverId: z.uuid().nullable(),
  state: z.string(),
  version: VersionNumber,
  regionId: z.string(),
  category: z.string(),
  amountMinor: Minor,
  currency: z.string(),
  paymentState: z.string().nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});

export const AdminRideListSchema = z.object({ items: z.array(AdminRideSummarySchema), nextCursor: z.string().nullable() });

export const AdminRideDetailSchema = AdminRideSummarySchema.extend({
  completedAt: Timestamp.nullable(),
  locationErasedAt: Timestamp.nullable(),
  history: z.array(
    z.object({
      version: VersionNumber,
      fromState: z.string().nullable(),
      toState: z.string(),
      actorType: z.string(),
      reason: z.string().nullable(),
      occurredAt: Timestamp,
    }),
  ),
  offers: z.array(
    z.object({ attemptNo: z.number().int(), driverId: z.uuid(), state: z.string(), createdAt: Timestamp, respondedAt: Timestamp.nullable() }),
  ),
});

/** Rides by state: the live ones, and the ones that ended in the last 24 hours. */
export const AdminRideStatsSchema = z.object({
  live: z.record(z.string(), z.number().int()),
  endedLast24h: z.record(z.string(), z.number().int()),
});

// --- payment ---

export const AdminRefundSchema = z.object({
  refundId: z.uuid(),
  amountMinor: Minor,
  currency: z.string(),
  state: z.string(),
  reason: z.string(),
  requestedBy: z.string(),
  createdAt: Timestamp,
});

export const AdminPaymentSchema = z.object({
  paymentId: z.uuid(),
  rideId: z.uuid(),
  state: z.string(),
  amountMinor: Minor,
  currency: z.string(),
  authorizedMinor: Minor,
  capturedMinor: Minor,
  refundedMinor: Minor,
  providerStatus: z.string().nullable(),
  reviewReason: z.string().nullable(),
  lastErrorCode: z.string().nullable(),
  updatedAt: Timestamp,
  operations: z.array(z.object({ operation: z.string(), state: z.string(), attempts: z.number().int(), lastError: z.string().nullable() })),
  refunds: z.array(AdminRefundSchema),
});

export const AdminPaymentListSchema = z.object({ items: z.array(AdminPaymentSchema) });

export const AdminRefundCommandSchema = AdminCommandSchema.extend({
  /** One refund per id: a retried command returns the refund it already created. */
  refundId: z.uuid(),
  amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  currency: z.string().regex(/^[A-Z]{3}$/),
  reason: z.string().trim().min(3).max(200),
});

// --- driver ---

export const AdminDriverSchema = z.object({
  driverId: z.uuid(),
  userId: z.uuid(),
  eligibility: z.string(),
  online: z.boolean(),
  version: VersionNumber,
  vehicle: z.object({ category: z.string(), seats: z.number().int() }).nullable(),
  updatedAt: Timestamp,
});

export const AdminDriverListSchema = z.object({ items: z.array(AdminDriverSchema) });

export const AdminEligibilityCommandSchema = AdminCommandSchema.extend({
  eligibility: z.enum(["PENDING", "ELIGIBLE", "SUSPENDED", "REJECTED"]),
  /** The version the operator looked at: a driver who changed meanwhile is not overwritten. */
  expectedVersion: VersionNumber,
});

// --- marketplace ---

export const AdminZoneListSchema = z.object({
  items: z.array(
    z.object({
      regionId: z.string(),
      zones: z.array(z.object({ name: z.string(), version: VersionNumber })),
      indexReady: z.boolean(),
      availableDrivers: z.number().int(),
      trackedDrivers: z.number().int(),
      supply: z.record(z.string(), z.number().int()),
      demandLastMinute: z.record(z.string(), z.number().int()),
    }),
  ),
});

// --- identity ---

export const AdminUserLookupSchema = z.union([z.strictObject({ userId: z.uuid() }), z.strictObject({ email: z.email().max(320) })]);

export const AdminUserSchema = z.object({
  userId: z.uuid(),
  email: z.string().nullable(),
  displayName: z.string().nullable(),
  state: z.string(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});

// --- privacy export: each service returns what it stores about one user ---

export const PersonalDataSchema = z.record(z.string(), z.unknown());

export type AdminFailedEvent = z.infer<typeof AdminFailedEventSchema>;
export type AdminRideSummary = z.infer<typeof AdminRideSummarySchema>;
export type AdminRideDetail = z.infer<typeof AdminRideDetailSchema>;
export type AdminRideStats = z.infer<typeof AdminRideStatsSchema>;
export type AdminPayment = z.infer<typeof AdminPaymentSchema>;
export type AdminDriver = z.infer<typeof AdminDriverSchema>;
export type AdminZone = z.infer<typeof AdminZoneListSchema>["items"][number];
export type AdminUser = z.infer<typeof AdminUserSchema>;
export type PersonalData = z.infer<typeof PersonalDataSchema>;
