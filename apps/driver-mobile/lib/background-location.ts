import Constants, { ExecutionEnvironment } from "expo-constants";
import * as Location from "expo-location";
import * as TaskManager from "expo-task-manager";

import type { DeviceFix } from "@/lib/gps-buffer";

const TASK = "driver-background-location";

/**
 * Background location needs a development or store build: Expo Go cannot run
 * a location task (Android) or declare the background mode. There the app
 * shares GPS only while it is open, and says so.
 */
export const backgroundLocationSupported = Constants.executionEnvironment !== ExecutionEnvironment.StoreClient;

export const toDeviceFix = (location: Location.LocationObject): DeviceFix => ({
  timestamp: location.timestamp,
  latitude: location.coords.latitude,
  longitude: location.coords.longitude,
  accuracy: location.coords.accuracy,
  speed: location.coords.speed,
  heading: location.coords.heading,
  mocked: location.mocked === true,
});

let sink: ((fixes: DeviceFix[]) => void) | null = null;

/** Where background fixes go: the uploader of the current online session (null drops them). */
export const setBackgroundSink = (next: ((fixes: DeviceFix[]) => void) | null) => {
  sink = next;
};

if (backgroundLocationSupported) {
  // Must be defined at module load, before the OS delivers the first batch.
  TaskManager.defineTask<{ locations: Location.LocationObject[] }>(TASK, async ({ data, error }) => {
    if (error || !data) return;
    sink?.(data.locations.map(toDeviceFix));
  });
}

/**
 * Starts OS location updates that continue in the background (Android shows a
 * foreground-service notification while online). Returns false when not
 * supported or not permitted; the caller then uses foreground updates.
 */
export async function startBackgroundUpdates(): Promise<boolean> {
  if (!backgroundLocationSupported) return false;
  const permission = await Location.requestBackgroundPermissionsAsync();
  if (permission.status !== "granted") return false;
  if (await Location.hasStartedLocationUpdatesAsync(TASK)) return true;
  await Location.startLocationUpdatesAsync(TASK, {
    accuracy: Location.Accuracy.High,
    timeInterval: 3_000,
    distanceInterval: 0,
    pausesUpdatesAutomatically: false,
    activityType: Location.ActivityType.AutomotiveNavigation,
    showsBackgroundLocationIndicator: true,
    foregroundService: {
      notificationTitle: "You are online",
      notificationBody: "Sharing your location with dispatch and your rider.",
    },
  });
  return true;
}

export async function stopBackgroundUpdates() {
  if (!backgroundLocationSupported) return;
  if (await Location.hasStartedLocationUpdatesAsync(TASK)) await Location.stopLocationUpdatesAsync(TASK);
}
