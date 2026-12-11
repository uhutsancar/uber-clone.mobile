import type { QuoteRequest } from "@uber-clone/contracts";
import { useMemo } from "react";

import { useLocationStore } from "@/store";

/** The trip the rider has chosen (pickup, destination, category), or null until both places are set. */
export const useTrip = (): QuoteRequest | null => {
  const {
    userAddress,
    userLatitude,
    userLongitude,
    destinationAddress,
    destinationLatitude,
    destinationLongitude,
  } = useLocationStore();

  return useMemo(
    () =>
      userLatitude === null || userLongitude === null || destinationLatitude === null || destinationLongitude === null
        ? null
        : {
            pickup: { lat: userLatitude, lon: userLongitude, ...(userAddress ? { address: userAddress } : {}) },
            dropoff: { lat: destinationLatitude, lon: destinationLongitude, ...(destinationAddress ? { address: destinationAddress } : {}) },
            category: "STANDARD" as const,
          },
    [userLatitude, userLongitude, userAddress, destinationLatitude, destinationLongitude, destinationAddress],
  );
};
