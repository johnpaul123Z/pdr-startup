import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { geocode } from "@/lib/geocode";
import { rateLimit } from "@/lib/ratelimit";
import { getSettings } from "@/lib/shops";
import { providerFreshness, searchReports } from "@/lib/storms";

export const dynamic = "force-dynamic";

/** Search real hail reports by location (ZIP / city / state / address / map point) and radius. */
export async function GET(req: Request) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!(await rateLimit(`storms:${session.userId}`, 120, 60))) return NextResponse.json({ error: "rate limited" }, { status: 429 });
  const db = await getDb();
  const sp = new URL(req.url).searchParams;
  const settings = await getSettings(db, session.shop.id);

  let center: { lat: number; lon: number; label: string } | null = null;
  const q = sp.get("q")?.trim();
  if (q) {
    const g = await geocode(db, q).catch(() => null);
    if (!g) return NextResponse.json({ error: `Couldn't find "${q}". Try a ZIP code, "City, ST", or a full street address.` }, { status: 404 });
    center = { lat: g.lat, lon: g.lon, label: g.label };
  } else if (sp.get("lat") && sp.get("lon")) {
    center = { lat: Number(sp.get("lat")), lon: Number(sp.get("lon")), label: "Map point" };
  }
  const radius = Number(sp.get("radius") || 0) || undefined;
  const days = sp.get("days") === "all" ? null : Math.min(Number(sp.get("days") || 7), 3650);
  const minHail = sp.get("min") ? Number(sp.get("min")) : undefined;
  const maxHail = sp.get("max") ? Number(sp.get("max")) : undefined;
  const cls = sp.get("class");
  const reports = await searchReports(db, {
    lat: center?.lat, lon: center?.lon, radiusMi: center && radius ? radius : undefined,
    minHailIn: minHail, maxHailIn: maxHail,
    since: days ? new Date(Date.now() - days * 86400_000) : undefined,
    state: sp.get("state") || undefined,
    classification: cls === "confirmed" || cls === "radar_indicated" ? cls : undefined,
  });
  return NextResponse.json({
    center,
    reports,
    shop: { name: session.shop.name, lat: session.shop.lat, lon: session.shop.lon, serviceRadiusMi: settings.service_radius_mi, maxDistanceMi: settings.max_distance_mi },
    freshness: await providerFreshness(db),
  });
}
