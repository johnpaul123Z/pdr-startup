import type { Queryable } from "./db";
import { fetchWithRetry } from "./log";

export interface GeoResult {
  lat: number;
  lon: number;
  label: string;
  kind: "zip" | "city" | "address";
  zip?: string | null;
  city?: string | null;
  state?: string | null;
}

export const STATE_NAMES: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO", connecticut: "CT",
  delaware: "DE", florida: "FL", georgia: "GA", hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA",
  kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD", massachusetts: "MA", michigan: "MI",
  minnesota: "MN", mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV", "new hampshire": "NH",
  "new jersey": "NJ", "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND", ohio: "OH",
  oklahoma: "OK", oregon: "OR", pennsylvania: "PA", "rhode island": "RI", "south carolina": "SC", "south dakota": "SD",
  tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT", virginia: "VA", washington: "WA", "west virginia": "WV",
  wisconsin: "WI", wyoming: "WY", "district of columbia": "DC",
};
const STATE_CODES = new Set(Object.values(STATE_NAMES));

/** Parse "Dallas, TX" / "Dallas TX" / "Dallas, Texas" -> { city, state } or null. */
export function parseCityState(input: string): { city: string; state: string } | null {
  const s = input.trim().replace(/\s+/g, " ");
  const m = s.match(/^([A-Za-z.' -]+?)[, ]+\s*([A-Za-z ]+)$/);
  if (!m) return null;
  const st = m[2].trim();
  const code = st.length === 2 ? st.toUpperCase() : STATE_NAMES[st.toLowerCase()];
  if (!code || !STATE_CODES.has(code)) return null;
  return { city: m[1].trim().replace(/,$/, ""), state: code };
}

/** ZIP -> city -> street address, all backed by real data (local ZIP table, then the US Census Geocoder). */
export async function geocode(q: Queryable, input: string): Promise<GeoResult | null> {
  const text = input.trim();
  if (!text) return null;

  if (/^\d{5}(-\d{4})?$/.test(text)) {
    const zip = text.slice(0, 5);
    const r = (await q.query<{ lat: number; lon: number; city: string; state: string }>(
      "SELECT lat, lon, city, state FROM zip_codes WHERE zip=$1", [zip]))[0];
    return r ? { lat: r.lat, lon: r.lon, label: `${zip} — ${r.city}, ${r.state}`, kind: "zip", zip, city: r.city, state: r.state } : null;
  }

  const cs = parseCityState(text);
  if (cs && !/\d/.test(text)) {
    const r = (await q.query<{ lat: number; lon: number }>(
      "SELECT avg(lat) AS lat, avg(lon) AS lon FROM zip_codes WHERE lower(city)=lower($1) AND state=$2",
      [cs.city, cs.state],
    ))[0];
    if (r?.lat != null) return { lat: r.lat, lon: r.lon, label: `${cs.city}, ${cs.state}`, kind: "city", city: cs.city, state: cs.state };
    // Small towns often share a ZIP with a neighbour and have no ZIP of their own; fall back to the
    // places named in stored hail reports so any location that appears on the storm map is searchable.
    const rep = (await q.query<{ lat: number; lon: number }>(
      "SELECT avg(lat) AS lat, avg(lon) AS lon FROM hail_reports WHERE lower(city)=lower($1) AND state=$2",
      [cs.city, cs.state],
    ))[0];
    if (rep?.lat != null) return { lat: rep.lat, lon: rep.lon, label: `${cs.city}, ${cs.state}`, kind: "city", city: cs.city, state: cs.state };
  }
  // State only ("Texas" / "TX"): center of that state's ZIPs.
  const stateCode = text.length === 2 ? text.toUpperCase() : STATE_NAMES[text.toLowerCase()];
  if (stateCode && STATE_CODES.has(stateCode) && !/\d/.test(text)) {
    const r = (await q.query<{ lat: number; lon: number }>("SELECT avg(lat) AS lat, avg(lon) AS lon FROM zip_codes WHERE state=$1", [stateCode]))[0];
    if (r?.lat != null) return { lat: r.lat, lon: r.lon, label: stateCode, kind: "city", state: stateCode };
  }

  const res = await fetchWithRetry(
    "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?" +
      new URLSearchParams({ address: text, benchmark: "Public_AR_Current", format: "json" }),
    { provider: "census_geocoder", retries: 2, timeoutMs: 15000 },
  );
  if (!res.ok) return null;
  const json = (await res.json()) as {
    result?: { addressMatches?: { matchedAddress: string; coordinates: { x: number; y: number }; addressComponents?: { zip?: string; city?: string; state?: string } }[] };
  };
  const m = json.result?.addressMatches?.[0];
  if (!m) return null;
  return {
    lat: m.coordinates.y, lon: m.coordinates.x, label: m.matchedAddress, kind: "address",
    zip: m.addressComponents?.zip, city: m.addressComponents?.city, state: m.addressComponents?.state,
  };
}
