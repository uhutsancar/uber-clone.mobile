import Ionicons from "@expo/vector-icons/Ionicons";

import { useTheme } from "@/lib/theme";

import type { ComponentProps } from "react";


export type IconName = ComponentProps<typeof Ionicons>["name"];

/** The app's one icon set (Ionicons). Decorative by default: the control around it carries the label. */
const Icon = ({ name, size = 22, color }: { name: IconName; size?: number; color?: string }) => {
  const { c } = useTheme();
  return <Ionicons name={name} size={size} color={color ?? c.ink} accessible={false} importantForAccessibility="no" />;
};

export default Icon;
