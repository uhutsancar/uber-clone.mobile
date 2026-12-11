import { useAuth } from "@clerk/clerk-expo";
import { ApiError, createApiClient } from "@uber-clone/api-client";
import { QueryClient, useInfiniteQuery, useQuery } from "@tanstack/react-query";

import { config } from "@/lib/config";

/** Every call goes to the API gateway; the driver id is resolved there from the Clerk session, never sent by the app. */
export const api = createApiClient({ gatewayUrl: config.apiBaseUrl });

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, staleTime: 15_000 },
  },
});

export const queryKeys = {
  profile: (clerkUserId: string) => ["driver-profile", clerkUserId] as const,
  offer: (clerkUserId: string) => ["driver-offer", clerkUserId] as const,
  currentRide: (clerkUserId: string) => ["driver-current-ride", clerkUserId] as const,
  rides: (clerkUserId: string) => ["driver-rides", clerkUserId] as const,
};

/** A Clerk session token for a gateway call; a signed-out session is a 401, never an anonymous request. */
export const sessionToken = async (getToken: () => Promise<string | null>) => {
  const token = await getToken();
  if (!token) throw new ApiError("Not signed in", 401);
  return token;
};

const retryTransient = (failures: number, error: unknown) =>
  failures < 1 && !(error instanceof ApiError && error.status !== null && error.status < 500);

const useEnabled = () => {
  const { isSignedIn, userId } = useAuth();
  return { enabled: Boolean(isSignedIn && userId && config.apiBaseUrl), userId: userId ?? "" };
};

/** GET /v1/driver/me: eligibility, availability and the current online session. */
export const useDriverProfile = () => {
  const { getToken } = useAuth();
  const { enabled, userId } = useEnabled();
  return useQuery({
    queryKey: queryKeys.profile(userId),
    queryFn: async ({ signal }) => api.getDriverProfile(await sessionToken(getToken), signal),
    enabled,
    staleTime: 30_000,
    retry: retryTransient,
  });
};

/**
 * The offer waiting for this driver. The socket announces new offers; this
 * poll is the fallback while it is down and stops when there is nothing to
 * wait for.
 */
export const useCurrentOffer = (active: boolean) => {
  const { getToken } = useAuth();
  const { enabled, userId } = useEnabled();
  return useQuery({
    queryKey: queryKeys.offer(userId),
    queryFn: async ({ signal }) => api.currentOffer(await sessionToken(getToken), signal),
    enabled: enabled && active,
    staleTime: 0,
    refetchInterval: active ? 5_000 : false,
    retry: retryTransient,
  });
};

/** The ride this driver is assigned to, if any (survives an app restart). */
export const useCurrentDriverRide = () => {
  const { getToken } = useAuth();
  const { enabled, userId } = useEnabled();
  return useQuery({
    queryKey: queryKeys.currentRide(userId),
    queryFn: async ({ signal }) => api.currentDriverRide(await sessionToken(getToken), signal),
    enabled,
    staleTime: 5_000,
    refetchInterval: 15_000,
    retry: retryTransient,
  });
};

/** Finished and active rides of this driver, newest first (keyset pages). */
export const useDriverRides = (pageSize = 10) => {
  const { getToken } = useAuth();
  const { enabled, userId } = useEnabled();
  return useInfiniteQuery({
    queryKey: [...queryKeys.rides(userId), pageSize],
    queryFn: async ({ pageParam, signal }) =>
      api.listDriverRides(await sessionToken(getToken), { limit: pageSize, cursor: pageParam ?? undefined }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled,
    retry: retryTransient,
  });
};
