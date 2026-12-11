import { useAuth, useUser } from "@clerk/clerk-expo";
import * as Location from "expo-location";
import { router } from "expo-router";
import { useEffect } from "react";
import {
  ActivityIndicator,
  FlatList,
  Image,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import GoogleTextInput from "@/components/GoogleTextInput";
import Map from "@/components/Map";
import RideCard from "@/components/RideCard";
import { icons, images } from "@/constants";
import { queryClient, TERMINAL_RIDE_STATES, useMyRides } from "@/lib/api";
import { RIDE_STATE_COPY } from "@/lib/ride-status";
import { useLocationStore } from "@/store";

const Home = () => {
  const { user } = useUser();
  const { signOut } = useAuth();
  const { width } = useWindowDimensions();
  const { setUserLocation, setDestinationLocation } = useLocationStore();
  const mapHeight = Math.min(360, Math.max(240, width * 0.7));

  const {
    data: ridePages,
    isLoading: loading,
    isError: ridesUnavailable,
  } = useMyRides(5);
  const recentRides = ridePages?.pages[0]?.items;
  // Newest first: an unfinished ride is always the first one.
  const activeRide = recentRides?.find((ride) => !TERMINAL_RIDE_STATES.has(ride.state));

  useEffect(() => {
    let isMounted = true;

    const loadCurrentLocation = async () => {
      const { status } = await Location.requestForegroundPermissionsAsync();

      if (status !== "granted" || !isMounted) return;

      const location = await Location.getCurrentPositionAsync({});
      const { latitude, longitude } = location.coords;
      const addresses = await Location.reverseGeocodeAsync({
        latitude,
        longitude,
      });
      const currentAddress = addresses[0];
      const address =
        [currentAddress?.name, currentAddress?.region]
          .filter(Boolean)
          .join(", ") || "Current location";

      if (isMounted) {
        setUserLocation({ latitude, longitude, address });
      }
    };

    loadCurrentLocation().catch((error) =>
      console.error("Location error:", error),
    );

    return () => {
      isMounted = false;
    };
  }, [setUserLocation]);

  const handleSignOut = async () => {
    await signOut();
    // Nothing of this account stays in memory (the socket closes with the session).
    queryClient.clear();
    router.replace("/(auth)/sign-in");
  };

  const handleDestinationPress = (location: {
    latitude: number;
    longitude: number;
    address: string;
  }) => {
    setDestinationLocation(location);
    router.push("/(root)/find-ride");
  };

  return (
    <SafeAreaView
      className="flex-1 bg-general-500"
      edges={["top", "left", "right"]}
    >
      <FlatList
        data={recentRides}
        renderItem={({ item }) => <RideCard ride={item} />}
        keyExtractor={(item) => item.rideId}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        removeClippedSubviews={false}
        contentContainerStyle={{
          alignSelf: "center",
          maxWidth: 900,
          paddingBottom: 24,
          paddingHorizontal: 20,
          width: "100%",
        }}
        ListEmptyComponent={() => (
          <View className="items-center justify-center py-6">
            {!loading ? (
              <>
                <Image
                  source={images.noResult}
                  className="h-40 w-40"
                  accessibilityLabel="No recent rides found"
                  resizeMode="contain"
                />
                <Text className="text-sm">
                  {ridesUnavailable
                    ? "Ride history is temporarily unavailable"
                    : "No recent rides found"}
                </Text>
              </>
            ) : (
              <ActivityIndicator size="small" color="#000" />
            )}
          </View>
        )}
        ListHeaderComponent={
          <>
            <View className="my-5 flex-row items-center">
              <Text
                className="mr-3 flex-1 text-2xl font-JakartaExtraBold"
                numberOfLines={2}
              >
                Welcome {user?.firstName || ""} 👋
              </Text>
              <TouchableOpacity
                onPress={handleSignOut}
                className="h-11 w-11 items-center justify-center rounded-full bg-white"
                accessibilityRole="button"
                accessibilityLabel="Sign out"
                hitSlop={6}
              >
                <Image source={icons.out} className="h-4 w-4" />
              </TouchableOpacity>
            </View>

            {activeRide ? (
              <TouchableOpacity
                onPress={() =>
                  router.push({ pathname: "/(root)/ride/[rideId]", params: { rideId: activeRide.rideId } })
                }
                className="mb-4 min-h-[56px] flex-row items-center justify-between rounded-2xl bg-primary-500 px-5 py-3"
                accessibilityRole="button"
                accessibilityLabel={`Current ride: ${RIDE_STATE_COPY[activeRide.state].label}. Track ride`}
              >
                <View className="mr-3 flex-1">
                  <Text className="text-sm text-white font-JakartaMedium">Current ride</Text>
                  <Text className="text-lg text-white font-JakartaBold" numberOfLines={1}>
                    {RIDE_STATE_COPY[activeRide.state].label}
                  </Text>
                </View>
                <Text className="text-md text-white font-JakartaSemiBold">Track</Text>
              </TouchableOpacity>
            ) : null}

            <GoogleTextInput
              icon={icons.search}
              containerStyle="bg-white shadow-md shadow-neutral-300"
              handlePress={handleDestinationPress}
              zIndex={10}
            />

            <Text className="mb-3 mt-5 text-xl font-JakartaBold">
              Your current location
            </Text>
            <View
              className="w-full overflow-hidden rounded-2xl bg-transparent"
              style={{ height: mapHeight }}
            >
              <Map />
            </View>

            <Text className="mb-3 mt-5 text-xl font-JakartaBold">
              Recent Rides
            </Text>
          </>
        }
      />
    </SafeAreaView>
  );
};

export default Home;
