import type { PaymentState, RideState } from "@uber-clone/contracts";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export const en = {
  locale: "en-GB",
  common: {
    back: "Back",
    cancel: "Cancel",
    close: "Close",
    retry: "Try again",
    save: "Save",
    continue: "Continue",
    done: "Done",
    loading: "Loading",
    notSet: "Not added",
    somethingWrong: "Something went wrong. Please try again.",
    offline: "Check your connection and try again.",
  },
  onboarding: {
    language: "Language",
    slides: [
      { title: "A ride that finds you", body: "Pick up where you are. Nearby drivers see your request in seconds." },
      { title: "Sit back, it's handled", body: "Live tracking from pickup to drop-off, so you always know where your driver is." },
      { title: "The price before you go", body: "You see the fare before you confirm. Your card is only held, and charged after the trip." },
    ],
    createAccount: "Create account",
    signIn: "I already have an account",
    photoCredit: "Photo",
  },
  auth: {
    signInTitle: "Welcome back",
    signInBody: "Sign in to book your next ride.",
    signUpTitle: "Create your account",
    signUpBody: "It takes a minute. You can book right after.",
    name: "Full name",
    namePlaceholder: "Your name",
    email: "Email",
    emailPlaceholder: "name@example.com",
    password: "Password",
    passwordPlaceholder: "At least 8 characters",
    showPassword: "Show password",
    hidePassword: "Hide password",
    signIn: "Sign in",
    signingIn: "Signing in",
    signUp: "Create account",
    signingUp: "Creating account",
    or: "or",
    google: "Continue with Google",
    googleConnecting: "Connecting to Google",
    noAccount: "New to Ryde?",
    haveAccount: "Already have an account?",
    toSignUp: "Create account",
    toSignIn: "Sign in",
    verifyTitle: "Check your email",
    verifyBody: (email: string) => `Enter the 6-digit code we sent to ${email}.`,
    code: "Verification code",
    verify: "Verify and continue",
    verifying: "Verifying",
    resend: "Send a new code",
    resendIn: (s: number) => `New code in ${s}s`,
    changeEmail: "Use a different email",
    passwordWeak: "Use at least 8 characters.",
    passwordOk: "Good password length.",
    emailInvalid: "Enter a valid email address.",
    required: "This field is required.",
    signInFailed: "Sign in failed. Check your email and password.",
    verifyFailed: "That code did not work. Check it and try again.",
  },
  tabs: { home: "Home", rides: "Rides", account: "Account" },
  home: {
    greeting: (part: "morning" | "afternoon" | "evening", name?: string) =>
      `Good ${part}${name ? `, ${name}` : ""}`,
    whereTo: "Where to?",
    recent: "Recent places",
    recentEmpty: "Your recent destinations will appear here after your first ride.",
    currentRide: "Current ride",
    track: "Track",
    locating: "Finding your location",
    locationOff: "Location is off",
    locationOffBody: "Ryde needs your location to pick you up. You can still search for a pickup point.",
    openSettings: "Open settings",
    recenter: "Show my location",
    driversUnavailable: "Drivers are temporarily unavailable",
    outsideArea: "Rides are not available in this area yet",
  },
  search: {
    title: "Plan your ride",
    from: "Pickup",
    to: "Destination",
    fromPlaceholder: "Pickup location",
    toPlaceholder: "Where to?",
    currentLocation: "Current location",
    currentLocationBody: "Use your GPS position",
    swap: "Swap pickup and destination",
    clear: "Clear",
    noResults: "No places found. Try another name or address.",
    unavailable: "Place search is not available right now.",
    recent: "Recent",
    searching: "Searching",
  },
  confirm: {
    title: "Choose your ride",
    edit: "Edit",
    standard: "Standard",
    tripTime: (t: string) => `${t} trip`,
    drivers: (n: number | null) =>
      n === null ? "Checking drivers" : n === 0 ? "No drivers nearby yet" : `${plural(n, "driver", "drivers")} nearby`,
    /** The multiplier is already in the price shown. */
    surge: (multiplier: string) => `High demand · ×${multiplier} included`,
    matchNote: "The nearest driver is matched after you book. If no driver is found, you are not charged.",
    payment: "Payment",
    newCard: "Add card at checkout",
    confirm: (price?: string) => (price ? `Confirm Ryde · ${price}` : "Confirm Ryde"),
    booking: "Booking your ride",
    paying: "Confirming payment",
    outsideArea: "Rides are not available in this area yet.",
    pricingUnavailable: "Pricing is temporarily unavailable.",
    routeNotFound: "No drivable route was found between these places.",
    routeTooLong: "This trip is too long to book.",
    priceFailed: "We could not get a price for this trip.",
    notConfigured: "Booking is not available in this build.",
    missingTrip: "Choose a pickup and a destination first.",
    errors: {
      noDrivers: "No drivers available",
      rideInProgress: "You already have a ride",
      stillBooking: "Still booking",
      stillBookingBody: "Your booking is still being processed. Wait a moment and try again.",
      connection: "Connection problem",
      connectionBody: "Check your connection and confirm again. The same booking is reused, so you are never booked or charged twice.",
      failed: "Booking failed",
      closed: "Booking closed",
      closedBody: "This booking was cancelled before it was paid. You have not been charged.",
      notPaid: "Payment not completed",
      notPaidBody: "You have not been charged. Confirm again to finish paying for this booking.",
      payFailed: "Payment failed",
      declined: "Card declined",
      declinedBody: "Your card was declined and you have not been charged. Try another card.",
      priceUpdated: "Price updated",
      priceUpdatedBody: "The price for this trip was refreshed. Check it and confirm again.",
      preparing: "Your payment is still being prepared. You have not been charged; try again in a moment.",
    },
  },
  ride: {
    states: {
      AWAITING_PAYMENT: { label: "Waiting for payment", detail: "Finish the card hold to start looking for a driver." },
      SEARCHING: { label: "Finding your driver", detail: "Matching you with the nearest suitable driver." },
      OFFERED: { label: "Finding your driver", detail: "A nearby driver is reviewing your request." },
      DRIVER_ASSIGNED: { label: "Driver on the way", detail: "Your driver accepted and is heading to you." },
      DRIVER_ARRIVING: { label: "Driver on the way", detail: "Your driver is approaching the pickup." },
      DRIVER_ARRIVED: { label: "Your driver is here", detail: "Meet your driver at the pickup point." },
      IN_PROGRESS: { label: "On your way", detail: "Enjoy the ride to your destination." },
      COMPLETED: { label: "Trip completed", detail: "Your card is charged the booked price." },
      CANCELLED: { label: "Ride cancelled", detail: "Any hold on your card is released. You have not been charged." },
      NO_DRIVER_FOUND: { label: "No driver found", detail: "No driver could take this ride. The hold on your card is released." },
    } satisfies Record<RideState, { label: string; detail: string }>,
    steps: ["Requested", "Driver assigned", "Pickup", "On trip"],
    live: (s: number) => `Live · updated ${s}s ago`,
    waitingLocation: "Waiting for your driver's location",
    stale: "Location delayed · showing the last known position",
    reconnecting: "Live updates are reconnecting. Status still refreshes every few seconds.",
    fare: "Fare",
    payment: "Payment",
    pickup: "Pickup",
    dropoff: "Destination",
    cancel: "Cancel ride",
    cancelling: "Cancelling",
    cancelTitle: "Cancel this ride?",
    cancelBody: "Any hold on your card is released and you are not charged.",
    keep: "Keep ride",
    cancelFailed: "Could not cancel",
    cancelTooLate: "The trip has already started or ended.",
    backHome: "Back to home",
    notFound: "This ride was not found.",
    unavailable: "The ride is temporarily unavailable.",
    yourRide: "Your ride",
  },
  payment: {
    states: {
      pending: "Awaiting payment",
      held: "On hold",
      charging: "Charging",
      paid: "Paid",
      released: "Released",
      refundPending: "Refund pending",
      partiallyRefunded: "Partially refunded",
      refunded: "Refunded",
      failed: "Failed",
      confirming: "Being confirmed",
    },
  },
  rides: {
    title: "Rides",
    thisMonth: "This month",
    trips: (n: number) => plural(n, "trip", "trips"),
    spent: "Spent",
    last6: "Last 6 months",
    chartTrips: "Trips",
    chartSpend: "Spending",
    empty: "No rides yet",
    emptyBody: "When you take a ride, its route, fare and receipt status appear here.",
    bookFirst: "Book a ride",
    unavailable: "Ride history is temporarily unavailable.",
    statsUnavailable: "Statistics are not available right now.",
  },
  account: {
    title: "Account",
    edit: "Edit profile",
    payment: "Payment",
    paymentMethods: "Payment methods",
    noCards: "No saved cards",
    cards: (n: number) => plural(n, "saved card", "saved cards"),
    preferences: "Preferences",
    language: "Language",
    appearance: "Appearance",
    system: "System",
    light: "Light",
    dark: "Dark",
    details: "Account details",
    email: "Email",
    phone: "Phone",
    signOut: "Sign out",
    signOutTitle: "Sign out of Ryde?",
    version: (v: string) => `Ryde ${v}`,
    firstName: "First name",
    lastName: "Last name",
    nameSaved: "Your name was updated.",
    nameFailed: "Your name could not be updated.",
  },
  cards: {
    title: "Payment methods",
    selectTitle: "Choose a card",
    body: "Cards are stored securely by Stripe. Ryde never sees your full card number.",
    add: "Add a card",
    default: "Default",
    expires: (m: number, y: number) => `Expires ${String(m).padStart(2, "0")}/${String(y).slice(-2)}`,
    makeDefault: "Set as default",
    remove: "Remove card",
    removeTitle: "Remove this card?",
    removeBody: "You can add it again at any time.",
    empty: "No saved cards",
    emptyBody: "Add a card now so booking takes one tap. You can also add one at checkout.",
    unavailable: "Payment methods are temporarily unavailable.",
    added: "Card saved",
    failed: "The card could not be saved.",
    payAtCheckout: "New card at checkout",
  },
};

export type Dictionary = typeof en;

export type PaymentLabelKey = keyof Dictionary["payment"]["states"];

export const paymentKey = (state: PaymentState | undefined): PaymentLabelKey => {
  switch (state) {
    case undefined:
    case "CREATED":
    case "REQUIRES_ACTION":
    case "AUTHORIZATION_PENDING":
      return "pending";
    case "AUTHORIZED":
      return "held";
    case "CAPTURE_PENDING":
      return "charging";
    case "CAPTURED":
      return "paid";
    case "CANCEL_PENDING":
    case "CANCELLED":
      return "released";
    case "REFUND_PENDING":
      return "refundPending";
    case "PARTIALLY_REFUNDED":
      return "partiallyRefunded";
    case "REFUNDED":
      return "refunded";
    case "FAILED":
      return "failed";
    case "UNKNOWN_RECONCILE":
      return "confirming";
  }
};
