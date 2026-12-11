import { useAuth } from "@clerk/clerk-expo";
import type { LocationBatch } from "@uber-clone/contracts";
import { uuid } from "expo";
import * as Location from "expo-location";
import { useEffect, useEffectEvent, useState } from "react";

import { api, sessionToken } from "@/lib/api";
import { setBackgroundSink, startBackgroundUpdates, stopBackgroundUpdates, toDeviceFix } from "@/lib/background-location";
import { GpsUploader, type UploaderStatus } from "@/lib/gps-buffer";
import { FrameRejectedError, sendLocationFrame, useRealtime } from "@/lib/realtime";

export type SharingState = UploaderStatus & { mode: "background" | "foreground" | "off"; permissionDenied: boolean };

const IDLE: SharingState = { pending: 0, lastAcceptedAt: null, lastError: null, mode: "off", permissionDenied: false };

/**
 * Shares the real device GPS for the current online session. Fixes go over the
 * realtime socket when it is up (the service relays the broker
 * acknowledgement), otherwise over HTTP; both use the same session and
 * sequence rules. When the session ends on the server, `onSessionLost` reloads
 * the driver profile.
 */
export function useLocationSharing(session: { sessionId: string; generation: number } | null, onSessionLost: () => void): SharingState {
  const { getToken } = useAuth();
  const { socket } = useRealtime();
  const [state, setState] = useState<SharingState>(IDLE);
  const lost = useEffectEvent(onSessionLost);
  const send = useEffectEvent(async (batch: LocationBatch) => {
    if (socket?.connected) {
      try {
        return await sendLocationFrame(socket, batch);
      } catch (error) {
        // A server answer (such as session_mismatch) is final; a dead socket falls back to HTTP.
        if (error instanceof FrameRejectedError && error.code !== "telemetry_unavailable") throw error;
      }
    }
    return api.uploadLocations(await sessionToken(getToken), batch);
  });

  const sessionId = session?.sessionId ?? null;
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    let watcher: Location.LocationSubscription | null = null;
    let mode: SharingState["mode"] = "off";
    const uploader = new GpsUploader({
      sessionId,
      send: (batch) => send(batch),
      onSessionLost: () => lost(),
      onStatus: (status) => {
        if (!cancelled) setState((current) => ({ ...current, ...status, mode }));
      },
      newId: () => uuid.v4(),
    });

    const begin = async () => {
      const foreground = await Location.requestForegroundPermissionsAsync();
      if (cancelled) return;
      if (foreground.status !== "granted") {
        setState({ ...IDLE, permissionDenied: true });
        return;
      }
      setBackgroundSink((fixes) => fixes.forEach((fix) => uploader.push(fix)));
      if (await startBackgroundUpdates().catch(() => false)) {
        mode = "background";
      } else {
        mode = "foreground";
        const subscription = await Location.watchPositionAsync(
          { accuracy: Location.Accuracy.High, timeInterval: 3_000, distanceInterval: 0 },
          (location) => uploader.push(toDeviceFix(location)),
        );
        if (cancelled) subscription.remove();
        else watcher = subscription;
      }
      if (!cancelled) setState((current) => ({ ...current, mode, permissionDenied: false }));
    };
    void begin();
    // Retries after a failed send even when no new fix arrives.
    const timer = setInterval(() => void uploader.flush(), 3_000);

    return () => {
      cancelled = true;
      clearInterval(timer);
      watcher?.remove();
      setBackgroundSink(null);
      void stopBackgroundUpdates().catch(() => undefined);
      uploader.stop();
      setState(IDLE);
    };
  }, [sessionId]);

  return state;
}
