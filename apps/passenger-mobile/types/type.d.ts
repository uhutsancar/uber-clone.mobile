import type { Quote as ContractQuote } from "@uber-clone/contracts";

declare type Quote = ContractQuote;

declare interface MapPoint {
  latitude: number;
  longitude: number;
}

declare interface MapProps {
  /** Shown as a pickup pin; defaults to the rider's chosen pickup. */
  pickup?: MapPoint | null;
  /** Defaults to the chosen destination; null hides it. */
  dropoff?: MapPoint | null;
  /** Google encoded polyline of the server quote's route. */
  routePolyline?: string | null;
  /** The assigned driver's live position. */
  driver?: (MapPoint & { headingDeg: number | null; stale: boolean }) | null;
  /** Anonymous markers of online drivers near the pickup (browse map). */
  showNearbyDrivers?: boolean;
}

declare interface Place {
  latitude: number;
  longitude: number;
  address: string;
}

declare interface LocationStore {
  /** The device's own GPS position (never edited by the rider). */
  currentLatitude: number | null;
  currentLongitude: number | null;
  currentAddress: string | null;
  /** Pickup chosen for the trip; starts at the GPS position. */
  userLatitude: number | null;
  userLongitude: number | null;
  userAddress: string | null;
  destinationLatitude: number | null;
  destinationLongitude: number | null;
  destinationAddress: string | null;
  locationDenied: boolean;
  setCurrentLocation: (place: Place) => void;
  setLocationDenied: (denied: boolean) => void;
  setUserLocation: (place: Place) => void;
  setDestinationLocation: (place: Place) => void;
  clearDestination: () => void;
}
