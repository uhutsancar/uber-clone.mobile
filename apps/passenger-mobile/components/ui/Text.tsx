import { Text as RNText, type TextProps } from "react-native";

import { type Palette, type TypeVariant, type as typeScale, useTheme } from "@/lib/theme";

export type Tone = "default" | "muted" | "subtle" | "brand" | "danger" | "success" | "warning" | "inverse" | "onBrand";

const toneColor = (c: Palette, tone: Tone) =>
  ({
    default: c.ink,
    muted: c.inkMuted,
    subtle: c.inkSubtle,
    brand: c.brand,
    danger: c.danger,
    success: c.success,
    warning: c.warning,
    inverse: c.bg,
    onBrand: c.onBrand,
  })[tone];

export interface AppTextProps extends TextProps {
  variant?: TypeVariant;
  tone?: Tone;
  /** Tabular figures for prices, times and counts. */
  numeric?: boolean;
  align?: "left" | "center" | "right";
}

const Text = ({ variant = "body", tone = "default", numeric, align, style, ...props }: AppTextProps) => {
  const { c } = useTheme();
  return (
    <RNText
      // Large accessibility sizes still scale, but never past what the layouts are built for.
      maxFontSizeMultiplier={variant === "display" || variant === "title" ? 1.25 : 1.5}
      {...props}
      style={[
        typeScale[variant],
        { color: toneColor(c, tone) },
        numeric && { fontVariant: ["tabular-nums"] },
        align && { textAlign: align },
        style,
      ]}
    />
  );
};

export default Text;
