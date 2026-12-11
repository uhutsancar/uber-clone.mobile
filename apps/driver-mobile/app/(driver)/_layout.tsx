import { useAuth } from "@clerk/clerk-expo";
import { Redirect, Tabs } from "expo-router";
import { Image, ImageSourcePropType, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { icons } from "@/constants";
import { DriverProvider } from "@/lib/driver-state";
import { RealtimeProvider } from "@/lib/realtime";

const TabIcon = ({ source, focused }: { source: ImageSourcePropType; focused: boolean }) => (
  <View className={`h-12 w-12 items-center justify-center rounded-full ${focused ? "bg-general-400" : ""}`}>
    <Image source={source} tintColor="white" resizeMode="contain" className="h-7 w-7" />
  </View>
);

export default function Layout() {
  const insets = useSafeAreaInsets();
  const { isSignedIn } = useAuth();
  if (!isSignedIn) return <Redirect href="/(auth)/sign-in" />;

  return (
    <RealtimeProvider>
      <DriverProvider>
        <Tabs
          screenOptions={{
            headerShown: false,
            tabBarShowLabel: false,
            tabBarHideOnKeyboard: true,
            tabBarStyle: {
              alignItems: "center",
              backgroundColor: "#333333",
              borderTopLeftRadius: 28,
              borderTopRightRadius: 28,
              borderTopWidth: 0,
              elevation: 12,
              height: 64 + insets.bottom,
              paddingBottom: Math.max(insets.bottom, 8),
              paddingTop: 6,
            },
            tabBarItemStyle: { minHeight: 48 },
          }}
        >
          <Tabs.Screen
            name="drive"
            options={{ title: "Drive", tabBarIcon: ({ focused }) => <TabIcon source={icons.home} focused={focused} /> }}
          />
          <Tabs.Screen
            name="trips"
            options={{ title: "Trips", tabBarIcon: ({ focused }) => <TabIcon source={icons.list} focused={focused} /> }}
          />
        </Tabs>
      </DriverProvider>
    </RealtimeProvider>
  );
}
