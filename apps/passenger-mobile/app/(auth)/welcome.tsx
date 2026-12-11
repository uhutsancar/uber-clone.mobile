import { LinearGradient } from "expo-linear-gradient";
import { router } from "expo-router";
import { Image, Pressable, StatusBar, useWindowDimensions, View } from "react-native";
import Animated, {
  interpolate,
  type SharedValue,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import Logo from "@/components/brand/Logo";
import Button from "@/components/ui/Button";
import Text from "@/components/ui/Text";
import { images } from "@/constants";
import { useT } from "@/lib/i18n";
import { maxContentWidth, radius } from "@/lib/theme";
import { usePreferences } from "@/store/preferences";

const photos = [images.onboardingArrive, images.onboardingRelax, images.onboardingNight];

const Dot = ({ index, progress }: { index: number; progress: SharedValue<number> }) => {
  const style = useAnimatedStyle(() => ({
    opacity: interpolate(Math.abs(progress.value - index), [0, 1], [1, 0.35], "clamp"),
  }));
  return <Animated.View style={[{ width: 24, height: 4, borderRadius: 2, backgroundColor: "#FFFFFF" }, style]} />;
};

const LanguageToggle = () => {
  const language = usePreferences((state) => state.language);
  const setLanguage = usePreferences((state) => state.setLanguage);
  const t = useT();
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={t.onboarding.language}
      style={{ flexDirection: "row", padding: 3, borderRadius: radius.pill, backgroundColor: "rgba(255,255,255,0.16)" }}
    >
      {(["tr", "en"] as const).map((code) => {
        const selected = code === language;
        return (
          <Pressable
            key={code}
            onPress={() => setLanguage(code)}
            accessibilityRole="radio"
            accessibilityState={{ checked: selected }}
            accessibilityLabel={code === "tr" ? "Türkçe" : "English"}
            style={{
              minWidth: 44,
              minHeight: 36,
              paddingHorizontal: 12,
              borderRadius: radius.pill,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: selected ? "#FFFFFF" : "transparent",
            }}
          >
            <Text variant="label" style={{ color: selected ? "#0F1115" : "#FFFFFF" }}>
              {code.toUpperCase()}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
};

const Welcome = () => {
  const t = useT();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const progress = useSharedValue(0);
  const compact = height < 700;

  const onScroll = useAnimatedScrollHandler((event) => {
    progress.value = event.contentOffset.x / Math.max(1, width);
  });

  // The fixed actions at the bottom; slide text sits above them.
  const actionsHeight = 54 * 2 + 12 + Math.max(insets.bottom, 20) + 20;

  return (
    <View style={{ flex: 1, backgroundColor: "#0B0D10" }}>
      <StatusBar barStyle="light-content" />
      <Animated.FlatList
        data={t.onboarding.slides}
        keyExtractor={(_, index) => String(index)}
        horizontal
        pagingEnabled
        bounces={false}
        showsHorizontalScrollIndicator={false}
        onScroll={onScroll}
        scrollEventThrottle={16}
        renderItem={({ item, index }) => (
          <View style={{ width, height }}>
            <Image source={photos[index]} style={{ position: "absolute", width, height }} resizeMode="cover" accessibilityIgnoresInvertColors />
            <LinearGradient
              colors={["rgba(11,13,16,0.55)", "rgba(11,13,16,0)", "rgba(11,13,16,0.35)", "rgba(11,13,16,0.94)"]}
              locations={[0, 0.22, 0.48, 0.78]}
              style={{ position: "absolute", width, height }}
            />
            <View
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: actionsHeight + 36,
                paddingHorizontal: 24,
                width: "100%",
                maxWidth: maxContentWidth + 48,
                alignSelf: "center",
              }}
            >
              <Text variant="display" style={{ color: "#FFFFFF", fontSize: compact ? 28 : 34, lineHeight: compact ? 34 : 40 }} accessibilityRole="header">
                {item.title}
              </Text>
              <Text variant="body" style={{ color: "rgba(255,255,255,0.82)", marginTop: 12, maxWidth: 420 }}>
                {item.body}
              </Text>
            </View>
          </View>
        )}
      />

      <View
        pointerEvents="box-none"
        style={{
          position: "absolute",
          top: insets.top + 12,
          left: 24,
          right: 24,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <Logo size={34} inverse />
        <LanguageToggle />
      </View>

      <View
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          paddingHorizontal: 24,
          paddingBottom: Math.max(insets.bottom, 20),
          width: "100%",
          maxWidth: maxContentWidth + 48,
          alignSelf: "center",
        }}
      >
        <View style={{ flexDirection: "row", gap: 6, marginBottom: 20 }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          {photos.map((_, index) => (
            <Dot key={index} index={index} progress={progress} />
          ))}
        </View>
        <Button
          title={t.onboarding.createAccount}
          onPress={() => router.push("/(auth)/sign-up")}
          haptic
          colors={{ bg: "#FFFFFF", fg: "#0F1115" }}
        />
        <Button
          title={t.onboarding.signIn}
          onPress={() => router.push("/(auth)/sign-in")}
          colors={{ bg: "transparent", fg: "#FFFFFF", border: "rgba(255,255,255,0.36)" }}
          style={{ marginTop: 12 }}
        />
      </View>
    </View>
  );
};

export default Welcome;
