import { HttpError, INTERNAL_TOKEN_HEADER, ResolvedDriverSchema, type InternalTokenSigner } from "@uber-clone/service-kit";

/** Local user id -> fleet driver id, or null for a user who is not a driver. */
export type DriverResolver = (userId: string, clerkSubject: string, requestId: string) => Promise<string | null>;

const unavailable = () =>
  new HttpError(503, "dependency_unavailable", "The driver service is unavailable", { headers: { "retry-after": "5" } });

/**
 * The mapping user -> driver never changes once made, so a hit is cached for
 * long; "not a driver" is cached briefly (a new registration shows up soon).
 * Eligibility and online state are not cached here: the owner services decide.
 */
export function createDriverResolver(options: {
  driverOrigin: string;
  sign: InternalTokenSigner;
  timeoutMs: number;
  maxEntries?: number;
  negativeTtlMs?: number;
  fetchImpl?: typeof fetch;
}): DriverResolver {
  const { maxEntries = 20_000, negativeTtlMs = 10_000, fetchImpl = fetch } = options;
  const cache = new Map<string, { driverId: string | null; until: number }>();

  return async (userId, clerkSubject, requestId) => {
    const hit = cache.get(userId);
    if (hit && hit.until > Date.now()) return hit.driverId;
    cache.delete(userId);
    const token = await options.sign({ audience: "driver", scope: "drivers:resolve", clerkSubject, userId, requestId });
    let response: Response;
    try {
      response = await fetchImpl(`${options.driverOrigin}/internal/v1/drivers/resolve`, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json", "x-request-id": requestId, [INTERNAL_TOKEN_HEADER]: token },
        body: JSON.stringify({ userId }),
        signal: AbortSignal.timeout(options.timeoutMs),
      });
    } catch {
      throw unavailable();
    }
    let driverId: string | null;
    if (response.status === 403) {
      driverId = null;
    } else {
      const parsed = response.ok ? ResolvedDriverSchema.safeParse(await response.json().catch(() => null)) : null;
      if (!parsed?.success) throw unavailable();
      driverId = parsed.data.driverId;
    }
    if (cache.size >= maxEntries) cache.delete(cache.keys().next().value!);
    cache.set(userId, { driverId, until: Date.now() + (driverId ? 24 * 3_600_000 : negativeTtlMs) });
    return driverId;
  };
}
