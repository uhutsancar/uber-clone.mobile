import { formatMinorUnits, type DriverOffer } from "@uber-clone/contracts";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";

import CustomButton from "@/components/CustomButton";
import Places from "@/components/Places";

/**
 * A ride offer with its countdown. The time left is measured from the
 * server's own clock in the offer (expiresAt - serverTime) and the moment it
 * arrived, so a wrong phone clock cannot extend or shorten it.
 */
const OfferCard = ({
  offer,
  receivedAt,
  busy,
  onAccept,
  onReject,
}: {
  offer: DriverOffer;
  receivedAt: number;
  busy: boolean;
  onAccept: () => void;
  onReject: () => void;
}) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);

  const ttl = Math.max(0, Date.parse(offer.expiresAt) - Date.parse(offer.serverTime));
  const left = Math.max(0, ttl - (now - receivedAt));
  const expired = left === 0;
  const progress = ttl > 0 ? left / ttl : 0;

  return (
    <View className="w-full rounded-3xl bg-white p-5 shadow-md shadow-neutral-300" accessibilityLiveRegion="assertive">
      <View className="flex-row items-center justify-between">
        <Text className="text-xl font-JakartaBold" accessibilityRole="header">
          New ride request
        </Text>
        <Text
          className={`text-lg font-JakartaSemiBold ${left < 5_000 ? "text-red-500" : "text-general-200"}`}
          accessibilityLabel={expired ? "Expired" : `${Math.ceil(left / 1000)} seconds left`}
        >
          {expired ? "Expired" : `${Math.ceil(left / 1000)} s`}
        </Text>
      </View>

      <View className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-general-300">
        <View
          className="h-full w-full rounded-full bg-primary-500"
          style={{ transform: [{ scaleX: progress }], transformOrigin: "left" }}
        />
      </View>

      <View className="mt-4 flex-row items-end justify-between">
        <Text className="text-3xl font-JakartaExtraBold text-[#0CC25F]">
          {formatMinorUnits(offer.amountMinor, offer.currency)}
        </Text>
        {offer.pickupEtaSec !== null || offer.pickupDistanceM !== null ? (
          <Text className="text-md font-JakartaMedium text-general-200">
            {[
              offer.pickupEtaSec !== null ? `${Math.max(1, Math.round(offer.pickupEtaSec / 60))} min` : null,
              offer.pickupDistanceM !== null ? `${(offer.pickupDistanceM / 1000).toFixed(1)} km` : null,
            ]
              .filter(Boolean)
              .join(" · ")}{" "}
            to pickup
          </Text>
        ) : null}
      </View>

      <View className="mt-3">
        <Places pickup={offer.pickup} dropoff={offer.dropoff} />
      </View>

      <View className="mt-5 flex-row gap-x-3">
        <View className="flex-1">
          <CustomButton title="Decline" bgVariant="outline" textVariant="primary" disabled={busy || expired} onPress={onReject} />
        </View>
        <View className="flex-1">
          <CustomButton title={busy ? "..." : "Accept"} bgVariant="success" disabled={busy || expired} onPress={onAccept} />
        </View>
      </View>
    </View>
  );
};

export default OfferCard;
