import { useAuth } from "@clerk/clerk-expo";
import {
  DriverOfferClosedEventSchema,
  DriverOfferEventSchema,
  LocationBatchResultSchema,
  RideStateEventSchema,
  SOCKET_EVENTS,
  type LocationBatch,
  type LocationBatchResult,
} from "@uber-clone/contracts";
import { createContext, useContext, useEffect, useEffectEvent, useMemo, useState, type ReactNode } from "react";
import { AppState } from "react-native";
import { io, type Socket } from "socket.io-client";

import { api, sessionToken } from "@/lib/api";
import { config } from "@/lib/config";

type Realtime = { socket: Socket | null; connected: boolean };

const RealtimeContext = createContext<Realtime>({ socket: null, connected: false });

/**
 * One Socket.IO connection per signed-in driver. Every (re)connect presents a
 * fresh single-use ticket from the gateway (never the Clerk token); the server
 * puts the socket in this driver's room, where offers arrive. The session is
 * extended with a new ticket when the server says it is expiring.
 */
export function RealtimeProvider({ children }: { children: ReactNode }) {
  const { isSignedIn, userId, getToken } = useAuth();
  const [connected, setConnected] = useState(false);
  const ticket = useEffectEvent(async () => (await api.realtimeTicket(await sessionToken(getToken))).ticket);

  const enabled = Boolean(isSignedIn && userId && config.realtimeUrl && config.apiBaseUrl);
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

export const useRealtime = () => useContext(RealtimeContext);

/**
 * Offer and ride signals for this driver. They only say that something
 * changed: the handlers refetch the authoritative offer or ride from the
 * gateway (the socket payload carries no fencing token). While a ride is
 * active its room is joined, so a rider cancel arrives at once.
 */
export function useDriverSignals(activeRideId: string | null, onOfferChanged: () => void, onRideChanged: () => void) {
  const { socket } = useRealtime();
  const offerChanged = useEffectEvent(onOfferChanged);
  const rideChanged = useEffectEvent(onRideChanged);

  useEffect(() => {
    if (!socket) return;
    const onOffer = (raw: unknown) => {
      if (DriverOfferEventSchema.safeParse(raw).success) offerChanged();
    };
    const onClosed = (raw: unknown) => {
      if (!DriverOfferClosedEventSchema.safeParse(raw).success) return;
      offerChanged();
      rideChanged();
    };
    // Reconnected: anything may have happened meanwhile.
    const onConnect = () => {
      offerChanged();
      rideChanged();
    };
    socket.on(SOCKET_EVENTS.driverOffer, onOffer);
    socket.on(SOCKET_EVENTS.driverOfferClosed, onClosed);
    socket.on("connect", onConnect);
    return () => {
      socket.off(SOCKET_EVENTS.driverOffer, onOffer);
      socket.off(SOCKET_EVENTS.driverOfferClosed, onClosed);
      socket.off("connect", onConnect);
    };
  }, [socket]);

  useEffect(() => {
    if (!socket || !activeRideId) return;
    const subscribe = () => {
      socket.timeout(10_000).emit(SOCKET_EVENTS.rideSubscribe, { rideId: activeRideId }, (error: unknown, ack?: { ok?: boolean }) => {
        if (!error && ack?.ok) rideChanged();
      });
    };
    const onState = (raw: unknown) => {
      const event = RideStateEventSchema.safeParse(raw);
      if (event.success && event.data.rideId === activeRideId) rideChanged();
    };
    socket.on("connect", subscribe);
    socket.on(SOCKET_EVENTS.rideState, onState);
    if (socket.connected) subscribe();
    return () => {
      socket.off("connect", subscribe);
      socket.off(SOCKET_EVENTS.rideState, onState);
      if (socket.connected) socket.emit(SOCKET_EVENTS.rideUnsubscribe, { rideId: activeRideId }, () => undefined);
    };
  }, [socket, activeRideId]);
}

/** Error of a GPS frame the realtime service answered with a code (for example session_mismatch). */
export class FrameRejectedError extends Error {
  constructor(readonly code: string) {
    super(`Location frame rejected: ${code}`);
  }
}

/**
 * Sends a GPS batch over the socket and waits for the broker acknowledgement
 * relayed by the realtime service. Throws when the socket is down or does not
 * answer, so the caller can fall back to HTTP.
 */
export async function sendLocationFrame(socket: Socket, batch: LocationBatch): Promise<LocationBatchResult> {
  if (!socket.connected) throw new Error("Realtime is not connected");
  const ack = (await socket.timeout(8_000).emitWithAck(SOCKET_EVENTS.driverLocation, batch)) as { ok?: boolean; code?: string; result?: unknown };
  if (!ack?.ok) throw new FrameRejectedError(ack?.code ?? "telemetry_unavailable");
  return LocationBatchResultSchema.parse(ack.result);
}
