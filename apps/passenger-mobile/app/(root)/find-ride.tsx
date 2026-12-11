import { router } from "expo-router";
import { useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, TextInput, type TextInputInstance, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { SafeAreaView } from "react-native-safe-area-context";

import EmptyState from "@/components/ui/EmptyState";
import Icon from "@/components/ui/Icon";
import IconButton from "@/components/ui/IconButton";
import ListRow from "@/components/ui/ListRow";
import Text from "@/components/ui/Text";
import { useMyRides } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { newSessionToken, type PlacePrediction, placeDetails, usePlaceSearch } from "@/lib/places";
import { font, maxContentWidth, radius, useTheme } from "@/lib/theme";
import { recentDestinations, splitAddress } from "@/lib/utils";
import { useLocationStore } from "@/store";

type Field = "from" | "to";
type Place = { latitude: number; longitude: number; address: string };

type Row =
  | { kind: "current"; place: Place }
  | { kind: "recent"; place: Place }
  | { kind: "prediction"; prediction: PlacePrediction };

const FindRide = () => {
  const { c } = useTheme();
  const t = useT();
  const store = useLocationStore();
  const fromRef = useRef<TextInputInstance>(null);
  const toRef = useRef<TextInputInstance>(null);

  const [field, setField] = useState<Field>("to");
  const [fromText, setFromText] = useState(store.userAddress ?? "");
  const [toText, setToText] = useState("");
  const [sessionToken, setSessionToken] = useState(newSessionToken);
  const [resolving, setResolving] = useState(false);
  const [detailsError, setDetailsError] = useState(false);

  const query = field === "from" ? (fromText === store.userAddress ? "" : fromText) : toText;
  const bias =
    store.currentLatitude != null && store.currentLongitude != null
      ? { latitude: store.currentLatitude, longitude: store.currentLongitude }
      : null;
  const search = usePlaceSearch(query, { language: t.locale.slice(0, 2), sessionToken, bias });
  const history = useMyRides(10);

  const rows = useMemo<Row[]>(() => {
    if (query.trim().length >= 2) return search.results.map((prediction) => ({ kind: "prediction", prediction }));
    const list: Row[] = [];
    if (field === "from" && store.currentLatitude != null && store.currentLongitude != null) {
      list.push({
        kind: "current",
        place: { latitude: store.currentLatitude, longitude: store.currentLongitude, address: store.currentAddress ?? t.search.currentLocation },
      });
    }
    for (const place of recentDestinations(history.data?.pages[0]?.items, 5)) list.push({ kind: "recent", place });
    return list;
  }, [query, search.results, field, store.currentLatitude, store.currentLongitude, store.currentAddress, history.data, t]);

  const choose = (target: Field, place: Place) => {
    setDetailsError(false);
    if (target === "from") {
      store.setUserLocation(place);
      setFromText(place.address);
      if (store.destinationLatitude == null || !toText) {
        setField("to");
        toRef.current?.focus();
        return;
      }
    } else {
      store.setDestinationLocation(place);
      setToText(place.address);
    }
    if (store.userLatitude != null || target === "from") {
      router.push("/(root)/confirm-ride");
    } else {
      setField("from");
      fromRef.current?.focus();
    }
  };

  const select = async (row: Row) => {
    if (row.kind !== "prediction") return choose(field, row.place);
    setResolving(true);
    try {
      const place = await placeDetails(row.prediction, { language: t.locale.slice(0, 2), sessionToken });
      choose(field, place);
    } catch (error) {
      console.warn("Place details failed:", error instanceof Error ? error.message : error);
      setDetailsError(true);
    } finally {
      setResolving(false);
      // A session ends with its details call; the next search starts a new one.
      setSessionToken(newSessionToken());
    }
  };

  const swap = () => {
    if (store.userLatitude == null || store.destinationLatitude == null) return;
    const pickup = { latitude: store.userLatitude, longitude: store.userLongitude!, address: store.userAddress ?? "" };
    const dropoff = { latitude: store.destinationLatitude, longitude: store.destinationLongitude!, address: store.destinationAddress ?? "" };
    store.setUserLocation(dropoff);
    store.setDestinationLocation(pickup);
    setFromText(dropoff.address);
    setToText(pickup.address);
  };

  const input = (which: Field) => {
    const focused = field === which;
    const value = which === "from" ? fromText : toText;
    const setValue = which === "from" ? setFromText : setToText;
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          minHeight: 48,
          borderRadius: radius.sm,
          backgroundColor: focused ? c.sunken : "transparent",
          paddingLeft: 12,
        }}
      >
        <TextInput
          ref={which === "from" ? fromRef : toRef}
          value={value}
          onChangeText={setValue}
          onFocus={() => setField(which)}
          autoFocus={which === "to"}
          // Android leaves an unfocused field scrolled to its end; show the start of the address instead.
          selection={focused ? undefined : { start: 0, end: 0 }}
          placeholder={which === "from" ? t.search.fromPlaceholder : t.search.toPlaceholder}
          placeholderTextColor={c.inkSubtle}
          selectionColor={`${c.brand}40`}
          selectionHandleColor={c.brand}
          cursorColor={c.brand}
          accessibilityLabel={which === "from" ? t.search.from : t.search.to}
          returnKeyType="search"
          autoCorrect={false}
          maxFontSizeMultiplier={1.4}
          style={{ flex: 1, minHeight: 48, color: c.ink, fontFamily: which === "to" ? font.semibold : font.medium, fontSize: 16 }}
        />
        {focused && value ? (
          <Pressable
            onPress={() => setValue("")}
            accessibilityRole="button"
            accessibilityLabel={t.search.clear}
            style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
          >
            <Icon name="close-circle" size={18} color={c.inkSubtle} />
          </Pressable>
        ) : null}
      </View>
    );
  };

  const renderRow = ({ item, index }: { item: Row; index: number }) => {
    const last = index === rows.length - 1;
    if (item.kind === "current")
      return <ListRow icon="navigate" title={t.search.currentLocation} subtitle={item.place.address} onPress={() => select(item)} divider={!last} />;
    if (item.kind === "recent") {
      const { title, subtitle } = splitAddress(item.place.address);
      return <ListRow icon="time-outline" title={title} subtitle={subtitle} onPress={() => select(item)} divider={!last} />;
    }
    return (
      <ListRow
        icon="location-outline"
        title={item.prediction.title}
        subtitle={item.prediction.subtitle}
        onPress={() => select(item)}
        divider={!last}
      />
    );
  };

  const typing = query.trim().length >= 2;

  return (
    <SafeAreaView edges={["top", "left", "right"]} style={{ flex: 1, backgroundColor: c.bg }}>
      <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
        <View style={{ width: "100%", maxWidth: maxContentWidth, alignSelf: "center", paddingHorizontal: 16, paddingTop: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 12 }}>
            <IconButton icon="arrow-back" label={t.common.back} variant="plain" size={44} onPress={() => router.back()} />
            <Text variant="headline" accessibilityRole="header" style={{ flex: 1 }}>
              {t.search.title}
            </Text>
          </View>

          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              backgroundColor: c.surface,
              borderRadius: radius.lg,
              borderWidth: 1,
              borderColor: c.border,
              padding: 8,
            }}
          >
            <View style={{ width: 28, alignItems: "center" }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
              <View style={{ width: 10, height: 10, borderRadius: 5, borderWidth: 2.5, borderColor: c.ink }} />
              <View style={{ width: 2, height: 30, backgroundColor: c.borderStrong, marginVertical: 4 }} />
              <View style={{ width: 10, height: 10, backgroundColor: c.ink }} />
            </View>
            <View style={{ flex: 1, gap: 4 }}>
              {input("from")}
              {input("to")}
            </View>
            <IconButton icon="swap-vertical" label={t.search.swap} variant="plain" size={44} onPress={swap} style={{ marginLeft: 6 }} />
          </View>

          {detailsError ? (
            <Text variant="caption" tone="danger" accessibilityLiveRegion="polite" style={{ paddingTop: 12, paddingHorizontal: 4 }}>
              {t.search.unavailable}
            </Text>
          ) : null}
          {search.loading || resolving ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 14, paddingHorizontal: 4 }}>
              <ActivityIndicator size="small" color={c.inkMuted} />
              <Text variant="caption" tone="muted">
                {t.search.searching}
              </Text>
            </View>
          ) : null}
        </View>

        <FlatList
          data={rows}
          keyExtractor={(item, index) =>
            item.kind === "prediction" ? item.prediction.placeId : `${item.kind}-${item.place.latitude},${item.place.longitude}-${index}`
          }
          renderItem={renderRow}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          style={{ flex: 1 }}
          contentContainerStyle={{ width: "100%", maxWidth: maxContentWidth, alignSelf: "center", paddingTop: 8, paddingBottom: 24 }}
          ListHeaderComponent={
            !typing && rows.some((row) => row.kind === "recent") ? (
              <Text variant="label" tone="muted" style={{ paddingHorizontal: 20, paddingTop: 8, paddingBottom: 4 }}>
                {t.search.recent}
              </Text>
            ) : undefined
          }
          ListEmptyComponent={
            search.error ? (
              <EmptyState icon="cloud-offline-outline" title={t.search.unavailable} compact />
            ) : typing && !search.loading ? (
              <EmptyState icon="search-outline" title={t.search.noResults} compact />
            ) : undefined
          }
        />
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
};

export default FindRide;
