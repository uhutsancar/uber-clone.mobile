import React, { useEffect, useMemo } from "react";
import { ActivityIndicator, Platform, Text, View } from "react-native";
import MapView, { Marker, PROVIDER_DEFAULT } from "react-native-maps";
import MapViewDirections from "react-native-maps-directions";

import { icons } from "@/constants";
import { useDrivers } from "@/lib/api";
import { config } from "@/lib/config";
import {
  calculateDriverTimes,
  calculateRegion,
  generateMarkersFromData,
} from "@/lib/map";
import { useDriverStore, useLocationStore } from "@/store";
import { MarkerData } from "@/types/type";

const directionsAPI = config.googleApiKey;

const Map = () => {
  const { data: drivers, isLoading: loading, error } = useDrivers();

  const {
    userLongitude,
    userLatitude,
    destinationLatitude,
    destinationLongitude,
  } = useLocationStore();

  const { selectedDriver, setDrivers } = useDriverStore();

  const markers = useMemo<MarkerData[]>(() => {
    if (!Array.isArray(drivers) || userLatitude == null || userLongitude == null) {
      return [];
    }

    return generateMarkersFromData({
      data: drivers,
      userLatitude,
      userLongitude,
    });
  }, [drivers, userLatitude, userLongitude]);

  useEffect(() => {
    if (
      markers.length > 0 &&
      userLatitude != null &&
      userLongitude != null &&
      destinationLatitude != null &&
      destinationLongitude != null
    ) {
      calculateDriverTimes({
        markers,
        userLatitude,
        userLongitude,
        destinationLatitude,
        destinationLongitude,
      }).then((driversWithTimes) => {
        if (driversWithTimes) {
          setDrivers(driversWithTimes);
        }
      });
    }
  }, [
    destinationLatitude,
    destinationLongitude,
    markers,
    setDrivers,
    userLatitude,
    userLongitude,
  ]);

  const region = calculateRegion({
    userLatitude,
    userLongitude,
    destinationLatitude,
    destinationLongitude,
  });

  if (loading || userLatitude == null || userLongitude == null)
    return (
      <View className="flex-1 items-center justify-center">
        <ActivityIndicator size="small" color="#000" />
      </View>
    );

  return (
    <View className="w-full h-full">
      {/* The map works without the driver list; say so instead of hiding the map. */}
      {error ? (
        <View
          className="absolute top-3 left-3 right-16 z-10 rounded-full bg-white px-4 py-2"
          accessibilityRole="alert"
        >
          <Text className="text-center text-sm font-JakartaMedium">
            Drivers are temporarily unavailable
          </Text>
        </View>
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
        {markers.map((marker, index) => (
          <Marker
            key={marker.id}
            coordinate={{
              latitude: marker.latitude,
              longitude: marker.longitude,
            }}
            title={marker.title}
            image={
              selectedDriver === +marker.id ? icons.selectedMarker : icons.marker
            }
          />
        ))}

        {destinationLatitude != null &&
          destinationLongitude != null &&
          directionsAPI && (
            <>
              <Marker
                key="destination"
                coordinate={{
                  latitude: destinationLatitude,
                  longitude: destinationLongitude,
                }}
                title="Destination"
                image={icons.pin}
              />
              <MapViewDirections
                origin={{
                  latitude: userLatitude,
                  longitude: userLongitude,
                }}
                destination={{
                  latitude: destinationLatitude,
                  longitude: destinationLongitude,
                }}
                apikey={directionsAPI}
                strokeColor="#0286FF"
                strokeWidth={3}
              />
            </>
          )}
      </MapView>
    </View>
  );
};

export default Map;
