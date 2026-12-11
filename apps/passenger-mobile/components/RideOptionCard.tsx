import { formatMinorUnits } from "@uber-clone/contracts";
import React from "react";
import { ActivityIndicator, Image, Text, TouchableOpacity, View } from "react-native";

import { icons } from "@/constants";
import { formatTime } from "@/lib/utils";
import { Quote } from "@/types/type";

/**
 * One ride category with its server price. Dispatch picks the driver after
 * booking, so the rider chooses a category, never a specific driver.
 */
const RideOptionCard = ({
  title,
  quote,
  loadingPrice,
  nearbyDrivers,
  selected,
  onPress,
}: {
  title: string;
  quote: Quote | undefined;
  loadingPrice: boolean;
  /** Online drivers near the pickup, or null when unknown. */
  nearbyDrivers: number | null;
  selected: boolean;
  onPress: () => void;
}) => (
  <TouchableOpacity
    onPress={onPress}
    accessibilityRole="radio"
    accessibilityState={{ checked: selected }}
    activeOpacity={0.8}
    className={`${selected ? "bg-general-600" : "bg-white"} min-h-[88px] flex-row items-center justify-between rounded-xl px-3 py-4`}
  >
    <View className="h-14 w-14 items-center justify-center rounded-full bg-general-500">
      <Image source={icons.marker} className="h-10 w-10" resizeMode="contain" />
    </View>

    <View className="mx-3 flex-1 items-start justify-center">
      <Text className="mb-1 text-lg font-JakartaRegular" numberOfLines={1}>
        {title}
      </Text>

      <View className="w-full flex-row flex-wrap items-center">
        <Text className="text-sm font-JakartaRegular text-general-800">
          {quote ? formatTime(Math.max(1, Math.round(quote.durationSec / 60))) : "-"}
        </Text>
        <Text className="text-sm font-JakartaRegular text-general-800 mx-1">|</Text>
        <Text className="text-sm font-JakartaRegular text-general-800">
          {nearbyDrivers === null
            ? "Checking drivers"
            : nearbyDrivers === 0
              ? "No drivers nearby yet"
              : `${nearbyDrivers} ${nearbyDrivers === 1 ? "driver" : "drivers"} nearby`}
        </Text>
      </View>
    </View>

    {quote ? (
      <Text className="text-lg font-JakartaSemiBold">
        {formatMinorUnits(quote.amountMinor, quote.currency)}
      </Text>
    ) : loadingPrice ? (
      <ActivityIndicator size="small" color="#0CC25F" accessibilityLabel="Loading the price" />
    ) : null}
  </TouchableOpacity>
);

export default RideOptionCard;
