/*
 * Public client configuration. Only EXPO_PUBLIC_* values belong here: they are
 * inlined into the app bundle at build time, so never put a secret in one.
 * Each variable must be read with a static `process.env.EXPO_PUBLIC_…` access
 * for Expo to inline it.
 */

const required = (name: string, value: string | undefined): string => {
  if (!value) {
    throw new Error(`Missing ${name}. Set it in apps/passenger-mobile/.env (see .env.example).`);
  }
  return value;
};

export const config = {
  clerkPublishableKey: required(
    "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY",
    process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY,
  ),
  stripePublishableKey: process.env.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY ?? "",
  googleApiKey: process.env.EXPO_PUBLIC_GOOGLE_API_KEY ?? "",
  geoapifyApiKey: process.env.EXPO_PUBLIC_GEOAPIFY_API_KEY ?? "",
  /**
   * Origin of the API gateway (`/v1/*`), reachable from the device (LAN, TLS
   * tunnel or `adb reverse`). Empty disables the v1 calls.
   */
  apiBaseUrl: process.env.EXPO_PUBLIC_API_BASE_URL ?? "",
  /**
   * Origin of the realtime (Socket.IO) service. Empty disables live updates:
   * ride screens then refresh from the gateway on a timer instead.
   */
  realtimeUrl: process.env.EXPO_PUBLIC_REALTIME_URL ?? "",
} as const;
