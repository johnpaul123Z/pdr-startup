import type { Db, Row } from "../db";
import { distanceMi } from "../geo";
import { enqueue } from "../jobs/queue";
import { log } from "../log";
import { notify } from "../notify";
import { allShopsForMatching, getZipOverrides, type Shop, type ShopSettings } from "../shops";
import { findAffectedZips, zipEligibility, type ReportForMatch } from "../zip/match";

/** Storms older than this are historical: stored and searchable, but never trigger campaigns. */
export const ACTIONABLE_WINDOW_MS = 48 * 3600_000;

export interface QualifyResult {
  qualifies: boolean;
  reason?: string;
  reports: (ReportForMatch & { id: string })[];
  distanceMi: number;
  maxHailIn: number;
  confidence: "confirmed" | "radar_indicated";
}

/** Step 2 (Evaluate): does this storm event satisfy the shop's hail-size / distance / confidence rules? */
export function qualifyEventForShop(
  reports: (ReportForMatch & { id: string })[],
  shop: Pick<Shop, "lat" | "lon">,
  s: Pick<ShopSettings, "min_hail_in" | "max_distance_mi" | "allow_radar_indicated">,
): QualifyResult {
  const base = { reports: [] as QualifyResult["reports"], distanceMi: Infinity, maxHailIn: 0, confidence: "radar_indicated" as const };
  if (shop.lat == null || shop.lon == null) return { ...base, qualifies: false, reason: "Shop location not set" };
  const sized = reports.filter((r) => r.size_in >= s.min_hail_in);
  if (!sized.length) return { ...base, qualifies: false, reason: `No reports at or above ${s.min_hail_in}" hail` };
  const allowed = sized.filter((r) => r.classification === "confirmed" || s.allow_radar_indicated);
  if (!allowed.length) return { ...base, qualifies: false, reason: "Only radar-indicated hail (not confirmed by a ground report); your settings require confirmed reports" };
  const near = allowed.filter((r) => distanceMi(shop.lat!, shop.lon!, r.lat, r.lon) <= s.max_distance_mi + r.impact_radius_mi);
  if (!near.length) return { ...base, qualifies: false, reason: `Farther than ${s.max_distance_mi} miles from your shop` };
  const distance = Math.min(...near.map((r) => distanceMi(shop.lat!, shop.lon!, r.lat, r.lon)));
  return {
    qualifies: true,
    reports: near,
    distanceMi: distance,
    maxHailIn: Math.max(...near.map((r) => r.size_in)),
    confidence: near.some((r) => r.classification === "confirmed") ? "confirmed" : "radar_indicated",
  };
}

/** Steps 1–4: for a new/updated storm event, find every shop it matters to and build its opportunity. */
export async function processStormEvent(db: Db, eventId: string): Promise<{ shopsEvaluated: number; opportunities: number }> {
  const ev = (await db.query<Row>("SELECT * FROM storm_events WHERE id=$1", [eventId]))[0];
  if (!ev) return { shopsEvaluated: 0, opportunities: 0 };
  if (Date.now() - new Date(ev.last_report_at).getTime() > ACTIONABLE_WINDOW_MS) {
    await db.query("UPDATE storm_events SET processed_at=now() WHERE id=$1", [eventId]);
    return { shopsEvaluated: 0, opportunities: 0 }; // historical
  }
  const reports = await db.query<ReportForMatch & { id: string }>(
    "SELECT id, lat, lon, size_in, impact_radius_mi, polygon, occurred_at, classification FROM hail_reports WHERE storm_event_id=$1",
    [eventId],
  );
  const shops = await allShopsForMatching(db);
  let made = 0;
  for (const shop of shops) {
    const res = await evaluateShop(db, shop, shop.settings, ev, reports);
    if (res) made++;
  }
  await db.query("UPDATE storm_events SET processed_at=now() WHERE id=$1", [eventId]);
  return { shopsEvaluated: shops.length, opportunities: made };
}

async function evaluateShop(db: Db, shop: Shop & { settings: ShopSettings }, s: ShopSettings, ev: Row, all: (ReportForMatch & { id: string })[]): Promise<boolean> {
  const q = qualifyEventForShop(all, shop, s);
  const existing = (await db.query<Row>("SELECT id, status FROM opportunities WHERE shop_id=$1 AND storm_event_id=$2", [shop.id, ev.id]))[0];
  if (!q.qualifies) {
    if (existing && ["new", "skipped"].includes(existing.status))
      await db.query("UPDATE opportunities SET status='skipped', skip_reason=$2, updated_at=now() WHERE id=$1", [existing.id, q.reason ?? null]);
    return false;
  }
  if (existing && !["new", "skipped"].includes(existing.status)) return false; // already actioned: never re-open

  // Step 3: ZIP codes in the hail footprint (real boundaries), then this shop's territory rules.
  const affected = await findAffectedZips(db, q.reports);
  const overrides = await getZipOverrides(db, shop.id);
  const territory = { lat: shop.lat!, lon: shop.lon!, serviceRadiusMi: s.service_radius_mi, overrides };

  // Duplicate/cooldown prevention: ZIPs already targeted by a recent campaign of this shop are held back.
  const recent = await db.query<{ zips: string[] }>(
    `SELECT zips FROM campaigns WHERE shop_id=$1 AND status NOT IN ('cancelled','failed')
       AND COALESCE(published_at, created_at) > now() - make_interval(hours => $2)
       AND (opportunity_id IS NULL OR opportunity_id <> COALESCE($3::uuid, '00000000-0000-0000-0000-000000000000'))`,
    [shop.id, s.cooldown_hours, existing?.id ?? null],
  );
  const cooling = new Set(recent.flatMap((r) => r.zips));

  const rows = affected.map((z) => {
    const el = zipEligibility(z, territory);
    let eligible = el.eligible;
    let reason = el.reason;
    if (eligible && cooling.has(z.zip)) {
      eligible = false;
      reason = `Already targeted in the last ${s.cooldown_hours} hours`;
    }
    return { z, el, eligible, reason };
  });
  const eligibleRows = rows.filter((r) => r.eligible);

  const status = eligibleRows.length ? "new" : "skipped";
  const skipReason = eligibleRows.length ? null : rows.length ? "All affected ZIP codes are outside your territory, excluded, or recently targeted" : "No ZIP codes found in the hail footprint";
  const est = eligibleRows.some((r) => r.z.housingUnits != null) ? eligibleRows.reduce((a, r) => a + (r.z.housingUnits ?? 0), 0) : null;

  const opp = await db.tx(async (t) => {
    const [o] = await t.query<{ id: string; xmax: string }>(
      `INSERT INTO opportunities (shop_id, storm_event_id, status, skip_reason, distance_mi, max_hail_in, confidence, zip_count, est_housing_units)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (shop_id, storm_event_id) DO UPDATE SET status=EXCLUDED.status, skip_reason=EXCLUDED.skip_reason, distance_mi=EXCLUDED.distance_mi,
         max_hail_in=EXCLUDED.max_hail_in, confidence=EXCLUDED.confidence, zip_count=EXCLUDED.zip_count, est_housing_units=EXCLUDED.est_housing_units, updated_at=now()
       RETURNING id, xmax::text AS xmax`,
      [shop.id, ev.id, status, skipReason, q.distanceMi, q.maxHailIn, q.confidence, eligibleRows.length, est],
    );
    // Preserve per-opportunity manual overrides across recomputation.
    const prior = new Map((await t.query<{ zip: string; user_override: string | null }>("SELECT zip, user_override FROM opportunity_zips WHERE opportunity_id=$1", [o.id])).map((r) => [r.zip, r.user_override]));
    await t.query("DELETE FROM opportunity_zips WHERE opportunity_id=$1", [o.id]);
    for (const r of rows) {
      await t.query(
        `INSERT INTO opportunity_zips (opportunity_id, shop_id, zip, city, state, hail_in, storm_date, distance_mi, population, housing_units, eligible, ineligible_reason, user_override, boundary_source)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [o.id, shop.id, r.z.zip, r.z.city, r.z.state, r.z.hailIn, r.z.stormDate.toISOString(), r.el.distanceMi, r.z.population, r.z.housingUnits, r.eligible, r.reason, prior.get(r.z.zip) ?? null, r.z.boundarySource],
      );
    }
    return { id: o.id, isNew: !existing };
  });

  if (status === "new") {
    if (opp.isNew)
      await notify(db, shop.id, {
        kind: "opportunity",
        title: `New hail opportunity near ${ev.city ?? "your area"}${ev.state ? ", " + ev.state : ""}`,
        body: `${q.maxHailIn}" hail (${q.confidence === "confirmed" ? "confirmed report" : "radar-indicated"}), ${q.distanceMi.toFixed(0)} mi from your shop, ${eligibleRows.length} eligible ZIP code(s).`,
        link: `/app/opportunities/${opp.id}`,
      });
    await enqueue(db, {
      type: "campaign.draft",
      payload: { opportunityId: opp.id },
      dedupeKey: `campaign.draft:${opp.id}:${eligibleRows.length}`,
      shopId: shop.id,
    });
    log("info", "opportunity created", { shop: shop.id, event: ev.id, zips: eligibleRows.length });
    return true;
  }
  return false;
}
