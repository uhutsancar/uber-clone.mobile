import { type ReactNode } from "react";
import { View } from "react-native";

import { radius, useTheme } from "@/lib/theme";

import Text from "./Text";

/** A titled group of rows on one surface (settings-style). */
const Section = ({ title, children, footer }: { title?: string; children: ReactNode; footer?: string }) => {
  const { c } = useTheme();
  return (
    <View style={{ marginTop: 28 }}>
      {title ? (
        <Text variant="label" tone="muted" accessibilityRole="header" style={{ marginBottom: 10, marginLeft: 4 }}>
          {title}
        </Text>
      ) : null}
      <View
        style={{
          backgroundColor: c.surface,
          borderRadius: radius.lg,
          borderWidth: 1,
          borderColor: c.border,
          overflow: "hidden",
        }}
      >
        {children}
      </View>
      {footer ? (
        <Text variant="caption" tone="muted" style={{ marginTop: 8, marginHorizontal: 4 }}>
          {footer}
        </Text>
      ) : null}
    </View>
  );
};

export default Section;
