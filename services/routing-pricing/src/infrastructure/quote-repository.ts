import type { FareLine } from "@uber-clone/contracts";
import type { RetentionTask } from "@uber-clone/db";
import type pg from "pg";

export interface Place {
  lat: number;
  lon: number;
  address: string | null;
}

export interface NewQuote {
  riderId: string;
  category: string;
  regionId: string;
  currency: string;
  amountMinor: number;
  breakdown: FareLine[];
  distanceM: number;
  durationSec: number;
  pricingVersion: string;
  surgeVersion: string | null;
  providerSource: "google_routes";
  routeHash: string;
  pickup: Place;
  dropoff: Place;
  ttlSeconds: number;
}

export interface StoredQuote extends Omit<NewQuote, "routeHash" | "ttlSeconds"> {
  id: string;
  expiresAt: Date;
}

/** Quotes are immutable: there is no update path. Expiry is set from the database clock. */
export async function insertQuote(client: pg.ClientBase, quote: NewQuote): Promise<{ id: string; expiresAt: Date }> {
  const { rows } = await client.query<{ id: string; expires_at: Date }>(
    `INSERT INTO pricing.fare_quotes
       (rider_id, category, region_id, currency, amount_minor, breakdown, distance_m, duration_sec, policy_version,
        surge_version, provider_source, route_hash, pickup_lat, pickup_lon, pickup_address,
        dropoff_lat, dropoff_lon, dropoff_address, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
             now() + make_interval(secs => $19))
     RETURNING id, expires_at`,
    [
      quote.riderId,
      quote.category,
      quote.regionId,
      quote.currency,
      quote.amountMinor,
      JSON.stringify(quote.breakdown),
      quote.distanceM,
      quote.durationSec,
      quote.pricingVersion,
      quote.surgeVersion,
      quote.providerSource,
      quote.routeHash,
      quote.pickup.lat,
      quote.pickup.lon,
      quote.pickup.address,
      quote.dropoff.lat,
      quote.dropoff.lon,
      quote.dropoff.address,
      quote.ttlSeconds,
    ],
  );
  return { id: rows[0]!.id, expiresAt: rows[0]!.expires_at };
}

export async function findQuote(db: pg.Pool | pg.ClientBase, quoteId: string): Promise<StoredQuote | null> {
  const { rows } = await db.query(
    `SELECT id, rider_id, category, region_id, currency, amount_minor::text AS amount_minor, breakdown, distance_m,
            duration_sec, policy_version, surge_version, provider_source, pickup_lat, pickup_lon, pickup_address,
            dropoff_lat, dropoff_lon, dropoff_address, expires_at
     FROM pricing.fare_quotes WHERE id = $1`,
    [quoteId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    riderId: row.rider_id,
    category: row.category,
    regionId: row.region_id,
    currency: row.currency,
    amountMinor: Number(row.amount_minor),
    breakdown: row.breakdown,
    distanceM: row.distance_m,
    durationSec: row.duration_sec,
    pricingVersion: row.policy_version,
    surgeVersion: row.surge_version,
    providerSource: row.provider_source,
    pickup: { lat: row.pickup_lat, lon: row.pickup_lon, address: row.pickup_address },
    dropoff: { lat: row.dropoff_lat, lon: row.dropoff_lon, address: row.dropoff_address },
    expiresAt: row.expires_at,
  };
}

/** The quotes still stored for one rider (see QUOTE_RETENTION). */
export async function personalData(pool: pg.Pool, userId: string): Promise<Record<string, unknown>> {
  const { rows } = await pool.query(
    `SELECT id AS "quoteId", category, amount_minor::text AS "amountMinor", currency, pickup_lat AS "pickupLat", pickup_lon AS "pickupLon",
            pickup_address AS "pickupAddress", dropoff_lat AS "dropoffLat", dropoff_lon AS "dropoffLon", dropoff_address AS "dropoffAddress",
            created_at AS "createdAt"
     FROM pricing.fare_quotes WHERE rider_id = $1 ORDER BY created_at DESC LIMIT 5000`,
    [userId],
  );
  return { quotes: rows };
}

/** A booked ride keeps its own copy of the price; an old quote only holds a search the rider once made. */
export const QUOTE_RETENTION: RetentionTask[] = [
  {
    name: "expired quotes",
    sql: `DELETE FROM pricing.fare_quotes WHERE id IN (
            SELECT id FROM pricing.fare_quotes WHERE expires_at < now() - interval '30 days' LIMIT $1)`,
  },
];
