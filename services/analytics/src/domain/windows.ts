/**
 * Event-time supply/demand of one window per H3 market cell and category
 * (docs/spec/06 §7.3). Demand counts distinct ride searches, never retries;
 * supply counts distinct drivers, never GPS messages: each driver once, in the
 * cell of its latest fix.
 */
export const DEFAULT_CATEGORY = "STANDARD";

/** Last known state of a driver (stored packed in Redis; short names keep it small). */
export interface DriverState {
  /** H3 cell, service region and event time (ms) of the latest fix. */
  c?: string;
  r?: string;
  f?: number;
  /** The latest fix was flagged as a mock location. */
  m?: 0 | 1;
  /** Online and eligible (fleet snapshot); absent = no fleet event seen yet. */
  o?: 0 | 1;
  /** Event time of the last online status change, and the fleet version applied. */
  oa?: number;
  ov?: number;
  /** Vehicle category from the fleet snapshot. */
  k?: string | null;
  /** Rides holding the driver (ride id -> ride version) and when busy last changed. */
  h?: Record<string, number>;
  ba?: number;
}

/** A ride search: requested and (once assigned, cancelled or exhausted) ended, in event time. */
export interface DemandState {
  c?: string;
  r?: string;
  k?: string;
  q?: number;
  e?: number;
}

/**
 * The status at time t from the current value and the time it last changed:
 * a change after t means the opposite held at t (at most one change happens
 * between a window's end and its close a few seconds later).
 */
export function statusAt(current: boolean, changedAt: number | undefined, t: number): boolean {
  return changedAt === undefined || changedAt <= t ? current : !current;
}

/**
 * Matchable at the window's end: a fresh, non-mocked fix inside a service
 * region, online and not held by a ride. A driver with no fleet event yet
 * counts as online (the ingestion accepts GPS only from online or on-trip
 * drivers), so missing state can only lower a multiplier, never raise it.
 */
export function isSupplyAt(driver: DriverState, windowEnd: number, freshnessMs: number): boolean {
  if (!driver.c || !driver.r || driver.f === undefined || driver.m === 1) return false;
  if (driver.f < windowEnd - freshnessMs) return false;
  const online = driver.o === undefined ? true : statusAt(driver.o === 1, driver.oa, windowEnd);
  const busy = statusAt(Object.keys(driver.h ?? {}).length > 0, driver.ba, windowEnd);
  return online && !busy;
}

/** Searching at some point of [windowStart, windowEnd). */
export function isDemandIn(ride: DemandState, windowStart: number, windowEnd: number): boolean {
  if (!ride.c || !ride.q || ride.q >= windowEnd) return false;
  return !ride.e || ride.e >= windowStart;
}

export interface CellCount {
  regionId: string;
  category: string;
  cell: string;
  demand: number;
  supply: number;
}

export const cellKey = (category: string, cell: string) => `${category}|${cell}`;

export function aggregateWindow(
  drivers: Iterable<DriverState>,
  rides: Iterable<DemandState>,
  windowStart: number,
  windowEnd: number,
  freshnessMs: number,
): Map<string, CellCount> {
  const cells = new Map<string, CellCount>();
  const entry = (regionId: string, category: string, cell: string) => {
    const key = cellKey(category, cell);
    let count = cells.get(key);
    if (!count) cells.set(key, (count = { regionId, category, cell, demand: 0, supply: 0 }));
    return count;
  };
  for (const driver of drivers) {
    if (isSupplyAt(driver, windowEnd, freshnessMs)) entry(driver.r!, driver.k || DEFAULT_CATEGORY, driver.c!).supply++;
  }
  for (const ride of rides) {
    if (ride.r && isDemandIn(ride, windowStart, windowEnd)) entry(ride.r, ride.k || DEFAULT_CATEGORY, ride.c!).demand++;
  }
  return cells;
}
