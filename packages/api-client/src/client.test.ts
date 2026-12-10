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

test("getMe without a configured gateway fails before any request", async () => {
  const api = createApiClient({
    fetchImpl: async () => {
      throw new Error("must not be called");
    },
  });
  await assert.rejects(api.getMe("tok_1"), (error: unknown) => error instanceof ApiError && error.status === null);
});
