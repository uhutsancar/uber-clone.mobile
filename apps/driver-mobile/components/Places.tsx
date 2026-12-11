import { Image, Text, View } from "react-native";

import { icons } from "@/constants";
import { placeLabel } from "@/lib/ride-steps";

type Place = { lat: number; lon: number; address: string | null };

/** Pickup and destination rows, styled like the rider app's ride details. */
const Places = ({ pickup, dropoff }: { pickup: Place; dropoff: Place }) => (
  <View className="w-full">
    <View className="flex-row items-center border-b border-general-700 py-3">
      <Image source={icons.to} className="h-6 w-6" accessibilityLabel="Pickup" />
      <Text className="ml-2 flex-1 text-lg font-JakartaRegular" numberOfLines={2}>
        {placeLabel(pickup)}
      </Text>
    </View>
    <View className="flex-row items-center border-b border-general-700 py-3">
      <Image source={icons.point} className="h-6 w-6" accessibilityLabel="Destination" />
      <Text className="ml-2 flex-1 text-lg font-JakartaRegular" numberOfLines={2}>
        {placeLabel(dropoff)}
      </Text>
    </View>
  </View>
);

export default Places;
