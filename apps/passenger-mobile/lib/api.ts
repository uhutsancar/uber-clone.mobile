import { useAuth } from "@clerk/clerk-expo";
import { ApiError, createApiClient } from "@uber-clone/api-client";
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
    queryFn: async ({ signal }) => {
      const token = await getToken();
      if (!token) throw new ApiError("Not signed in", 401);
      return api.getMe(token, signal);
    },
    enabled: Boolean(isSignedIn && userId && config.apiBaseUrl),
    staleTime: 5 * 60_000,
  });
};
