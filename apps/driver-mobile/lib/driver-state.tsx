import { useAuth } from "@clerk/clerk-expo";
import { useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import type { DriverOffer, DriverProfile, DriverRide } from "@uber-clone/contracts";
import { createContext, useContext, type ReactNode } from "react";

import { queryKeys, useCurrentDriverRide, useCurrentOffer, useDriverProfile } from "@/lib/api";
import { useLocationSharing, type SharingState } from "@/lib/gps";
import { useDriverSignals, useRealtime } from "@/lib/realtime";

type DriverState = {
  profile: UseQueryResult<DriverProfile, unknown>;
  ride: UseQueryResult<DriverRide | null, unknown>;
  offer: UseQueryResult<DriverOffer | null, unknown>;
  sharing: SharingState;
  realtimeConnected: boolean;
};

const DriverContext = createContext<DriverState | null>(null);

/**
 * The driver's working state for every screen: profile and online session,
 * the waiting offer, the active ride, and GPS sharing. Sharing runs while the
 * server says this driver is online, whichever tab is open.
 */
export function DriverProvider({ children }: { children: ReactNode }) {
  const { userId } = useAuth();
  const queryClient = useQueryClient();
  const { connected } = useRealtime();
  const profile = useDriverProfile();
  const ride = useCurrentDriverRide();
  const online = profile.data?.online === true;
  const offer = useCurrentOffer(online && !ride.data);

  const key = userId ?? "";
  useDriverSignals(
    ride.data?.rideId ?? null,
    () => void queryClient.invalidateQueries({ queryKey: queryKeys.offer(key) }),
    () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.currentRide(key) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.rides(key) });
    },
  );

  const sharing = useLocationSharing(online ? profile.data!.session : null, () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.profile(key) });
  });

  return (
    <DriverContext.Provider value={{ profile, ride, offer, sharing, realtimeConnected: connected }}>
      {children}
    </DriverContext.Provider>
  );
}

export const useDriver = () => {
  const state = useContext(DriverContext);
  if (!state) throw new Error("useDriver outside DriverProvider");
  return state;
};
