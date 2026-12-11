import { router } from "expo-router";
import { useMemo, useState } from "react";
import { ActivityIndicator, FlatList, RefreshControl, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import ActivityChart, { type ChartPoint } from "@/components/ActivityChart";
import RideCard from "@/components/RideCard";
import EmptyState from "@/components/ui/EmptyState";
import Segmented from "@/components/ui/Segmented";
import Skeleton from "@/components/ui/Skeleton";
import Text from "@/components/ui/Text";
import { useMyRides, useRideStats } from "@/lib/api";
import { useFormat, useT } from "@/lib/i18n";
import { maxContentWidth, radius, useTheme } from "@/lib/theme";

import type { RideDetails, RideStats } from "@uber-clone/contracts";

type Item = { type: "month"; key: string; title: string } | { type: "ride"; key: string; ride: RideDetails };

/** The currency the rider spent most in; the chart and totals use it. */
const mainCurrency = (stats: RideStats | undefined) => {
  const totals = new Map<string, number>();
  for (const month of stats?.months ?? []) for (const s of month.spent) totals.set(s.currency, (totals.get(s.currency) ?? 0) + s.amountMinor);
  return [...totals.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};

const monthDate = (month: string) => new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1);

const Rides = () => {
  const { c } = useTheme();
  const t = useT();
  const format = useFormat();
  const [metric, setMetric] = useState<"trips" | "spend">("trips");
  const rides = useMyRides(10);
  const stats = useRideStats(6);

  const items = useMemo<Item[]>(() => {
    const list: Item[] = [];
    let current = "";
    for (const ride of rides.data?.pages.flatMap((page) => page.items) ?? []) {
      const created = new Date(ride.createdAt);
      const key = `${created.getFullYear()}-${created.getMonth()}`;
      if (key !== current) {
        current = key;
        list.push({ type: "month", key: `m-${key}`, title: format.monthYear(created) });
      }
      list.push({ type: "ride", key: ride.rideId, ride });
    }
    return list;
  }, [rides.data, format]);

  const currency = mainCurrency(stats.data);
  const spentIn = (month: RideStats["months"][number]) => month.spent.find((s) => s.currency === currency)?.amountMinor ?? 0;
  const points: ChartPoint[] = (stats.data?.months ?? []).map((month) => {
    const value = metric === "trips" ? month.trips : spentIn(month);
    return {
      key: month.month,
      label: format.monthShort(monthDate(month.month)),
      value,
      display: metric === "trips" ? String(value) : currency ? format.moneyShort(value, currency) : "",
    };
  });
  const thisMonth = stats.data?.months.at(-1);
  const hasAny = (stats.data?.months ?? []).some((month) => month.trips > 0);

  const header = (
    <View style={{ paddingHorizontal: 20 }}>
      <Text variant="title" accessibilityRole="header" style={{ marginTop: 12, marginBottom: 16 }}>
        {t.rides.title}
      </Text>

      {stats.isLoading ? (
        <View style={{ gap: 12, padding: 16, borderRadius: radius.lg, backgroundColor: c.surface, borderWidth: 1, borderColor: c.border }}>
          <Skeleton width="40%" height={14} />
          <Skeleton width="60%" height={28} />
          <Skeleton height={120} />
        </View>
      ) : stats.data && hasAny ? (
        <View style={{ padding: 16, borderRadius: radius.lg, backgroundColor: c.surface, borderWidth: 1, borderColor: c.border }}>
          <View style={{ flexDirection: "row", gap: 24 }}>
            <View style={{ flex: 1 }}>
              <Text variant="caption" tone="muted">
                {t.rides.thisMonth}
              </Text>
              <Text variant="title" numeric style={{ marginTop: 2 }}>
                {t.rides.trips(thisMonth?.trips ?? 0)}
              </Text>
            </View>
            {currency ? (
              <View style={{ flex: 1 }}>
                <Text variant="caption" tone="muted">
                  {t.rides.spent}
                </Text>
                <Text variant="title" numeric style={{ marginTop: 2 }}>
                  {format.moneyShort(thisMonth ? spentIn(thisMonth) : 0, currency)}
                </Text>
              </View>
            ) : null}
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 20, marginBottom: 16, gap: 12 }}>
            <Text variant="label" tone="muted">
              {t.rides.last6}
            </Text>
            {currency ? (
              <View style={{ width: 190 }}>
                <Segmented
                  accessibilityLabel={t.rides.last6}
                  value={metric}
                  onChange={setMetric}
                  options={[
                    { value: "trips", label: t.rides.chartTrips },
                    { value: "spend", label: t.rides.chartSpend },
                  ]}
                />
              </View>
            ) : null}
          </View>
          <ActivityChart points={points} accessibilityLabel={`${t.rides.last6}, ${metric === "trips" ? t.rides.chartTrips : t.rides.chartSpend}`} />
        </View>
      ) : stats.isError && items.length > 0 ? (
        <Text variant="caption" tone="muted">
          {t.rides.statsUnavailable}
        </Text>
      ) : null}
    </View>
  );

  return (
    <SafeAreaView edges={["top", "left", "right"]} style={{ flex: 1, backgroundColor: c.bg }}>
      <FlatList
        data={items}
        keyExtractor={(item) => item.key}
        renderItem={({ item }) =>
          item.type === "month" ? (
            <Text variant="label" tone="muted" accessibilityRole="header" style={{ paddingHorizontal: 20, paddingTop: 24, paddingBottom: 4 }}>
              {item.title}
            </Text>
          ) : (
            <RideCard ride={item.ride} />
          )
        }
        ListHeaderComponent={header}
        ListEmptyComponent={
          rides.isLoading ? (
            <View style={{ padding: 20, gap: 18 }}>
              {[0, 1, 2].map((index) => (
                <View key={index} style={{ flexDirection: "row", gap: 14, alignItems: "center" }}>
                  <Skeleton width={56} height={56} radius={14} />
                  <View style={{ flex: 1, gap: 8 }}>
                    <Skeleton width="70%" height={14} />
                    <Skeleton width="40%" height={12} />
                  </View>
                </View>
              ))}
            </View>
          ) : rides.isError ? (
            <EmptyState icon="cloud-offline-outline" title={t.rides.unavailable} action={{ title: t.common.retry, onPress: () => void rides.refetch() }} />
          ) : (
            <EmptyState
              icon="car-outline"
              title={t.rides.empty}
              body={t.rides.emptyBody}
              action={{ title: t.rides.bookFirst, onPress: () => router.push("/(root)/find-ride") }}
            />
          )
        }
        onEndReached={() => {
          if (rides.hasNextPage && !rides.isFetchingNextPage) void rides.fetchNextPage();
        }}
        onEndReachedThreshold={0.5}
        refreshControl={
          <RefreshControl
            refreshing={rides.isRefetching && !rides.isFetchingNextPage}
            onRefresh={() => {
              void rides.refetch();
              void stats.refetch();
            }}
            tintColor={c.inkMuted}
            colors={[c.brand]}
            progressBackgroundColor={c.surface}
          />
        }
        ListFooterComponent={rides.isFetchingNextPage ? <ActivityIndicator style={{ paddingVertical: 16 }} color={c.inkMuted} /> : undefined}
        contentContainerStyle={{ width: "100%", maxWidth: maxContentWidth + 40, alignSelf: "center", paddingBottom: 32 }}
      />
    </SafeAreaView>
  );
};

export default Rides;
