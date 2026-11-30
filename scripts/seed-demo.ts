/**
 * DEVELOPMENT ONLY — creates a clearly labelled TEST shop and ONE synthetic hail report so the
 * approval / campaign screens can be exercised without waiting for a real storm.
 *
 * It refuses to run against a production database and must be pointed at a throwaway data dir:
 *   cp -r .data/pglite .data/demo
 *   STORMROUTE_DATA_DIR=.data/demo npx tsx scripts/seed-demo.ts
 *   STORMROUTE_DATA_DIR=.data/demo npm run dev
 *
 * Everything it creates is prefixed "[TEST DATA]". Never run this against real shop data.
 */
import { hashPassword } from "../src/lib/crypto";
import { getDb } from "../src/lib/db";
import { draftCampaign } from "../src/lib/pipeline/draft";
import { processStormEvent } from "../src/lib/pipeline/opportunities";
import { createShopWithOwner } from "../src/lib/shops";
import { ingestReports } from "../src/lib/weather/ingest";
import { estimateImpactRadiusMi } from "../src/lib/weather/types";

async function main() {
  if (process.env.DATABASE_URL || process.env.VERCEL || process.env.NODE_ENV === "production") throw new Error("Refusing to seed demo data into a real/production database.");
  if (!process.env.STORMROUTE_DATA_DIR) throw new Error("Set STORMROUTE_DATA_DIR to a throwaway directory (see header).");
  const db = await getDb();
  const email = "demo@stormroute.test";
  const { shopId } = await createShopWithOwner(db, {
    email, passwordHash: await hashPassword("demo-password-123"), shopName: "[TEST DATA] Demo PDR", address: "1500 Marilla St", city: "Dallas", state: "TX", zip: "75201",
    lat: 32.7763, lon: -96.7969, phone: "555-0100", website: "https://example.com",
  });
  await db.query("UPDATE shop_settings SET min_hail_in=1, allow_radar_indicated=true WHERE shop_id=$1", [shopId]);
  const occurredAt = new Date(Date.now() - 2 * 3600_000);
  await ingestReports(db, [{
    dedupeKey: "TEST-DATA-demo-1", source: "spc", classification: "confirmed", lat: 32.82, lon: -96.75, sizeIn: 1.75, city: "TEST DATA", state: "TX", county: null,
    occurredAt, impactRadiusMi: estimateImpactRadiusMi(1.75), polygon: null, externalId: null, comments: "TEST DATA — synthetic report for UI testing, not a real storm", expiresAt: null,
  }]);
  const [ev] = await db.query<{ id: string }>("SELECT storm_event_id AS id FROM hail_reports WHERE dedupe_key='TEST-DATA-demo-1'");
  await processStormEvent(db, ev.id);
  const [opp] = await db.query<{ id: string }>("SELECT id FROM opportunities WHERE shop_id=$1", [shopId]);
  const res = opp ? await draftCampaign(db, opp.id) : null;
  console.log(JSON.stringify({ login: email, password: "demo-password-123", shopId, opportunity: opp?.id, draft: res }, null, 2));
  await db.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
