import {
  DriverSchema,
  RideSchema,
  listResponse,
  type Driver,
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
  /** Origin of the API. Empty means same origin (the Expo dev server in development). */
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 15_000;

export function createApiClient({
  baseUrl = "",
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
}: ApiClientOptions = {}) {
  const origin = baseUrl.replace(/\/$/, "");

  async function getJson<S extends z.ZodType>(
    path: string,
    schema: S,
    signal?: AbortSignal,
  ): Promise<z.infer<S>> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, timeoutMs);
    signal?.addEventListener("abort", abort);
    if (signal?.aborted) controller.abort();

    try {
      let response: Response;
      try {
        response = await fetchImpl(`${origin}${path}`, {
          headers: { Accept: "application/json" },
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
      const body = await getJson("/(api)/driver", listResponse(DriverSchema), signal);
      return body.data;
    },

    /** Legacy `GET /(api)/ride/:userId`. */
    async listUserRides(userId: string, signal?: AbortSignal): Promise<Ride[]> {
      const body = await getJson(
        `/(api)/ride/${encodeURIComponent(userId)}`,
        listResponse(RideSchema),
        signal,
      );
      return body.data;
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
