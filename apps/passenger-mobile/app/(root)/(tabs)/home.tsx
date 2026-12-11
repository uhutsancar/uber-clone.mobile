import { useUser } from "@clerk/clerk-expo";
import { router } from "expo-router";
import { useState } from "react";
import { Linking, useWindowDimensions, View } from "react-native";
import Animated, { FadeInDown } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import Map from "@/components/Map";
import Button from "@/components/ui/Button";
import Icon from "@/components/ui/Icon";
import ListRow from "@/components/ui/ListRow";
import PressableScale from "@/components/ui/PressableScale";
import Skeleton from "@/components/ui/Skeleton";
import Text from "@/components/ui/Text";
import { TERMINAL_RIDE_STATES, useMyRides } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useCurrentLocation } from "@/lib/location";
import { maxContentWidth, radius, useTheme } from "@/lib/theme";
import { partOfDay, recentDestinations, splitAddress } from "@/lib/utils";
import { useLocationStore } from "@/store";

const Home = () => {
  const { user } = useUser();
  const { c, elevation } = useTheme();
  const t = useT();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const [panelHeight, setPanelHeight] = useState(0);
  const setDestinationLocation = useLocationStore((state) => state.setDestinationLocation);
  const locationDenied = useLocationStore((state) => state.locationDenied);

  useCurrentLocation(t.search.currentLocation);

  const rides = useMyRides(10);
  const items = rides.data?.pages[0]?.items;
  // Newest first: an unfinished ride is always the first one.
  const activeRide = items?.find((ride) => !TERMINAL_RIDE_STATES.has(ride.state));
  const recents = recentDestinations(items, height < 720 ? 2 : 3);

  const wide = width >= 700;
  const goTo = (place: { latitude: number; longitude: number; address: string }) => {
    setDestinationLocation(place);
    router.push("/(root)/confirm-ride");
  };

  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      {/* Home shows where the rider is; a past destination only appears once a new trip is set up. */}
      <Map dropoff={null} bottomInset={panelHeight} topInset={insets.top} />

      <View
        onLayout={(event) => setPanelHeight(event.nativeEvent.layout.height + (wide ? 16 : 0))}
        style={[
          {
            position: "absolute",
            bottom: wide ? 16 : 0,
            left: wide ? 16 : 0,
            right: wide ? undefined : 0,
            width: wide ? Math.min(420, width - 32) : undefined,
            backgroundColor: c.surface,
            borderTopLeftRadius: radius.xl,
            borderTopRightRadius: radius.xl,
            borderBottomLeftRadius: wide ? radius.xl : 0,
            borderBottomRightRadius: wide ? radius.xl : 0,
            paddingTop: 20,
            paddingBottom: 16,
          },
          elevation(2),
        ]}
      >
        <View style={{ width: "100%", maxWidth: maxContentWidth, alignSelf: "center", paddingHorizontal: 20 }}>
          <Text variant="headline" numberOfLines={1} accessibilityRole="header">
            {t.home.greeting(partOfDay(), user?.firstName ?? undefined)}
          </Text>

          {activeRide ? (
            <Animated.View entering={FadeInDown.duration(260)}>
              <PressableScale
                onPress={() => router.push({ pathname: "/(root)/ride/[rideId]", params: { rideId: activeRide.rideId } })}
                accessibilityRole="button"
                accessibilityLabel={`${t.home.currentRide}: ${t.ride.states[activeRide.state].label}. ${t.home.track}`}
                style={{
                  marginTop: 14,
                  minHeight: 64,
                  borderRadius: radius.md,
                  backgroundColor: c.brandSoft,
                  paddingHorizontal: 16,
                  paddingVertical: 12,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                }}
              >
                <Icon name="car-sport" size={22} color={c.brand} />
                <View style={{ flex: 1 }}>
                  <Text variant="caption" tone="brand">
                    {t.home.currentRide}
                  </Text>
                  <Text variant="bodyStrong" numberOfLines={1}>
                    {t.ride.states[activeRide.state].label}
                  </Text>
                </View>
                <Text variant="label" tone="brand">
                  {t.home.track}
                </Text>
                <Icon name="chevron-forward" size={18} color={c.brand} />
              </PressableScale>
            </Animated.View>
          ) : null}

          <PressableScale
            onPress={() => router.push("/(root)/find-ride")}
            haptic
            accessibilityRole="search"
            accessibilityLabel={t.home.whereTo}
            style={{
              marginTop: 14,
              minHeight: 56,
              borderRadius: radius.md,
              backgroundColor: c.sunken,
              paddingHorizontal: 16,
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
            }}
          >
            <Icon name="search" size={22} />
            <Text variant="bodyStrong" style={{ flex: 1 }} numberOfLines={1}>
              {t.home.whereTo}
            </Text>
          </PressableScale>

          {locationDenied ? (
            <View style={{ marginTop: 14, borderRadius: radius.md, backgroundColor: c.warningSoft, padding: 14 }}>
              <Text variant="bodyStrong">{t.home.locationOff}</Text>
              <Text variant="caption" tone="muted" style={{ marginTop: 4 }}>
                {t.home.locationOffBody}
              </Text>
              <Button title={t.home.openSettings} variant="secondary" size="md" inline onPress={() => void Linking.openSettings()} style={{ marginTop: 12 }} />
            </View>
          ) : null}
        </View>

        <View style={{ width: "100%", maxWidth: maxContentWidth, alignSelf: "center", marginTop: 12 }}>
          {rides.isLoading ? (
            <View style={{ paddingHorizontal: 20, gap: 14, paddingVertical: 8 }}>
              <Skeleton height={14} width="60%" />
              <Skeleton height={14} width="80%" />
            </View>
          ) : recents.length > 0 ? (
            recents.map((place, index) => {
              const { title, subtitle } = splitAddress(place.address);
              return (
                <ListRow
                  key={`${place.latitude},${place.longitude}`}
                  icon="time-outline"
                  title={title}
                  subtitle={subtitle}
                  onPress={() => goTo(place)}
                  divider={index < recents.length - 1}
                />
              );
            })
          ) : !rides.isError ? (
            <Text variant="caption" tone="muted" style={{ paddingHorizontal: 20, paddingVertical: 6 }}>
              {t.home.recentEmpty}
            </Text>
          ) : null}
        </View>
      </View>
    </View>
  );
};

export default Home;
