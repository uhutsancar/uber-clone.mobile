import type { MapStyleElement } from "react-native-maps";

/** Quiet base maps: roads and labels stay legible, business POIs and transit noise step back. */
export const lightMapStyle: MapStyleElement[] = [
  { elementType: "geometry", stylers: [{ color: "#f3f3f0" }] },
  { elementType: "labels.text.fill", stylers: [{ color: "#5c6370" }] },
  { elementType: "labels.text.stroke", stylers: [{ color: "#f6f6f3" }] },
  { featureType: "poi", elementType: "labels.icon", stylers: [{ visibility: "off" }] },
  { featureType: "poi.business", stylers: [{ visibility: "off" }] },
  { featureType: "poi.park", elementType: "geometry", stylers: [{ color: "#dfeadb" }] },
  { featureType: "road", elementType: "geometry", stylers: [{ color: "#ffffff" }] },
  { featureType: "road.arterial", elementType: "geometry", stylers: [{ color: "#ffffff" }] },
  { featureType: "road.highway", elementType: "geometry", stylers: [{ color: "#e4e4de" }] },
  { featureType: "road.highway", elementType: "geometry.stroke", stylers: [{ color: "#d6d6cf" }] },
  { featureType: "road.local", elementType: "labels.text.fill", stylers: [{ color: "#8a909b" }] },
  { featureType: "transit", stylers: [{ visibility: "off" }] },
  { featureType: "water", elementType: "geometry", stylers: [{ color: "#cfdbe6" }] },
  { featureType: "water", elementType: "labels.text.fill", stylers: [{ color: "#7a8a99" }] },
];

export const darkMapStyle: MapStyleElement[] = [
  { elementType: "geometry", stylers: [{ color: "#13161a" }] },
  { elementType: "labels.text.fill", stylers: [{ color: "#8b929d" }] },
  { elementType: "labels.text.stroke", stylers: [{ color: "#0b0d10" }] },
  { featureType: "administrative", elementType: "geometry.stroke", stylers: [{ color: "#2a2f37" }] },
  { featureType: "poi", elementType: "labels.icon", stylers: [{ visibility: "off" }] },
  { featureType: "poi.business", stylers: [{ visibility: "off" }] },
  { featureType: "poi", elementType: "geometry", stylers: [{ color: "#171b20" }] },
  { featureType: "poi.park", elementType: "geometry", stylers: [{ color: "#152019" }] },
  { featureType: "road", elementType: "geometry", stylers: [{ color: "#232830" }] },
  { featureType: "road", elementType: "geometry.stroke", stylers: [{ color: "#1a1e24" }] },
  { featureType: "road.highway", elementType: "geometry", stylers: [{ color: "#2e343e" }] },
  { featureType: "road.local", elementType: "labels.text.fill", stylers: [{ color: "#6b727d" }] },
  { featureType: "transit", stylers: [{ visibility: "off" }] },
  { featureType: "water", elementType: "geometry", stylers: [{ color: "#0d1620" }] },
  { featureType: "water", elementType: "labels.text.fill", stylers: [{ color: "#4b5a6a" }] },
];
