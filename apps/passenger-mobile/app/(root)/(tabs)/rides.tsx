import { ActivityIndicator, FlatList, Image, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import RideCard from "@/components/RideCard";
import { images } from "@/constants";
import { useMyRides } from "@/lib/api";

const Rides = () => {
  const {
    data: ridePages,
    isLoading: loading,
    isError: ridesUnavailable,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
    refetch,
    isRefetching,
  } = useMyRides(10);
  const rides = ridePages?.pages.flatMap((page) => page.items);

  return (
    <SafeAreaView
      className="flex-1 bg-white"
      edges={["top", "left", "right"]}
    >
      <FlatList
        data={rides}
        renderItem={({ item }) => <RideCard ride={item} />}
        keyExtractor={(item) => item.rideId}
        onEndReached={() => {
          if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
        }}
        onEndReachedThreshold={0.5}
        refreshing={isRefetching}
        onRefresh={() => void refetch()}
        ListFooterComponent={
          isFetchingNextPage ? <ActivityIndicator className="py-4" size="small" color="#000" /> : undefined
        }
        keyboardShouldPersistTaps="handled"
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
                  className="w-40 h-40"
                  alt="No recent rides found"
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
            <Text className="text-2xl font-JakartaBold my-5">All Rides</Text>
          </>
        }
      />
    </SafeAreaView>
  );
};

export default Rides;
