import { useAuth } from "@clerk/clerk-expo";
import { PaymentSheetError, useStripe } from "@stripe/stripe-react-native";
import { ApiError } from "@uber-clone/api-client";
import { formatMinorUnits, type PaymentSession, type PaymentStatus } from "@uber-clone/contracts";
import { uuid } from "expo";
import { router } from "expo-router";
import React, { useRef, useState } from "react";
import { Alert, Image, Text, View } from "react-native";

import CenteredModal from "@/components/CenteredModal";
import CustomButton from "@/components/CustomButton";
import { images } from "@/constants";
import { api, sessionToken } from "@/lib/api";
import { PaymentProps } from "@/types/type";

/** Server states in which the card hold is in place (or the trip already paid). */
const HELD = new Set<PaymentStatus["state"]>(["AUTHORIZED", "CAPTURE_PENDING", "CAPTURED"]);
/** Server states that end the attempt: nothing is held. */
const CLOSED = new Set<PaymentStatus["state"]>(["CANCELLED", "CANCEL_PENDING", "FAILED", "REFUNDED"]);

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The ride's PaymentIntent; the server answers 202 while it is still being created. */
async function paymentSession(token: string, rideId: string): Promise<PaymentSession> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const result = await api.getPaymentSession(token, rideId);
    if (result.status === "ready") return result.session;
    await wait(Math.min(5, Math.max(1, result.retryAfterSeconds)) * 1000);
  }
  throw new Error("Your payment is still being prepared. You have not been charged; try again in a moment.");
}

/** After PaymentSheet: the server state decides, a webhook may arrive a little later than the sheet closes. */
async function settledStatus(token: string, rideId: string): Promise<PaymentStatus> {
  let status = await api.getPaymentStatus(token, rideId);
  for (let attempt = 0; attempt < 12 && !HELD.has(status.state) && !CLOSED.has(status.state); attempt++) {
    if (status.state === "CREATED" && status.lastErrorCode) break;
    await wait(1500);
    status = await api.getPaymentStatus(token, rideId);
  }
  return status;
}

function bookingErrorMessage(error: unknown): [title: string, message: string] {
  if (!(error instanceof ApiError)) return ["Booking failed", error instanceof Error ? error.message : String(error)];
  switch (error.code) {
    case "dispatch_unavailable":
      return ["No drivers available", error.message];
    case "active_ride_exists":
      return ["Ride in progress", error.message];
    case "request_in_progress":
      return ["Still booking", "Your booking is still being processed. Wait a moment and tap Confirm Ride again."];
    default:
      return error.status === null
        ? ["Connection problem", "Check your connection and tap Confirm Ride again. The same booking is reused, so you are never booked or charged twice."]
        : ["Booking failed", error.message];
  }
}

const Payment = ({ quote, onQuoteExpired }: PaymentProps) => {
  const { getToken } = useAuth();
  const { initPaymentSheet, presentPaymentSheet } = useStripe();
  // One booking per quote: every retry (double tap, timeout, sheet dismissed) sends the same
  // Idempotency-Key and, once the ride exists, reuses it instead of booking again.
  const booking = useRef<{ quoteId: string; key: string; rideId: string | null } | null>(null);
  const cancellation = useRef<{ rideId: string; key: string } | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [result, setResult] = useState<PaymentStatus | null>(null);

  const price = formatMinorUnits(quote.amountMinor, quote.currency);

  const confirmRide = async () => {
    if (isProcessing) return;
    setIsProcessing(true);
    try {
      const token = await sessionToken(getToken);
      if (booking.current?.quoteId !== quote.quoteId) booking.current = { quoteId: quote.quoteId, key: uuid.v4(), rideId: null };
      const current = booking.current;
      current.rideId ??= (await api.createRide(token, quote.quoteId, current.key)).rideId;
      const rideId = current.rideId;

      const session = await paymentSession(token, rideId);
      if (CLOSED.has(session.state)) {
        booking.current = null;
        onQuoteExpired();
        Alert.alert("Booking closed", "This booking was cancelled before it was paid. You have not been charged; request the ride again.");
        return;
      }
      if (session.clientSecret) {
        const init = await initPaymentSheet({
          merchantDisplayName: "Example, Inc.",
          paymentIntentClientSecret: session.clientSecret,
          returnURL: "uberclonemobile://book-ride",
        });
        if (init.error) throw new Error(init.error.message);
        const { error } = await presentPaymentSheet();
        if (error) {
          Alert.alert(
            error.code === PaymentSheetError.Canceled ? "Payment not completed" : "Payment failed",
            error.code === PaymentSheetError.Canceled
              ? "You have not been charged. Tap Confirm Ride to finish paying for this booking."
              : `${error.message} You have not been charged.`,
          );
          return;
        }
      }

      const status = await settledStatus(token, rideId);
      if (status.state === "CREATED" && status.lastErrorCode) {
        Alert.alert("Card declined", "Your card was declined and you have not been charged. Tap Confirm Ride to try another card.");
        return;
      }
      setResult(status);
    } catch (error) {
      if (error instanceof ApiError && error.code === "quote_expired") {
        onQuoteExpired();
        Alert.alert("Price updated", "The price for this trip has expired and was refreshed. Check it and tap Confirm Ride again.");
        return;
      }
      const [title, message] = bookingErrorMessage(error);
      Alert.alert(title, message);
    } finally {
      setIsProcessing(false);
    }
  };

  const cancelRide = async () => {
    if (!result || isProcessing) return;
    setIsProcessing(true);
    try {
      if (cancellation.current?.rideId !== result.rideId) cancellation.current = { rideId: result.rideId, key: uuid.v4() };
      await api.cancelRide(await sessionToken(getToken), result.rideId, cancellation.current.key);
      booking.current = null;
      setResult(null);
      onQuoteExpired();
      Alert.alert("Ride cancelled", "The hold on your card is being released. You have not been charged.");
    } catch (error) {
      Alert.alert("Could not cancel", error instanceof Error ? error.message : String(error));
    } finally {
      setIsProcessing(false);
    }
  };

  const held = result !== null && HELD.has(result.state);
  const closed = result !== null && CLOSED.has(result.state);

  return (
    <>
      <CustomButton
        title={isProcessing ? "Processing..." : "Confirm Ride"}
        className={`my-8 ${isProcessing ? "opacity-60" : ""}`}
        disabled={isProcessing}
        onPress={confirmRide}
      />

      <CenteredModal visible={result !== null} onBackdropPress={() => setResult(null)}>
        <View
          className="w-full self-center items-center justify-center rounded-2xl bg-white p-7"
          style={{ maxWidth: 520 }}
        >
          {held && <Image source={images.check} className="w-28 h-28 mt-5" />}
          <Text className="text-2xl text-center font-JakartaBold mt-5">
            {held ? "Booking placed successfully" : closed ? "Payment not completed" : "Confirming your payment"}
          </Text>
          <Text className="text-md text-general-200 font-JakartaRegular text-center mt-3">
            {held
              ? `${price} is on hold on your card, not charged. You are charged after the trip; if the ride is cancelled the hold is released.`
              : closed
                ? "This booking was closed and nothing is held on your card."
                : "Stripe is still confirming your card. Nothing has been charged; your ride starts looking for a driver as soon as the hold is confirmed."}
          </Text>
          {result !== null && !closed ? (
            <CustomButton
              title="Track Ride"
              onPress={() => {
                const rideId = result.rideId;
                setResult(null);
                // Home stays under the ride screen, so Back from tracking leads home.
                router.dismissAll();
                router.push({ pathname: "/(root)/ride/[rideId]", params: { rideId } });
              }}
              className="mt-5"
            />
          ) : null}
          <CustomButton
            title="Back Home"
            bgVariant={result !== null && !closed ? "outline" : "primary"}
            textVariant={result !== null && !closed ? "primary" : "default"}
            onPress={() => {
              setResult(null);
              router.push("/(root)/(tabs)/home");
            }}
            className="mt-3"
          />
          {result !== null && !closed && result.state !== "CAPTURED" && (
            <CustomButton
              title={isProcessing ? "Cancelling..." : "Cancel Ride"}
              bgVariant="outline"
              textVariant="primary"
              disabled={isProcessing}
              onPress={cancelRide}
              className="mt-3"
            />
          )}
        </View>
      </CenteredModal>
    </>
  );
};

export default Payment;
