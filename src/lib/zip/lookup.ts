import type { Queryable } from "../db";
import { bboxForRadius, distanceMi } from "../geo";

export interface ZipRow {
  zip: string;
  city: string | null;
  state: string | null;
  lat: number;
  lon: number;
  land_sqmi: number | null;
  population: number | null;
  housing_units: number | null;
}

/** ZIP codes whose centroid lies within `radiusMi` (index-assisted bbox, exact haversine filter). */
export async function zipsWithin(q: Queryable, lat: number, lon: number, radiusMi: number): Promise<(ZipRow & { distance_mi: number })[]> {
  const b = bboxForRadius(lat, lon, radiusMi);
  const rows = await q.query<ZipRow>(
    `SELECT zip, city, state, lat, lon, land_sqmi, population, housing_units FROM zip_codes
     WHERE lat BETWEEN $1 AND $2 AND lon BETWEEN $3 AND $4`,
    [b.minLat, b.maxLat, b.minLon, b.maxLon],
  );
  return rows
    .map((r) => ({ ...r, distance_mi: distanceMi(lat, lon, r.lat, r.lon) }))
    .filter((r) => r.distance_mi <= radiusMi)
    .sort((a, b2) => a.distance_mi - b2.distance_mi);
}

/** Nearest ZIP centroid (an approximation of "the ZIP containing this point"). */
export async function nearestZip(q: Queryable, lat: number, lon: number): Promise<ZipRow | null> {
  for (const r of [3, 8, 20]) {
    const rows = await zipsWithin(q, lat, lon, r);
    if (rows.length) return rows[0];
  }
  return null;
}

export async function zipCount(q: Queryable): Promise<number> {
  const r = await q.query<{ n: number }>("SELECT count(*)::int AS n FROM zip_codes");
  return r[0]?.n ?? 0;
}
