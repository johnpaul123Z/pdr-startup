import { getDb } from "../src/lib/db";
import { fetchSpcArchive, fetchSpcLive } from "../src/lib/weather/spc";
import { fetchNwsLive } from "../src/lib/weather/nws";
import { ingestReports } from "../src/lib/weather/ingest";
import { findAffectedZips } from "../src/lib/zip/match";
import { searchReports } from "../src/lib/storms";

async function main() {
  const db = await getDb();
  const live = await fetchSpcLive();
  const nws = await fetchNwsLive();
  console.log("live SPC reports:", live.length, "| live NWS hail warnings:", nws.length);

  const day = new Date(Date.UTC(2025, 5, 1, 12));
  const arch = await fetchSpcArchive(day);
  console.log("archive 2025-06-01 reports:", arch.length);
  const r1 = await ingestReports(db, arch);
  console.log("ingest #1:", { ...r1, touchedEvents: r1.touchedEvents.length });
  const r2 = await ingestReports(db, arch);
  console.log("ingest #2 (dedupe check):", { ...r2, touchedEvents: r2.touchedEvents.length });

  const [{ n }] = await db.query<{ n: number }>("select count(*)::int n from storm_events");
  console.log("storm events:", n);
  const top = (await db.query<any>("select * from storm_events order by max_hail_in desc, report_count desc limit 1"))[0];
  console.log("largest event:", top.city, top.state, top.max_hail_in, "in,", top.report_count, "reports");

  const reports = await db.query<any>("select lat, lon, size_in, impact_radius_mi, polygon, occurred_at, classification from hail_reports where storm_event_id=$1", [top.id]);
  const t0 = Date.now();
  const zips = await findAffectedZips(db, reports);
  console.log(`affected ZIPs: ${zips.length} in ${Date.now() - t0}ms; boundary sources:`, zips.reduce((a: any, z) => ((a[z.boundarySource] = (a[z.boundarySource] || 0) + 1), a), {}));
  console.log(zips.slice(0, 5).map((z) => `${z.zip} ${z.city},${z.state} ${z.hailIn}"`));

  const found = await searchReports(db, { lat: top.centroid_lat, lon: top.centroid_lon, radiusMi: 25, minHailIn: 1 });
  console.log("search within 25mi of that storm, >=1in:", found.length);
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
