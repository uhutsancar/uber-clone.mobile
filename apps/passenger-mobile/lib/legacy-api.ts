/**
 * The legacy Expo API routes lost their database at the Faz 2 cutover (Neon was
 * removed). They answer 503 instead of falling back to any other store, until
 * the gateway services replace them (rides/history: Faz 3, payments: Faz 4,
 * drivers nearby: Faz 5).
 */
export const legacyEndpointUnavailable = (feature: string) =>
  Response.json(
    {
      error: "service_unavailable",
      message: `${feature} is temporarily unavailable while the backend is migrated.`,
    },
    { status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "3600" } },
  );
