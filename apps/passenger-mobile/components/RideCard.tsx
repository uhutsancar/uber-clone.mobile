import React from "react";
import { View, Text, Image } from "react-native";

import { icons } from "@/constants";
import { config } from "@/lib/config";
import { formatDate, formatTime } from "@/lib/utils";
import { Ride } from "@/types/type";

const RideCard = ({
  ride: {
    destination_longitude,
    destination_latitude,
    origin_address,
    destination_address,
    created_at,
    ride_time,
    driver,
    payment_status,
  },
}: {
  ride: Ride;
}) => (
  <View className="mb-3 w-full rounded-lg bg-white shadow-sm shadow-neutral-300">
    <View className="w-full p-3">
      <View className="w-full flex-row items-center">
        <Image
          source={{
            uri: `https://maps.geoapify.com/v1/staticmap?style=osm-bright&width=600&height=400&center=lonlat:${destination_longitude},${destination_latitude}&zoom=14&apiKey=${config.geoapifyApiKey}`,
          }}
          className="h-[84px] w-[76px] rounded-lg"
          resizeMode="cover"
        />

        <View className="ml-3 flex-1 gap-y-4">
          <View className="flex-row items-center gap-x-2">
            <Image source={icons.to} className="h-5 w-5" resizeMode="contain" />
            <Text
              className="flex-1 text-md font-JakartaMedium"
              numberOfLines={2}
            >
              {origin_address}
            </Text>
          </View>

          <View className="flex-row items-center gap-x-2">
            <Image
              source={icons.point}
              className="h-5 w-5"
              resizeMode="contain"
            />
            <Text
              className="flex-1 text-md font-JakartaMedium"
              numberOfLines={2}
            >
              {destination_address}
            </Text>
          </View>
        </View>
      </View>

      <View className="mt-5 w-full rounded-lg bg-general-500 p-3">
        <View className="mb-2 w-full flex-row items-center justify-between border-b border-white py-3">
          <Text className="mr-3 flex-1 text-md text-gray-500 font-JakartaMedium">
            Date & Time
          </Text>
          <Text
            className="flex-shrink text-right text-md text-gray-500 font-JakartaMedium"
            numberOfLines={2}
          >
            {formatDate(created_at)}, {formatTime(ride_time)}
          </Text>
        </View>

        <View className="mb-2 w-full flex-row items-center justify-between border-b border-white py-3">
          <Text className="mr-3 flex-1 text-md text-gray-500 font-JakartaMedium">
            Driver
          </Text>
          <Text
            className="flex-shrink text-right text-md text-gray-500 font-JakartaMedium"
            numberOfLines={2}
          >
            {driver.first_name} {driver.last_name}
          </Text>
        </View>

        <View className="mb-2 w-full flex-row items-center justify-between border-b border-white py-3">
          <Text className="mr-3 flex-1 text-md text-gray-500 font-JakartaMedium">
            Car Seats
          </Text>
          <Text className="text-right text-md text-gray-500 font-JakartaMedium">
            {driver.car_seats}
          </Text>
        </View>

        <View className="w-full flex-row items-center justify-between py-3">
          <Text className="mr-3 flex-1 text-md text-gray-500 font-JakartaMedium">
            Payment Status
          </Text>
          <Text
            className={`flex-shrink text-right text-md capitalize font-JakartaMedium text-gray-500
                ${payment_status === "paid" ? "text-green-500" : "text-red-500"} `}
          >
            {payment_status}
          </Text>
        </View>
      </View>
    </View>
  </View>
);
export default RideCard;
