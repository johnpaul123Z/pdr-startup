import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { rateLimit } from "@/lib/ratelimit";
import { getSettings, getZipOverrides } from "@/lib/shops";
import { findAffectedZips, zipEligibility, type ReportForMatch } from "@/lib/zip/match";

export const dynamic = "force-dynamic";

/**
 * ZIP codes affected by the given hail reports (real Census boundaries intersected with the hail
 * footprint), annotated with this shop's territory eligibility. Reports are public weather data;
 * the shop-specific part (eligibility, distance) is computed from the caller's own session only.
 */
export async function GET(req: Request) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!(await rateLimit(`storm-zips:${session.userId}`, 30, 60))) return NextResponse.json({ error: "rate limited" }, { status: 429 });
  const ids = (new URL(req.url).searchParams.get("ids") || "").split(",").filter((s) => /^[0-9a-f-]{36}$/.test(s)).slice(0, 40);
  if (!ids.length) return NextResponse.json({ zips: [], geojson: { type: "FeatureCollection", features: [] } });
  const db = await getDb();
  const reports = await db.query<ReportForMatch & { id: string }>(
    "SELECT id, lat, lon, size_in, impact_radius_mi, polygon, occurred_at, classification FROM hail_reports WHERE id = ANY($1::uuid[])",
    [ids],
  );
  const affected = await findAffectedZips(db, reports);
  const settings = await getSettings(db, session.shop.id);
  const overrides = await getZipOverrides(db, session.shop.id);
  const shop = session.shop;
  const zips = affected.map((z) => {
    const el =
      shop.lat != null && shop.lon != null
        ? zipEligibility(z, { lat: shop.lat, lon: shop.lon, serviceRadiusMi: settings.service_radius_mi, overrides })
        : { eligible: false, reason: "Shop location not set", distanceMi: NaN };
    return {
      zip: z.zip, city: z.city, state: z.state, hail_in: z.hailIn, storm_date: z.stormDate, distance_mi: el.distanceMi,
      population: z.population, housing_units: z.housingUnits, eligible: el.eligible, reason: el.reason, boundary: z.boundarySource,
    };
  });
  const byZip = new Map(zips.map((z) => [z.zip, z]));
  return NextResponse.json({
    zips: zips.sort((a, b) => a.distance_mi - b.distance_mi),
    geojson: {
      type: "FeatureCollection",
      features: affected.filter((z) => z.geometry).map((z) => ({ type: "Feature", geometry: z.geometry, properties: { zip: z.zip, hail_in: z.hailIn, eligible: byZip.get(z.zip)?.eligible ?? false, boundary: z.boundarySource } })),
    },
  });
}
