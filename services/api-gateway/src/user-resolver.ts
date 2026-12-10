import {
  HttpError,
  INTERNAL_TOKEN_HEADER,
  ResolvedUserSchema,
  type InternalTokenSigner,
  type ResolvedUser,
} from "@uber-clone/service-kit";

export type UserResolver = (clerkSubject: string, requestId: string) => Promise<ResolvedUser>;

export interface UserResolverOptions {
  identityOrigin: string;
  sign: InternalTokenSigner;
  timeoutMs: number;
  /** Bounded staleness: a disabled user loses access at most this long after identity knows it. */
  cacheTtlMs?: number;
  maxEntries?: number;
  fetchImpl?: typeof fetch;
}

const unavailable = () =>
  new HttpError(503, "dependency_unavailable", "The identity service is unavailable", { headers: { "retry-after": "5" } });

/**
 * Clerk subject -> local user via the identity service (which provisions on
 * first sight). Only ACTIVE results are cached, in process and briefly, so a
 * suspended or deleted user is never served from cache.
 */
export function createUserResolver(options: UserResolverOptions): UserResolver {
  const { cacheTtlMs = 30_000, maxEntries = 10_000, fetchImpl = fetch } = options;
  const cache = new Map<string, ResolvedUser & { expiresAt: number }>();

  return async (clerkSubject, requestId) => {
    const hit = cache.get(clerkSubject);
    if (hit && hit.expiresAt > Date.now()) return { userId: hit.userId, state: hit.state };
    cache.delete(clerkSubject);

    const token = await options.sign({ audience: "identity", scope: "users:resolve", clerkSubject, requestId });
    let response: Response;
    try {
      response = await fetchImpl(`${options.identityOrigin}/internal/v1/users/resolve`, {
        method: "POST",
        headers: { accept: "application/json", "x-request-id": requestId, [INTERNAL_TOKEN_HEADER]: token },
        signal: AbortSignal.timeout(options.timeoutMs),
      });
    } catch {
      throw unavailable();
    }
    const parsed = response.ok ? ResolvedUserSchema.safeParse(await response.json().catch(() => null)) : null;
    if (!parsed?.success) throw unavailable();

    if (parsed.data.state === "ACTIVE") {
      if (cache.size >= maxEntries) cache.delete(cache.keys().next().value!);
      cache.set(clerkSubject, { ...parsed.data, expiresAt: Date.now() + cacheTtlMs });
    }
    return parsed.data;
  };
}
