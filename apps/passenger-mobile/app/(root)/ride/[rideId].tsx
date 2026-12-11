import { useAuth } from "@clerk/clerk-expo";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError } from "@uber-clone/api-client";
import { formatMinorUnits } from "@uber-clone/contracts";
import { uuid } from "expo";
import { router, useLocalSearchParams } from "expo-router";
import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, Image, Text, View } from "react-native";

import CustomButton from "@/components/CustomButton";
import RideLayout from "@/components/RideLayout";
import { icons } from "@/constants";
import { api, queryKeys, sessionToken, TERMINAL_RIDE_STATES, useRide } from "@/lib/api";
import { useRideLive } from "@/lib/realtime";
import { DRIVER_ON_TRIP, paymentLabel, placeLabel, RIDE_STATE_COPY, RIDER_CANCELLABLE } from "@/lib/ride-status";

/** Past this, the last fix is shown as delayed even before the server says so. */
const STALE_AFTER_MS = 30_000;

const goHome = () => (router.canGoBack() ? router.back() : router.replace("/(root)/(tabs)/home"));

const Row = ({ label, value, valueClass = "", last = false }: { label: string; value: string; valueClass?: string; last?: boolean }) => (
  <View className={`flex flex-row items-center justify-between w-full py-3 ${last ? "" : "border-b border-white"}`}>
    <Text className="mr-3 text-lg font-JakartaRegular">{label}</Text>
    <Text className={`flex-shrink text-right text-lg font-JakartaRegular ${valueClass}`} numberOfLines={1}>
      {value}
    </Text>
  </View>
);

const RideTracking = () => {
  const { rideId } = useLocalSearchParams<{ rideId: string }>();
  const { userId, getToken } = useAuth();
  const queryClient = useQueryClient();
  const ride = useRide(rideId);
  const live = useRideLive(rideId, () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.ride(userId ?? "", rideId ?? "") });
    void queryClient.invalidateQueries({ queryKey: queryKeys.myRides(userId ?? "") });
  });
  const cancellation = useRef<{ rideId: string; key: string } | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, []);

  const data = ride.data;
  const copy = data ? RIDE_STATE_COPY[data.state] : null;
  const terminal = data ? TERMINAL_RIDE_STATES.has(data.state) : false;
  const driverShared = data ? DRIVER_ON_TRIP.has(data.state) : false;
  const fixAge = live.driver ? now - Date.parse(live.driver.observedAt) : null;
  const stale = live.stale || (fixAge !== null && fixAge > STALE_AFTER_MS);
  const payment = paymentLabel(data?.payment?.state);

  const cancel = () => {
    if (!data || cancelling) return;
    Alert.alert("Cancel this ride?", "Any hold on your card is released and you are not charged.", [
      { text: "Keep ride", style: "cancel" },
      {
        text: "Cancel ride",
        style: "destructive",
        onPress: async () => {
          setCancelling(true);
          try {
            // One key per ride: a repeated tap or a retry after a timeout cancels once.
            if (cancellation.current?.rideId !== data.rideId) cancellation.current = { rideId: data.rideId, key: uuid.v4() };
            const updated = await api.cancelRide(await sessionToken(getToken), data.rideId, cancellation.current.key);
            queryClient.setQueryData(queryKeys.ride(userId ?? "", data.rideId), updated);
            void queryClient.invalidateQueries({ queryKey: queryKeys.myRides(userId ?? "") });
          } catch (error) {
            if (error instanceof ApiError && error.code === "invalid_transition") {
              void ride.refetch();
              Alert.alert("Could not cancel", "The trip has already started or ended.");
            } else {
              Alert.alert("Could not cancel", error instanceof Error ? error.message : String(error));
            }
          } finally {
            setCancelling(false);
          }
        },
      },
    ]);
  };

  return (
    <RideLayout
      title={copy?.label ?? "Your ride"}
      snapPoints={["45%", "85%"]}
      scrollable
      onBack={goHome}
      map={
        data
          ? {
              pickup: { latitude: data.pickup.lat, longitude: data.pickup.lon },
              dropoff: { latitude: data.dropoff.lat, longitude: data.dropoff.lon },
              driver:
                driverShared && live.driver
                  ? { latitude: live.driver.latitude, longitude: live.driver.longitude, headingDeg: live.driver.headingDeg, stale }
                  : null,
              showNearbyDrivers: data.state === "SEARCHING" || data.state === "OFFERED",
            }
          : { showNearbyDrivers: false }
      }
    >
      {!data ? (
        <View className="items-center justify-center py-10">
          {ride.isError ? (
            <>
              <Text className="mb-4 text-center text-general-200 font-JakartaRegular">
                {ride.error instanceof ApiError && ride.error.status === 404
                  ? "This ride was not found."
                  : "The ride is temporarily unavailable."}
              </Text>
              <CustomButton title="Try Again" onPress={() => void ride.refetch()} />
            </>
          ) : (
            <ActivityIndicator size="small" color="#000" accessibilityLabel="Loading the ride" />
          )}
        </View>
      ) : (
        <>
          <Text className="text-xl font-JakartaSemiBold" accessibilityRole="header" accessibilityLiveRegion="polite">
            {copy!.label}
          </Text>
          <Text className="mt-1 text-md text-general-200 font-JakartaRegular">{copy!.detail}</Text>

          {driverShared ? (
            <View
              className={`mt-4 w-full rounded-2xl px-4 py-3 ${stale ? "bg-warning-100" : "bg-general-500"}`}
              accessibilityLiveRegion="polite"
            >
              <Text className={`text-md font-JakartaMedium ${stale ? "text-warning-800" : ""}`}>
                {!live.driver
                  ? "Waiting for your driver's location…"
                  : stale
                    ? "Driver location delayed — showing the last known position."
                    : `Live location · updated ${Math.max(0, Math.round((fixAge ?? 0) / 1000))} s ago`}
              </Text>
            </View>
          ) : null}

          {!terminal && !live.live ? (
            <Text className="mt-3 text-sm text-general-200 font-JakartaRegular">
              Live updates are reconnecting; the status still refreshes every few seconds.
            </Text>
          ) : null}

          <View className="flex flex-col w-full items-start justify-center py-3 px-5 rounded-3xl bg-general-600 mt-5">
            <Row label="Fare" value={formatMinorUnits(data.amountMinor, data.currency)} valueClass="text-[#0CC25F]" />
            <Row
              label="Payment"
              value={payment.text}
              valueClass={payment.tone === "good" ? "text-green-500" : payment.tone === "bad" ? "text-red-500" : "text-general-200"}
              last
            />
          </View>

          <View className="flex flex-col w-full items-start justify-center mt-5">
            <View className="flex flex-row items-center justify-start mt-3 border-t border-b border-general-700 w-full py-3">
              <Image source={icons.to} className="w-6 h-6" accessibilityLabel="Pickup" />
              <Text className="ml-2 flex-1 text-lg font-JakartaRegular" numberOfLines={2}>
                {placeLabel(data.pickup)}
              </Text>
            </View>
            <View className="flex flex-row items-center justify-start border-b border-general-700 w-full py-3">
              <Image source={icons.point} className="w-6 h-6" accessibilityLabel="Destination" />
              <Text className="ml-2 flex-1 text-lg font-JakartaRegular" numberOfLines={2}>
                {placeLabel(data.dropoff)}
              </Text>
            </View>
          </View>

          {RIDER_CANCELLABLE.has(data.state) ? (
            <CustomButton
              title={cancelling ? "Cancelling..." : "Cancel Ride"}
              bgVariant="outline"
              textVariant="primary"
              disabled={cancelling}
              className={`mt-8 ${cancelling ? "opacity-60" : ""}`}
              onPress={cancel}
            />
          ) : terminal ? (
            <CustomButton title="Back Home" className="mt-8" onPress={goHome} />
          ) : null}
        </>
      )}
    </RideLayout>
  );
};

export default RideTracking;
