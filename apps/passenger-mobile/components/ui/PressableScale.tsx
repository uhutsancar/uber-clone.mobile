import * as Haptics from "expo-haptics";
import { Pressable, type PressableProps, type StyleProp, type ViewStyle } from "react-native";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from "react-native-reanimated";

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

export interface PressableScaleProps extends Omit<PressableProps, "style"> {
  style?: StyleProp<ViewStyle>;
  /** How far the surface sinks while pressed. */
  scaleTo?: number;
  haptic?: boolean;
}

/**
 * Press feedback that follows the finger: the surface sinks on press-in and
 * returns on release, on the UI thread. Reduced motion keeps only the opacity cue.
 */
const PressableScale = ({ scaleTo = 0.97, haptic, onPressIn, onPressOut, onPress, style, disabled, ...props }: PressableScaleProps) => {
  const reduceMotion = useReducedMotion();
  const pressed = useSharedValue(0);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: reduceMotion ? 1 - pressed.value * 0.25 : 1,
    transform: [{ scale: reduceMotion ? 1 : 1 - (1 - scaleTo) * pressed.value }],
  }));

  return (
    <AnimatedPressable
      {...props}
      disabled={disabled}
      onPressIn={(event) => {
        pressed.value = withTiming(1, { duration: 90 });
        onPressIn?.(event);
      }}
      onPressOut={(event) => {
        pressed.value = withTiming(0, { duration: 160 });
        onPressOut?.(event);
      }}
      onPress={(event) => {
        if (haptic) void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        onPress?.(event);
      }}
      style={[style, animatedStyle]}
    />
  );
};

export default PressableScale;
