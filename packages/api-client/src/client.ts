import {
  ApiErrorSchema,
  CurrentOfferSchema,
  DriverCurrentRideSchema,
  DriverProfileSchema,
  DriverRideHistoryPageSchema,
  DriverRideSchema,
  LocationBatchResultSchema,
  MeSchema,
  NearbyDriversSchema,
  PaymentPreparingSchema,
  PaymentSessionSchema,
  PaymentStatusSchema,
  QuoteSchema,
  RealtimeTicketSchema,
  RideDetailsSchema,
  RideHistoryPageSchema,
  RideStatsSchema,
  SavedCardListSchema,
  CardSetupSchema,
  type CardSetup,
  type RideStats,
  type SavedCardList,
  type DriverOffer,
  type DriverProfile,
  type DriverRide,
  type DriverRideHistoryPage,
  type LocationBatch,
  type LocationBatchResult,
  type Me,
  type NearbyDrivers,
  type PaymentSession,
  type PaymentStatus,
  type Quote,
  type QuoteRequest,
  type RealtimeTicket,
  type RideDetails,
  type RideHistoryPage,
} from "@uber-clone/contracts";
import type { z } from "zod";

export class ApiError extends Error {
  /** HTTP status, or null when no response arrived (network, timeout, not configured). */
  readonly status: number | null;
  /** The gateway's machine-readable error code (e.g. dispatch_unavailable), when it sent one. */
  readonly code: string | null;
  /** Seconds from a Retry-After header, when the server asked the client to wait. */
  readonly retryAfterSeconds: number | null;

  constructor(
    message: string,
    status: number | null = null,
    options?: { cause?: unknown; code?: string | null; retryAfterSeconds?: number | null },
  ) {
    super(message, options);
    this.name = "ApiError";
    this.status = status;
    this.code = options?.code ?? null;
    this.retryAfterSeconds = options?.retryAfterSeconds ?? null;
  }
}

export interface ApiClientOptions {
  /** Origin of the API gateway (`/v1/*`). Empty: every call fails with ApiError(null) without a request. */
  gatewayUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** PaymentSheet input for the ride, or "the intent is still being created: ask again after retryAfterSeconds". */
export type PaymentSessionResult =
  | { status: "ready"; session: PaymentSession }
  | { status: "preparing"; retryAfterSeconds: number };

interface RequestOptions {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  json?: unknown;
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 15_000;

const retryAfter = (response: Response) => {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
};

/** Driver trip steps (POST /v1/driver/rides/:rideId/<step>). */
export type DriverRideStep = "arriving" | "arrived" | "start" | "complete";

export function createApiClient({ gatewayUrl = "", timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch }: ApiClientOptions = {}) {
  const gateway = gatewayUrl.replace(/\/$/, "");

  /** One request with a timeout; the caller's abort is reported as a network failure, not a timeout. */
  async function send(url: string, { method = "GET", headers = {}, json, signal }: RequestOptions): Promise<Response> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, timeoutMs);
    signal?.addEventListener("abort", abort);
    if (signal?.aborted) controller.abort();
    try {
      return await fetchImpl(url, {
        method,
        headers: {
          Accept: "application/json",
          ...(json === undefined ? {} : { "Content-Type": "application/json" }),
          ...headers,
        },
        body: json === undefined ? undefined : JSON.stringify(json),
        signal: controller.signal,
      });
    } catch (cause) {
      throw new ApiError(
        controller.signal.aborted && !signal?.aborted ? `Request timed out after ${timeoutMs} ms` : "Network request failed",
        null,
        { cause },
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  async function failure(response: Response): Promise<ApiError> {
    const body = ApiErrorSchema.safeParse(await response.json().catch(() => null));
    return new ApiError(body.success ? body.data.message : `Request failed with status ${response.status}`, response.status, {
      code: body.success ? body.data.code : null,
      retryAfterSeconds: retryAfter(response),
    });
  }

  async function parse<S extends z.ZodType>(response: Response, schema: S): Promise<z.infer<S>> {
    const parsed = schema.safeParse(await response.json());
    if (!parsed.success) {
      throw new ApiError("Response did not match the expected contract", response.status, { cause: parsed.error });
    }
    return parsed.data;
  }

  async function getJson<S extends z.ZodType>(url: string, schema: S, options: RequestOptions = {}): Promise<z.infer<S>> {
    const response = await send(url, options);
    if (!response.ok) throw await failure(response);
    return parse(response, schema);
  }

  /** A gateway call with the Clerk session token; nothing is sent when no gateway is configured. */
  function v1(path: string, sessionToken: string, options: RequestOptions = {}) {
    if (!gateway) throw new ApiError("The API gateway URL is not configured");
    return { url: `${gateway}${path}`, options: { ...options, headers: { ...options.headers, Authorization: `Bearer ${sessionToken}` } } };
  }

  const ridePath = (rideId: string) => `/v1/rides/${encodeURIComponent(rideId)}`;
  const page = (limit: number, cursor?: string) => new URLSearchParams({ limit: String(limit), ...(cursor ? { cursor } : {}) }).toString();
  const call = <S extends z.ZodType>(path: string, sessionToken: string, schema: S, options: RequestOptions = {}) => {
    const { url, options: withAuth } = v1(path, sessionToken, options);
    return getJson(url, schema, withAuth);
  };

  return {

    /**
     * `GET /v1/me` with the Clerk session token. The first call registers the
     * signed-in user with the identity service.
     */
    async getMe(sessionToken: string, signal?: AbortSignal): Promise<Me> {
      const { url, options } = v1("/v1/me", sessionToken, { signal });
      return getJson(url, MeSchema, options);
    },

    /** `POST /v1/quotes`: the server computes route, price and currency; the quote expires. */
    async createQuote(sessionToken: string, request: QuoteRequest, signal?: AbortSignal): Promise<Quote> {
      const { url, options } = v1("/v1/quotes", sessionToken, { method: "POST", json: request, signal });
      return getJson(url, QuoteSchema, options);
    },

    /**
     * `POST /v1/rides`. Send the same idempotencyKey for every retry of one
     * booking (timeouts, double taps): the server answers with the same ride.
     */
    async createRide(sessionToken: string, quoteId: string, idempotencyKey: string, signal?: AbortSignal): Promise<RideDetails> {
      const { url, options } = v1("/v1/rides", sessionToken, {
        method: "POST",
        json: { quoteId },
        headers: { "Idempotency-Key": idempotencyKey },
        signal,
      });
      return getJson(url, RideDetailsSchema, options);
    },

    async getRide(sessionToken: string, rideId: string, signal?: AbortSignal): Promise<RideDetails> {
      const { url, options } = v1(ridePath(rideId), sessionToken, { signal });
      return getJson(url, RideDetailsSchema, options);
    },

    /** `POST /v1/rides/:rideId/cancel`; an authorized card hold is released by the payment service. */
    async cancelRide(sessionToken: string, rideId: string, idempotencyKey: string, signal?: AbortSignal): Promise<RideDetails> {
      const { url, options } = v1(`${ridePath(rideId)}/cancel`, sessionToken, {
        method: "POST",
        json: {},
        headers: { "Idempotency-Key": idempotencyKey },
        signal,
      });
      return getJson(url, RideDetailsSchema, options);
    },

    /** `POST /v1/rides/:rideId/payment-session`: the ride's one PaymentIntent for PaymentSheet (202 while it is created). */
    async getPaymentSession(sessionToken: string, rideId: string, signal?: AbortSignal): Promise<PaymentSessionResult> {
      const { url, options } = v1(`${ridePath(rideId)}/payment-session`, sessionToken, { method: "POST", json: {}, signal });
      const response = await send(url, options);
      if (response.status === 202) {
        await parse(response, PaymentPreparingSchema);
        return { status: "preparing", retryAfterSeconds: retryAfter(response) ?? 1 };
      }
      if (!response.ok) throw await failure(response);
      return { status: "ready", session: await parse(response, PaymentSessionSchema) };
    },

    /** `GET /v1/rides/:rideId/payment-status`: the server's payment state (never set by the client). */
    async getPaymentStatus(sessionToken: string, rideId: string, signal?: AbortSignal): Promise<PaymentStatus> {
      const { url, options } = v1(`${ridePath(rideId)}/payment-status`, sessionToken, { signal });
      return getJson(url, PaymentStatusSchema, options);
    },

    /** `GET /v1/payment-methods`: the rider's saved cards (brand, last four, expiry), default first. */
    listCards(sessionToken: string, signal?: AbortSignal): Promise<SavedCardList> {
      return call("/v1/payment-methods", sessionToken, SavedCardListSchema, { signal });
    },

    /** `POST /v1/payment-methods/setup`: a SetupIntent client secret to add a card with PaymentSheet. */
    createCardSetup(sessionToken: string, signal?: AbortSignal): Promise<CardSetup> {
      return call("/v1/payment-methods/setup", sessionToken, CardSetupSchema, { method: "POST", json: {}, signal });
    },

    /** `POST /v1/payment-methods/:id/detach`: removes a saved card; answers the remaining list. */
    removeCard(sessionToken: string, cardId: string, signal?: AbortSignal): Promise<SavedCardList> {
      return call(`/v1/payment-methods/${encodeURIComponent(cardId)}/detach`, sessionToken, SavedCardListSchema, { method: "POST", json: {}, signal });
    },

    /** `POST /v1/payment-methods/:id/default`: makes a saved card the default; answers the updated list. */
    setDefaultCard(sessionToken: string, cardId: string, signal?: AbortSignal): Promise<SavedCardList> {
      return call(`/v1/payment-methods/${encodeURIComponent(cardId)}/default`, sessionToken, SavedCardListSchema, { method: "POST", json: {}, signal });
    },

    /** `GET /v1/me/ride-stats`: trips and charged amounts per month in the rider's time zone. */
    rideStats(sessionToken: string, query: { months?: number; tz?: string } = {}, signal?: AbortSignal): Promise<RideStats> {
      const params = new URLSearchParams({ months: String(query.months ?? 6), tz: query.tz ?? "UTC" }).toString();
      return call(`/v1/me/ride-stats?${params}`, sessionToken, RideStatsSchema, { signal });
    },

    /** `GET /v1/me/rides`: the rider's trips, newest first (keyset cursor). */
    listMyRides(sessionToken: string, query: { limit?: number; cursor?: string } = {}, signal?: AbortSignal): Promise<RideHistoryPage> {
      return call(`/v1/me/rides?${page(query.limit ?? 10, query.cursor)}`, sessionToken, RideHistoryPageSchema, { signal });
    },

    /** `GET /v1/nearby-drivers`: anonymous, ~50 m quantized markers for the browse map (never driver ids). */
    nearbyDrivers(sessionToken: string, at: { lat: number; lon: number }, signal?: AbortSignal): Promise<NearbyDrivers> {
      const query = new URLSearchParams({ lat: at.lat.toFixed(5), lon: at.lon.toFixed(5) }).toString();
      return call(`/v1/nearby-drivers?${query}`, sessionToken, NearbyDriversSchema, { signal });
    },

    /** `POST /v1/realtime/ticket`: a 30 s, single-use socket credential (one per connect, never the Clerk token). */
    realtimeTicket(sessionToken: string, signal?: AbortSignal): Promise<RealtimeTicket> {
      return call("/v1/realtime/ticket", sessionToken, RealtimeTicketSchema, { method: "POST", json: {}, signal });
    },

    // --- driver app ---

    /** `GET /v1/driver/me`: eligibility, online state, version and the current GPS session. */
    getDriverProfile(sessionToken: string, signal?: AbortSignal): Promise<DriverProfile> {
      return call("/v1/driver/me", sessionToken, DriverProfileSchema, { signal });
    },

    /** `POST /v1/driver/online|offline` with the profile version the driver saw. */
    setDriverOnline(sessionToken: string, online: boolean, expectedVersion?: number, signal?: AbortSignal): Promise<DriverProfile> {
      return call(`/v1/driver/${online ? "online" : "offline"}`, sessionToken, DriverProfileSchema, {
        method: "POST",
        json: expectedVersion === undefined ? {} : { expectedVersion },
        signal,
      });
    },

    /** `POST /v1/driver/location/batch`: answered after the broker acknowledged the accepted fixes. */
    uploadLocations(sessionToken: string, batch: LocationBatch, signal?: AbortSignal): Promise<LocationBatchResult> {
      return call("/v1/driver/location/batch", sessionToken, LocationBatchResultSchema, { method: "POST", json: batch, signal });
    },

    async currentOffer(sessionToken: string, signal?: AbortSignal): Promise<DriverOffer | null> {
      return (await call("/v1/driver/offers/current", sessionToken, CurrentOfferSchema, { signal })).offer;
    },

    /** Accept or reject with the offer's fencing token (a newer hold of the ride has another one). */
    respondToOffer(sessionToken: string, offerId: string, action: "accept" | "reject", fencingToken: number, signal?: AbortSignal): Promise<DriverRide> {
      return call(`/v1/driver/offers/${encodeURIComponent(offerId)}/${action}`, sessionToken, DriverRideSchema, {
        method: "POST",
        json: { fencingToken },
        signal,
      });
    },

    async currentDriverRide(sessionToken: string, signal?: AbortSignal): Promise<DriverRide | null> {
      return (await call("/v1/driver/rides/current", sessionToken, DriverCurrentRideSchema, { signal })).ride;
    },

    listDriverRides(sessionToken: string, query: { limit?: number; cursor?: string } = {}, signal?: AbortSignal): Promise<DriverRideHistoryPage> {
      return call(`/v1/driver/rides?${page(query.limit ?? 10, query.cursor)}`, sessionToken, DriverRideHistoryPageSchema, { signal });
    },

    /** Moves the trip forward; expectedVersion makes a stale screen fail with version_conflict instead of skipping a step. */
    advanceDriverRide(sessionToken: string, rideId: string, step: DriverRideStep, expectedVersion?: number, signal?: AbortSignal): Promise<DriverRide> {
      return call(`/v1/driver/rides/${encodeURIComponent(rideId)}/${step}`, sessionToken, DriverRideSchema, {
        method: "POST",
        json: expectedVersion === undefined ? {} : { expectedVersion },
        signal,
      });
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
