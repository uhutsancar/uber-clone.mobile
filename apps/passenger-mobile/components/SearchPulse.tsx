import { useEffect } from "react";
import { View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";

import Icon, { type IconName } from "@/components/ui/Icon";
import { useTheme } from "@/lib/theme";

/** A ring that keeps expanding from the icon while the platform searches; still when the search is over. */
const SearchPulse = ({ active, icon = "car-sport", size = 52 }: { active: boolean; icon?: IconName; size?: number }) => {
  const { c } = useTheme();
  const reduceMotion = useReducedMotion();
  const progress = useSharedValue(0);

  useEffect(() => {
    if (!active || reduceMotion) {
      cancelAnimation(progress);
      progress.value = 0;
      return;
    }
    progress.value = withRepeat(withTiming(1, { duration: 1600, easing: Easing.out(Easing.cubic) }), -1, false);
    return () => cancelAnimation(progress);
  }, [active, reduceMotion, progress]);

  const ring = useAnimatedStyle(() => ({
    opacity: active && !reduceMotion ? 0.5 * (1 - progress.value) : 0,
    transform: [{ scale: 1 + progress.value * 0.9 }],
  }));

  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <Animated.View style={[{ position: "absolute", width: size, height: size, borderRadius: size / 2, backgroundColor: c.brand }, ring]} />
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: active ? c.brandSoft : c.sunken,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Icon name={icon} size={size * 0.48} color={active ? c.brand : c.ink} />
      </View>
    </View>
  );
};

export default SearchPulse;
