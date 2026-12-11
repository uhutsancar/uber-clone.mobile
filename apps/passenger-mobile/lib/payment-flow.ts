import { useAuth } from "@clerk/clerk-expo";
import { ConfirmPaymentError, PaymentSheetError, useStripe } from "@stripe/stripe-react-native";
import { ApiError } from "@uber-clone/api-client";
import type { PaymentSession, PaymentStatus } from "@uber-clone/contracts";
import { uuid } from "expo";
import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { useRef, useState } from "react";
import { Alert } from "react-native";

import { api, sessionToken } from "@/lib/api";
import { type Dictionary, useT } from "@/lib/i18n";
import { useTheme } from "@/lib/theme";

/** Server states in which the card hold is in place (or the trip already paid). */
const HELD = new Set<PaymentStatus["state"]>(["AUTHORIZED", "CAPTURE_PENDING", "CAPTURED"]);
/** Server states that end the attempt: nothing is held. */
const CLOSED = new Set<PaymentStatus["state"]>(["CANCELLED", "CANCEL_PENDING", "FAILED", "REFUNDED"]);

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The ride's PaymentIntent; the server answers 202 while it is still being created. */
async function paymentSession(token: string, rideId: string, t: Dictionary): Promise<PaymentSession> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const result = await api.getPaymentSession(token, rideId);
    if (result.status === "ready") return result.session;
    await wait(Math.min(5, Math.max(1, result.retryAfterSeconds)) * 1000);
  }
  throw new Error(t.confirm.errors.preparing);
}

/** After confirmation: the server state decides, a webhook may arrive a little later than the sheet closes. */
async function settledStatus(token: string, rideId: string): Promise<PaymentStatus> {
  let status = await api.getPaymentStatus(token, rideId);
  for (let attempt = 0; attempt < 12 && !HELD.has(status.state) && !CLOSED.has(status.state); attempt++) {
    if (status.state === "CREATED" && status.lastErrorCode) break;
    await wait(1500);
    status = await api.getPaymentStatus(token, rideId);
  }
  return status;
}

function bookingError(error: unknown, t: Dictionary): [title: string, message: string] {
  const e = t.confirm.errors;
  if (!(error instanceof ApiError)) return [e.failed, error instanceof Error ? error.message : String(error)];
  switch (error.code) {
    case "dispatch_unavailable":
      return [e.noDrivers, error.message];
    case "active_ride_exists":
      return [e.rideInProgress, error.message];
    case "request_in_progress":
      return [e.stillBooking, e.stillBookingBody];
    default:
      return error.status === null ? [e.connection, e.connectionBody] : [e.failed, error.message];
  }
}

export type PaymentPhase = "idle" | "booking" | "paying";

/**
 * Book the quoted ride and put the hold on the card, then open live tracking.
 * One booking per quote: every retry (double tap, timeout, sheet dismissed)
 * sends the same Idempotency-Key and, once the ride exists, reuses it.
 * A saved card is confirmed directly; without one, PaymentSheet collects a card.
 */
export const usePaymentFlow = ({ quoteId, cardId, onQuoteExpired }: { quoteId: string | null; cardId: string | null; onQuoteExpired: () => void }) => {
  const { getToken } = useAuth();
  const { initPaymentSheet, presentPaymentSheet, confirmPayment } = useStripe();
  const t = useT();
  const { scheme, c } = useTheme();
  const booking = useRef<{ quoteId: string; key: string; rideId: string | null } | null>(null);
  const [phase, setPhase] = useState<PaymentPhase>("idle");
  const e = t.confirm.errors;

  const confirm = async () => {
    if (phase !== "idle" || !quoteId) return;
    setPhase("booking");
    try {
      const token = await sessionToken(getToken);
      if (booking.current?.quoteId !== quoteId) booking.current = { quoteId, key: uuid.v4(), rideId: null };
      const current = booking.current;
      current.rideId ??= (await api.createRide(token, quoteId, current.key)).rideId;
      const rideId = current.rideId;

      const session = await paymentSession(token, rideId, t);
      if (CLOSED.has(session.state)) {
        booking.current = null;
        onQuoteExpired();
        Alert.alert(e.closed, e.closedBody);
        return;
      }

      if (session.clientSecret) {
        setPhase("paying");
        if (cardId) {
          const { error } = await confirmPayment(session.clientSecret, {
            paymentMethodType: "Card",
            paymentMethodData: { paymentMethodId: cardId },
          });
          if (error) {
            const canceled = error.code === ConfirmPaymentError.Canceled;
            Alert.alert(canceled ? e.notPaid : e.payFailed, canceled ? e.notPaidBody : `${error.localizedMessage ?? error.message} ${e.notPaidBody}`);
            return;
          }
        } else {
          const init = await initPaymentSheet({
            merchantDisplayName: "Ryde",
            paymentIntentClientSecret: session.clientSecret,
            returnURL: "uberclonemobile://confirm-ride",
            style: scheme === "dark" ? "alwaysDark" : "alwaysLight",
            appearance: { colors: { primary: c.brand }, shapes: { borderRadius: 14 } },
          });
          if (init.error) throw new Error(init.error.message);
          const { error } = await presentPaymentSheet();
          if (error) {
            const canceled = error.code === PaymentSheetError.Canceled;
            Alert.alert(canceled ? e.notPaid : e.payFailed, canceled ? e.notPaidBody : `${error.message} ${e.notPaidBody}`);
            return;
          }
        }
      }

      // A fresh token: the rider may have spent longer in the sheet than a session token lives.
      const status = await settledStatus(await sessionToken(getToken), rideId);
      if (status.state === "CREATED" && status.lastErrorCode) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        Alert.alert(e.declined, e.declinedBody);
        return;
      }
      if (CLOSED.has(status.state)) {
        booking.current = null;
        Alert.alert(e.closed, e.closedBody);
        return;
      }

      // Held, or still being confirmed by Stripe: tracking shows which, live.
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      booking.current = null;
      // Home stays under the ride screen, so Back from tracking leads home.
      router.dismissAll();
      router.push({ pathname: "/(root)/ride/[rideId]", params: { rideId } });
    } catch (error) {
      if (error instanceof ApiError && error.code === "quote_expired") {
        onQuoteExpired();
        Alert.alert(e.priceUpdated, e.priceUpdatedBody);
        return;
      }
      const [title, message] = bookingError(error, t);
      Alert.alert(title, message);
    } finally {
      setPhase("idle");
    }
  };

  return { confirm, phase };
};
