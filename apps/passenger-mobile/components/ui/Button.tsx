import { ActivityIndicator, type StyleProp, View, type ViewStyle } from "react-native";

import { radius, useTheme } from "@/lib/theme";

import Icon, { type IconName } from "./Icon";
import PressableScale from "./PressableScale";
import Text from "./Text";

export interface ButtonProps {
  title: string;
  onPress?: () => void;
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "lg" | "md";
  icon?: IconName;
  /** Custom leading element (e.g. a brand logo) instead of an icon. */
  leading?: React.ReactNode;
  loading?: boolean;
  disabled?: boolean;
  /** Keep the button content-sized instead of filling its row. */
  inline?: boolean;
  haptic?: boolean;
  /** Fixed colours for buttons on photography, where theme colours do not apply. */
  colors?: { bg: string; fg: string; border?: string };
  accessibilityHint?: string;
  style?: StyleProp<ViewStyle>;
}

const Button = ({
  title,
  onPress,
  variant = "primary",
  size = "lg",
  icon,
  leading,
  loading,
  disabled,
  inline,
  haptic,
  colors,
  accessibilityHint,
  style,
}: ButtonProps) => {
  const { c } = useTheme();
  const inactive = disabled || loading;

  const themed = {
    primary: { bg: c.ink, fg: c.bg, border: c.ink },
    secondary: { bg: c.surface, fg: c.ink, border: c.borderStrong },
    ghost: { bg: "transparent", fg: c.ink, border: "transparent" },
    danger: { bg: c.dangerSoft, fg: c.danger, border: c.dangerSoft },
  }[variant];
  // A distinct muted fill (not opacity) so a disabled action reads as unavailable in both themes.
  const muted = variant === "ghost" ? { bg: "transparent", fg: c.inkSubtle, border: "transparent" } : { bg: c.surfaceAlt, fg: c.inkSubtle, border: c.border };
  const palette = disabled && !loading ? muted : colors ? { border: colors.bg, ...colors } : themed;

  return (
    <PressableScale
      onPress={onPress}
      disabled={inactive}
      haptic={haptic}
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: !!inactive, busy: !!loading }}
      style={[
        {
          minHeight: size === "lg" ? 54 : 46,
          paddingHorizontal: size === "lg" ? 22 : 18,
          borderRadius: radius.md,
          backgroundColor: palette.bg,
          borderWidth: variant === "secondary" || colors?.border ? 1 : 0,
          borderColor: palette.border,
          alignItems: "center",
          justifyContent: "center",
          alignSelf: inline ? "flex-start" : "stretch",
        },
        style,
      ]}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        {loading ? (
          <ActivityIndicator size="small" color={palette.fg} />
        ) : leading ? (
          leading
        ) : icon ? (
          <Icon name={icon} size={20} color={palette.fg} />
        ) : null}
        <Text variant={size === "lg" ? "bodyStrong" : "label"} style={{ color: palette.fg }} numberOfLines={1}>
          {title}
        </Text>
      </View>
    </PressableScale>
  );
};

export default Button;
