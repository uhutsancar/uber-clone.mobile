import { formatMinorUnits, type DriverRide } from "@uber-clone/contracts";
import * as Linking from "expo-linking";
import { Text, View } from "react-native";

import CustomButton from "@/components/CustomButton";
import Places from "@/components/Places";
import { navigationUrl, NEXT_STEP, STATE_LABEL } from "@/lib/ride-steps";

/** The assigned ride: its state, the next step and directions to where the driver goes next. */
const ActiveRideCard = ({ ride, busy, onStep }: { ride: DriverRide; busy: boolean; onStep: () => void }) => {
  const next = NEXT_STEP[ride.state];
  const target = ride.state === "IN_PROGRESS" ? ride.dropoff : ride.pickup;

  return (
    <View className="w-full rounded-3xl bg-white p-5 shadow-md shadow-neutral-300">
      <View className="flex-row items-center justify-between">
        <Text className="flex-1 text-xl font-JakartaBold" accessibilityRole="header" accessibilityLiveRegion="polite">
          {STATE_LABEL[ride.state]}
        </Text>
        <Text className="text-lg font-JakartaSemiBold text-[#0CC25F]">
          {formatMinorUnits(ride.amountMinor, ride.currency)}
        </Text>
      </View>

      <View className="mt-3">
        <Places pickup={ride.pickup} dropoff={ride.dropoff} />
      </View>

      <CustomButton
        title={ride.state === "IN_PROGRESS" ? "Navigate to destination" : "Navigate to pickup"}
        bgVariant="outline"
        textVariant="primary"
        className="mt-5"
        onPress={() => void Linking.openURL(navigationUrl(target))}
      />
      {next ? (
        <CustomButton title={busy ? "Updating..." : next.label} disabled={busy} className="mt-3" onPress={onStep} />
      ) : null}
    </View>
  );
};

export default ActiveRideCard;
