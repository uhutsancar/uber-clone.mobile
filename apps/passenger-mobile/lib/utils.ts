import type { RideDetails } from "@uber-clone/contracts";

/** "Taksim Meydanı, Beyoğlu/İstanbul, Türkiye" → title "Taksim Meydanı", subtitle "Beyoğlu/İstanbul, Türkiye". */
export const splitAddress = (address: string | null | undefined, fallback = "") => {
  const text = (address ?? "").trim();
  if (!text) return { title: fallback, subtitle: "" };
  const comma = text.indexOf(",");
  if (comma === -1) return { title: text, subtitle: "" };
  return { title: text.slice(0, comma).trim(), subtitle: text.slice(comma + 1).trim() };
};

export const placeLabel = (place: { lat: number; lon: number; address: string | null }) =>
  place.address ?? `${place.lat.toFixed(5)}, ${place.lon.toFixed(5)}`;

/** Distinct recent drop-offs, newest first (same place within ~100 m counts once). */
export const recentDestinations = (rides: RideDetails[] | undefined, limit: number) => {
  const seen = new Set<string>();
  const places: { latitude: number; longitude: number; address: string }[] = [];
  for (const ride of rides ?? []) {
    const key = `${ride.dropoff.lat.toFixed(3)},${ride.dropoff.lon.toFixed(3)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    places.push({ latitude: ride.dropoff.lat, longitude: ride.dropoff.lon, address: placeLabel(ride.dropoff) });
    if (places.length === limit) break;
  }
  return places;
};

export const partOfDay = (date = new Date()): "morning" | "afternoon" | "evening" => {
  const hour = date.getHours();
  return hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening";
};
