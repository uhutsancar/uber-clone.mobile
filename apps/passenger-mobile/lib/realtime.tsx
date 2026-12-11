import { useAuth } from "@clerk/clerk-expo";
import {
  DriverLocationEventSchema,
  LocationStaleEventSchema,
  PaymentStatusEventSchema,
  RideStateEventSchema,
  SOCKET_EVENTS,
} from "@uber-clone/contracts";
import { createContext, useContext, useEffect, useEffectEvent, useMemo, useState, type ReactNode } from "react";
import { AppState } from "react-native";
import { io, type Socket } from "socket.io-client";

import { api, sessionToken } from "@/lib/api";
import { config } from "@/lib/config";

type Realtime = { socket: Socket | null; connected: boolean };

const RealtimeContext = createContext<Realtime>({ socket: null, connected: false });

/**
 * One Socket.IO connection per signed-in rider. Every (re)connect presents a
 * fresh single-use ticket from the gateway (never the Clerk token), and the
 * session is extended with a new ticket when the server says it is expiring.
 * Without EXPO_PUBLIC_REALTIME_URL nothing connects and screens poll instead.
 */
export function RealtimeProvider({ children }: { children: ReactNode }) {
  const { isSignedIn, userId, getToken } = useAuth();
  const [connected, setConnected] = useState(false);
  const ticket = useEffectEvent(async () => (await api.realtimeTicket(await sessionToken(getToken))).ticket);

  const enabled = Boolean(isSignedIn && userId && config.realtimeUrl && config.apiBaseUrl);
  // Created without connecting; the effect below owns the connection. One socket per account.
  const socket = useMemo(
    () =>
      enabled && userId
        ? io(config.realtimeUrl, {
            transports: ["websocket"],
            autoConnect: false,
            reconnectionDelay: 1_000,
            reconnectionDelayMax: 15_000,
          })
        : null,
    [enabled, userId],
  );

  useEffect(() => {
    if (!socket) return;
    socket.auth = (send) => {
      ticket().then(
        (value) => send({ ticket: value }),
        () => send({}),
      );
    };

    // Socket.IO retries dropped transports by itself, but not a refused handshake
    // or a server-side disconnect (expired session, replaced socket): back off and retry.
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 2_000;
    const reconnectLater = () => {
      clearTimeout(retry);
      retry = setTimeout(() => socket.connect(), delay);
      delay = Math.min(delay * 2, 60_000);
    };
    const onConnect = () => {
      delay = 2_000;
      setConnected(true);
    };
    const onDisconnect = (reason: Socket.DisconnectReason) => {
      setConnected(false);
      if (reason === "io server disconnect") reconnectLater();
    };
    const onConnectError = () => {
      setConnected(false);
      if (!socket.active) reconnectLater();
    };
    const onExpiring = () => {
      ticket().then(
        (value) => socket.emit(SOCKET_EVENTS.authRefresh, { ticket: value }, () => undefined),
        () => undefined,
      );
    };

    socket.on("connect", onConnect);
    socket.on("disconnect", onDisconnect);
    socket.on("connect_error", onConnectError);
    socket.on(SOCKET_EVENTS.sessionExpiring, onExpiring);
    // The OS closes sockets of a backgrounded app; reconnect as soon as it is back.
    const appState = AppState.addEventListener("change", (next) => {
      if (next === "active" && !socket.connected) socket.connect();
    });
    socket.connect();

    return () => {
      clearTimeout(retry);
      appState.remove();
      socket.off("connect", onConnect);
      socket.off("disconnect", onDisconnect);
      socket.off("connect_error", onConnectError);
      socket.off(SOCKET_EVENTS.sessionExpiring, onExpiring);
      socket.disconnect();
    };
  }, [socket]);

  const value = useMemo(() => ({ socket, connected: Boolean(socket) && connected }), [socket, connected]);
  return <RealtimeContext.Provider value={value}>{children}</RealtimeContext.Provider>;
}

export type LiveDriverLocation = {
  latitude: number;
  longitude: number;
  headingDeg: number | null;
  observedAt: string;
};

type LiveState = { rideId: string; driver: LiveDriverLocation | null; stale: boolean; subscribed: boolean };

/**
 * Live updates for one ride: joins its room (the realtime service checks that
 * this rider is a participant), calls `onChange` whenever the ride or its
 * payment moved so the screen refetches the authoritative state, and tracks the
 * assigned driver's position. Fixes are ordered by (session generation,
 * sequence); an older or repeated fix never moves the marker backwards.
 */
export function useRideLive(rideId: string | undefined, onChange: () => void) {
  const { socket, connected } = useContext(RealtimeContext);
  const changed = useEffectEvent(onChange);
  const [live, setLive] = useState<LiveState | null>(null);

  useEffect(() => {
    if (!socket || !rideId) return;
    let last = { generation: 0, sequence: -1 };
    const patch = (next: Partial<LiveState>) =>
      setLive((current) => ({ ...(current?.rideId === rideId ? current : { rideId, driver: null, stale: false, subscribed: false }), ...next }));

    const subscribe = () => {
      socket.timeout(10_000).emit(SOCKET_EVENTS.rideSubscribe, { rideId }, (error: unknown, ack?: { ok?: boolean }) => {
        const ok = !error && ack?.ok === true;
        patch({ subscribed: ok });
        // The snapshot may be newer than the screen (events missed while offline).
        if (ok) changed();
      });
    };
    const onRideOrPayment = (raw: unknown) => {
      const event = RideStateEventSchema.safeParse(raw);
      const payment = event.success ? null : PaymentStatusEventSchema.safeParse(raw);
      const id = event.success ? event.data.rideId : payment?.success ? payment.data.rideId : null;
      if (id === rideId) changed();
    };
    const onLocation = (raw: unknown) => {
      const parsed = DriverLocationEventSchema.safeParse(raw);
      if (!parsed.success || parsed.data.rideId !== rideId) return;
      const fix = parsed.data;
      const newer = fix.sessionGeneration > last.generation || (fix.sessionGeneration === last.generation && fix.sequence > last.sequence);
      if (!newer) return;
      last = { generation: fix.sessionGeneration, sequence: fix.sequence };
      patch({ driver: { latitude: fix.lat, longitude: fix.lon, headingDeg: fix.headingDeg, observedAt: fix.observedAt }, stale: false });
    };
    const onStale = (raw: unknown) => {
      const parsed = LocationStaleEventSchema.safeParse(raw);
      if (parsed.success && parsed.data.rideId === rideId) patch({ stale: true });
    };
    const onDisconnect = () => patch({ subscribed: false });

    socket.on("connect", subscribe);
    socket.on("disconnect", onDisconnect);
    socket.on(SOCKET_EVENTS.rideState, onRideOrPayment);
    socket.on(SOCKET_EVENTS.paymentStatus, onRideOrPayment);
    socket.on(SOCKET_EVENTS.driverLocation, onLocation);
    socket.on(SOCKET_EVENTS.locationStale, onStale);
    if (socket.connected) subscribe();

    return () => {
      socket.off("connect", subscribe);
      socket.off("disconnect", onDisconnect);
      socket.off(SOCKET_EVENTS.rideState, onRideOrPayment);
      socket.off(SOCKET_EVENTS.paymentStatus, onRideOrPayment);
      socket.off(SOCKET_EVENTS.driverLocation, onLocation);
      socket.off(SOCKET_EVENTS.locationStale, onStale);
      if (socket.connected) socket.emit(SOCKET_EVENTS.rideUnsubscribe, { rideId }, () => undefined);
    };
  }, [socket, rideId]);

  const current = live?.rideId === rideId ? live : null;
  return {
    driver: current?.driver ?? null,
    stale: current?.stale ?? false,
    live: connected && (current?.subscribed ?? false),
  };
}
