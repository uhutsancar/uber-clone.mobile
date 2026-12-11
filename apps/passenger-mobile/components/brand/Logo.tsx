import { View } from "react-native";
import Svg, { Circle, Path, Rect } from "react-native-svg";

import Text from "@/components/ui/Text";
import { useTheme } from "@/lib/theme";

/**
 * The Ryde mark: an "R" whose leg is a route ending at a destination point.
 * `inverse` draws it for dark photography (white tile, ink letter).
 */
export const LogoMark = ({ size = 40, inverse }: { size?: number; inverse?: boolean }) => {
  const { c } = useTheme();
  const tile = inverse ? "#FFFFFF" : c.ink;
  const stroke = inverse ? "#0F1115" : c.bg;
  return (
    <Svg width={size} height={size} viewBox="0 0 48 48" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Rect width={48} height={48} rx={14} fill={tile} />
      <Path
        d="M16 35V13.5h8.6a6.6 6.6 0 0 1 0 13.2H16"
        stroke={stroke}
        strokeWidth={4.2}
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
      <Path d="M23.6 26.7 29 32.4" stroke={stroke} strokeWidth={4.2} strokeLinecap="round" fill="none" />
      <Circle cx={33.4} cy={36.2} r={3.1} fill={c.brand} />
    </Svg>
  );
};

const Logo = ({ size = 40, inverse }: { size?: number; inverse?: boolean }) => (
  <View accessibilityRole="image" accessibilityLabel="Ryde" style={{ flexDirection: "row", alignItems: "center", gap: size * 0.28 }}>
    <LogoMark size={size} inverse={inverse} />
    <Text
      variant="title"
      style={{ fontSize: size * 0.62, lineHeight: size * 0.8, letterSpacing: -0.6, fontFamily: "Jakarta-ExtraBold", ...(inverse ? { color: "#FFFFFF" } : null) }}
    >
      Ryde
    </Text>
  </View>
);

export default Logo;
