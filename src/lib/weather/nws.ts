import type { Polygon, MultiPolygon } from "geojson";
import { isValidLatLon, maxVertexDistanceMi, ringCentroid } from "../geo";
import { fetchWithRetry } from "../log";
import type { NormalizedReport } from "./types";

interface AlertFeature {
  id?: string;
  geometry: Polygon | MultiPolygon | null;
  properties: {
    id?: string;
    event?: string;
    areaDesc?: string;
    sent?: string;
    effective?: string;
    onset?: string | null;
    expires?: string;
    ends?: string | null;
    parameters?: Record<string, string[] | undefined>;
  };
}

/** "/O.NEW.KFWD.SV.W.0123.250601T2100Z-250601T2145Z/" -> "KFWD.SV.W.0123.2025" (stable across updates). */
export function vtecKey(vtec: string | undefined): string | null {
  const m = vtec?.match(/\/[A-Z]\.[A-Z]{3}\.([A-Z]{4})\.([A-Z]{2})\.([A-Z])\.(\d{4})\.(\d{2})/);
  return m ? `${m[1]}.${m[2]}.${m[3]}.${m[4]}.20${m[5]}` : null;
}

function parseHailSize(v: string | undefined): number | null {
  if (!v) return null;
  const n = parseFloat(v.replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * NWS Severe Thunderstorm Warnings carry a forecaster-assigned maximum hail size. A warning is a
 * forecast/radar-based product: it is stored as `radar_indicated` unless the forecaster tagged the
 * hail threat OBSERVED.
 */
export function parseNwsAlerts(features: AlertFeature[]): NormalizedReport[] {
  const out: NormalizedReport[] = [];
  for (const f of features) {
    const p = f.properties;
    if (p.event !== "Severe Thunderstorm Warning" || !f.geometry) continue;
    const size = parseHailSize(p.parameters?.maxHailSize?.[0]);
    if (!size) continue;
    const { lat, lon } = ringCentroid(f.geometry);
    if (!isValidLatLon(lat, lon)) continue;
    const key = vtecKey(p.parameters?.VTEC?.[0]) ?? p.id ?? f.id;
    if (!key) continue;
    const threat = (p.parameters?.hailThreat?.[0] || "").toUpperCase();
    const occurred = new Date(p.onset || p.effective || p.sent || Date.now());
    out.push({
      dedupeKey: `nws:${key}`,
      source: "nws_warning",
      classification: threat === "OBSERVED" ? "confirmed" : "radar_indicated",
      sizeIn: size,
      lat,
      lon,
      city: (p.areaDesc || "").split(";")[0].trim() || null,
      state: null,
      county: null,
      occurredAt: occurred,
      impactRadiusMi: Math.min(40, Math.max(2, maxVertexDistanceMi(f.geometry, lat, lon))),
      polygon: JSON.stringify(f.geometry),
      externalId: p.id ?? f.id ?? null,
      comments: threat ? `NWS hail threat: ${threat}` : "NWS Severe Thunderstorm Warning",
      expiresAt: p.expires ? new Date(p.expires) : null,
    });
  }
  return out;
}

export async function fetchNwsLive(): Promise<NormalizedReport[]> {
  const res = await fetchWithRetry(
    "https://api.weather.gov/alerts/active?event=Severe%20Thunderstorm%20Warning",
    {
      provider: "nws",
      headers: { "User-Agent": process.env.NWS_USER_AGENT || "Stormroute", Accept: "application/geo+json" },
      retries: 2,
      timeoutMs: 30000,
    },
  );
  if (!res.ok) throw new Error(`NWS alerts -> HTTP ${res.status}`);
  const json = (await res.json()) as { features?: AlertFeature[] };
  return parseNwsAlerts(json.features ?? []);
}
