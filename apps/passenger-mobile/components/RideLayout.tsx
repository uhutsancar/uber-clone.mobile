import BottomSheet, { BottomSheetScrollView } from "@gorhom/bottom-sheet";
import { router } from "expo-router";
import React, { useState } from "react";
import { useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import IconButton from "@/components/ui/IconButton";
import { useT } from "@/lib/i18n";
import { maxContentWidth, radius, useTheme } from "@/lib/theme";
import { MapProps } from "@/types/type";

import Map from "./Map";

/** gorhom handle: 10 + 4 + 10 (padding and indicator). */
const HANDLE_HEIGHT = 24;

/**
 * Full-screen map with a sheet sized to its content (capped), so the route is
 * always framed in the part of the map the sheet leaves visible.
 */
const RideLayout = ({
  children,
  map,
  onBack,
  maxHeightRatio = 0.82,
}: {
  children: React.ReactNode;
  map?: MapProps;
  /** Defaults to going back one screen. */
  onBack?: () => void;
  maxHeightRatio?: number;
}) => {
  const { c, elevation } = useTheme();
  const t = useT();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  // Measured from the content: onChange does not fire when a dynamically sized sheet grows in place.
  const [contentHeight, setContentHeight] = useState(0);
  const maxSheet = height * maxHeightRatio;
  const sheetHeight = contentHeight ? Math.min(contentHeight + HANDLE_HEIGHT, maxSheet) : 0;
  const wide = width >= 700;

  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <Map {...map} bottomInset={sheetHeight} topInset={insets.top + 56} />

      <IconButton
        icon="arrow-back"
        label={t.common.back}
        onPress={onBack ?? (() => (router.canGoBack() ? router.back() : router.replace("/(root)/(tabs)/home")))}
        style={{ position: "absolute", top: insets.top + 8, left: 16 }}
      />

      <BottomSheet
        enableDynamicSizing
        maxDynamicContentSize={maxSheet}
        topInset={insets.top}
        enablePanDownToClose={false}
        keyboardBehavior="interactive"
        android_keyboardInputMode="adjustResize"
        backgroundStyle={{ backgroundColor: c.surface, borderRadius: radius.xl }}
        handleIndicatorStyle={{ backgroundColor: c.borderStrong, width: 40 }}
        style={[
          elevation(2),
          wide ? { maxWidth: maxContentWidth, width: "100%", alignSelf: "center", marginHorizontal: (width - maxContentWidth) / 2 } : null,
        ]}
      >
        <BottomSheetScrollView keyboardShouldPersistTaps="handled">
          <View
            onLayout={(event) => setContentHeight(Math.round(event.nativeEvent.layout.height))}
            style={{ paddingHorizontal: 20, paddingTop: 4, paddingBottom: insets.bottom + 20 }}
          >
            {children}
          </View>
        </BottomSheetScrollView>
      </BottomSheet>
    </View>
  );
};

export default RideLayout;
