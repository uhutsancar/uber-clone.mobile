import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError, createApiClient } from "./client.ts";

const driver = {
  id: 1,
  first_name: "A",
  last_name: "B",
  profile_image_url: "p",
  car_image_url: "c",
  car_seats: "4",
  rating: "4.50",
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("listDrivers calls the legacy route on the configured origin and parses the contract", async () => {
  let calledUrl = "";
  const api = createApiClient({
    baseUrl: "https://api.example.test/",
    fetchImpl: async (input) => {
      calledUrl = String(input);
      return jsonResponse({ data: [driver] });
    },
  });
  const drivers = await api.listDrivers();
  assert.equal(calledUrl, "https://api.example.test/(api)/driver");
  assert.equal(drivers[0].car_seats, 4);
});

test("listUserRides encodes the user id", async () => {
  let calledUrl = "";
  const api = createApiClient({
    fetchImpl: async (input) => {
      calledUrl = String(input);
      return jsonResponse({ data: [] });
    },
  });
  await api.listUserRides("user/../x");
  assert.equal(calledUrl, "/(api)/ride/user%2F..%2Fx");
});

test("HTTP errors surface as ApiError with the status", async () => {
  const api = createApiClient({ fetchImpl: async () => jsonResponse({ error: "boom" }, 500) });
  await assert.rejects(api.listDrivers(), (err: unknown) => err instanceof ApiError && err.status === 500);
});

test("a body that breaks the contract is rejected instead of reaching the UI", async () => {
  const api = createApiClient({ fetchImpl: async () => jsonResponse({ data: [{ id: 1 }] }) });
  await assert.rejects(api.listDrivers(), /expected contract/);
});

test("a request that never answers times out", async () => {
  const api = createApiClient({
    timeoutMs: 20,
    fetchImpl: (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  });
  await assert.rejects(api.listDrivers(), /timed out after 20 ms/);
});

test("a caller abort is reported as a network failure, not a timeout", async () => {
  const controller = new AbortController();
  const api = createApiClient({
    fetchImpl: (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  });
  const pending = api.listDrivers(controller.signal);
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
