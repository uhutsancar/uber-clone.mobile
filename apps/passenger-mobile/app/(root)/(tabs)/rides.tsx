import { useUser } from "@clerk/clerk-expo";
import { ActivityIndicator, FlatList, Image, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import RideCard from "@/components/RideCard";
import { images } from "@/constants";
import { useUserRides } from "@/lib/api";

const Rides = () => {
  const { user } = useUser();

  const {
    data: recentRides,
    isLoading: loading,
    isError: ridesUnavailable,
  } = useUserRides(user?.id);

  return (
    <SafeAreaView
      className="flex-1 bg-white"
      edges={["top", "left", "right"]}
    >
      <FlatList
        data={recentRides}
        renderItem={({ item }) => <RideCard ride={item} />}
        keyExtractor={(item, index) => index.toString()}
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
