import { ApiError } from "@uber-clone/api-client";
import { router } from "expo-router";
import React from "react";
import { Text, View } from "react-native";

import CustomButton from "@/components/CustomButton";
import RideLayout from "@/components/RideLayout";
import RideOptionCard from "@/components/RideOptionCard";
import { useNearbyDrivers, useQuote } from "@/lib/api";
import { useTrip } from "@/lib/trip";

const ConfirmRide = () => {
  const trip = useTrip();
  // The same quote query as Book Ride: the price shown here is the one booked there.
  const quote = useQuote(trip);
  const nearby = useNearbyDrivers(trip ? { lat: trip.pickup.lat, lon: trip.pickup.lon } : null);
  const nearbyCount = nearby.data ? (nearby.data.status === "ok" ? nearby.data.drivers.length : 0) : null;
  const outsideArea = nearby.data?.status === "outside_service_area";

  return (
    <RideLayout
      title="Choose a Ride"
      snapPoints={["45%", "85%"]}
      map={{ routePolyline: quote.data?.route.polyline ?? null }}
    >
      <RideOptionCard
        title="Standard"
        quote={quote.data}
        loadingPrice={quote.isFetching}
        nearbyDrivers={nearbyCount}
        selected
        onPress={() => undefined}
      />

      <Text className="mt-4 text-center text-sm text-general-200 font-JakartaRegular">
        {outsideArea
          ? "Rides are not available in this area yet."
          : quote.isError && quote.error instanceof ApiError && quote.error.status === 503
            ? "Pricing is temporarily unavailable. You can still continue and try again."
            : "The nearest suitable driver is matched after you book. You are never charged if no driver can be dispatched."}
      </Text>

      <View className="mt-6 pb-2">
        <CustomButton
          title="Select Ride"
          disabled={!trip || outsideArea}
          className={!trip || outsideArea ? "opacity-50" : ""}
          onPress={() => router.push("/(root)/book-ride")}
        />
      </View>
    </RideLayout>
  );
};

export default ConfirmRide;
