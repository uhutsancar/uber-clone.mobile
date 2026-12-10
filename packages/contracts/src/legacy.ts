import { z } from "zod";

/*
 * Response shapes of the legacy Expo API routes (`app/(api)`), which are the
 * only backend the passenger app talks to until the gateway cutover (Faz 3).
 * They mirror what the app already renders; they are not the target API.
 *
 * Postgres numeric columns come back over the legacy HTTP driver as strings,
 * so numbers the app computes with are coerced. `rating` is only displayed,
 * so its raw value is kept to avoid changing what the user sees.
 */

const dbNumber = z.coerce.number();

export const DriverSchema = z.object({
  id: dbNumber,
  first_name: z.string(),
  last_name: z.string(),
  profile_image_url: z.string(),
  car_image_url: z.string(),
  car_seats: dbNumber,
  rating: z.union([z.number(), z.string()]),
});

export const RideSchema = z.object({
  origin_address: z.string(),
  destination_address: z.string(),
  origin_latitude: dbNumber,
  origin_longitude: dbNumber,
  destination_latitude: dbNumber,
  destination_longitude: dbNumber,
  ride_time: dbNumber,
  fare_price: dbNumber,
  payment_status: z.string(),
  driver_id: dbNumber,
  user_id: z.string(),
  created_at: z.string(),
  driver: z.object({
    first_name: z.string(),
    last_name: z.string(),
    car_seats: dbNumber,
  }),
});

/** Legacy routes wrap every list in `{ data: [...] }`. */
export const listResponse = <T extends z.ZodType>(item: T) =>
  z.object({ data: z.array(item) });

export type Driver = z.infer<typeof DriverSchema>;
export type Ride = z.infer<typeof RideSchema>;
