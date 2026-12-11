import { useAuth } from "@clerk/clerk-expo";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError } from "@uber-clone/api-client";
import { uuid } from "expo";
import { router, useLocalSearchParams } from "expo-router";
import React, { useEffect, useRef, useState } from "react";
import { Alert, View } from "react-native";

import RideLayout from "@/components/RideLayout";
import SearchPulse from "@/components/SearchPulse";
import Button from "@/components/ui/Button";
import Skeleton from "@/components/ui/Skeleton";
import Text, { type Tone } from "@/components/ui/Text";
import { api, queryKeys, sessionToken, TERMINAL_RIDE_STATES, useRide } from "@/lib/api";
import { paymentKey, useFormat, useT } from "@/lib/i18n";
import { useRideLive } from "@/lib/realtime";
import { DRIVER_ON_TRIP, progressStep, RIDER_CANCELLABLE, SEARCHING_STATES } from "@/lib/ride-status";
import { radius, useTheme } from "@/lib/theme";
import { placeLabel } from "@/lib/utils";

/** Past this, the last fix is shown as delayed even before the server says so. */
const STALE_AFTER_MS = 30_000;

const goHome = () => (router.canGoBack() ? router.back() : router.replace("/(root)/(tabs)/home"));

const PAYMENT_TONE: Record<string, Tone> = { held: "success", paid: "success", failed: "danger" };

const Row = ({ label, value, tone = "default", last }: { label: string; value: string; tone?: Tone; last?: boolean }) => {
  const { c } = useTheme();
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        minHeight: 48,
        borderBottomWidth: last ? 0 : 1,
        borderBottomColor: c.border,
      }}
    >
      <Text variant="callout" tone="muted">
        {label}
      </Text>
      <Text variant="bodyStrong" tone={tone} numeric numberOfLines={1} style={{ flexShrink: 1, marginLeft: 12 }}>
        {value}
      </Text>
    </View>
  );
};

const RideTracking = () => {
  const { rideId } = useLocalSearchParams<{ rideId: string }>();
  const { userId, getToken } = useAuth();
  const { c } = useTheme();
  const t = useT();
  const format = useFormat();
  const queryClient = useQueryClient();
  const ride = useRide(rideId);
  const live = useRideLive(rideId, () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.ride(userId ?? "", rideId ?? "") });
    void queryClient.invalidateQueries({ queryKey: queryKeys.myRides(userId ?? "") });
  });
  const cancellation = useRef<{ rideId: string; key: string } | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, []);

  const data = ride.data;
  const terminal = data ? TERMINAL_RIDE_STATES.has(data.state) : false;
  const driverShared = data ? DRIVER_ON_TRIP.has(data.state) : false;
  const fixAge = live.driver ? now - Date.parse(live.driver.observedAt) : null;
  const stale = live.stale || (fixAge !== null && fixAge > STALE_AFTER_MS);
  const payment = paymentKey(data?.payment?.state);
  const step = data ? progressStep(data.state) : null;

  const cancel = () => {
    if (!data || cancelling) return;
    Alert.alert(t.ride.cancelTitle, t.ride.cancelBody, [
      { text: t.ride.keep, style: "cancel" },
      {
        text: t.ride.cancel,
        style: "destructive",
        onPress: async () => {
          setCancelling(true);
          try {
            // One key per ride: a repeated tap or a retry after a timeout cancels once.
            if (cancellation.current?.rideId !== data.rideId) cancellation.current = { rideId: data.rideId, key: uuid.v4() };
            const updated = await api.cancelRide(await sessionToken(getToken), data.rideId, cancellation.current.key);
            queryClient.setQueryData(queryKeys.ride(userId ?? "", data.rideId), updated);
            void queryClient.invalidateQueries({ queryKey: queryKeys.myRides(userId ?? "") });
          } catch (error) {
            if (error instanceof ApiError && error.code === "invalid_transition") {
              void ride.refetch();
              Alert.alert(t.ride.cancelFailed, t.ride.cancelTooLate);
            } else {
              Alert.alert(t.ride.cancelFailed, error instanceof Error ? error.message : String(error));
            }
          } finally {
            setCancelling(false);
          }
        },
      },
    ]);
  };

  return (
    <RideLayout
      onBack={goHome}
      map={
        data
          ? {
              pickup: { latitude: data.pickup.lat, longitude: data.pickup.lon },
              dropoff: { latitude: data.dropoff.lat, longitude: data.dropoff.lon },
              driver:
                driverShared && live.driver
                  ? { latitude: live.driver.latitude, longitude: live.driver.longitude, headingDeg: live.driver.headingDeg, stale }
                  : null,
              showNearbyDrivers: SEARCHING_STATES.has(data.state),
            }
          : { showNearbyDrivers: false }
      }
    >
      {!data ? (
        ride.isError ? (
          <View style={{ paddingVertical: 24, gap: 16 }}>
            <Text variant="body" tone="muted" align="center">
              {ride.error instanceof ApiError && ride.error.status === 404 ? t.ride.notFound : t.ride.unavailable}
            </Text>
            <Button title={t.common.retry} variant="secondary" onPress={() => void ride.refetch()} />
          </View>
        ) : (
          <View style={{ gap: 12, paddingVertical: 12 }} accessibilityLabel={t.common.loading}>
            <Skeleton width="55%" height={22} />
            <Skeleton width="85%" height={14} />
            <Skeleton height={6} />
          </View>
        )
      ) : (
        <>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
            <SearchPulse active={SEARCHING_STATES.has(data.state)} icon={terminal ? (data.state === "COMPLETED" ? "checkmark" : "close") : "car-sport"} />
            <View style={{ flex: 1 }}>
              <Text variant="title" accessibilityRole="header" accessibilityLiveRegion="polite">
                {t.ride.states[data.state].label}
              </Text>
              <Text variant="callout" tone="muted" style={{ marginTop: 2 }}>
                {t.ride.states[data.state].detail}
              </Text>
            </View>
          </View>

          {step !== null ? (
            <View style={{ marginTop: 18 }} accessibilityLabel={t.ride.steps[Math.min(step, 3)]}>
              <View style={{ flexDirection: "row", gap: 4 }}>
                {t.ride.steps.map((label, index) => (
                  <View
                    key={label}
                    style={{ flex: 1, height: 4, borderRadius: 2, backgroundColor: index <= step ? c.ink : c.border }}
                  />
                ))}
              </View>
              <View style={{ flexDirection: "row", marginTop: 6 }}>
                {t.ride.steps.map((label, index) => (
                  <Text key={label} variant="micro" tone={index <= step ? "default" : "subtle"} numberOfLines={1} style={{ flex: 1 }}>
                    {label}
                  </Text>
                ))}
              </View>
            </View>
          ) : null}

          {driverShared ? (
            <View
              accessibilityLiveRegion="polite"
              style={{
                marginTop: 16,
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                alignSelf: "flex-start",
                paddingHorizontal: 12,
                paddingVertical: 8,
                borderRadius: radius.pill,
                backgroundColor: stale ? c.warningSoft : c.successSoft,
              }}
            >
              <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: stale ? c.warning : c.success }} />
              <Text variant="caption" tone={stale ? "warning" : "success"}>
                {!live.driver ? t.ride.waitingLocation : stale ? t.ride.stale : t.ride.live(Math.max(0, Math.round((fixAge ?? 0) / 1000)))}
              </Text>
            </View>
          ) : null}

          {!terminal && !live.live ? (
            <Text variant="caption" tone="muted" style={{ marginTop: 10 }}>
              {t.ride.reconnecting}
            </Text>
          ) : null}

          <View style={{ marginTop: 18, flexDirection: "row", gap: 12 }}>
            <View style={{ alignItems: "center", paddingTop: 6 }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
              <View style={{ width: 10, height: 10, borderRadius: 5, borderWidth: 2.5, borderColor: c.ink }} />
              <View style={{ width: 2, flex: 1, minHeight: 18, backgroundColor: c.borderStrong, marginVertical: 3 }} />
              <View style={{ width: 10, height: 10, backgroundColor: c.ink }} />
            </View>
            <View style={{ flex: 1, gap: 14 }}>
              <View>
                <Text variant="caption" tone="muted">
                  {t.ride.pickup}
                </Text>
                <Text variant="callout" numberOfLines={2}>
                  {placeLabel(data.pickup)}
                </Text>
              </View>
              <View>
                <Text variant="caption" tone="muted">
                  {t.ride.dropoff}
                </Text>
                <Text variant="bodyStrong" numberOfLines={2}>
                  {placeLabel(data.dropoff)}
                </Text>
              </View>
            </View>
          </View>

          <View style={{ marginTop: 16 }}>
            <Row label={t.ride.fare} value={format.money(data.amountMinor, data.currency)} />
            <Row label={t.ride.payment} value={t.payment.states[payment]} tone={PAYMENT_TONE[payment] ?? "muted"} last />
          </View>

          {RIDER_CANCELLABLE.has(data.state) ? (
            <Button
              title={cancelling ? t.ride.cancelling : t.ride.cancel}
              variant="danger"
              loading={cancelling}
              onPress={cancel}
              style={{ marginTop: 20 }}
            />
          ) : terminal ? (
            <Button title={t.ride.backHome} onPress={goHome} style={{ marginTop: 20 }} />
          ) : null}
        </>
      )}
    </RideLayout>
  );
};

export default RideTracking;
