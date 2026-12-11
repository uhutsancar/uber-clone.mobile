import BottomSheet, {
  BottomSheetScrollView,
  BottomSheetView,
} from "@gorhom/bottom-sheet";
import { router } from "expo-router";
import React, { useRef } from "react";
import { Image, Text, TouchableOpacity, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { icons } from "@/constants";
import { MapProps } from "@/types/type";

import Map from "./Map";

const RideLayout = ({
  title,
  children,
  snapPoints,
  index,
  scrollable = false,
  map,
  onBack,
}: {
  title: string;
  children: React.ReactNode;
  snapPoints?: string[];
  index?: number;
  scrollable?: boolean;
  map?: MapProps;
  /** Defaults to going back one screen. */
  onBack?: () => void;
}) => {
  const bottomSheetRef = useRef<BottomSheet>(null);
  const insets = useSafeAreaInsets();

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <View className="flex-1 bg-white">
        <View className="flex-1 bg-blue-500">
          <View
            className="absolute z-10 flex-row items-center px-5"
            style={{ top: insets.top + 12 }}
          >
            <TouchableOpacity
              onPress={onBack ?? (() => router.back())}
              accessibilityRole="button"
              accessibilityLabel="Go back"
              hitSlop={8}
            >
              <View className="h-11 w-11 items-center justify-center rounded-full bg-white">
                <Image
                  source={icons.backArrow}
                  resizeMode="contain"
                  className="h-6 w-6"
                />
              </View>
            </TouchableOpacity>
            <Text
              className="ml-4 flex-shrink text-xl font-JakartaSemiBold"
              numberOfLines={1}
            >
              {title || "Go Back"}
            </Text>
          </View>
          <Map {...map} />
        </View>

        <BottomSheet
          ref={bottomSheetRef}
          snapPoints={snapPoints || ["40%", "70%"]}
          index={index ?? 0}
          enableDynamicSizing={false}
          keyboardBehavior="interactive"
          keyboardBlurBehavior="restore"
          enableBlurKeyboardOnGesture
          android_keyboardInputMode="adjustResize"
          topInset={insets.top}
        >
          {scrollable ? (
            <BottomSheetScrollView
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="interactive"
              contentContainerStyle={{
                paddingHorizontal: 20,
                paddingTop: 12,
                paddingBottom: insets.bottom + 24,
              }}
            >
              {children}
            </BottomSheetScrollView>
          ) : (
            <BottomSheetView
              style={{
                flex: 1,
                paddingHorizontal: 20,
                paddingTop: 12,
                paddingBottom: insets.bottom + 16,
              }}
            >
              {children}
            </BottomSheetView>
          )}
        </BottomSheet>
      </View>
    </GestureHandlerRootView>
  );
};

export default RideLayout;
