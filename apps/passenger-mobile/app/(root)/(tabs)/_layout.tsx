import { Tabs } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";


import Icon, { type IconName } from "@/components/ui/Icon";
import { useT } from "@/lib/i18n";
import { font, useTheme } from "@/lib/theme";

import type { ColorValue } from "react-native";

export const unstable_settings = { anchor: "home" };

const tabIcon = (outline: IconName, filled: IconName) => {
  const TabIcon = ({ focused, color }: { focused: boolean; color: ColorValue }) => (
    <Icon name={focused ? filled : outline} size={24} color={typeof color === "string" ? color : undefined} />
  );
  return TabIcon;
};

export default function Layout() {
  const insets = useSafeAreaInsets();
  const { c } = useTheme();
  const t = useT();

  return (
    <Tabs
      // Back from another tab returns to the anchor (home).
      backBehavior="initialRoute"
      screenOptions={{
        headerShown: false,
        tabBarHideOnKeyboard: true,
        tabBarActiveTintColor: c.ink,
        tabBarInactiveTintColor: c.inkSubtle,
        tabBarLabelStyle: { fontFamily: font.semibold, fontSize: 11, marginTop: 2 },
        tabBarAllowFontScaling: false,
        sceneStyle: { backgroundColor: c.bg },
        tabBarStyle: {
          backgroundColor: c.surface,
          borderTopColor: c.border,
          borderTopWidth: 1,
          elevation: 0,
          height: 58 + insets.bottom,
          paddingTop: 6,
          paddingBottom: Math.max(insets.bottom, 8),
        },
        tabBarItemStyle: { minHeight: 48 },
      }}
    >
      <Tabs.Screen name="home" options={{ title: t.tabs.home, tabBarIcon: tabIcon("map-outline", "map") }} />
      <Tabs.Screen name="rides" options={{ title: t.tabs.rides, tabBarIcon: tabIcon("time-outline", "time") }} />
      <Tabs.Screen name="profile" options={{ title: t.tabs.account, tabBarIcon: tabIcon("person-circle-outline", "person-circle") }} />
    </Tabs>
  );
}
