import {
  ImageSourcePropType,
  TextInputProps,
  TouchableOpacityProps,
} from "react-native";

import type { Quote as ContractQuote } from "@uber-clone/contracts";

declare type Quote = ContractQuote;

declare interface MapPoint {
  latitude: number;
  longitude: number;
}

declare interface MapProps {
  /** Shown as a pickup pin; defaults to the rider's chosen pickup (no pin, the location dot shows it). */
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

declare interface ButtonProps extends TouchableOpacityProps {
  title: string;
  bgVariant?: "primary" | "secondary" | "danger" | "outline" | "success";
  textVariant?: "primary" | "default" | "secondary" | "danger" | "success";
  IconLeft?: React.ComponentType<any>;
  IconRight?: React.ComponentType<any>;
  className?: string;
}

declare interface GoogleInputProps {
  icon?: ImageSourcePropType;
  initialLocation?: string;
  containerStyle?: string;
  textInputBackgroundColor?: string;
  isInsideBottomSheet?: boolean;
  zIndex?: number;
  handlePress: ({
    latitude,
    longitude,
    address,
  }: {
    latitude: number;
    longitude: number;
    address: string;
  }) => void;
}

declare interface InputFieldProps extends TextInputProps {
  label: string;
  icon?: any;
  secureTextEntry?: boolean;
  labelStyle?: string;
  containerStyle?: string;
  inputStyle?: string;
  iconStyle?: string;
  className?: string;
}

declare interface PaymentProps {
  /** The server quote being booked: the only source of the price. */
  quote: Quote;
  /** Booking answered quote_expired: fetch a new price. */
  onQuoteExpired: () => void;
}

declare interface LocationStore {
  userLatitude: number | null;
  userLongitude: number | null;
  userAddress: string | null;
  destinationLatitude: number | null;
  destinationLongitude: number | null;
  destinationAddress: string | null;
  setUserLocation: ({
    latitude,
    longitude,
    address,
  }: {
    latitude: number;
    longitude: number;
    address: string;
  }) => void;
  setDestinationLocation: ({
    latitude,
    longitude,
    address,
  }: {
    latitude: number;
    longitude: number;
    address: string;
  }) => void;
}
