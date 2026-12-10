import { createApiClient } from "@uber-clone/api-client";
import { QueryClient, useQuery } from "@tanstack/react-query";

import { config } from "@/lib/config";

export const api = createApiClient({ baseUrl: config.apiBaseUrl });

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, staleTime: 30_000 },
  },
});

export const queryKeys = {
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
