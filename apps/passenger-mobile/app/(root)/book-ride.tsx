import { StripeProvider } from "@stripe/stripe-react-native";
import { ApiError } from "@uber-clone/api-client";
import { formatMinorUnits } from "@uber-clone/contracts";
import { ActivityIndicator, Image, Text, View } from "react-native";

import CustomButton from "@/components/CustomButton";
import Payment from "@/components/Payment";
import RideLayout from "@/components/RideLayout";
import { icons } from "@/constants";
import { useQuote } from "@/lib/api";
import { config } from "@/lib/config";
import { useTrip } from "@/lib/trip";
import { formatTime } from "@/lib/utils";
import { useLocationStore } from "@/store";

const quoteErrorMessage = (error: unknown) => {
  if (error instanceof ApiError && error.status === 503) return "Pricing is temporarily unavailable. Please try again shortly.";
  if (error instanceof ApiError && error.code === "route_not_found") return "No drivable route was found between these places.";
  if (error instanceof ApiError && error.code === "route_too_long") return "This trip is too long to book.";
  return "We could not get a price for this trip. Please try again.";
};

const BookRide = () => {
  const { userAddress, destinationAddress } = useLocationStore();
  const trip = useTrip();
  const quote = useQuote(trip);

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
        map={{ routePolyline: quote.data?.route.polyline ?? null }}
      >
        <>
          <Text className="text-xl font-JakartaSemiBold mb-3">
            Ride Information
          </Text>

          <View className="flex flex-col w-full items-start justify-center py-3 px-5 rounded-3xl bg-general-600 mt-5">
            <View className="flex flex-row items-center justify-between w-full border-b border-white py-3">
              <Text className="text-lg font-JakartaRegular">Ride Price</Text>
              {quote.data ? (
                <Text className="text-lg font-JakartaRegular text-[#0CC25F]">
                  {formatMinorUnits(quote.data.amountMinor, quote.data.currency)}
                </Text>
              ) : quote.isFetching ? (
                <ActivityIndicator size="small" color="#0CC25F" accessibilityLabel="Loading the price" />
              ) : (
                <Text className="text-lg font-JakartaRegular text-general-200">-</Text>
              )}
            </View>

            <View className="flex flex-row items-center justify-between w-full py-3">
              <Text className="text-lg font-JakartaRegular">Trip Time</Text>
              <Text className="text-lg font-JakartaRegular">
                {quote.data ? formatTime(Math.max(1, Math.round(quote.data.durationSec / 60))) : "-"}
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

          {quote.data ? (
            <Payment quote={quote.data} onQuoteExpired={() => void quote.refetch()} />
          ) : !config.apiBaseUrl || !trip ? (
            <Text className="my-8 text-center text-general-200 font-JakartaRegular">
              {trip ? "Booking is not available in this build." : "Choose a pickup and destination first."}
            </Text>
          ) : quote.isError ? (
            <View className="my-8">
              <Text className="mb-4 text-center text-general-200 font-JakartaRegular">
                {quoteErrorMessage(quote.error)}
              </Text>
              <CustomButton title="Try Again" onPress={() => void quote.refetch()} />
            </View>
          ) : null}
        </>
      </RideLayout>
    </StripeProvider>
  );
};

export default BookRide;
