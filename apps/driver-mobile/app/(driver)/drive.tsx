import { useAuth, useUser } from "@clerk/clerk-expo";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError } from "@uber-clone/api-client";
import * as Location from "expo-location";
import { router } from "expo-router";
import { useState } from "react";
import { ActivityIndicator, Alert, Image, ScrollView, Text, TouchableOpacity, useWindowDimensions, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import ActiveRideCard from "@/components/ActiveRideCard";
import CustomButton from "@/components/CustomButton";
import DriverMap from "@/components/DriverMap";
import OfferCard from "@/components/OfferCard";
import { icons } from "@/constants";
import { api, queryClient as cache, queryKeys, sessionToken } from "@/lib/api";
import { backgroundLocationSupported } from "@/lib/background-location";
import { config } from "@/lib/config";
import { useDriver } from "@/lib/driver-state";
import { NEXT_STEP } from "@/lib/ride-steps";

const TERMINAL = new Set(["COMPLETED", "CANCELLED", "NO_DRIVER_FOUND"]);

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const ELIGIBILITY_COPY = {
  PENDING: "Your driver registration is waiting for approval.",
  SUSPENDED: "Your driver account is suspended. Contact your fleet operator.",
  REJECTED: "Your driver registration was not approved.",
} as const;

const Drive = () => {
  const { user } = useUser();
  const { userId, getToken, signOut } = useAuth();
  const queryClient = useQueryClient();
  const { height } = useWindowDimensions();
  const { profile, ride, offer, sharing, realtimeConnected } = useDriver();
  const [busy, setBusy] = useState(false);
  const key = userId ?? "";

  const driver = profile.data;
  const activeRide = ride.data ?? null;
  const online = driver?.online === true;

  const run = async (work: (token: string) => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await work(await sessionToken(getToken));
    } finally {
      setBusy(false);
    }
  };

  const toggleOnline = () =>
    run(async (token) => {
      if (!driver) return;
      if (!online) {
        // No online session without a real position to share.
        const permission = await Location.requestForegroundPermissionsAsync();
        if (permission.status !== "granted") {
          Alert.alert("Location needed", "Allow location access to go online: dispatch matches riders by your real position.");
          return;
        }
      }
      try {
        const next = await api.setDriverOnline(token, !online, driver.version);
        queryClient.setQueryData(queryKeys.profile(key), next);
        if (!next.online) queryClient.setQueryData(queryKeys.offer(key), null);
      } catch (error) {
        if (error instanceof ApiError && error.code === "version_conflict") void profile.refetch();
        Alert.alert(online ? "Could not go offline" : "Could not go online", message(error));
      }
    });

  const respond = (action: "accept" | "reject") =>
    run(async (token) => {
      const current = offer.data;
      if (!current) return;
      try {
        const result = await api.respondToOffer(token, current.offerId, action, current.fencingToken);
        queryClient.setQueryData(queryKeys.offer(key), null);
        if (action === "accept") queryClient.setQueryData(queryKeys.currentRide(key), result);
        void queryClient.invalidateQueries({ queryKey: queryKeys.rides(key) });
      } catch (error) {
        void offer.refetch();
        void ride.refetch();
        const gone =
          error instanceof ApiError &&
          ["offer_expired", "offer_not_current", "stale_fencing_token", "invalid_transition"].includes(error.code ?? "");
        Alert.alert(gone ? "Request no longer available" : "Something went wrong", gone ? "This ride request expired or was taken back." : message(error));
      }
    });

  const advance = () =>
    run(async (token) => {
      if (!activeRide) return;
      const next = NEXT_STEP[activeRide.state];
      if (!next) return;
      try {
        const updated = await api.advanceDriverRide(token, activeRide.rideId, next.step, activeRide.version);
        queryClient.setQueryData(queryKeys.currentRide(key), TERMINAL.has(updated.state) ? null : updated);
        void queryClient.invalidateQueries({ queryKey: queryKeys.rides(key) });
        if (updated.state === "COMPLETED") Alert.alert("Trip completed", "The fare is charged to the rider's card.");
      } catch (error) {
        void ride.refetch();
        const changed = error instanceof ApiError && (error.code === "version_conflict" || error.code === "invalid_transition");
        Alert.alert(changed ? "Ride changed" : "Could not update the ride", changed ? "The ride was updated (for example cancelled by the rider). Check its status." : message(error));
      }
    });

  const handleSignOut = async () => {
    if (online) {
      Alert.alert("Go offline first", "Go offline before signing out so dispatch stops sending you requests.");
      return;
    }
    await signOut();
    // Nothing of this account stays in memory (the socket closes with the session).
    cache.clear();
    router.replace("/(auth)/sign-in");
  };

  const notADriver = profile.error instanceof ApiError && (profile.error.code === "not_a_driver" || profile.error.status === 403);
  const focus = activeRide ?? offer.data ?? null;

  return (
    <SafeAreaView className="flex-1 bg-general-500" edges={["top", "left", "right"]}>
      <ScrollView contentContainerStyle={{ alignSelf: "center", maxWidth: 900, paddingBottom: 24, paddingHorizontal: 20, width: "100%" }}>
        <View className="my-5 flex-row items-center">
          <Text className="mr-3 flex-1 text-2xl font-JakartaExtraBold" numberOfLines={2}>
            Hi {user?.firstName || "driver"}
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

        {!config.apiBaseUrl ? (
          <Text className="text-md text-general-200 font-JakartaRegular">Driving is not available in this build (no gateway configured).</Text>
        ) : profile.isLoading ? (
          <ActivityIndicator size="small" color="#000" accessibilityLabel="Loading your driver profile" />
        ) : notADriver ? (
          <View className="rounded-3xl bg-white p-5">
            <Text className="text-lg font-JakartaSemiBold">This account is not registered as a driver.</Text>
            <Text className="mt-2 text-md text-general-200 font-JakartaRegular">Ask your fleet operator to approve your registration.</Text>
          </View>
        ) : !driver ? (
          <View className="rounded-3xl bg-white p-5">
            <Text className="mb-4 text-md text-general-200 font-JakartaRegular">Your driver status is temporarily unavailable.</Text>
            <CustomButton title="Try Again" onPress={() => void profile.refetch()} />
          </View>
        ) : driver.eligibility !== "ELIGIBLE" ? (
          <View className="rounded-3xl bg-white p-5">
            <Text className="text-lg font-JakartaSemiBold">{ELIGIBILITY_COPY[driver.eligibility]}</Text>
          </View>
        ) : (
          <>
            <View className="rounded-3xl bg-white p-5">
              <View className="flex-row items-center">
                <View className={`h-3 w-3 rounded-full ${online ? "bg-general-400" : "bg-general-800"}`} />
                <Text className="ml-2 flex-1 text-lg font-JakartaSemiBold" accessibilityLiveRegion="polite">
                  {online ? "You're online" : "You're offline"}
                </Text>
                {online && !realtimeConnected ? (
                  <Text className="text-sm text-general-200 font-JakartaRegular">Reconnecting…</Text>
                ) : null}
              </View>
              <Text className="mt-2 text-md text-general-200 font-JakartaRegular">
                {!online
                  ? "Go online to receive ride requests near you."
                  : sharing.permissionDenied
                    ? "Location access is off: dispatch cannot see you. Allow location in Settings."
                    : sharing.lastError && sharing.lastError !== "network"
                      ? "Your location is not being accepted. Go offline and online again."
                      : sharing.lastAcceptedAt
                        ? `Sharing your location${sharing.pending > 1 ? ` · ${sharing.pending} waiting to send` : ""}${sharing.mode === "foreground" ? " · keep the app open" : ""}`
                        : "Getting your location…"}
              </Text>
              {online && !backgroundLocationSupported ? (
                <Text className="mt-1 text-sm text-general-200 font-JakartaRegular">
                  This build shares location only while the app is open.
                </Text>
              ) : null}
              <CustomButton
                title={busy ? "Please wait..." : online ? "Go offline" : "Go online"}
                bgVariant={online ? "outline" : "primary"}
                textVariant={online ? "primary" : "default"}
                disabled={busy || (online && activeRide !== null)}
                className="mt-4"
                onPress={() => void toggleOnline()}
              />
              {online && activeRide ? (
                <Text className="mt-2 text-center text-sm text-general-200 font-JakartaRegular">
                  Finish the current trip before going offline.
                </Text>
              ) : null}
            </View>

            <View className="mt-5 w-full overflow-hidden rounded-2xl" style={{ height: Math.min(340, Math.max(220, height * 0.32)) }}>
              <DriverMap pickup={focus?.pickup ?? null} dropoff={focus?.dropoff ?? null} />
            </View>

            <View className="mt-5">
              {activeRide ? (
                <ActiveRideCard ride={activeRide} busy={busy} onStep={() => void advance()} />
              ) : offer.data ? (
                <OfferCard
                  key={offer.data.offerId}
                  offer={offer.data}
                  receivedAt={offer.dataUpdatedAt}
                  busy={busy}
                  onAccept={() => void respond("accept")}
                  onReject={() => void respond("reject")}
                />
              ) : online ? (
                <Text className="text-center text-md text-general-200 font-JakartaRegular">Waiting for ride requests…</Text>
              ) : null}
            </View>
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
};

export default Drive;
