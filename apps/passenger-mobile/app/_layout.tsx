import { ClerkLoaded, ClerkProvider } from "@clerk/clerk-expo";
import { QueryClientProvider } from "@tanstack/react-query";
import { useFonts } from "expo-font";
import { Stack } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { useEffect, useSyncExternalStore } from "react";
import "react-native-reanimated";
import { LogBox } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { queryClient } from "@/lib/api";
import { tokenCache } from "@/lib/auth";
import { config } from "@/lib/config";
import { ThemeProvider, useTheme } from "@/lib/theme";
import { usePreferences } from "@/store/preferences";

// Prevent the splash screen from auto-hiding before asset loading is complete.
SplashScreen.preventAutoHideAsync();

LogBox.ignoreLogs(["Clerk:"]);

/** Stored theme and language are read before the first frame, so a dark-mode user never sees a light flash. */
const subscribeHydration = (onChange: () => void) => usePreferences.persist.onFinishHydration(onChange);
const usePreferencesHydrated = () => useSyncExternalStore(subscribeHydration, usePreferences.persist.hasHydrated);

const RootStack = () => {
  const { c } = useTheme();
  return (
    <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: c.bg } }}>
      <Stack.Screen name="index" />
      <Stack.Screen name="(auth)" />
      <Stack.Screen name="(root)" />
      <Stack.Screen name="+not-found" />
    </Stack>
  );
};

export default function RootLayout() {
  const [fontsLoaded] = useFonts({
    "Jakarta-Bold": require("../assets/fonts/PlusJakartaSans-Bold.ttf"),
    "Jakarta-ExtraBold": require("../assets/fonts/PlusJakartaSans-ExtraBold.ttf"),
    "Jakarta-Medium": require("../assets/fonts/PlusJakartaSans-Medium.ttf"),
    Jakarta: require("../assets/fonts/PlusJakartaSans-Regular.ttf"),
    "Jakarta-SemiBold": require("../assets/fonts/PlusJakartaSans-SemiBold.ttf"),
  });
  const hydrated = usePreferencesHydrated();
  const ready = fontsLoaded && hydrated;

  useEffect(() => {
    if (ready) SplashScreen.hideAsync();
  }, [ready]);

  if (!ready) return null;

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <KeyboardProvider statusBarTranslucent navigationBarTranslucent>
          <ThemeProvider>
            {/* Telemetry off: its flush scheduler calls cancelIdleCallback(Number(handle)), which throws on the RN new architecture. */}
            <ClerkProvider tokenCache={tokenCache} publishableKey={config.clerkPublishableKey} telemetry={false}>
              <QueryClientProvider client={queryClient}>
                <ClerkLoaded>
                  <RootStack />
                </ClerkLoaded>
              </QueryClientProvider>
            </ClerkProvider>
          </ThemeProvider>
        </KeyboardProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
