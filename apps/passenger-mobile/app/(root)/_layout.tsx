import { Stack } from "expo-router";

import { useMe } from "@/lib/api";
import { RealtimeProvider } from "@/lib/realtime";

const Layout = () => {
  // Registers the signed-in user with the identity service; renders nothing.
  useMe();

  return (
    <RealtimeProvider>
      <Stack>
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="find-ride" options={{ headerShown: false }} />
        <Stack.Screen name="confirm-ride" options={{ headerShown: false }} />
        <Stack.Screen name="book-ride" options={{ headerShown: false }} />
        <Stack.Screen name="ride/[rideId]" options={{ headerShown: false }} />
      </Stack>
    </RealtimeProvider>
  );
};

export default Layout;
