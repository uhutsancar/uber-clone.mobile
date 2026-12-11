import { cellToBoundary, cellToLatLng, cellToParent, getResolution, gridDisk, isPentagon, isValidCell, latLngToCell } from "h3-js";

/*
 * Uber H3 through h3-js (official binding). H3 is the marketplace grid:
 * supply/demand counters per (region, cell, category, window). Cells are
 * mostly hexagons (12 pentagons per resolution) and not equal-area. h3-js v4
 * returns cell indexes as 15-hex-char strings; they are never parsed into
 * numbers here.
 */

/** Marketplace resolution: ~0.74 km² average cell area (tune per city density). */
export const H3_MARKET_RES = 8;

const H3_CELL = /^[0-9a-f]{15}$/;

/** The marketplace cell of a point. Argument order is (lat, lon), as in h3-js v4. */
export function marketCell(lat: number, lon: number, resolution = H3_MARKET_RES): string {
  const cell = latLngToCell(lat, lon, resolution);
  if (!H3_CELL.test(cell)) throw new Error("unexpected H3 index format");
  return cell;
}

export function isMarketCell(cell: string): boolean {
  return H3_CELL.test(cell) && isValidCell(cell);
}

export { cellToBoundary, cellToLatLng, cellToParent, getResolution, gridDisk, isPentagon };
