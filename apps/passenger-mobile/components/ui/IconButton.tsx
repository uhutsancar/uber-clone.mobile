import { type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "@/lib/theme";

import Icon, { type IconName } from "./Icon";
import PressableScale from "./PressableScale";

interface IconButtonProps {
  icon: IconName;
  label: string;
  onPress: () => void;
  /** floating: raised surface over the map. plain: flat, inside content. */
  variant?: "floating" | "plain";
  size?: number;
  style?: StyleProp<ViewStyle>;
}

const IconButton = ({ icon, label, onPress, variant = "floating", size = 46, style }: IconButtonProps) => {
  const { c, elevation, scheme } = useTheme();
  // Shadows disappear on a dark map: dark mode lifts the button with a lighter fill and a hairline.
  const lifted = variant === "floating" && scheme === "dark";
  return (
    <PressableScale
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={size < 44 ? (44 - size) / 2 : 0}
      style={[
        {
          width: size,
          height: size,
          borderRadius: size / 2,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: lifted ? c.surfaceAlt : variant === "floating" ? c.surface : c.sunken,
          borderWidth: lifted ? 1 : 0,
          borderColor: c.borderStrong,
        },
        variant === "floating" && elevation(2),
        style,
      ]}
    >
      <Icon name={icon} size={22} />
    </PressableScale>
  );
};

export default IconButton;
