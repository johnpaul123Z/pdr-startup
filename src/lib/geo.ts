import bbox from "@turf/bbox";
import booleanIntersects from "@turf/boolean-intersects";
import circle from "@turf/circle";
import { feature } from "@turf/helpers";
import type { Feature, Geometry, Polygon, MultiPolygon } from "geojson";

export const EARTH_RADIUS_MI = 3958.7613;
export const RADIUS_OPTIONS = [5, 10, 25, 50, 100] as const;

const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in miles (haversine). */
export function distanceMi(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_MI * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Bounding box (degrees) that fully contains a circle; used as a cheap index pre-filter. */
export function bboxForRadius(lat: number, lon: number, radiusMi: number) {
  const dLat = (radiusMi / EARTH_RADIUS_MI) * (180 / Math.PI);
  const cosLat = Math.max(0.01, Math.cos(rad(lat)));
  const dLon = dLat / cosLat;
  return { minLat: lat - dLat, maxLat: lat + dLat, minLon: lon - dLon, maxLon: lon + dLon };
}

export function circlePolygon(lat: number, lon: number, radiusMi: number): Feature<Polygon> {
  return circle([lon, lat], Math.max(radiusMi, 0.05), { units: "miles", steps: 48 });
}

/** Radius (miles) of a circle with the same area as `sqMi`. */
export function equivalentRadiusMi(sqMi: number | null | undefined): number {
  if (!sqMi || sqMi <= 0) return 2;
  return Math.sqrt(sqMi / Math.PI);
}

export function geometriesIntersect(a: Geometry, b: Geometry): boolean {
  return booleanIntersects(feature(a), feature(b));
}

export function geometryBBox(g: Geometry): [number, number, number, number] {
  return bbox(feature(g)) as [number, number, number, number];
}

/** Centroid by averaging outer-ring vertices; adequate for small warning polygons. */
export function ringCentroid(g: Polygon | MultiPolygon): { lat: number; lon: number } {
  const ring = g.type === "Polygon" ? g.coordinates[0] : g.coordinates[0][0];
  const pts = ring.slice(0, -1);
  const lon = pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const lat = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  return { lat, lon };
}

export function maxVertexDistanceMi(g: Polygon | MultiPolygon, lat: number, lon: number): number {
  const ring = g.type === "Polygon" ? g.coordinates[0] : g.coordinates[0][0];
  return Math.max(...ring.map((p) => distanceMi(lat, lon, p[1], p[0])));
}

export function isValidLatLon(lat: unknown, lon: unknown): lat is number {
  return (
    typeof lat === "number" && typeof lon === "number" && Number.isFinite(lat) && Number.isFinite(lon) &&
    lat >= 17 && lat <= 72 && lon >= -180 && lon <= -60 // US + territories incl. AK/HI
  );
}
