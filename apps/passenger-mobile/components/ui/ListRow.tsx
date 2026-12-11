import { type ReactNode } from "react";
import { View } from "react-native";

import { useTheme } from "@/lib/theme";

import Icon, { type IconName } from "./Icon";
import PressableScale from "./PressableScale";
import Text, { type Tone } from "./Text";

export interface ListRowProps {
  title: string;
  subtitle?: string | null;
  icon?: IconName;
  /** Custom leading element instead of an icon. */
  leading?: ReactNode;
  /** Right side: text value, element, or a chevron when the row navigates. */
  value?: string;
  trailing?: ReactNode;
  chevron?: boolean;
  tone?: Tone;
  onPress?: () => void;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  /** Hairline under the row (inside a grouped section). */
  divider?: boolean;
}

const ListRow = ({
  title,
  subtitle,
  icon,
  leading,
  value,
  trailing,
  chevron,
  tone = "default",
  onPress,
  accessibilityLabel,
  accessibilityHint,
  divider,
}: ListRowProps) => {
  const { c } = useTheme();

  const content = (
    <View style={{ flexDirection: "row", alignItems: "center", minHeight: 60, paddingVertical: 10, gap: 14 }}>
      {leading ??
        (icon ? (
          <View
            style={{
              width: 40,
              height: 40,
              borderRadius: 20,
              backgroundColor: tone === "danger" ? c.dangerSoft : c.sunken,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name={icon} size={20} color={tone === "danger" ? c.danger : c.ink} />
          </View>
        ) : null)}
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text variant="bodyStrong" tone={tone} numberOfLines={1}>
          {title}
        </Text>
        {subtitle ? (
          <Text variant="caption" tone="muted" numberOfLines={2} style={{ marginTop: 2 }}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {value ? (
        <Text variant="callout" tone="muted" numberOfLines={1} style={{ maxWidth: "45%" }}>
          {value}
        </Text>
      ) : null}
      {trailing}
      {chevron ? <Icon name="chevron-forward" size={18} color={c.inkSubtle} /> : null}
    </View>
  );

  const body = (
    <View style={{ paddingHorizontal: 16 }}>
      {content}
      {divider ? <View style={{ height: 1, backgroundColor: c.border, marginLeft: icon || leading ? 54 : 0 }} /> : null}
    </View>
  );

  if (!onPress) return body;
  return (
    <PressableScale
      onPress={onPress}
      scaleTo={0.985}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? [title, subtitle, value].filter(Boolean).join(", ")}
      accessibilityHint={accessibilityHint}
    >
      {body}
    </PressableScale>
  );
};

export default ListRow;
