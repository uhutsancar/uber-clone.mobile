/*
 * Public client configuration. Only EXPO_PUBLIC_* values belong here: they are
 * inlined into the app bundle at build time, so never put a secret in one.
 * Each variable must be read with a static `process.env.EXPO_PUBLIC_…` access
 * for Expo to inline it.
 */

const required = (name: string, value: string | undefined): string => {
  if (!value) {
    throw new Error(`Missing ${name}. Set it in apps/driver-mobile/.env (see .env.example).`);
  }
  return value;
};

export const config = {
  clerkPublishableKey: required(
    "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY",
    process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY,
  ),
  /** Origin of the API gateway (`/v1/*`), reachable from the device. Empty disables backend calls. */
  apiBaseUrl: process.env.EXPO_PUBLIC_API_BASE_URL ?? "",
  /** Origin of the realtime (Socket.IO) service. Empty: offers are polled and GPS goes over HTTP. */
  realtimeUrl: process.env.EXPO_PUBLIC_REALTIME_URL ?? "",
} as const;
