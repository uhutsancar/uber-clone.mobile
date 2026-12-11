import { z } from "zod";

import { INTERNAL_TOKEN_HEADER, type InternalScope, type InternalTokenSigner, type ServiceAudience } from "./internal-token.ts";

/*
 * Private service-to-service contracts of the Faz 5 marketplace. Not part of
 * the public API: each call carries a service token (workload identity) whose
 * issuer, audience and scope the callee verifies.
 */

const LatLonSchema = z.object({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) });

/** gateway -> driver: POST /internal/v1/drivers/resolve. */
export const ResolvedDriverSchema = z.object({ driverId: z.uuid() });

/** marketplace (dispatch) -> ride: GET /internal/v1/rides/:rideId/dispatch-context. Pickup is read here, never put on Kafka. */
export const DispatchContextSchema = z.object({
  rideId: z.uuid(),
  state: z.string(),
  version: z.number().int().nonnegative(),
  regionId: z.string(),
  category: z.string(),
  pickup: LatLonSchema,
  searchStartedAt: z.iso.datetime().nullable(),
});

/** marketplace (dispatch) -> ride: POST /internal/v1/rides/:rideId/reserve. Same commandKey = same offer. */
export const ReserveCommandSchema = z.strictObject({
  driverId: z.uuid(),
  commandKey: z.string().regex(/^[A-Za-z0-9:_-]{8,200}$/),
  /** Route-matrix pickup estimate of this driver; null when the provider could not answer. */
  pickupEtaSec: z.number().int().min(0).max(86_400).nullable().default(null),
  pickupDistanceM: z.number().int().min(0).max(1_000_000).nullable().default(null),
});

export const ReserveResultSchema = z.object({
  offerId: z.uuid(),
  expiresAt: z.iso.datetime(),
  rideVersion: z.number().int().nonnegative(),
  fencingToken: z.number().int().nonnegative(),
});

/** marketplace (dispatch) -> ride: POST /internal/v1/rides/:rideId/no-driver. */
export const SearchExhaustedCommandSchema = z.strictObject({ reason: z.string().regex(/^[a-z_]{3,64}$/) });

/** realtime -> ride: GET /internal/v1/rides/:rideId/participant?userId=&driverId=. */
export const ParticipantViewSchema = z.object({
  role: z.enum(["rider", "driver"]),
  rideId: z.uuid(),
  state: z.string(),
  version: z.number().int().nonnegative(),
  assignedDriverId: z.uuid().nullable(),
  updatedAt: z.iso.datetime(),
});

/** marketplace (dispatch) -> routing-pricing: POST /internal/v1/route-matrix (many drivers -> one pickup). */
export const RouteMatrixRequestSchema = z.strictObject({
  origins: z.array(LatLonSchema).min(1).max(25),
  destination: LatLonSchema,
});

export const RouteMatrixResultSchema = z.object({
  source: z.literal("google_routes"),
  elements: z.array(
    z.object({
      originIndex: z.number().int().nonnegative(),
      status: z.enum(["OK", "NO_ROUTE", "ERROR"]),
      durationSec: z.number().int().nonnegative().nullable(),
      distanceM: z.number().int().nonnegative().nullable(),
    }),
  ),
});

export type DispatchContext = z.infer<typeof DispatchContextSchema>;
export type ReserveCommand = z.infer<typeof ReserveCommandSchema>;
export type ReserveResult = z.infer<typeof ReserveResultSchema>;
export type ParticipantView = z.infer<typeof ParticipantViewSchema>;
export type RouteMatrixRequest = z.infer<typeof RouteMatrixRequestSchema>;
export type RouteMatrixResult = z.infer<typeof RouteMatrixResultSchema>;

/** A non-2xx answer of a service call; `code` is the callee's JSON error code. */
export class ServiceCallError extends Error {
  override name = "ServiceCallError";
  readonly status: number | null;
  readonly code: string | null;
  constructor(message: string, status: number | null, code: string | null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * JSON calls to one upstream with this service's signed token (one token per
 * call, 30 s lifetime). Network errors and timeouts are ServiceCallError with
 * status null; callers decide whether to retry.
 */
export function createServiceClient(options: {
  origin: string;
  audience: ServiceAudience;
  sign: InternalTokenSigner;
  /** Name of the calling service (token subject, logs). */
  caller: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  return async function call<S extends z.ZodType>(
    method: "GET" | "POST",
    path: string,
    scope: InternalScope,
    schema: S,
    extra: { body?: unknown; requestId: string; userId?: string; driverId?: string },
  ): Promise<z.infer<S>> {
    const token = await options.sign({
      audience: options.audience,
      scope,
      clerkSubject: `service:${options.caller}`,
      userId: extra.userId,
      driverId: extra.driverId,
      requestId: extra.requestId,
    });
    let response: Response;
    try {
      response = await fetchImpl(`${options.origin}${path}`, {
        method,
        headers: {
          accept: "application/json",
          [INTERNAL_TOKEN_HEADER]: token,
          "x-request-id": extra.requestId,
          ...(extra.body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: extra.body === undefined ? undefined : JSON.stringify(extra.body),
        signal: AbortSignal.timeout(options.timeoutMs),
      });
    } catch (error) {
      throw new ServiceCallError(`${options.audience} unreachable: ${(error as Error).name}`, null, null);
    }
    const json = (await response.json().catch(() => null)) as { code?: unknown } | null;
    if (!response.ok) {
      throw new ServiceCallError(`${options.audience} answered ${response.status}`, response.status, typeof json?.code === "string" ? json.code : null);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new ServiceCallError(`${options.audience} sent an unexpected body`, response.status, "invalid_response");
    return parsed.data;
  };
}

export type ServiceClient = ReturnType<typeof createServiceClient>;
