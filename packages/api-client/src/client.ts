import {
  ApiErrorSchema,
  DriverSchema,
  MeSchema,
  PaymentPreparingSchema,
  PaymentSessionSchema,
  PaymentStatusSchema,
  QuoteSchema,
  RideDetailsSchema,
  RideSchema,
  listResponse,
  type Driver,
  type Me,
  type PaymentSession,
  type PaymentStatus,
  type Quote,
  type QuoteRequest,
  type Ride,
  type RideDetails,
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
  /** Origin of the legacy Expo API routes. Empty means same origin (the Expo dev server in development). */
  baseUrl?: string;
  /** Origin of the API gateway (`/v1/*`). Empty: the v1 calls fail with ApiError(null) without a request. */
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

export function createApiClient({
  baseUrl = "",
  gatewayUrl = "",
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
}: ApiClientOptions = {}) {
  const origin = baseUrl.replace(/\/$/, "");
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

  return {
    /** Legacy `GET /(api)/driver`. */
    async listDrivers(signal?: AbortSignal): Promise<Driver[]> {
      const body = await getJson(`${origin}/(api)/driver`, listResponse(DriverSchema), { signal });
      return body.data;
    },

    /** Legacy `GET /(api)/ride/:userId`. */
    async listUserRides(userId: string, signal?: AbortSignal): Promise<Ride[]> {
      const body = await getJson(`${origin}/(api)/ride/${encodeURIComponent(userId)}`, listResponse(RideSchema), { signal });
      return body.data;
    },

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
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
