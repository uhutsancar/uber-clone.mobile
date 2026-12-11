import React, { useMemo } from "react";
import { ActivityIndicator, Platform, Text, View } from "react-native";
import MapView, { Marker, Polyline, PROVIDER_DEFAULT } from "react-native-maps";

import { icons } from "@/constants";
import { useNearbyDrivers } from "@/lib/api";
import { calculateRegion, decodePolyline } from "@/lib/map";
import { useLocationStore } from "@/store";
import { MapProps } from "@/types/type";

const Notice = ({ text }: { text: string }) => (
  <View
    className="absolute top-3 left-3 right-16 z-10 rounded-full bg-white px-4 py-2"
    accessibilityRole="alert"
  >
    <Text className="text-center text-sm font-JakartaMedium">{text}</Text>
  </View>
);

const Map = ({ pickup, dropoff, routePolyline, driver, showNearbyDrivers = true }: MapProps) => {
  const {
    userLongitude,
    userLatitude,
    destinationLatitude,
    destinationLongitude,
  } = useLocationStore();

  const origin =
    pickup ??
    (userLatitude != null && userLongitude != null
      ? { latitude: userLatitude, longitude: userLongitude }
      : null);
  const destination =
    dropoff !== undefined
      ? dropoff
      : destinationLatitude != null && destinationLongitude != null
        ? { latitude: destinationLatitude, longitude: destinationLongitude }
        : null;

  // Real online drivers from the marketplace index: anonymous, quantized markers.
  const nearby = useNearbyDrivers(
    showNearbyDrivers && origin ? { lat: origin.latitude, lon: origin.longitude } : null,
  );
  const markers = nearby.data?.status === "ok" ? nearby.data.drivers : [];
  const route = useMemo(() => (routePolyline ? decodePolyline(routePolyline) : []), [routePolyline]);

  if (origin == null)
    return (
      <View className="flex-1 items-center justify-center">
        <ActivityIndicator size="small" color="#000" />
      </View>
    );

  const region = calculateRegion({
    userLatitude: origin.latitude,
    userLongitude: origin.longitude,
    destinationLatitude: destination?.latitude,
    destinationLongitude: destination?.longitude,
  });

  return (
    <View className="w-full h-full">
      {/* The map works without the driver markers; say so instead of hiding the map. */}
      {showNearbyDrivers && nearby.isError ? (
        <Notice text="Drivers are temporarily unavailable" />
      ) : showNearbyDrivers && nearby.data?.status === "outside_service_area" ? (
        <Notice text="Rides are not available in this area yet" />
      ) : null}
      <MapView
        provider={PROVIDER_DEFAULT}
        className="w-full h-full rounded-2xl"
        tintColor="black"
        mapType={Platform.OS === "android" ? "standard" : "mutedStandard"}
        showsPointsOfInterests={false}
        initialRegion={region}
        showsUserLocation={true}
        userInterfaceStyle="light"
      >
        {markers.map((marker) => (
          <Marker
            key={marker.markerId}
            coordinate={{ latitude: marker.lat, longitude: marker.lon }}
            image={icons.marker}
            rotation={marker.headingDeg ?? 0}
            flat
            tracksViewChanges={false}
            accessibilityLabel="Available driver"
          />
        ))}

        {driver ? (
          <Marker
            key="driver"
            coordinate={{ latitude: driver.latitude, longitude: driver.longitude }}
            image={icons.selectedMarker}
            rotation={driver.headingDeg ?? 0}
            flat
            opacity={driver.stale ? 0.5 : 1}
            title="Your driver"
          />
        ) : null}

        {pickup ? <Marker key="pickup" coordinate={pickup} pinColor="#0286FF" title="Pickup" /> : null}

        {destination ? (
          <Marker key="destination" coordinate={destination} title="Destination" image={icons.pin} />
        ) : null}

        {route.length > 1 ? <Polyline coordinates={route} strokeColor="#0286FF" strokeWidth={3} /> : null}
      </MapView>
    </View>
  );
};

export default Map;
