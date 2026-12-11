import React from "react";
import { Platform } from "react-native";
import MapView, { Marker, PROVIDER_DEFAULT } from "react-native-maps";

import { icons } from "@/constants";

type Place = { lat: number; lon: number };

/** The driver's own position (the device location dot) with the pickup and destination of an offer or ride. */
const DriverMap = ({ pickup, dropoff }: { pickup?: Place | null; dropoff?: Place | null }) => (
  <MapView
    provider={PROVIDER_DEFAULT}
    style={{ width: "100%", height: "100%" }}
    mapType={Platform.OS === "android" ? "standard" : "mutedStandard"}
    showsUserLocation
    followsUserLocation={!pickup}
    showsMyLocationButton
    userInterfaceStyle="light"
  >
    {pickup ? <Marker coordinate={{ latitude: pickup.lat, longitude: pickup.lon }} pinColor="#0286FF" title="Pickup" /> : null}
    {dropoff ? (
      <Marker coordinate={{ latitude: dropoff.lat, longitude: dropoff.lon }} image={icons.pin} title="Destination" />
    ) : null}
  </MapView>
);

export default DriverMap;
