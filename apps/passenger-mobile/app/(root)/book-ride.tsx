import { useUser } from "@clerk/clerk-expo";
import { StripeProvider } from "@stripe/stripe-react-native";
import { router } from "expo-router";
import { Image, Text, View } from "react-native";

import CustomButton from "@/components/CustomButton";
import Payment from "@/components/Payment";
import RideLayout from "@/components/RideLayout";
import { icons } from "@/constants";
import { config } from "@/lib/config";
import { formatTime } from "@/lib/utils";
import { useDriverStore, useLocationStore } from "@/store";

const BookRide = () => {
  const { user } = useUser();
  const { userAddress, destinationAddress } = useLocationStore();
  const { drivers, selectedDriver } = useDriverStore();

  const driverDetails = drivers?.filter(
    (driver) => +driver.id === selectedDriver,
  )[0];

  if (!driverDetails) {
    return (
      <RideLayout title="Book Ride" snapPoints={["45%", "75%"]}>
        <View className="flex-1 items-center justify-center">
          <Text className="mb-5 text-center text-lg font-JakartaSemiBold">
            Please select a driver before booking your ride.
          </Text>
          <CustomButton
            title="Choose a Driver"
            onPress={() => router.replace("/(root)/confirm-ride")}
          />
        </View>
      </RideLayout>
    );
  }

  return (
    <StripeProvider
      publishableKey={config.stripePublishableKey}
      merchantIdentifier="merchant.com.uber"
      urlScheme="uberclonemobile"
    >
      <RideLayout
        title="Book Ride"
        snapPoints={["55%", "90%"]}
        index={1}
        scrollable
      >
        <>
          <Text className="text-xl font-JakartaSemiBold mb-3">
            Ride Information
          </Text>

          <View className="flex flex-col w-full items-center justify-center mt-10">
            <Image
              source={{ uri: driverDetails.profile_image_url }}
              className="w-28 h-28 rounded-full"
            />

            <View className="flex flex-row items-center justify-center mt-5 space-x-2">
              <Text className="text-lg font-JakartaSemiBold">
                {driverDetails.title}
              </Text>

              <View className="flex flex-row items-center space-x-0.5">
                <Image
                  source={icons.star}
                  className="w-5 h-5"
                  resizeMode="contain"
                />
                <Text className="text-lg font-JakartaRegular">
                  {driverDetails.rating}
                </Text>
              </View>
            </View>
          </View>

          <View className="flex flex-col w-full items-start justify-center py-3 px-5 rounded-3xl bg-general-600 mt-5">
            <View className="flex flex-row items-center justify-between w-full border-b border-white py-3">
              <Text className="text-lg font-JakartaRegular">Ride Price</Text>
              <Text className="text-lg font-JakartaRegular text-[#0CC25F]">
                ${driverDetails.price}
              </Text>
            </View>

            <View className="flex flex-row items-center justify-between w-full border-b border-white py-3">
              <Text className="text-lg font-JakartaRegular">Pickup Time</Text>
              <Text className="text-lg font-JakartaRegular">
                {formatTime(driverDetails.time ?? 0)}
              </Text>
            </View>

            <View className="flex flex-row items-center justify-between w-full py-3">
              <Text className="text-lg font-JakartaRegular">Car Seats</Text>
              <Text className="text-lg font-JakartaRegular">
                {driverDetails.car_seats}
              </Text>
            </View>
          </View>

          <View className="flex flex-col w-full items-start justify-center mt-5">
            <View className="flex flex-row items-center justify-start mt-3 border-t border-b border-general-700 w-full py-3">
              <Image source={icons.to} className="w-6 h-6" />
              <Text
                className="ml-2 flex-1 text-lg font-JakartaRegular"
                numberOfLines={2}
              >
                {userAddress}
              </Text>
            </View>

            <View className="flex flex-row items-center justify-start border-b border-general-700 w-full py-3">
              <Image source={icons.point} className="w-6 h-6" />
              <Text
                className="ml-2 flex-1 text-lg font-JakartaRegular"
                numberOfLines={2}
              >
                {destinationAddress}
              </Text>
            </View>
          </View>

          <Payment
            fullName={user?.fullName || ""}
            email={user?.emailAddresses[0]?.emailAddress || ""}
            amount={driverDetails.price || "0"}
            driverId={driverDetails.id}
            rideTime={driverDetails.time ?? 0}
          />
        </>
      </RideLayout>
    </StripeProvider>
  );
};

export default BookRide;
