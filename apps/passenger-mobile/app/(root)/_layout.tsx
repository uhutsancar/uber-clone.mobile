import { Stack } from "expo-router";

import { useMe } from "@/lib/api";

const Layout = () => {
  // Registers the signed-in user with the identity service; renders nothing.
  useMe();

  return (
    <Stack>
      <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
      <Stack.Screen name="find-ride" options={{ headerShown: false }} />
      <Stack.Screen name="confirm-ride" options={{ headerShown: false }} />
      <Stack.Screen name="book-ride" options={{ headerShown: false }} />
    </Stack>
  );
};

export default Layout;
