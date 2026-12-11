import { uuid } from "expo";
import { useEffect, useRef, useState } from "react";

import { config } from "@/lib/config";

/*
 * Google Places Autocomplete + Details (the same endpoints the previous
 * autocomplete widget used), with our own UI. One session token covers the
 * keystrokes and the details call of one search, which Google bills as one.
 */

const BASE = "https://maps.googleapis.com/maps/api/place";

export interface PlacePrediction {
  placeId: string;
  title: string;
  subtitle: string;
}

export class PlacesUnavailableError extends Error {}

interface Bias {
  latitude: number;
  longitude: number;
}

async function getJson(url: string, signal?: AbortSignal) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new PlacesUnavailableError(`Places HTTP ${response.status}`);
  const body = await response.json();
  if (body.status !== "OK" && body.status !== "ZERO_RESULTS") throw new PlacesUnavailableError(`Places ${body.status}`);
  return body;
}

export const newSessionToken = () => uuid.v4();

export async function autocomplete(
  input: string,
  { language, sessionToken, bias, signal }: { language: string; sessionToken: string; bias?: Bias | null; signal?: AbortSignal },
): Promise<PlacePrediction[]> {
  const params = new URLSearchParams({ input, key: config.googleApiKey, language, sessiontoken: sessionToken });
  if (bias) {
    params.set("location", `${bias.latitude},${bias.longitude}`);
    params.set("radius", "50000");
  }
  const body = await getJson(`${BASE}/autocomplete/json?${params}`, signal);
  return (body.predictions ?? []).map((p: any) => ({
    placeId: p.place_id,
    title: p.structured_formatting?.main_text ?? p.description,
    subtitle: p.structured_formatting?.secondary_text ?? "",
  }));
}

export async function placeDetails(
  prediction: PlacePrediction,
  { language, sessionToken }: { language: string; sessionToken: string },
): Promise<{ latitude: number; longitude: number; address: string }> {
  const params = new URLSearchParams({
    place_id: prediction.placeId,
    key: config.googleApiKey,
    language,
    sessiontoken: sessionToken,
    fields: "geometry",
  });
  const body = await getJson(`${BASE}/details/json?${params}`);
  const location = body.result?.geometry?.location;
  if (!location) throw new PlacesUnavailableError("Place has no location");
  // The name the rider picked leads the address (a description can start with the district instead).
  const address = prediction.subtitle ? `${prediction.title}, ${prediction.subtitle}` : prediction.title;
  return { latitude: location.lat, longitude: location.lng, address };
}

/** Debounced predictions for a query; stale requests are aborted. */
export const usePlaceSearch = (query: string, { language, sessionToken, bias }: { language: string; sessionToken: string; bias?: Bias | null }) => {
  const [state, setState] = useState<{ results: PlacePrediction[]; loading: boolean; error: boolean }>({
    results: [],
    loading: false,
    error: false,
  });
  const biasRef = useRef(bias);
  biasRef.current = bias;

  useEffect(() => {
    const text = query.trim();
    if (text.length < 2 || !config.googleApiKey) {
      setState({ results: [], loading: false, error: text.length >= 2 && !config.googleApiKey });
      return;
    }
    const controller = new AbortController();
    setState((current) => ({ ...current, loading: true, error: false }));
    const timer = setTimeout(() => {
      autocomplete(text, { language, sessionToken, bias: biasRef.current, signal: controller.signal })
        .then((results) => setState({ results, loading: false, error: false }))
        .catch((error) => {
          if (controller.signal.aborted) return;
          console.warn("Place search failed:", error instanceof Error ? error.message : error);
          setState({ results: [], loading: false, error: true });
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, language, sessionToken]);

  return state;
};
