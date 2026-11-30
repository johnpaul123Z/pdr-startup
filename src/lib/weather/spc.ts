import { isValidLatLon } from "../geo";
import { fetchWithRetry } from "../log";
import { estimateImpactRadiusMi, type NormalizedReport } from "./types";

const BASE = "https://www.spc.noaa.gov/climo/reports";

/** Minimal RFC-4180 line parser (SPC comments may be quoted and contain commas). */
export function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

/** SPC "convective day" runs 12:00 UTC → 12:00 UTC the next calendar day. */
export function convectiveDayStart(now: Date): Date {
  const shifted = new Date(now.getTime() - 12 * 3600_000);
  return new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(), 12, 0, 0));
}

const ymd = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, "");

/** Strip SPC range/bearing prefix: "5 SSE Groesbeck" -> "Groesbeck". */
export function cleanLocation(loc: string): string {
  return loc.replace(/^\s*\d+(\.\d+)?\s+[NSEW]{1,3}\s+/i, "").trim();
}

/** Parse one SPC hail CSV. `convDay` is the 12Z start of the convective day the file covers. */
export function parseSpcHailCsv(csv: string, convDay: Date): NormalizedReport[] {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return [];
  const header = parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const idx = (n: string) => header.indexOf(n);
  const [iTime, iSize, iLoc, iCounty, iState, iLat, iLon, iCom] =
    ["time", "size", "location", "county", "state", "lat", "lon", "comments"].map(idx);
  if (iTime < 0 || iSize < 0 || iLat < 0 || iLon < 0) throw new Error("Unexpected SPC CSV header: " + lines[0]);

  const out: NormalizedReport[] = [];
  for (const line of lines.slice(1)) {
    const c = parseCsvLine(line);
    const time = (c[iTime] || "").padStart(4, "0");
    const hh = Number(time.slice(0, 2));
    const mm = Number(time.slice(2, 4));
    const sizeHundredths = Number(c[iSize]);
    const lat = Number(c[iLat]);
    const lon = Number(c[iLon]);
    if (!Number.isFinite(sizeHundredths) || sizeHundredths <= 0 || !Number.isFinite(hh) || !Number.isFinite(mm)) continue;
    if (!isValidLatLon(lat, lon)) continue;
    const sizeIn = sizeHundredths / 100;
    const day = new Date(convDay);
    if (hh < 12) day.setUTCDate(day.getUTCDate() + 1);
    day.setUTCHours(hh, mm, 0, 0);
    out.push({
      dedupeKey: `spc:${ymd(convDay)}:${time}:${lat.toFixed(2)}:${lon.toFixed(2)}`,
      source: "spc",
      classification: "confirmed",
      sizeIn,
      lat,
      lon,
      city: cleanLocation(c[iLoc] || "") || null,
      state: (c[iState] || "").trim().toUpperCase() || null,
      county: (c[iCounty] || "").trim() || null,
      occurredAt: day,
      impactRadiusMi: estimateImpactRadiusMi(sizeIn),
      polygon: null,
      externalId: null,
      comments: (c[iCom] || "").trim() || null,
      expiresAt: null,
    });
  }
  return out;
}

async function fetchCsv(url: string): Promise<string> {
  const res = await fetchWithRetry(url, {
    provider: "spc",
    headers: { "User-Agent": process.env.NWS_USER_AGENT || "Stormroute" },
    retries: 2,
  });
  if (!res.ok) throw new Error(`SPC ${url} -> HTTP ${res.status}`);
  return res.text();
}

/** Live feed: current and previous convective day. */
export async function fetchSpcLive(now = new Date()): Promise<NormalizedReport[]> {
  const today = convectiveDayStart(now);
  const yesterday = new Date(today.getTime() - 24 * 3600_000);
  const [t, y] = await Promise.all([
    fetchCsv(`${BASE}/today_hail.csv`),
    fetchCsv(`${BASE}/yesterday_hail.csv`),
  ]);
  return [...parseSpcHailCsv(y, yesterday), ...parseSpcHailCsv(t, today)];
}

/** Historical archive for one convective day (YYMMDD_rpts_hail.csv). Returns [] if not published. */
export async function fetchSpcArchive(day: Date): Promise<NormalizedReport[]> {
  const d = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 12));
  const stamp = ymd(d).slice(2);
  const res = await fetchWithRetry(`${BASE}/${stamp}_rpts_hail.csv`, {
    provider: "spc",
    headers: { "User-Agent": process.env.NWS_USER_AGENT || "Stormroute" },
  });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`SPC archive ${stamp} -> HTTP ${res.status}`);
  return parseSpcHailCsv(await res.text(), d);
}
