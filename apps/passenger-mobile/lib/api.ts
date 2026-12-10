import { useAuth } from "@clerk/clerk-expo";
import { ApiError, createApiClient } from "@uber-clone/api-client";
import type { QuoteRequest } from "@uber-clone/contracts";
import { QueryClient, useQuery } from "@tanstack/react-query";

import { config } from "@/lib/config";

// Legacy Expo API routes stay same-origin; /v1 goes to the API gateway.
export const api = createApiClient({ gatewayUrl: config.apiBaseUrl });

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, staleTime: 30_000 },
  },
});

export const queryKeys = {
  me: (clerkUserId: string) => ["me", clerkUserId] as const,
  drivers: ["drivers"] as const,
  userRides: (userId: string) => ["rides", userId] as const,
  quote: (clerkUserId: string, trip: QuoteRequest | null) => ["quote", clerkUserId, trip] as const,
};

/** A Clerk session token for a gateway call; a signed-out session is a 401, never an anonymous request. */
export const sessionToken = async (getToken: () => Promise<string | null>) => {
  const token = await getToken();
  if (!token) throw new ApiError("Not signed in", 401);
  return token;
};

export const useDrivers = () =>
  useQuery({
    queryKey: queryKeys.drivers,
    queryFn: ({ signal }) => api.listDrivers(signal),
  });

/** Waits for a signed-in user instead of requesting `/ride/undefined`. */
export const useUserRides = (userId: string | null | undefined) =>
  useQuery({
    queryKey: queryKeys.userRides(userId ?? ""),
    queryFn: ({ signal }) => api.listUserRides(userId!, signal),
    enabled: Boolean(userId),
  });

/**
 * The signed-in user's identity record (GET /v1/me). The first call registers
 * the Clerk user with the identity service, replacing the removed
 * `POST /(api)/user`. Keyed by the Clerk user so accounts never share a cache.
 */
export const useMe = () => {
  const { isSignedIn, userId, getToken } = useAuth();
  return useQuery({
    queryKey: queryKeys.me(userId ?? ""),
    queryFn: async ({ signal }) => api.getMe(await sessionToken(getToken), signal),
    enabled: Boolean(isSignedIn && userId && config.apiBaseUrl),
    staleTime: 5 * 60_000,
  });
};

/**
 * The server's price for the trip (POST /v1/quotes). The app never computes or
 * sends a fare: booking sends only this quote's id. The price shown stays the
 * one that will be booked; an expired quote is replaced on the next visit, or
 * when booking reports quote_expired. Only network and 5xx failures are retried.
 */
export const useQuote = (trip: QuoteRequest | null) => {
  const { isSignedIn, userId, getToken } = useAuth();
  return useQuery({
    queryKey: queryKeys.quote(userId ?? "", trip),
    queryFn: async ({ signal }) => api.createQuote(await sessionToken(getToken), trip!, signal),
    enabled: Boolean(isSignedIn && userId && trip && config.apiBaseUrl),
    staleTime: (query) => (query.state.data ? Math.max(0, Date.parse(query.state.data.expiresAt) - Date.now() - 15_000) : 0),
    gcTime: 0,
    retry: (failures, error) => failures < 1 && !(error instanceof ApiError && error.status !== null && error.status < 500),
  });
};
