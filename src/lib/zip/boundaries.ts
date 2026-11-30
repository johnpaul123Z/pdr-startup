import type { Geometry } from "geojson";
import type { Queryable } from "../db";
import { fetchWithRetry, log } from "../log";

const TIGER =
  "https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/PUMA_TAD_TAZ_UGA_ZCTA/MapServer/1/query";

export interface Boundary { geometry: Geometry; source: "census_tiger" }

/** Fetch real ZCTA polygons from Census TIGERweb (generalised to ~50 m for performance). */
async function fetchFromTiger(zips: string[]): Promise<Map<string, Geometry>> {
  const out = new Map<string, Geometry>();
  const body = new URLSearchParams({
    where: `ZCTA5 IN (${zips.map((z) => `'${z.replace(/\D/g, "")}'`).join(",")})`,
    outFields: "ZCTA5",
    returnGeometry: "true",
    outSR: "4326",
    geometryPrecision: "4",
    maxAllowableOffset: "0.0005",
    f: "geojson",
  });
  const res = await fetchWithRetry(TIGER, {
    provider: "census_tiger",
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    retries: 2,
    timeoutMs: 45000,
  });
  if (!res.ok) throw new Error(`TIGERweb HTTP ${res.status}`);
  const json = (await res.json()) as { features?: { properties: { ZCTA5: string }; geometry: Geometry | null }[]; error?: unknown };
  if (json.error) throw new Error("TIGERweb error: " + JSON.stringify(json.error).slice(0, 200));
  for (const f of json.features ?? []) if (f.geometry) out.set(f.properties.ZCTA5, f.geometry);
  return out;
}

/**
 * Boundaries for the given ZIPs: cache first, then Census TIGERweb. ZIPs that cannot be fetched
 * are simply absent from the result (callers fall back to the area-equivalent circle and label it).
 */
export async function getBoundaries(q: Queryable, zips: string[]): Promise<Map<string, Boundary>> {
  const result = new Map<string, Boundary>();
  if (!zips.length) return result;
  const cached = await q.query<{ zip: string; geojson: string }>(
    "SELECT zip, geojson FROM zip_boundaries WHERE zip = ANY($1::text[])",
    [zips],
  );
  for (const c of cached) result.set(c.zip, { geometry: JSON.parse(c.geojson), source: "census_tiger" });
  const missing = zips.filter((z) => !result.has(z));
  for (let i = 0; i < missing.length; i += 20) {
    const batch = missing.slice(i, i + 20);
    try {
      const fetched = await fetchFromTiger(batch);
      for (const [zip, geometry] of fetched) {
        await q.query(
          `INSERT INTO zip_boundaries (zip, geojson, source) VALUES ($1,$2,'census_tiger')
           ON CONFLICT (zip) DO UPDATE SET geojson=EXCLUDED.geojson, fetched_at=now()`,
          [zip, JSON.stringify(geometry)],
        );
        result.set(zip, { geometry, source: "census_tiger" });
      }
    } catch (e) {
      log("warn", "TIGERweb boundary fetch failed; falling back to approximation", { err: String(e), batch: batch.length });
    }
  }
  return result;
}
