import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, View } from "react-native";
import MapView, { Marker, Polyline, PROVIDER_DEFAULT } from "react-native-maps";

import IconButton from "@/components/ui/IconButton";
import Skeleton from "@/components/ui/Skeleton";
import Text from "@/components/ui/Text";
import { icons } from "@/constants";
import { useNearbyDrivers } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { calculateRegion, decodePolyline } from "@/lib/map";
import { darkMapStyle, lightMapStyle } from "@/lib/map-style";
import { useTheme } from "@/lib/theme";
import { useLocationStore } from "@/store";
import { MapProps } from "@/types/type";

interface Props extends MapProps {
  /** Height of the sheet or panel covering the bottom of the map. */
  bottomInset?: number;
  /** Space taken by floating controls at the top. */
  topInset?: number;
}

const PickupMarker = ({ color, fill }: { color: string; fill: string }) => (
  <View style={{ width: 22, height: 22, borderRadius: 11, backgroundColor: color, alignItems: "center", justifyContent: "center" }}>
    <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: fill }} />
  </View>
);

const DropoffMarker = ({ color, fill }: { color: string; fill: string }) => (
  <View style={{ width: 20, height: 20, backgroundColor: color, alignItems: "center", justifyContent: "center" }}>
    <View style={{ width: 7, height: 7, backgroundColor: fill }} />
  </View>
);

const Map = ({ pickup, dropoff, routePolyline, driver, showNearbyDrivers = true, bottomInset = 0, topInset = 0 }: Props) => {
  const { c, scheme } = useTheme();
  const t = useT();
  const mapRef = useRef<MapView>(null);
  const [ready, setReady] = useState(false);
  const { userLongitude, userLatitude, destinationLatitude, destinationLongitude, currentLatitude, currentLongitude } = useLocationStore();

  const origin =
    pickup ?? (userLatitude != null && userLongitude != null ? { latitude: userLatitude, longitude: userLongitude } : null);
  const destination =
    dropoff !== undefined
      ? dropoff
      : destinationLatitude != null && destinationLongitude != null
        ? { latitude: destinationLatitude, longitude: destinationLongitude }
        : null;

  // Real online drivers from the marketplace index: anonymous, quantized markers.
  const nearby = useNearbyDrivers(showNearbyDrivers && origin ? { lat: origin.latitude, lon: origin.longitude } : null);
  const markers = nearby.data?.status === "ok" ? nearby.data.drivers : [];
  const route = useMemo(() => (routePolyline ? decodePolyline(routePolyline) : []), [routePolyline]);

  const framePoints = useMemo(() => {
    if (route.length > 1) return route;
    return [origin, destination, driver].filter((point): point is NonNullable<typeof point> => point != null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route, origin?.latitude, origin?.longitude, destination?.latitude, destination?.longitude, driver?.latitude, driver?.longitude]);

  const frame = (animated = true) => {
    const map = mapRef.current;
    if (!map || framePoints.length === 0) return;
    if (framePoints.length === 1) {
      map.animateToRegion({ ...framePoints[0], latitudeDelta: 0.012, longitudeDelta: 0.012 }, animated ? 450 : 0);
      return;
    }
    map.fitToCoordinates(framePoints, {
      // Android adds edgePadding on top of mapPadding (which already holds the insets); iOS frames against the full view.
      edgePadding:
        Platform.OS === "android"
          ? { top: 72, bottom: 48, left: 56, right: 56 }
          : { top: topInset + 72, bottom: bottomInset + 48, left: 56, right: 56 },
      animated,
    });
  };

  // Reframe when the route, the endpoints or the covered area change.
  useEffect(() => {
    if (ready) frame();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, framePoints, bottomInset]);

  if (origin == null) {
    return (
      <View style={{ flex: 1, backgroundColor: c.surfaceAlt, alignItems: "center", justifyContent: "center", gap: 10 }}>
        <Skeleton width={120} height={10} />
        <Text variant="caption" tone="muted">
          {t.home.locating}
        </Text>
      </View>
    );
  }

  const notice =
    showNearbyDrivers && nearby.isError
      ? t.home.driversUnavailable
      : showNearbyDrivers && nearby.data?.status === "outside_service_area"
        ? t.home.outsideArea
        : null;

  const recenter = () => {
    if (destination || driver) return frame();
    const here = currentLatitude != null && currentLongitude != null ? { latitude: currentLatitude, longitude: currentLongitude } : origin;
    mapRef.current?.animateToRegion({ ...here, latitudeDelta: 0.012, longitudeDelta: 0.012 }, 450);
  };

  const markerFill = scheme === "dark" ? c.bg : "#FFFFFF";

  return (
    <View style={{ flex: 1, backgroundColor: c.surfaceAlt }}>
      <MapView
        ref={mapRef}
        provider={PROVIDER_DEFAULT}
        style={{ flex: 1 }}
        initialRegion={calculateRegion({
          userLatitude: origin.latitude,
          userLongitude: origin.longitude,
          destinationLatitude: destination?.latitude,
          destinationLongitude: destination?.longitude,
        })}
        onMapReady={() => setReady(true)}
        customMapStyle={Platform.OS === "android" ? (scheme === "dark" ? darkMapStyle : lightMapStyle) : undefined}
        userInterfaceStyle={scheme}
        mapType={Platform.OS === "ios" ? "mutedStandard" : "standard"}
        showsPointsOfInterests={false}
        showsUserLocation
        showsMyLocationButton={false}
        showsCompass={false}
        toolbarEnabled={false}
        tintColor={c.brand}
        mapPadding={{ top: topInset, bottom: bottomInset, left: 0, right: 0 }}
      >
        {markers.map((marker) => (
          <Marker
            key={marker.markerId}
            coordinate={{ latitude: marker.lat, longitude: marker.lon }}
            image={icons.marker}
            rotation={marker.headingDeg ?? 0}
            flat
            anchor={{ x: 0.5, y: 0.5 }}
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
            anchor={{ x: 0.5, y: 0.5 }}
            opacity={driver.stale ? 0.5 : 1}
            title="Driver"
          />
        ) : null}

        {route.length > 1 ? <Polyline coordinates={route} strokeColor={c.route} strokeWidth={4} lineCap="round" lineJoin="round" /> : null}

        {pickup || destination ? (
          <Marker key="pickup" coordinate={origin} anchor={{ x: 0.5, y: 0.5 }} title={t.ride.pickup}>
            <PickupMarker color={c.ink} fill={markerFill} />
          </Marker>
        ) : null}

        {destination ? (
          <Marker key="destination" coordinate={destination} anchor={{ x: 0.5, y: 0.5 }} title={t.ride.dropoff}>
            <DropoffMarker color={c.ink} fill={markerFill} />
          </Marker>
        ) : null}
      </MapView>

      {notice ? (
        <View
          accessibilityRole="alert"
          style={{
            position: "absolute",
            top: topInset + 12,
            alignSelf: "center",
            maxWidth: "86%",
            paddingHorizontal: 14,
            paddingVertical: 8,
            borderRadius: 999,
            backgroundColor: c.surface,
          }}
        >
          <Text variant="caption" numberOfLines={2} align="center">
            {notice}
          </Text>
        </View>
      ) : null}

      <IconButton
        icon="locate"
        label={t.home.recenter}
        onPress={recenter}
        style={{ position: "absolute", right: 16, bottom: bottomInset + 16 }}
      />
    </View>
  );
};

export default Map;
