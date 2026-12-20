import {
  AdminDriverListSchema,
  AdminDriverSchema,
  AdminFailedEventListSchema,
  AdminOutboxCommandResultSchema,
  AdminPaymentListSchema,
  AdminPaymentSchema,
  AdminRideDetailSchema,
  AdminRideListSchema,
  AdminRideStatsSchema,
  AdminUserSchema,
  AdminZoneListSchema,
  PersonalDataSchema,
  createInternalTokenSigner,
  createServiceClient,
  type ServiceAudience,
  type ServiceClient,
} from "@uber-clone/service-kit";

export interface UpstreamClients {
  identity: ServiceClient;
  driver: ServiceClient;
  ride: ServiceClient;
  payment: ServiceClient;
  marketplace: ServiceClient;
  "routing-pricing": ServiceClient;
}

/** The services with an outbox relay. */
export const OUTBOX_OWNERS = ["identity", "driver", "ride", "payment", "routing-pricing"] as const satisfies readonly (keyof UpstreamClients)[];
export type OutboxOwner = (typeof OUTBOX_OWNERS)[number];

/** One client per owning service, signed with this service's own key. */
export async function createUpstreamClients(origins: Record<keyof UpstreamClients, string>, privateJwk: string, timeoutMs: number): Promise<UpstreamClients> {
  const sign = await createInternalTokenSigner(privateJwk, "admin");
  return Object.fromEntries(
    Object.entries(origins).map(([name, origin]) => [
      name,
      createServiceClient({ origin, audience: name as ServiceAudience, sign, caller: "admin", timeoutMs }),
    ]),
  ) as unknown as UpstreamClients;
}

type Query = Record<string, string | number | undefined>;

function withQuery(path: string, query: Query): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
  return params.size > 0 ? `${path}?${params}` : path;
}

/** Typed calls to the services that own the data. This service stores none of it. */
export function createUpstreams(clients: UpstreamClients) {
  const base = "/internal/v1/admin";
  return {
    rides: (query: Query, requestId: string) =>
      clients.ride("GET", withQuery(`${base}/rides`, query), "admin:read", AdminRideListSchema, { requestId }),
    ride: (rideId: string, requestId: string) =>
      clients.ride("GET", `${base}/rides/${rideId}`, "admin:read", AdminRideDetailSchema, { requestId }),
    rideStats: (requestId: string) => clients.ride("GET", `${base}/rides/stats`, "admin:read", AdminRideStatsSchema, { requestId }),

    paymentsToReview: async (requestId: string) =>
      (await clients.payment("GET", `${base}/payments?view=review`, "admin:read", AdminPaymentListSchema, { requestId })).items,
    paymentOfRide: async (rideId: string, requestId: string) =>
      (await clients.payment("GET", withQuery(`${base}/payments`, { rideId }), "admin:read", AdminPaymentListSchema, { requestId })).items[0] ?? null,
    paymentCommand: (paymentId: string, command: "reconcile" | "acknowledge" | "refund", body: object, requestId: string) =>
      clients.payment("POST", `${base}/payments/${paymentId}/${command}`, "admin:write", AdminPaymentSchema, { requestId, body }),

    drivers: (query: Query, requestId: string) =>
      clients.driver("GET", withQuery(`${base}/drivers`, query), "admin:read", AdminDriverListSchema, { requestId }),
    changeEligibility: (driverId: string, body: object, requestId: string) =>
      clients.driver("POST", `${base}/drivers/${driverId}/eligibility`, "admin:write", AdminDriverSchema, { requestId, body }),

    failedEvents: (service: OutboxOwner, requestId: string) =>
      clients[service]("GET", `${base}/outbox/failed`, "admin:read", AdminFailedEventListSchema, { requestId }),
    outboxCommand: (service: OutboxOwner, eventId: string, command: "requeue" | "skip", body: object, requestId: string) =>
      clients[service]("POST", `${base}/outbox/${eventId}/${command}`, "admin:write", AdminOutboxCommandResultSchema, { requestId, body }),

    zones: (requestId: string) => clients.marketplace("GET", `${base}/zones`, "admin:read", AdminZoneListSchema, { requestId }),

    findUser: (by: { userId: string } | { email: string }, requestId: string) =>
      clients.identity("POST", `${base}/users/lookup`, "admin:read", AdminUserSchema, { requestId, body: by }),

    /** Every domain's data about one person. One missing part fails the export: a partial answer would look complete. */
    async exportUser(userId: string, requestId: string) {
      const account = await clients.identity("POST", `${base}/users/lookup`, "admin:read", AdminUserSchema, { requestId, body: { userId } });
      const { items } = await clients.driver("GET", withQuery(`${base}/drivers`, { userId }), "admin:read", AdminDriverListSchema, { requestId });
      const driverId = items[0]?.driverId;
      const read = (service: keyof UpstreamClients, query: Query) =>
        clients[service]("GET", withQuery(`${base}/personal-data`, query), "admin:read", PersonalDataSchema, { requestId });
      const [rides, payments, quotes, driver, location] = await Promise.all([
        read("ride", { userId, driverId }),
        read("payment", { userId }),
        read("routing-pricing", { userId }),
        read("driver", { userId }),
        driverId ? read("marketplace", { driverId }) : null,
      ]);
      return { exportedAt: new Date().toISOString(), account, ...rides, ...payments, ...quotes, ...driver, ...(location ?? {}) };
    },
  };
}

export type Upstreams = ReturnType<typeof createUpstreams>;
