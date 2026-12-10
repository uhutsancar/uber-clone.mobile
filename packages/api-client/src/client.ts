import {
  DriverSchema,
  MeSchema,
  RideSchema,
  listResponse,
  type Driver,
  type Me,
  type Ride,
} from "@uber-clone/contracts";
import type { z } from "zod";

export class ApiError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ApiError";
    this.status = status;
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

const DEFAULT_TIMEOUT_MS = 15_000;

export function createApiClient({
  baseUrl = "",
  gatewayUrl = "",
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
}: ApiClientOptions = {}) {
  const origin = baseUrl.replace(/\/$/, "");
  const gateway = gatewayUrl.replace(/\/$/, "");

  async function getJson<S extends z.ZodType>(
    url: string,
    schema: S,
    signal?: AbortSignal,
    headers: Record<string, string> = {},
  ): Promise<z.infer<S>> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, timeoutMs);
    signal?.addEventListener("abort", abort);
    if (signal?.aborted) controller.abort();

    try {
      let response: Response;
      try {
        response = await fetchImpl(url, {
          headers: { Accept: "application/json", ...headers },
          signal: controller.signal,
        });
      } catch (cause) {
        throw new ApiError(
          controller.signal.aborted && !signal?.aborted
            ? `Request timed out after ${timeoutMs} ms`
            : "Network request failed",
          null,
          { cause },
        );
      }

      if (!response.ok) {
        throw new ApiError(`Request failed with status ${response.status}`, response.status);
      }

      const parsed = schema.safeParse(await response.json());
      if (!parsed.success) {
        throw new ApiError("Response did not match the expected contract", response.status, {
          cause: parsed.error,
        });
      }
      return parsed.data;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  return {
    /** Legacy `GET /(api)/driver`. */
    async listDrivers(signal?: AbortSignal): Promise<Driver[]> {
      const body = await getJson(`${origin}/(api)/driver`, listResponse(DriverSchema), signal);
      return body.data;
    },

    /** Legacy `GET /(api)/ride/:userId`. */
    async listUserRides(userId: string, signal?: AbortSignal): Promise<Ride[]> {
      const body = await getJson(
        `${origin}/(api)/ride/${encodeURIComponent(userId)}`,
        listResponse(RideSchema),
        signal,
      );
      return body.data;
    },

    /**
     * `GET /v1/me` with the Clerk session token. The first call registers the
     * signed-in user with the identity service.
     */
    async getMe(sessionToken: string, signal?: AbortSignal): Promise<Me> {
      if (!gateway) throw new ApiError("The API gateway URL is not configured");
      return getJson(`${gateway}/v1/me`, MeSchema, signal, { Authorization: `Bearer ${sessionToken}` });
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
