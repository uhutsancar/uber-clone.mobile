import { legacyEndpointUnavailable } from "@/lib/legacy-api";

// A ride can no longer be recorded after a payment (ride/create is unavailable),
// so no payment is started either: charging without a ride record is the
// double-charge/lost-booking risk. The payment service replaces this (Faz 4).
export const POST = () => legacyEndpointUnavailable("Payment");
