import { ApiError } from "@uber-clone/api-client";
import { router } from "expo-router";
import { View } from "react-native";

import CardBrand, { cardTitle } from "@/components/CardBrand";
import RideLayout from "@/components/RideLayout";
import Button from "@/components/ui/Button";
import Icon from "@/components/ui/Icon";
import PressableScale from "@/components/ui/PressableScale";
import Skeleton from "@/components/ui/Skeleton";
import Text from "@/components/ui/Text";
import { useNearbyDrivers, useQuote, useSavedCards } from "@/lib/api";
import { config } from "@/lib/config";
import { type Dictionary, useFormat, useT } from "@/lib/i18n";
import { usePaymentFlow } from "@/lib/payment-flow";
import { radius, useTheme } from "@/lib/theme";
import { useTrip } from "@/lib/trip";
import { splitAddress } from "@/lib/utils";
import { NEW_CARD, useLocationStore, usePaymentChoice } from "@/store";

const quoteProblem = (error: unknown, t: Dictionary) => {
  if (error instanceof ApiError && error.status === 503) return t.confirm.pricingUnavailable;
  if (error instanceof ApiError && error.code === "route_not_found") return t.confirm.routeNotFound;
  if (error instanceof ApiError && error.code === "route_too_long") return t.confirm.routeTooLong;
  return t.confirm.priceFailed;
};

const ConfirmRide = () => {
  const { c } = useTheme();
  const t = useT();
  const format = useFormat();
  const trip = useTrip();
  const { userAddress, destinationAddress } = useLocationStore();
  // The price shown is the server quote that is booked: the app never computes a fare.
  const quote = useQuote(trip);
  const nearby = useNearbyDrivers(trip ? { lat: trip.pickup.lat, lon: trip.pickup.lon } : null);
  const nearbyCount = nearby.data ? (nearby.data.status === "ok" ? nearby.data.drivers.length : 0) : null;
  const outsideArea = nearby.data?.status === "outside_service_area";

  const cards = useSavedCards();
  const chosenId = usePaymentChoice((state) => state.cardId);
  const items = cards.data?.items ?? [];
  const card = chosenId === NEW_CARD ? null : (items.find((item) => item.id === chosenId) ?? items.find((item) => item.isDefault) ?? items[0] ?? null);

  const flow = usePaymentFlow({ quoteId: quote.data?.quoteId ?? null, cardId: card?.id ?? null, onQuoteExpired: () => void quote.refetch() });
  const price = quote.data ? format.money(quote.data.amountMinor, quote.data.currency) : undefined;
  // Server-priced surge, already part of the total: shown openly, never computed here.
  const surge =
    quote.data && quote.data.surgeMultiplier > 1
      ? t.confirm.surge(quote.data.surgeMultiplier.toLocaleString(t.locale, { minimumFractionDigits: 1, maximumFractionDigits: 2 }))
      : null;

  const problem = !config.apiBaseUrl
    ? t.confirm.notConfigured
    : !trip
      ? t.confirm.missingTrip
      : outsideArea
        ? t.confirm.outsideArea
        : quote.isError
          ? quoteProblem(quote.error, t)
          : null;

  const from = splitAddress(userAddress, t.search.currentLocation);
  const to = splitAddress(destinationAddress);

  return (
    <RideLayout map={{ routePolyline: quote.data?.route.polyline ?? null }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
        <Text variant="headline" accessibilityRole="header">
          {t.confirm.title}
        </Text>
        <Button title={t.confirm.edit} variant="ghost" size="md" inline onPress={() => router.back()} style={{ minHeight: 44, paddingHorizontal: 10 }} />
      </View>

      {/* Trip: pickup and destination with the same markers as the map. */}
      <View style={{ flexDirection: "row", gap: 12, marginBottom: 16 }}>
        <View style={{ alignItems: "center", paddingTop: 5 }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <View style={{ width: 10, height: 10, borderRadius: 5, borderWidth: 2.5, borderColor: c.ink }} />
          <View style={{ width: 2, flex: 1, minHeight: 16, backgroundColor: c.borderStrong, marginVertical: 3 }} />
          <View style={{ width: 10, height: 10, backgroundColor: c.ink }} />
        </View>
        <View style={{ flex: 1, gap: 12 }}>
          <Text variant="callout" numberOfLines={1} accessibilityLabel={`${t.ride.pickup}: ${userAddress ?? ""}`}>
            {from.title}
          </Text>
          <Text variant="bodyStrong" numberOfLines={1} accessibilityLabel={`${t.ride.dropoff}: ${destinationAddress ?? ""}`}>
            {to.title}
          </Text>
        </View>
      </View>

      {/* The one category the platform offers, with its server price. */}
      <View
        accessibilityRole="radio"
        accessibilityState={{ checked: true }}
        accessibilityLabel={[t.confirm.standard, price, surge, quote.data ? t.confirm.tripTime(format.duration(quote.data.durationSec)) : null, t.confirm.drivers(nearbyCount)]
          .filter(Boolean)
          .join(", ")}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 14,
          padding: 14,
          borderRadius: radius.lg,
          borderWidth: 1.5,
          borderColor: c.ink,
          backgroundColor: c.surface,
        }}
      >
        <View style={{ width: 52, height: 52, borderRadius: 26, backgroundColor: c.sunken, alignItems: "center", justifyContent: "center" }}>
          <Icon name="car-sport" size={26} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text variant="bodyStrong">{t.confirm.standard}</Text>
          <Text variant="caption" tone="muted" numberOfLines={2} style={{ marginTop: 2 }}>
            {[quote.data ? t.confirm.tripTime(format.duration(quote.data.durationSec)) : null, t.confirm.drivers(nearbyCount)].filter(Boolean).join(" · ")}
          </Text>
          {surge ? (
            <Text variant="caption" style={{ marginTop: 2, color: c.warning }}>
              {surge}
            </Text>
          ) : null}
        </View>
        {price ? (
          <Text variant="headline" numeric>
            {price}
          </Text>
        ) : quote.isFetching ? (
          <Skeleton width={64} height={18} />
        ) : null}
      </View>

      {problem ? (
        <View style={{ marginTop: 12, padding: 12, borderRadius: radius.md, backgroundColor: c.warningSoft, gap: 10 }}>
          <Text variant="callout" accessibilityLiveRegion="polite">
            {problem}
          </Text>
          {quote.isError ? <Button title={t.common.retry} variant="secondary" size="md" inline onPress={() => void quote.refetch()} /> : null}
        </View>
      ) : (
        <View style={{ flexDirection: "row", gap: 10, marginTop: 12, paddingHorizontal: 2 }}>
          <Icon name="shield-checkmark-outline" size={18} color={c.inkMuted} />
          <Text variant="caption" tone="muted" style={{ flex: 1 }}>
            {t.confirm.matchNote}
          </Text>
        </View>
      )}

      <PressableScale
        onPress={() => router.push({ pathname: "/(root)/payment-methods", params: { select: "1" } })}
        accessibilityRole="button"
        accessibilityLabel={`${t.confirm.payment}: ${card ? cardTitle(card) : t.cards.payAtCheckout}`}
        style={{
          marginTop: 16,
          minHeight: 56,
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          paddingVertical: 8,
          borderTopWidth: 1,
          borderTopColor: c.border,
        }}
      >
        <CardBrand brand={card?.brand} />
        <View style={{ flex: 1 }}>
          <Text variant="caption" tone="muted">
            {t.confirm.payment}
          </Text>
          <Text variant="bodyStrong" numberOfLines={1}>
            {card ? cardTitle(card) : t.cards.payAtCheckout}
          </Text>
        </View>
        <Icon name="chevron-forward" size={18} color={c.inkSubtle} />
      </PressableScale>

      <Button
        title={flow.phase === "booking" ? t.confirm.booking : flow.phase === "paying" ? t.confirm.paying : t.confirm.confirm(price)}
        onPress={flow.confirm}
        loading={flow.phase !== "idle"}
        disabled={!quote.data || !!problem}
        haptic
        style={{ marginTop: 12 }}
      />
    </RideLayout>
  );
};

export default ConfirmRide;
