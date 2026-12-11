import { formatMinorUnits, type DriverRide } from "@uber-clone/contracts";
import { ActivityIndicator, FlatList, Image, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import Places from "@/components/Places";
import { images } from "@/constants";
import { useDriverRides } from "@/lib/api";
import { STATE_LABEL } from "@/lib/ride-steps";

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });

const TripCard = ({ ride }: { ride: DriverRide }) => (
  <View className="mb-3 w-full rounded-lg bg-white p-3 shadow-sm shadow-neutral-300">
    <Places pickup={ride.pickup} dropoff={ride.dropoff} />
    <View className="mt-3 w-full rounded-lg bg-general-500 p-3">
      <View className="mb-2 flex-row items-center justify-between border-b border-white py-2">
        <Text className="text-md text-gray-500 font-JakartaMedium">Date & Time</Text>
        <Text className="text-md text-gray-500 font-JakartaMedium">{when(ride.completedAt ?? ride.createdAt)}</Text>
      </View>
      <View className="mb-2 flex-row items-center justify-between border-b border-white py-2">
        <Text className="text-md text-gray-500 font-JakartaMedium">Status</Text>
        <Text className={`text-md font-JakartaMedium ${ride.state === "COMPLETED" ? "text-green-500" : "text-gray-500"}`}>
          {STATE_LABEL[ride.state]}
        </Text>
      </View>
      <View className="flex-row items-center justify-between py-2">
        <Text className="text-md text-gray-500 font-JakartaMedium">Fare</Text>
        <Text className="text-md text-gray-500 font-JakartaMedium">{formatMinorUnits(ride.amountMinor, ride.currency)}</Text>
      </View>
    </View>
  </View>
);

const Trips = () => {
  const { data, isLoading, isError, hasNextPage, isFetchingNextPage, fetchNextPage, refetch, isRefetching } = useDriverRides(10);
  const rides = data?.pages.flatMap((page) => page.items);

  return (
    <SafeAreaView className="flex-1 bg-white" edges={["top", "left", "right"]}>
      <FlatList
        data={rides}
        keyExtractor={(item) => item.rideId}
        renderItem={({ item }) => <TripCard ride={item} />}
        onEndReached={() => {
          if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
        }}
        onEndReachedThreshold={0.5}
        refreshing={isRefetching}
        onRefresh={() => void refetch()}
        contentContainerStyle={{ alignSelf: "center", maxWidth: 900, paddingBottom: 24, paddingHorizontal: 20, width: "100%" }}
        ListHeaderComponent={<Text className="my-5 text-2xl font-JakartaBold">Your trips</Text>}
        ListFooterComponent={isFetchingNextPage ? <ActivityIndicator className="py-4" size="small" color="#000" /> : undefined}
        ListEmptyComponent={
          <View className="items-center justify-center py-6">
            {isLoading ? (
              <ActivityIndicator size="small" color="#000" />
            ) : (
              <>
                <Image source={images.noResult} className="h-40 w-40" resizeMode="contain" accessibilityIgnoresInvertColors />
                <Text className="text-sm">{isError ? "Trips are temporarily unavailable" : "No trips yet"}</Text>
              </>
            )}
          </View>
        }
      />
    </SafeAreaView>
  );
};

export default Trips;
