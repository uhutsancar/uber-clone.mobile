import { useAuth } from "@clerk/clerk-expo";
import { ApiError, createApiClient } from "@uber-clone/api-client";
import type { PaymentState, QuoteRequest, RideState } from "@uber-clone/contracts";
import { QueryClient, useInfiniteQuery, useQuery } from "@tanstack/react-query";

import { config } from "@/lib/config";

/** Every call goes to the API gateway (`/v1/*`); the app has no other backend. */
export const api = createApiClient({ gatewayUrl: config.apiBaseUrl });

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, staleTime: 30_000 },
  },
});

export const queryKeys = {
  me: (clerkUserId: string) => ["me", clerkUserId] as const,
  nearby: (clerkUserId: string, at: { lat: number; lon: number } | null) => ["nearby-drivers", clerkUserId, at] as const,
  myRides: (clerkUserId: string) => ["my-rides", clerkUserId] as const,
  ride: (clerkUserId: string, rideId: string) => ["ride", clerkUserId, rideId] as const,
  quote: (clerkUserId: string, trip: QuoteRequest | null) => ["quote", clerkUserId, trip] as const,
  cards: (clerkUserId: string) => ["cards", clerkUserId] as const,
  rideStats: (clerkUserId: string, months: number, tz: string) => ["ride-stats", clerkUserId, months, tz] as const,
};

/** States after which a ride never changes again. */
export const TERMINAL_RIDE_STATES: ReadonlySet<RideState> = new Set(["COMPLETED", "CANCELLED", "NO_DRIVER_FOUND"]);

/** Payment states that never change again (capture, release and refund settle after the ride ends). */
export const SETTLED_PAYMENT_STATES: ReadonlySet<PaymentState> = new Set(["CAPTURED", "CANCELLED", "REFUNDED", "PARTIALLY_REFUNDED", "FAILED"]);

/** A Clerk session token for a gateway call; a signed-out session is a 401, never an anonymous request. */
export const sessionToken = async (getToken: () => Promise<string | null>) => {
  const token = await getToken();
  if (!token) throw new ApiError("Not signed in", 401);
  return token;
};

/** Retry once on network and 5xx failures; a 4xx answer will not change by repeating it. */
const retryTransient = (failures: number, error: unknown) =>
  failures < 1 && !(error instanceof ApiError && error.status !== null && error.status < 500);

/**
 * The signed-in user's identity record (GET /v1/me). The first call registers
 * the Clerk user with the identity service. Keyed by the Clerk user so accounts
 * never share a cache.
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
 * Online drivers near a point, for the browse map (GET /v1/nearby-drivers).
 * Markers are anonymous and quantized by the server; the point is rounded to
 * ~100 m here so GPS jitter does not start a new query on every fix.
 */
export const useNearbyDrivers = (at: { lat: number; lon: number } | null) => {
  const { isSignedIn, userId, getToken } = useAuth();
  const point = at ? { lat: Math.round(at.lat * 1000) / 1000, lon: Math.round(at.lon * 1000) / 1000 } : null;
  return useQuery({
    queryKey: queryKeys.nearby(userId ?? "", point),
    queryFn: async ({ signal }) => api.nearbyDrivers(await sessionToken(getToken), point!, signal),
    enabled: Boolean(isSignedIn && userId && point && config.apiBaseUrl),
    staleTime: 5_000,
    refetchInterval: 10_000,
    retry: retryTransient,
  });
};

/** The signed-in rider's rides, newest first (GET /v1/me/rides, keyset pages). */
export const useMyRides = (pageSize = 10) => {
  const { isSignedIn, userId, getToken } = useAuth();
  return useInfiniteQuery({
    queryKey: [...queryKeys.myRides(userId ?? ""), pageSize],
    queryFn: async ({ pageParam, signal }) =>
      api.listMyRides(await sessionToken(getToken), { limit: pageSize, cursor: pageParam ?? undefined }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: Boolean(isSignedIn && userId && config.apiBaseUrl),
    staleTime: 15_000,
    retry: retryTransient,
  });
};

/**
 * One ride as its rider sees it (GET /v1/rides/:rideId). Live updates arrive
 * over the realtime socket and invalidate this query; the interval is only the
 * fallback for when the socket is down, and stops once the ride is over.
 */
export const useRide = (rideId: string | undefined) => {
  const { isSignedIn, userId, getToken } = useAuth();
  return useQuery({
    queryKey: queryKeys.ride(userId ?? "", rideId ?? ""),
    queryFn: async ({ signal }) => api.getRide(await sessionToken(getToken), rideId!, signal),
    enabled: Boolean(isSignedIn && userId && rideId && config.apiBaseUrl),
    staleTime: 5_000,
    // A finished ride still polls until its payment settles: the capture or release comes after the last ride event.
    refetchInterval: (query) => {
      const ride = query.state.data;
      const settled = !ride?.payment || SETTLED_PAYMENT_STATES.has(ride.payment.state);
      return ride && TERMINAL_RIDE_STATES.has(ride.state) && settled ? false : 15_000;
    },
    retry: retryTransient,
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
    retry: retryTransient,
  });
};

/** The rider's saved cards (GET /v1/payment-methods); Stripe holds the cards. */
export const useSavedCards = () => {
  const { isSignedIn, userId, getToken } = useAuth();
  return useQuery({
    queryKey: queryKeys.cards(userId ?? ""),
    queryFn: async ({ signal }) => api.listCards(await sessionToken(getToken), signal),
    enabled: Boolean(isSignedIn && userId && config.apiBaseUrl),
    staleTime: 60_000,
    retry: retryTransient,
  });
};

/** Trips and charged amounts per month in the device's time zone (GET /v1/me/ride-stats). */
export const useRideStats = (months = 6) => {
  const { isSignedIn, userId, getToken } = useAuth();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  return useQuery({
    queryKey: queryKeys.rideStats(userId ?? "", months, tz),
    queryFn: async ({ signal }) => api.rideStats(await sessionToken(getToken), { months, tz }, signal),
    enabled: Boolean(isSignedIn && userId && config.apiBaseUrl),
    staleTime: 60_000,
    retry: retryTransient,
  });
};
