import { StripeProvider } from "@stripe/stripe-react-native";
import { Stack } from "expo-router";

import { useMe } from "@/lib/api";
import { config } from "@/lib/config";
import { RealtimeProvider } from "@/lib/realtime";
import { useTheme } from "@/lib/theme";

const Layout = () => {
  const { c } = useTheme();
  // Registers the signed-in user with the identity service; renders nothing.
  useMe();

  return (
    <StripeProvider publishableKey={config.stripePublishableKey} merchantIdentifier="merchant.com.uber" urlScheme="uberclonemobile">
      <RealtimeProvider>
        <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: c.bg } }}>
          <Stack.Screen name="(tabs)" />
          <Stack.Screen name="find-ride" options={{ animation: "fade_from_bottom" }} />
          <Stack.Screen name="confirm-ride" />
          <Stack.Screen name="ride/[rideId]" />
          <Stack.Screen name="payment-methods" />
          <Stack.Screen name="edit-profile" />
        </Stack>
      </RealtimeProvider>
    </StripeProvider>
  );
};

export default Layout;
