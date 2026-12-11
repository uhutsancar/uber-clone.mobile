import { create } from "zustand";

import { LocationStore } from "@/types/type";

export const useLocationStore = create<LocationStore>((set) => ({
  currentLatitude: null,
  currentLongitude: null,
  currentAddress: null,
  userLatitude: null,
  userLongitude: null,
  userAddress: null,
  destinationLatitude: null,
  destinationLongitude: null,
  destinationAddress: null,
  locationDenied: false,
  setCurrentLocation: ({ latitude, longitude, address }) =>
    set(() => ({ currentLatitude: latitude, currentLongitude: longitude, currentAddress: address, locationDenied: false })),
  setLocationDenied: (locationDenied) => set(() => ({ locationDenied })),
  setUserLocation: ({ latitude, longitude, address }) =>
    set(() => ({ userLatitude: latitude, userLongitude: longitude, userAddress: address })),
  setDestinationLocation: ({ latitude, longitude, address }) =>
    set(() => ({ destinationLatitude: latitude, destinationLongitude: longitude, destinationAddress: address })),
  clearDestination: () => set(() => ({ destinationLatitude: null, destinationLongitude: null, destinationAddress: null })),
}));

/** The card chosen for the next booking; null means the default card (or a new card at checkout). */
/** The rider chose to enter a new card in the payment sheet instead of a saved one. */
export const NEW_CARD = "new";

export const usePaymentChoice = create<{ cardId: string | null; setCardId: (cardId: string | null) => void }>((set) => ({
  cardId: null,
  setCardId: (cardId) => set({ cardId }),
}));
