import * as Haptics from "expo-haptics";
import { useState } from "react";
import { Pressable, View } from "react-native";
import Animated, { useAnimatedStyle, useReducedMotion, withSpring } from "react-native-reanimated";

import { radius, useTheme } from "@/lib/theme";

import Text from "./Text";

interface SegmentedProps<T extends string> {
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  accessibilityLabel: string;
}

/** A segmented control whose thumb slides to the chosen option. */
const Segmented = <T extends string>({ options, value, onChange, accessibilityLabel }: SegmentedProps<T>) => {
  const { c } = useTheme();
  const reduceMotion = useReducedMotion();
  const [width, setWidth] = useState(0);
  const index = Math.max(0, options.findIndex((option) => option.value === value));
  const segment = width > 0 ? (width - 8) / options.length : 0;

  const thumbStyle = useAnimatedStyle(() => ({
    transform: [
      {
        translateX: reduceMotion
          ? index * segment
          : withSpring(index * segment, { damping: 26, stiffness: 320, mass: 0.8 }),
      },
    ],
  }));

  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={accessibilityLabel}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      style={{ flexDirection: "row", padding: 4, borderRadius: radius.md, backgroundColor: c.sunken }}
    >
      {segment > 0 ? (
        <Animated.View
          style={[
            {
              position: "absolute",
              top: 4,
              bottom: 4,
              left: 4,
              width: segment,
              borderRadius: radius.sm,
              backgroundColor: c.surface,
              // A border, not elevation: on Android elevation would draw the thumb over the labels.
              borderWidth: 1,
              borderColor: c.border,
            },
            thumbStyle,
          ]}
        />
      ) : null}
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value}
            onPress={() => {
              if (selected) return;
              void Haptics.selectionAsync();
              onChange(option.value);
            }}
            accessibilityRole="radio"
            accessibilityState={{ checked: selected }}
            accessibilityLabel={option.label}
            style={{ flex: 1, minHeight: 40, alignItems: "center", justifyContent: "center", paddingHorizontal: 6 }}
          >
            <Text variant="label" tone={selected ? "default" : "muted"} numberOfLines={1}>
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
};

export default Segmented;
