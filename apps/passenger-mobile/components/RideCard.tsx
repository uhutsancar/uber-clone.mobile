import { type RideDetails } from "@uber-clone/contracts";
import { router } from "expo-router";
import React from "react";
import { Image, View } from "react-native";

import Icon from "@/components/ui/Icon";
import PressableScale from "@/components/ui/PressableScale";
import Text, { type Tone } from "@/components/ui/Text";
import { config } from "@/lib/config";
import { paymentKey, useFormat, useT } from "@/lib/i18n";
import { radius, useTheme } from "@/lib/theme";
import { placeLabel, splitAddress } from "@/lib/utils";

const STATE_TONE: Partial<Record<RideDetails["state"], Tone>> = { CANCELLED: "muted", NO_DRIVER_FOUND: "muted", COMPLETED: "default" };

/** One past or current ride: destination, when, status and fare. */
const RideCard = ({ ride }: { ride: RideDetails }) => {
  const { c, scheme } = useTheme();
  const t = useT();
  const format = useFormat();
  const { title } = splitAddress(placeLabel(ride.dropoff));
  const payment = paymentKey(ride.payment?.state);
  const style = scheme === "dark" ? "dark-matter" : "positron";

  return (
    <PressableScale
      scaleTo={0.985}
      accessibilityRole="button"
      accessibilityLabel={`${title}, ${format.dateTime(ride.createdAt)}, ${t.ride.states[ride.state].label}, ${format.money(ride.amountMinor, ride.currency)}`}
      onPress={() => router.push({ pathname: "/(root)/ride/[rideId]", params: { rideId: ride.rideId } })}
      style={{ flexDirection: "row", alignItems: "center", gap: 14, paddingVertical: 12, paddingHorizontal: 20, minHeight: 76 }}
    >
      <View style={{ width: 56, height: 56, borderRadius: radius.md, overflow: "hidden", backgroundColor: c.sunken, alignItems: "center", justifyContent: "center" }}>
        {config.geoapifyApiKey ? (
          <Image
            source={{
              uri: `https://maps.geoapify.com/v1/staticmap?style=${style}&width=168&height=168&center=lonlat:${ride.dropoff.lon},${ride.dropoff.lat}&zoom=14&marker=lonlat:${ride.dropoff.lon},${ride.dropoff.lat};type:material;color:%23${scheme === "dark" ? "f1f2f4" : "0f1115"};size:small&apiKey=${config.geoapifyApiKey}`,
            }}
            style={{ width: 56, height: 56 }}
            resizeMode="cover"
            accessibilityIgnoresInvertColors
          />
        ) : (
          <Icon name="location-outline" size={22} color={c.inkMuted} />
        )}
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text variant="bodyStrong" numberOfLines={1}>
          {title}
        </Text>
        <Text variant="caption" tone="muted" numberOfLines={1} style={{ marginTop: 2 }}>
          {format.dateTime(ride.createdAt)}
        </Text>
        <Text variant="caption" tone={STATE_TONE[ride.state] ?? "brand"} numberOfLines={1} style={{ marginTop: 2 }}>
          {t.ride.states[ride.state].label}
        </Text>
      </View>
      <View style={{ alignItems: "flex-end" }}>
        <Text variant="bodyStrong" numeric>
          {format.money(ride.amountMinor, ride.currency)}
        </Text>
        <Text variant="micro" tone={payment === "failed" ? "danger" : "subtle"} style={{ marginTop: 4 }}>
          {t.payment.states[payment]}
        </Text>
      </View>
    </PressableScale>
  );
};

export default RideCard;
