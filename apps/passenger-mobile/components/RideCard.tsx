import { formatMinorUnits, type RideDetails } from "@uber-clone/contracts";
import { router } from "expo-router";
import React from "react";
import { Image, Text, TouchableOpacity, View } from "react-native";

import { icons } from "@/constants";
import { config } from "@/lib/config";
import { paymentLabel, placeLabel, RIDE_STATE_COPY } from "@/lib/ride-status";
import { formatDate } from "@/lib/utils";

const clockTime = (iso: string) => {
  const date = new Date(iso);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
};

const Detail = ({ label, value, valueClass = "text-gray-500", last = false }: { label: string; value: string; valueClass?: string; last?: boolean }) => (
  <View className={`w-full flex-row items-center justify-between py-3 ${last ? "" : "mb-2 border-b border-white"}`}>
    <Text className="mr-3 flex-1 text-md text-gray-500 font-JakartaMedium">{label}</Text>
    <Text className={`flex-shrink text-right text-md font-JakartaMedium ${valueClass}`} numberOfLines={2}>
      {value}
    </Text>
  </View>
);

const RideCard = ({ ride }: { ride: RideDetails }) => {
  const payment = paymentLabel(ride.payment?.state);
  return (
    <TouchableOpacity
      activeOpacity={0.85}
      accessibilityRole="button"
      accessibilityLabel={`${RIDE_STATE_COPY[ride.state].label}, ${placeLabel(ride.dropoff)}`}
      onPress={() => router.push({ pathname: "/(root)/ride/[rideId]", params: { rideId: ride.rideId } })}
      className="mb-3 w-full rounded-lg bg-white shadow-sm shadow-neutral-300"
    >
      <View className="w-full p-3">
        <View className="w-full flex-row items-center">
          <Image
            source={{
              uri: `https://maps.geoapify.com/v1/staticmap?style=osm-bright&width=600&height=400&center=lonlat:${ride.dropoff.lon},${ride.dropoff.lat}&zoom=14&apiKey=${config.geoapifyApiKey}`,
            }}
            className="h-[84px] w-[76px] rounded-lg"
            resizeMode="cover"
          />

          <View className="ml-3 flex-1 gap-y-4">
            <View className="flex-row items-center gap-x-2">
              <Image source={icons.to} className="h-5 w-5" resizeMode="contain" />
              <Text className="flex-1 text-md font-JakartaMedium" numberOfLines={2}>
                {placeLabel(ride.pickup)}
              </Text>
            </View>

            <View className="flex-row items-center gap-x-2">
              <Image source={icons.point} className="h-5 w-5" resizeMode="contain" />
              <Text className="flex-1 text-md font-JakartaMedium" numberOfLines={2}>
                {placeLabel(ride.dropoff)}
              </Text>
            </View>
          </View>
        </View>

        <View className="mt-5 w-full rounded-lg bg-general-500 p-3">
          <Detail label="Date & Time" value={`${formatDate(ride.createdAt)}, ${clockTime(ride.createdAt)}`} />
          <Detail label="Status" value={RIDE_STATE_COPY[ride.state].label} />
          <Detail label="Fare" value={formatMinorUnits(ride.amountMinor, ride.currency)} />
          <Detail
            label="Payment Status"
            value={payment.text}
            valueClass={payment.tone === "good" ? "text-green-500" : payment.tone === "bad" ? "text-red-500" : "text-gray-500"}
            last
          />
        </View>
      </View>
    </TouchableOpacity>
  );
};

export default RideCard;
