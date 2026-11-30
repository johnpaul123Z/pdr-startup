import type { Geometry } from "geojson";
import type { Queryable } from "../db";
import { circlePolygon, distanceMi, equivalentRadiusMi, geometriesIntersect } from "../geo";
import { getBoundaries } from "./boundaries";
import { zipsWithin } from "./lookup";

export interface ReportForMatch {
  lat: number;
  lon: number;
  size_in: number;
  impact_radius_mi: number;
  polygon: string | null;
  occurred_at: Date | string;
  classification: string;
}

export interface AffectedZip {
  zip: string;
  city: string | null;
  state: string | null;
  lat: number;
  lon: number;
  hailIn: number;
  stormDate: Date;
  population: number | null;
  housingUnits: number | null;
  /** census_tiger = real polygon intersection; centroid_area_approx = equal-area circle fallback */
  boundarySource: "census_tiger" | "centroid_area_approx";
  /** ZIP polygon (real boundary, or the labelled equal-area approximation) for map display. */
  geometry?: Geometry;
}

/** Impact footprint of a report: the NWS warning polygon when available, else an estimated circle. */
export function impactGeometry(r: ReportForMatch): Geometry {
  if (r.polygon) {
    try {
      return JSON.parse(r.polygon) as Geometry;
    } catch {
      /* fall through to circle */
    }
  }
  return circlePolygon(r.lat, r.lon, r.impact_radius_mi).geometry;
}

/**
 * ZIP codes whose area intersects the hail footprint of at least one report.
 * 1) cheap index prefilter on ZIP centroids, 2) exact polygon intersection using Census ZCTA
 *    boundaries (falls back to an equal-area circle if a boundary cannot be fetched; labelled).
 */
export async function findAffectedZips(q: Queryable, reports: ReportForMatch[]): Promise<AffectedZip[]> {
  type Cand = { zipRow: Awaited<ReturnType<typeof zipsWithin>>[number]; rep: ReportForMatch };
  const candidates: Cand[] = [];
  for (const rep of reports) {
    const near = await zipsWithin(q, rep.lat, rep.lon, rep.impact_radius_mi + 45);
    for (const z of near) {
      const eq = equivalentRadiusMi(z.land_sqmi);
      // Generous margin: real ZIP shapes can extend well past their equal-area circle.
      if (z.distance_mi <= rep.impact_radius_mi + 2 * eq + 1) candidates.push({ zipRow: z, rep });
    }
  }
  if (!candidates.length) return [];

  // ZIPs with no Census ZCTA (land area unknown) are PO-box / single-organisation ZIPs: they have no
  // residential geography, so they are never treated as affected areas (and never given an invented shape).
  const geographic = (z: { land_sqmi: number | null }) => z.land_sqmi != null && z.land_sqmi > 0;
  const uniq = [...new Set(candidates.filter((c) => geographic(c.zipRow)).map((c) => c.zipRow.zip))];
  const boundaries = await getBoundaries(q, uniq);
  const out = new Map<string, AffectedZip>();

  for (const { zipRow: z, rep } of candidates) {
    if (!geographic(z)) continue;
    const b = boundaries.get(z.zip);
    const zipGeom: Geometry = b ? b.geometry : circlePolygon(z.lat, z.lon, equivalentRadiusMi(z.land_sqmi)).geometry;
    if (!geometriesIntersect(zipGeom, impactGeometry(rep))) continue;
    const when = new Date(rep.occurred_at);
    const prev = out.get(z.zip);
    if (!prev) {
      out.set(z.zip, {
        zip: z.zip, city: z.city, state: z.state, lat: z.lat, lon: z.lon, hailIn: rep.size_in, stormDate: when,
        population: z.population, housingUnits: z.housing_units,
        boundarySource: b ? "census_tiger" : "centroid_area_approx",
        geometry: zipGeom,
      });
    } else {
      prev.hailIn = Math.max(prev.hailIn, rep.size_in);
      if (when > prev.stormDate) prev.stormDate = when;
    }
  }
  return [...out.values()];
}

export interface ShopTerritory {
  lat: number;
  lon: number;
  serviceRadiusMi: number;
  overrides: Map<string, "include" | "exclude">;
}

export interface Eligibility { eligible: boolean; reason: string | null; distanceMi: number }

/** Is this ZIP inside the shop's territory? Manual excludes always win; manual includes extend it. */
export function zipEligibility(z: { zip: string; lat: number; lon: number }, t: ShopTerritory): Eligibility {
  const d = distanceMi(t.lat, t.lon, z.lat, z.lon);
  const ov = t.overrides.get(z.zip);
  if (ov === "exclude") return { eligible: false, reason: "Excluded by shop", distanceMi: d };
  if (ov === "include") return { eligible: true, reason: null, distanceMi: d };
  if (d > t.serviceRadiusMi) return { eligible: false, reason: `Outside ${t.serviceRadiusMi}-mile service radius`, distanceMi: d };
  return { eligible: true, reason: null, distanceMi: d };
}
