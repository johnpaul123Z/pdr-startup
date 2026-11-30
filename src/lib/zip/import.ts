import { unzipSync } from "fflate";
import type { Db } from "../db";
import { fetchWithRetry, log } from "../log";

const GEONAMES_URL = "https://download.geonames.org/export/zip/US.zip";
const GAZETTEER_URL = "https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2023_Gazetteer/2023_Gaz_zcta_national.zip";
const POP_URL =
  "https://api.census.gov/data/2020/dec/dhc?get=P1_001N,H1_001N&for=zip%20code%20tabulation%20area:*";

export interface GeonamesZip { zip: string; city: string; state: string; lat: number; lon: number }

/** GeoNames postal codes (CC-BY 4.0): country, zip, place, admin1, state, ..., lat, lon, accuracy */
export function parseGeonames(txt: string): GeonamesZip[] {
  const out: GeonamesZip[] = [];
  for (const line of txt.split("\n")) {
    const c = line.split("\t");
    if (c.length < 11 || c[0] !== "US") continue;
    const lat = Number(c[9]);
    const lon = Number(c[10]);
    if (!/^\d{5}$/.test(c[1]) || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    out.push({ zip: c[1], city: c[2], state: c[4], lat, lon });
  }
  return out;
}

/** Census Gazetteer ZCTA file: GEOID, ALAND, AWATER, ALAND_SQMI, AWATER_SQMI, INTPTLAT, INTPTLONG */
export function parseGazetteer(txt: string): Map<string, { sqmi: number; lat: number; lon: number }> {
  const lines = txt.split("\n").filter(Boolean);
  const header = lines[0].split("\t").map((h) => h.trim());
  const iId = header.indexOf("GEOID");
  const iSq = header.indexOf("ALAND_SQMI");
  const iLat = header.indexOf("INTPTLAT");
  const iLon = header.indexOf("INTPTLONG");
  const m = new Map<string, { sqmi: number; lat: number; lon: number }>();
  for (const line of lines.slice(1)) {
    const c = line.split("\t").map((s) => s.trim());
    const sqmi = Number(c[iSq]);
    if (c[iId] && Number.isFinite(sqmi)) m.set(c[iId], { sqmi, lat: Number(c[iLat]), lon: Number(c[iLon]) });
  }
  return m;
}

async function download(url: string, provider: string): Promise<Uint8Array> {
  const res = await fetchWithRetry(url, { provider, retries: 3, timeoutMs: 120000 });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

function unzipText(buf: Uint8Array, suffix: string): string {
  const files = unzipSync(buf);
  const name = Object.keys(files).find((n) => n.endsWith(suffix));
  if (!name) throw new Error(`${suffix} not found in archive`);
  return new TextDecoder().decode(files[name]);
}

export async function upsertZips(db: Db, rows: { zip: string; city: string; state: string; lat: number; lon: number; sqmi: number | null }[]) {
  const CHUNK = 2000;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const c = rows.slice(i, i + CHUNK);
    await db.query(
      `INSERT INTO zip_codes (zip, city, state, lat, lon, land_sqmi)
       SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::float8[], $5::float8[], $6::float8[])
       ON CONFLICT (zip) DO UPDATE SET city=EXCLUDED.city, state=EXCLUDED.state, lat=EXCLUDED.lat, lon=EXCLUDED.lon, land_sqmi=EXCLUDED.land_sqmi`,
      [c.map((r) => r.zip), c.map((r) => r.city), c.map((r) => r.state), c.map((r) => r.lat), c.map((r) => r.lon), c.map((r) => r.sqmi)],
    );
  }
}

/** Download & load all US ZIP centroids (GeoNames) with land area (Census ZCTA gazetteer). */
export async function importZipCodes(db: Db): Promise<number> {
  log("info", "zip import: downloading");
  const [geoBuf, gazBuf] = await Promise.all([download(GEONAMES_URL, "geonames"), download(GAZETTEER_URL, "census")]);
  const zips = parseGeonames(unzipText(geoBuf, "US.txt"));
  const gaz = parseGazetteer(unzipText(gazBuf, ".txt"));
  if (zips.length < 30000) throw new Error(`GeoNames returned only ${zips.length} ZIPs; refusing partial import`);
  await upsertZips(
    db,
    zips.map((z) => ({ ...z, sqmi: gaz.get(z.zip)?.sqmi ?? null })),
  );
  log("info", "zip import: done", { zips: zips.length, withArea: zips.filter((z) => gaz.has(z.zip)).length });
  return zips.length;
}

/** 2020 Census DHC: total population and housing units per ZCTA. Real counts, never estimated here. */
export async function importPopulation(db: Db): Promise<number> {
  const res = await fetchWithRetry(POP_URL, { provider: "census", retries: 3, timeoutMs: 120000, redirect: "follow" });
  if (!res.ok) throw new Error(`Census population API -> HTTP ${res.status}`);
  const text = await res.text();
  let json: string[][];
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("Census population API returned non-JSON (service busy or in maintenance)");
  }
  const [, ...rows] = json;
  const zips: string[] = [], pops: number[] = [], hus: number[] = [];
  for (const r of rows) {
    const p = Number(r[0]), h = Number(r[1]);
    if (/^\d{5}$/.test(r[2]) && Number.isFinite(p) && Number.isFinite(h)) { zips.push(r[2]); pops.push(p); hus.push(h); }
  }
  if (zips.length < 20000) throw new Error(`Census returned only ${zips.length} ZCTAs`);
  const CHUNK = 5000;
  for (let i = 0; i < zips.length; i += CHUNK) {
    await db.query(
      `UPDATE zip_codes z SET population = v.p, housing_units = v.h
       FROM unnest($1::text[], $2::int[], $3::int[]) AS v(zip, p, h) WHERE z.zip = v.zip`,
      [zips.slice(i, i + CHUNK), pops.slice(i, i + CHUNK), hus.slice(i, i + CHUNK)],
    );
  }
  return zips.length;
}
