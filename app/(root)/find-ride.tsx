import { router } from "expo-router";
import { Text, View } from "react-native";

import CustomButton from "@/components/CustomButton";
import GoogleTextInput from "@/components/GoogleTextInput";
import RideLayout from "@/components/RideLayout";
import { icons } from "@/constants";
import { useLocationStore } from "@/store";

const FindRide = () => {
  const {
    userAddress,
    userLatitude,
    userLongitude,
    destinationAddress,
    destinationLatitude,
    destinationLongitude,
    setDestinationLocation,
    setUserLocation,
  } = useLocationStore();

  const canFindRide =
    userLatitude !== null &&
    userLongitude !== null &&
    destinationLatitude !== null &&
    destinationLongitude !== null;

  return (
    <RideLayout title="Ride" snapPoints={["85%"]} index={0}>
      <View className="my-2" style={{ zIndex: 20 }}>
        <Text className="text-lg font-JakartaSemiBold my-3">From</Text>
        <GoogleTextInput
          icon={icons.target}
          initialLocation={userAddress ?? undefined}
          containerStyle="bg-neutral-100"
          textInputBackgroundColor="#f5f5f5"
          handlePress={(location) => setUserLocation(location)}
          isInsideBottomSheet
          zIndex={20}
        />
      </View>
      <View className="my-2" style={{ zIndex: 10 }}>
        <Text className="text-lg font-JakartaSemiBold my-3">To</Text>
        <GoogleTextInput
          icon={icons.map}
          initialLocation={destinationAddress ?? undefined}
          containerStyle="bg-neutral-100"
          textInputBackgroundColor="#f5f5f5"
          handlePress={(location) => setDestinationLocation(location)}
          isInsideBottomSheet
          zIndex={10}
        />
      </View>

      <CustomButton
        title="Find now"
        onPress={() => router.push("/(root)/confirm-ride")}
        disabled={!canFindRide}
        className={`mt-5 ${!canFindRide ? "opacity-50" : ""}`}
      />
    </RideLayout>
  );
};
export default FindRide;
