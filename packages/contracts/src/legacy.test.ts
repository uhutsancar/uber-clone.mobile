import assert from "node:assert/strict";
import { test } from "node:test";

import { DriverSchema, RideSchema, listResponse } from "./legacy.ts";

const driverRow = {
  id: "3",
  first_name: "James",
  last_name: "Wilson",
  profile_image_url: "https://example.test/p.jpg",
  car_image_url: "https://example.test/c.jpg",
  car_seats: 4,
  rating: "4.80",
  unexpected_column: "dropped",
};

test("driver numeric columns sent as strings are coerced, rating is kept as sent", () => {
  const driver = DriverSchema.parse(driverRow);
  assert.equal(driver.id, 3);
  assert.equal(driver.car_seats, 4);
  assert.equal(driver.rating, "4.80");
  assert.equal("unexpected_column" in driver, false);
});

test("driver without a name is rejected", () => {
  const { first_name: _omit, ...row } = driverRow;
  assert.equal(DriverSchema.safeParse(row).success, false);
});

test("ride list keeps zero coordinates and parses the joined driver", () => {
  const body = {
    data: [
      {
        origin_address: "A",
        destination_address: "B",
        origin_latitude: "0",
        origin_longitude: 0,
        destination_latitude: "40.19",
        destination_longitude: "29.06",
        ride_time: "12",
        fare_price: "1235",
        payment_status: "paid",
        driver_id: 2,
        user_id: "user_123",
        created_at: "2026-12-10T10:00:00.000Z",
        driver: { first_name: "D", last_name: "R", car_seats: "4" },
      },
    ],
  };
  const { data } = listResponse(RideSchema).parse(body);
  assert.equal(data[0].origin_latitude, 0);
  assert.equal(data[0].ride_time, 12);
  assert.equal(data[0].driver.car_seats, 4);
});

test("a list response without the data envelope is rejected", () => {
  assert.equal(listResponse(RideSchema).safeParse([]).success, false);
});
