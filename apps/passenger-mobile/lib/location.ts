import * as Location from "expo-location";
import { useEffect } from "react";

import { useLocationStore } from "@/store";
import { usePreferences } from "@/store/preferences";

/**
 * The rider's GPS position: sets the current location and the default pickup,
 * and lets the country of the position choose the language (TR in Türkiye,
 * EN elsewhere) until the rider picks one.
 */
export const useCurrentLocation = (fallbackAddress: string) => {
  const setCurrentLocation = useLocationStore((state) => state.setCurrentLocation);
  const setUserLocation = useLocationStore((state) => state.setUserLocation);
  const setLocationDenied = useLocationStore((state) => state.setLocationDenied);
  const applyCountry = usePreferences((state) => state.applyCountry);

  useEffect(() => {
    let active = true;
    (async () => {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (!active) return;
      if (status !== "granted") {
        setLocationDenied(true);
        return;
      }
      const position =
        (await Location.getLastKnownPositionAsync({ maxAge: 60_000 })) ??
        (await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }));
      const { latitude, longitude } = position.coords;
      const [place] = await Location.reverseGeocodeAsync({ latitude, longitude }).catch(() => []);
      if (!active) return;
      applyCountry(place?.isoCountryCode);
      const address =
        [place?.street ? [place.street, place.streetNumber].filter(Boolean).join(" ") : place?.name, place?.district ?? place?.city]
          .filter(Boolean)
          .join(", ") || fallbackAddress;
      const here = { latitude, longitude, address };
      setCurrentLocation(here);
      setUserLocation(here);
    })().catch((error) => console.warn("Location error:", error instanceof Error ? error.message : error));
    return () => {
      active = false;
    };
  }, [applyCountry, fallbackAddress, setCurrentLocation, setLocationDenied, setUserLocation]);
};
