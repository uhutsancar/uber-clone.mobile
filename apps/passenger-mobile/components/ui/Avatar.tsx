import { View } from "react-native";

import { useTheme } from "@/lib/theme";

import Text from "./Text";

/** Two letters from a full name, one from an email (its domain is not part of the person). */
export const initialsOf = (name: string | null | undefined, email: string | null | undefined) => {
  const words = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (words.length > 0) return (words.length > 1 ? words[0][0] + words[words.length - 1][0] : words[0].slice(0, 2)).toLocaleUpperCase();
  const local = (email ?? "").trim()[0];
  return local ? local.toLocaleUpperCase() : "?";
};

/** Initials on the brand tint; the app has no photo upload. */
const Avatar = ({ name, email, size = 64 }: { name?: string | null; email?: string | null; size?: number }) => {
  const { c } = useTheme();
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: c.brandSoft,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text variant={size >= 56 ? "title" : "label"} tone="brand" style={size >= 56 ? { fontSize: size * 0.36, lineHeight: size * 0.44 } : undefined}>
        {initialsOf(name, email)}
      </Text>
    </View>
  );
};

export default Avatar;
