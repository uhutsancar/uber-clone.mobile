import { useEffect } from "react";
import { View } from "react-native";
import Animated, { Easing, useAnimatedStyle, useReducedMotion, useSharedValue, withDelay, withTiming } from "react-native-reanimated";

import Text from "@/components/ui/Text";
import { useTheme } from "@/lib/theme";

export interface ChartPoint {
  key: string;
  label: string;
  value: number;
  /** Text above the bar (formatted value); omitted for zero. */
  display: string;
}

const CHART_HEIGHT = 120;

const Bar = ({ ratio, highlight, index }: { ratio: number; highlight: boolean; index: number }) => {
  const { c } = useTheme();
  const reduceMotion = useReducedMotion();
  const grow = useSharedValue(reduceMotion ? 1 : 0);

  useEffect(() => {
    if (reduceMotion) {
      grow.value = 1;
      return;
    }
    grow.value = 0;
    grow.value = withDelay(index * 40, withTiming(1, { duration: 520, easing: Easing.out(Easing.cubic) }));
  }, [ratio, index, reduceMotion, grow]);

  // Bars grow from the baseline: scaleY with the origin at the bottom edge.
  const style = useAnimatedStyle(() => ({ transform: [{ scaleY: grow.value }] }));
  const height = Math.max(4, ratio * CHART_HEIGHT);

  return (
    <Animated.View
      style={[
        { height, width: "100%", maxWidth: 34, borderRadius: 8, backgroundColor: highlight ? c.ink : c.borderStrong, transformOrigin: "bottom" },
        style,
      ]}
    />
  );
};

/** Monthly bars, the current month emphasised. Values are always printed, so the chart never relies on bar length alone. */
const ActivityChart = ({ points, accessibilityLabel }: { points: ChartPoint[]; accessibilityLabel: string }) => {
  const max = Math.max(1, ...points.map((point) => point.value));
  return (
    <View accessible accessibilityLabel={`${accessibilityLabel}: ${points.map((p) => `${p.label} ${p.display || 0}`).join(", ")}`}>
      <View style={{ flexDirection: "row", alignItems: "flex-end", height: CHART_HEIGHT + 22, gap: 10 }}>
        {points.map((point, index) => (
          <View key={point.key} style={{ flex: 1, alignItems: "center", justifyContent: "flex-end", height: "100%" }}>
            <Text variant="micro" tone={index === points.length - 1 ? "default" : "muted"} numberOfLines={1} numeric style={{ marginBottom: 6 }}>
              {point.value > 0 ? point.display : ""}
            </Text>
            <Bar ratio={point.value / max} highlight={index === points.length - 1} index={index} />
          </View>
        ))}
      </View>
      <View style={{ flexDirection: "row", gap: 10, marginTop: 8 }}>
        {points.map((point, index) => (
          <Text key={point.key} variant="caption" tone={index === points.length - 1 ? "default" : "muted"} align="center" numberOfLines={1} style={{ flex: 1 }}>
            {point.label}
          </Text>
        ))}
      </View>
    </View>
  );
};

export default ActivityChart;
