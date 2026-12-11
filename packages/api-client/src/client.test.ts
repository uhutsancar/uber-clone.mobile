import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError, createApiClient } from "./client.ts";

const GATEWAY = "https://gateway.example.test";
const ASSIGNED_RIDE_ID = "0190f5d2-7b9a-7cc1-9f43-5e2d4a6b8c10";
const OFFER_ID = "0190f5d2-7b9a-7cc1-9f43-5e2d4a6b8c11";
const NOW = "2026-12-11T10:00:00.000Z";

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A client whose fetch records each call and answers with `reply`. */
function recordingClient(reply: (url: string, init: RequestInit | undefined) => Response, options: { timeoutMs?: number } = {}) {
  const calls: { url: string; method: string; auth: string | null; body: unknown }[] = [];
  const api = createApiClient({
    gatewayUrl: `${GATEWAY}/`,
    ...options,
    fetchImpl: async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), method: init?.method ?? "GET", auth: headers.get("authorization"), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return reply(String(input), init);
    },
  });
  return { api, calls };
}

const place = { lat: 40.2, lon: 29.06, address: null };
const driverRide = {
  rideId: ASSIGNED_RIDE_ID,
  state: "DRIVER_ASSIGNED",
  version: 4,
  category: "STANDARD",
  pickup: place,
  dropoff: place,
  amountMinor: 24500,
  currency: "TRY",
  paymentState: "AUTHORIZED",
  createdAt: NOW,
  updatedAt: NOW,
  completedAt: null,
};

test("nearby drivers: coordinates in the query, anonymous markers parsed", async () => {
  const { api, calls } = recordingClient(() =>
    jsonResponse({ status: "ok", drivers: [{ markerId: "abcdefgh12345678", lat: 40.2, lon: 29.06, headingDeg: 90, ageSec: 3 }], serverTime: NOW }),
  );
  const result = await api.nearbyDrivers("tok", { lat: 40.2000049, lon: 29.06 });
  assert.equal(calls[0]!.url, `${GATEWAY}/v1/nearby-drivers?lat=40.20000&lon=29.06000`);
  assert.equal(calls[0]!.auth, "Bearer tok");
  assert.equal(result.drivers[0]!.markerId, "abcdefgh12345678");
});

test("ride history and driver history use the keyset cursor", async () => {
  const { api, calls } = recordingClient((url) => jsonResponse(url.includes("/driver/") ? { items: [driverRide], nextCursor: null } : { items: [], nextCursor: "c2" }));
  assert.equal((await api.listMyRides("tok", { limit: 5, cursor: "c1" })).nextCursor, "c2");
  assert.equal(calls[0]!.url, `${GATEWAY}/v1/me/rides?limit=5&cursor=c1`);
  assert.equal((await api.listDriverRides("tok")).items[0]!.state, "DRIVER_ASSIGNED");
  assert.equal(calls[1]!.url, `${GATEWAY}/v1/driver/rides?limit=10`);
});

test("offers: accept and reject send only the fencing token; ids are path-encoded", async () => {
  const { api, calls } = recordingClient(() => jsonResponse(driverRide));
  await api.respondToOffer("tok", OFFER_ID, "accept", 7);
  assert.deepEqual(calls[0], { url: `${GATEWAY}/v1/driver/offers/${OFFER_ID}/accept`, method: "POST", auth: "Bearer tok", body: { fencingToken: 7 } });
  await api.respondToOffer("tok", "a/../b", "reject", 7);
  assert.equal(calls[1]!.url, `${GATEWAY}/v1/driver/offers/a%2F..%2Fb/reject`);
  await api.advanceDriverRide("tok", ASSIGNED_RIDE_ID, "arrived", 4);
  assert.deepEqual(calls[2]!.body, { expectedVersion: 4 });
});

test("driver availability, GPS upload and the realtime ticket", async () => {
  const profile = { driverId: ASSIGNED_RIDE_ID, eligibility: "ELIGIBLE", online: true, version: 3, vehicle: { category: "STANDARD", seats: 4 }, session: { sessionId: OFFER_ID, generation: 2 } };
  const { api, calls } = recordingClient((url) =>
    url.endsWith("/location/batch")
      ? jsonResponse({ accepted: 1, highestSequence: 9, rejected: [], durability: "kafka_acked", serverTime: NOW })
      : url.endsWith("/realtime/ticket")
        ? jsonResponse({ ticket: "t.k.n", expiresAt: NOW }, 201)
        : jsonResponse(profile),
  );
  assert.equal((await api.setDriverOnline("tok", true, 2)).session?.generation, 2);
  assert.deepEqual(calls[0]!.body, { expectedVersion: 2 });
  const batch = { sessionId: OFFER_ID, points: [{ eventId: ASSIGNED_RIDE_ID, sequence: 9, observedAt: NOW, latitude: 40.2, longitude: 29.06, accuracyM: 5 }] };
  assert.equal((await api.uploadLocations("tok", batch)).durability, "kafka_acked");
  assert.deepEqual(calls[1]!.body, batch);
  assert.equal((await api.realtimeTicket("tok")).ticket, "t.k.n");
});

test("current offer and current ride unwrap null", async () => {
  const { api } = recordingClient(() => jsonResponse({ offer: null, ride: null }));
  assert.equal(await api.currentOffer("tok"), null);
  assert.equal(await api.currentDriverRide("tok"), null);
});

test("HTTP errors surface as ApiError with the status", async () => {
  const { api } = recordingClient(() => jsonResponse({ error: "boom" }, 500));
  await assert.rejects(api.listMyRides("tok"), (err: unknown) => err instanceof ApiError && err.status === 500);
});

test("a body that breaks the contract is rejected instead of reaching the UI", async () => {
  const { api } = recordingClient(() => jsonResponse({ status: "ok", drivers: [{ driverId: "x" }], serverTime: NOW }));
  await assert.rejects(api.nearbyDrivers("tok", { lat: 1, lon: 2 }), /expected contract/);
});

test("a request that never answers times out", async () => {
  const api = createApiClient({
    gatewayUrl: GATEWAY,
    timeoutMs: 20,
    fetchImpl: (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  });
  await assert.rejects(api.listMyRides("tok"), /timed out after 20 ms/);
});

test("a caller abort is reported as a network failure, not a timeout", async () => {
  const controller = new AbortController();
  const api = createApiClient({
    gatewayUrl: GATEWAY,
    fetchImpl: (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  });
  const pending = api.listMyRides("tok", {}, controller.signal);
  controller.abort();
  await assert.rejects(pending, /Network request failed/);
});

test("getMe calls the gateway with the session token and parses the v1 contract", async () => {
  let call: { url: string; auth: string | null } | null = null;
  const me = { id: "0190f5d2-7b9a-7cc1-9f43-5e2d4a6b8c01", email: null, displayName: "Ada", state: "ACTIVE" };
  const api = createApiClient({
    gatewayUrl: "http://127.0.0.1:8080/",
    fetchImpl: async (input, init) => {
      call = { url: String(input), auth: new Headers(init?.headers).get("Authorization") };
      return jsonResponse(me);
    },
  });
  assert.deepEqual(await api.getMe("tok_1"), me);
  assert.deepEqual(call, { url: "http://127.0.0.1:8080/v1/me", auth: "Bearer tok_1" });
});

const RIDE_ID = "0190f5d2-7b9a-7cc1-9f43-5e2d4a6b8c02";
const PAYMENT_ID = "0190f5d2-7b9a-7cc1-9f43-5e2d4a6b8c03";
const QUOTE_ID = "0190f5d2-7b9a-7cc1-9f43-5e2d4a6b8c04";

const recorder = (respond: () => Response) => {
  const calls: { url: string; method: string; headers: Headers; body: unknown }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return respond();
  };
  return { calls, api: createApiClient({ gatewayUrl: "http://127.0.0.1:8180", fetchImpl }) };
};

const rideDetails = {
  rideId: RIDE_ID,
  state: "AWAITING_PAYMENT",
  version: 0,
  quoteId: QUOTE_ID,
  category: "STANDARD",
  regionId: "global",
  pickup: { lat: 41, lon: 29, address: "A" },
  dropoff: { lat: 41.1, lon: 29.1, address: null },
  amountMinor: 1995,
  currency: "USD",
  createdAt: "2026-12-10T10:00:00.000Z",
  updatedAt: "2026-12-10T10:00:00.000Z",
  completedAt: null,
  payment: null,
};

test("createRide sends only the quote id, with the Idempotency-Key and the session token", async () => {
  const { calls, api } = recorder(() => jsonResponse(rideDetails, 201));
  const ride = await api.createRide("tok_1", QUOTE_ID, "key-1");
  assert.equal(ride.amountMinor, 1995);
  assert.equal(calls[0]!.url, "http://127.0.0.1:8180/v1/rides");
  assert.equal(calls[0]!.method, "POST");
  assert.deepEqual(calls[0]!.body, { quoteId: QUOTE_ID }, "no client fare, currency or status");
  assert.equal(calls[0]!.headers.get("Idempotency-Key"), "key-1");
  assert.equal(calls[0]!.headers.get("Authorization"), "Bearer tok_1");
});

test("gateway errors keep their code, message and Retry-After", async () => {
  const { api } = recorder(
    () =>
      new Response(
        JSON.stringify({ code: "dispatch_unavailable", message: "No drivers can be dispatched right now; you have not been charged" }),
        { status: 503, headers: { "Content-Type": "application/json", "Retry-After": "60" } },
      ),
  );
  await assert.rejects(api.createRide("tok_1", QUOTE_ID, "key-1"), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 503);
    assert.equal(error.code, "dispatch_unavailable");
    assert.equal(error.retryAfterSeconds, 60);
    assert.match(error.message, /not been charged/);
    return true;
  });
});

test("payment session: 202 means preparing (retry after), 200 carries the client secret for PaymentSheet", async () => {
  let preparing = true;
  const { calls, api } = recorder(() =>
    preparing
      ? new Response(JSON.stringify({ rideId: RIDE_ID, status: "preparing" }), {
          status: 202,
          headers: { "Content-Type": "application/json", "Retry-After": "1" },
        })
      : jsonResponse({ paymentId: PAYMENT_ID, rideId: RIDE_ID, state: "CREATED", amountMinor: 1995, currency: "USD", clientSecret: "pi_x_secret_y" }),
  );
  assert.deepEqual(await api.getPaymentSession("tok_1", RIDE_ID), { status: "preparing", retryAfterSeconds: 1 });
  preparing = false;
  const ready = await api.getPaymentSession("tok_1", RIDE_ID);
  assert.equal(ready.status, "ready");
  assert.equal(ready.status === "ready" && ready.session.clientSecret, "pi_x_secret_y");
  assert.equal(calls[0]!.url, `http://127.0.0.1:8180/v1/rides/${RIDE_ID}/payment-session`);
  assert.deepEqual(calls[0]!.body, {}, "amount, currency and customer are server-owned");
});

test("ride ids are path-encoded and a payment status that breaks the contract is rejected", async () => {
  const { calls, api } = recorder(() => jsonResponse({ state: "PAID" }));
  await assert.rejects(api.getPaymentStatus("tok_1", "a/../b"), /expected contract/);
  assert.equal(calls[0]!.url, "http://127.0.0.1:8180/v1/rides/a%2F..%2Fb/payment-status");
});

test("getMe without a configured gateway fails before any request", async () => {
  const api = createApiClient({
    fetchImpl: async () => {
      throw new Error("must not be called");
    },
  });
  await assert.rejects(api.getMe("tok_1"), (error: unknown) => error instanceof ApiError && error.status === null);
});
