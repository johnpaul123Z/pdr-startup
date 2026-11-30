import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkBudget, planBudget, reservedCents, type BudgetCampaign } from "@/lib/ads/budget";
import { generateCopy, validateCopy } from "@/lib/ads/copy";
import { ALL_FORMATS, FORMAT_SIZES, renderCreative } from "@/lib/ads/creative";
import { buildAdSetPlans } from "@/lib/ads/plan";
import type { Db } from "@/lib/db";
import { circlePolygon } from "@/lib/geo";
import { draftCampaign } from "@/lib/pipeline/draft";
import { processStormEvent, qualifyEventForShop } from "@/lib/pipeline/opportunities";
import { autoLaunchPermitted, exceedsLimits, getSettings, saveSettings, setZipOverride, type ShopSettings } from "@/lib/shops";
import { ingestReports } from "@/lib/weather/ingest";
import { findAffectedZips, zipEligibility } from "@/lib/zip/match";
import { cacheBoundary, makeShop, report, seedZips, testDb } from "./helpers";

// ------------------------------------------------------------------ pure logic

const base = { daily_budget_cents: 5000, per_storm_budget_cents: 20000, monthly_budget_cents: 100000, max_active_campaigns: 2 };
const camp = (o: Partial<BudgetCampaign> = {}): BudgetCampaign => ({ id: "c", status: "active", lifetime_budget_cents: 10000, daily_equiv_cents: 1500, spend_cents: 0, reference_at: new Date(), ...o });
const proposed = { lifetime_budget_cents: 10000, daily_equiv_cents: 1500, adSetCount: 4, durationDays: 7 };

describe("budget validation", () => {
  it("allows a campaign inside every limit", () => expect(checkBudget(base, [], proposed).ok).toBe(true));
  it("blocks a campaign above the per-storm limit", () => {
    const r = checkBudget(base, [], { ...proposed, lifetime_budget_cents: 25000 });
    expect(r.ok).toBe(false);
    expect(r.reasons.join()).toMatch(/per-storm/);
  });
  it("blocks when the max number of active campaigns is reached", () => {
    const r = checkBudget(base, [camp({ id: "1" }), camp({ id: "2" })], proposed);
    expect(r.reasons.join()).toMatch(/maximum of 2 active/);
  });
  it("blocks when summed daily budgets would exceed the daily cap", () => {
    const r = checkBudget(base, [camp({ daily_equiv_cents: 4000 })], { ...proposed, daily_equiv_cents: 1500 });
    expect(r.reasons.join()).toMatch(/Daily budget limit/);
  });
  it("reserves worst-case monthly spend (lifetime budget) and blocks when it would not fit", () => {
    const r = checkBudget({ ...base, max_active_campaigns: 20, daily_budget_cents: 100000 }, [camp({ lifetime_budget_cents: 95000, daily_equiv_cents: 100 })], proposed);
    expect(r.reasons.join()).toMatch(/Monthly budget limit/);
  });
  it("does not count last month's campaigns against this month", () => {
    const lastMonth = new Date(Date.now() - 45 * 86400_000);
    const r = checkBudget({ ...base, max_active_campaigns: 20 }, [camp({ status: "completed", reference_at: lastMonth, spend_cents: 99000, daily_equiv_cents: 0 })], proposed);
    expect(r.ok).toBe(true);
  });
  it("refuses budgets too small to deliver ($1/day/ad set minimum) and zero budgets", () => {
    expect(checkBudget(base, [], { ...proposed, lifetime_budget_cents: 2000, adSetCount: 4 }).reasons.join()).toMatch(/too small/);
    expect(checkBudget(base, [], { ...proposed, lifetime_budget_cents: 0 }).ok).toBe(false);
  });
  it("completed campaigns hold only their actual spend; drafts hold nothing", () => {
    expect(reservedCents(camp({ status: "completed", spend_cents: 1234 }))).toBe(1234);
    expect(reservedCents(camp({ status: "active", spend_cents: 100 }))).toBe(10000);
    expect(reservedCents(camp({ status: "pending_approval" }))).toBe(0);
  });
  it("plans a lifetime budget that is the hard cap min(per-storm, daily × days)", () => {
    expect(planBudget({ daily_budget_cents: 5000, per_storm_budget_cents: 20000 }, 7).lifetime_budget_cents).toBe(20000);
    expect(planBudget({ daily_budget_cents: 1000, per_storm_budget_cents: 20000 }, 7).lifetime_budget_cents).toBe(7000);
  });
});

describe("ad set planning (placements & platform split)", () => {
  const all = { fb_feed: true, fb_story: true, ig_feed: true, ig_story: true, ig_reels: true };
  it("allocates exactly the lifetime budget across ad sets, with no rounding leak", () => {
    for (const total of [20000, 9999, 12345, 101]) {
      const plans = buildAdSetPlans({ lifetimeCents: total, facebookEnabled: true, instagramEnabled: true, facebookPct: 37, placements: all });
      expect(plans.reduce((a, p) => a + p.budget_cents, 0)).toBe(total);
    }
  });
  it("never creates Instagram ad sets unless Instagram is enabled", () => {
    const plans = buildAdSetPlans({ lifetimeCents: 10000, facebookEnabled: true, instagramEnabled: false, facebookPct: 50, placements: all });
    expect(plans.every((p) => p.platform === "facebook")).toBe(true);
    expect(plans.reduce((a, p) => a + p.budget_cents, 0)).toBe(10000);
  });
  it("separates feed and stories/reels ad sets so creatives match placements", () => {
    const plans = buildAdSetPlans({ lifetimeCents: 10000, facebookEnabled: true, instagramEnabled: true, facebookPct: 50, placements: all });
    expect(plans.map((p) => `${p.platform}:${p.group}`).sort()).toEqual(["facebook:feed", "facebook:stories", "instagram:feed", "instagram:stories"]);
    expect(plans.find((p) => p.platform === "instagram" && p.group === "stories")?.instagram_positions).toEqual(["story", "reels"]);
  });
  it("returns nothing when no placement is enabled", () => {
    expect(buildAdSetPlans({ lifetimeCents: 10000, facebookEnabled: true, instagramEnabled: true, facebookPct: 50, placements: { fb_feed: false, fb_story: false, ig_feed: false, ig_story: false, ig_reels: false } })).toEqual([]);
  });
});

describe("ad copy rules", () => {
  const ctx = { shopName: "Dent Co", area: "Plano", stormDate: new Date("2025-06-01T20:00:00Z"), confirmed: true };
  it("generates four valid caption variants", () => {
    const c = generateCopy(ctx);
    expect(c.captions).toHaveLength(4);
    expect(validateCopy(c)).toEqual([]);
  });
  it("only says hail was 'reported' when a ground report exists", () => {
    expect(generateCopy(ctx).captions[3]).toMatch(/Hail was reported near Plano on Jun 1/);
    const radar = generateCopy({ ...ctx, confirmed: false });
    expect(radar.captions.join(" ")).not.toMatch(/was reported/);
    expect(radar.imageSubline).not.toMatch(/reported/);
  });
  it("rejects misleading claims", () => {
    const bad = (text: string) => validateCopy({ ...generateCopy(ctx), captions: [text, "b", "c", "d"] });
    expect(bad("We guarantee your dents are gone")).not.toEqual([]);
    expect(bad("Free estimate for everyone")).not.toEqual([]);
    expect(bad("Act now, last chance!")).not.toEqual([]);
    expect(bad("Insurance will cover everything")).not.toEqual([]);
    expect(bad("We waive your deductible")).not.toEqual([]);
    expect(bad("The best price in town")).not.toEqual([]);
    expect(validateCopy({ ...generateCopy(ctx), captions: ["only", "three", "captions"] })).not.toEqual([]);
  });
});

describe("creative rendering", () => {
  it("renders square, landscape and vertical PNGs at the correct pixel sizes", async () => {
    for (const f of ALL_FORMATS) {
      const png = await renderCreative(f, { shopName: "Dent Co", headline: "Hail damage on your vehicle?", subline: "Hail reported near Plano", cta: "Request an inspection", phone: "555-0100", website: "https://example.test", logoDataUri: null });
      expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(png.readUInt32BE(16)).toBe(FORMAT_SIZES[f].w);
      expect(png.readUInt32BE(20)).toBe(FORMAT_SIZES[f].h);
    }
  });
});

describe("shop settings and auto-launch authorization", () => {
  let db: Db;
  let shopId: string, userId: string;
  beforeAll(async () => { db = await testDb(); ({ shopId, userId } = await makeShop(db, "Settings Shop", 32.9, -97)); });
  afterAll(async () => { await db.close(); });

  const form = (o: Record<string, unknown> = {}) => ({
    monitoring_enabled: true, min_hail_in: 1, max_distance_mi: 25, service_radius_mi: 25, allow_radar_indicated: false,
    daily_budget: 50, per_storm_budget: 200, monthly_budget: 1000, max_active_campaigns: 3, campaign_duration_days: 7,
    facebook_enabled: true, instagram_enabled: true, facebook_pct: 50,
    placements: { fb_feed: true, fb_story: true, ig_feed: true, ig_story: true, ig_reels: true },
    auto_launch: false, require_approval: true, authorize_auto_launch: false, cooldown_hours: 72, pause_on_budget_limit: true, ...o,
  });

  it("defaults to manual approval with auto-launch off", async () => {
    const s = await getSettings(db, shopId);
    expect(s.auto_launch).toBe(false);
    expect(autoLaunchPermitted(s)).toBe(false);
  });
  it("refuses auto-launch without explicit authorization of the limits", async () => {
    const r = await saveSettings(db, shopId, userId, form({ auto_launch: true, require_approval: false }));
    expect(r.ok).toBe(false);
    expect(autoLaunchPermitted(await getSettings(db, shopId))).toBe(false);
  });
  it("accepts auto-launch with authorization, and records who/when", async () => {
    const r = await saveSettings(db, shopId, userId, form({ auto_launch: true, require_approval: false, authorize_auto_launch: true }));
    expect(r.ok).toBe(true);
    const s = await getSettings(db, shopId);
    expect(autoLaunchPermitted(s)).toBe(true);
    expect(s.auto_launch_limits?.per_storm_budget_cents).toBe(20000);
  });
  it("revokes permission when limits are raised above what was authorized", async () => {
    const r = await saveSettings(db, shopId, userId, form({ auto_launch: true, require_approval: false, per_storm_budget: 400 }));
    expect(r.ok).toBe(false); // raised without re-authorizing
    await db.query("UPDATE shop_settings SET per_storm_budget_cents=40000 WHERE shop_id=$1", [shopId]); // simulate a raised limit
    expect(autoLaunchPermitted(await getSettings(db, shopId))).toBe(false);
  });
  it("turning auto-launch off clears the authorization", async () => {
    await saveSettings(db, shopId, userId, form());
    const s = await getSettings(db, shopId);
    expect(s.auto_launch_authorized_at).toBeNull();
    expect(s.auto_launch_limits).toBeNull();
  });
  it("validates ranges, radius options and budget relationships", async () => {
    expect((await saveSettings(db, shopId, userId, form({ max_distance_mi: 30 }))).ok).toBe(false);
    expect((await saveSettings(db, shopId, userId, form({ monthly_budget: 100, per_storm_budget: 200 }))).ok).toBe(false);
    expect((await saveSettings(db, shopId, userId, form({ facebook_enabled: false, instagram_enabled: false }))).ok).toBe(false);
    expect((await saveSettings(db, shopId, userId, form({ auto_launch: true, require_approval: true, authorize_auto_launch: true }))).ok).toBe(false);
    expect(exceedsLimits({ daily_budget_cents: 2, per_storm_budget_cents: 1, monthly_budget_cents: 1, max_active_campaigns: 1, campaign_duration_days: 1 }, { daily_budget_cents: 1, per_storm_budget_cents: 1, monthly_budget_cents: 1, max_active_campaigns: 1, campaign_duration_days: 1 })).toBe(true);
  });
});

// ------------------------------------------------------------------ ZIP + territory (database, TEST DATA)

const ZIPS = [
  { zip: "76001", lat: 32.9, lon: -97.0 },   // directly under the storm
  { zip: "76002", lat: 32.93, lon: -97.03 }, // ~3 mi away, inside footprint
  { zip: "76003", lat: 32.9, lon: -96.8 },   // ~11 mi east: outside a 5-mi footprint
  { zip: "76004", lat: 33.7, lon: -97.0 },   // ~55 mi north
];

describe("ZIP intersection and territory matching", () => {
  let db: Db;
  beforeAll(async () => {
    db = await testDb();
    await seedZips(db, ZIPS);
    for (const z of ZIPS) await cacheBoundary(db, z.zip, z.lat, z.lon, 2);
  });
  afterAll(async () => { await db.close(); });

  const rep = (over = {}) => ({ lat: 32.9, lon: -97.0, size_in: 2.0, impact_radius_mi: 5, polygon: null, occurred_at: new Date(), classification: "confirmed", ...over });

  it("returns exactly the ZIPs whose boundary intersects the hail footprint", async () => {
    const res = await findAffectedZips(db, [rep()]);
    expect(res.map((z) => z.zip).sort()).toEqual(["76001", "76002"]);
    expect(res.every((z) => z.boundarySource === "census_tiger")).toBe(true);
    expect(res[0].hailIn).toBe(2.0);
  });
  it("uses the NWS warning polygon (not a circle) when one exists", async () => {
    // The report's circle (radius 12 mi) would cover 76001, 76002 and 76003; the warning polygon only covers 76003.
    const poly = JSON.stringify(circlePolygon(32.9, -96.8, 1).geometry);
    const withPolygon = await findAffectedZips(db, [rep({ impact_radius_mi: 12, polygon: poly })]);
    expect(withPolygon.map((z) => z.zip)).toEqual(["76003"]);
    const circleOnly = await findAffectedZips(db, [rep({ impact_radius_mi: 12 })]);
    expect(circleOnly.map((z) => z.zip).sort()).toEqual(["76001", "76002", "76003"]);
  });
  it("labels equal-area approximations when no boundary is available", async () => {
    await seedZips(db, [{ zip: "76009", lat: 32.9, lon: -97.01 }]);
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ features: [] }), { status: 200 })) as never;
    try {
      const res = await findAffectedZips(db, [rep()]);
      expect(res.find((z) => z.zip === "76009")?.boundarySource).toBe("centroid_area_approx");
      expect(res.find((z) => z.zip === "76001")?.boundarySource).toBe("census_tiger");
    } finally { globalThis.fetch = orig; }
  });
  it("ignores PO-box/unique ZIPs that have no Census area instead of inventing a shape for them", async () => {
    await db.query("INSERT INTO zip_codes (zip, city, state, lat, lon, land_sqmi) VALUES ('76999','Testville','TX',32.9,-97.0,NULL)");
    const res = await findAffectedZips(db, [rep()]);
    expect(res.map((z) => z.zip)).not.toContain("76999");
    await db.query("DELETE FROM zip_codes WHERE zip='76999'");
  });
  it("keeps the highest hail size and latest date when several reports hit one ZIP", async () => {
    const res = await findAffectedZips(db, [rep({ size_in: 1.0, occurred_at: new Date("2025-06-02") }), rep({ size_in: 2.5, occurred_at: new Date("2025-06-01") })]);
    const z = res.find((x) => x.zip === "76001")!;
    expect(z.hailIn).toBe(2.5);
    expect(z.stormDate.toISOString().slice(0, 10)).toBe("2025-06-02");
  });
  it("applies service radius, manual excludes and manual includes (excludes win)", () => {
    const t = { lat: 32.9, lon: -97.0, serviceRadiusMi: 10, overrides: new Map<string, "include" | "exclude">() };
    expect(zipEligibility(ZIPS[0], t).eligible).toBe(true);
    expect(zipEligibility(ZIPS[2], t)).toMatchObject({ eligible: false, reason: expect.stringMatching(/service radius/) });
    t.overrides.set("76003", "include");
    expect(zipEligibility(ZIPS[2], t).eligible).toBe(true);
    t.overrides.set("76001", "exclude");
    expect(zipEligibility(ZIPS[0], t)).toMatchObject({ eligible: false, reason: "Excluded by shop" });
  });
  it("qualifies storms by hail size, distance and report confidence", () => {
    const shop = { lat: 32.9, lon: -97.0 };
    const s = { min_hail_in: 1.5, max_distance_mi: 25, allow_radar_indicated: false };
    const r = (o = {}) => ({ id: "r", ...rep(), ...o });
    expect(qualifyEventForShop([r({ size_in: 1.25 })], shop, s)).toMatchObject({ qualifies: false, reason: expect.stringMatching(/1.5/) });
    expect(qualifyEventForShop([r({ size_in: 2 })], shop, s).qualifies).toBe(true);
    expect(qualifyEventForShop([r({ size_in: 2, lat: 35, lon: -97 })], shop, s).qualifies).toBe(false);
    expect(qualifyEventForShop([r({ size_in: 2, classification: "radar_indicated" })], shop, s)).toMatchObject({ qualifies: false, reason: expect.stringMatching(/radar-indicated/) });
    expect(qualifyEventForShop([r({ size_in: 2, classification: "radar_indicated" })], shop, { ...s, allow_radar_indicated: true })).toMatchObject({ qualifies: true, confidence: "radar_indicated" });
  });
});

// ------------------------------------------------------------------ end-to-end pipeline (database, TEST DATA)

describe("storm → opportunity → campaign draft pipeline", () => {
  let db: Db;
  let A: { shopId: string; userId: string };
  let B: { shopId: string; userId: string };
  let eventId: string;

  beforeAll(async () => {
    db = await testDb();
    await seedZips(db, ZIPS);
    for (const z of ZIPS) await cacheBoundary(db, z.zip, z.lat, z.lon, 2);
    A = await makeShop(db, "Shop A", 32.9, -97.0);                 // under the storm
    B = await makeShop(db, "Shop B", 36.2, -95.9);                 // ~230 mi away
    await ingestReports(db, [report({ lat: 32.9, lon: -97.0, sizeIn: 2.0, dedupeKey: "pipe-1" })]);
    [{ id: eventId }] = await db.query<{ id: string }>("SELECT id FROM storm_events");
  });
  afterAll(async () => { await db.close(); });

  it("creates an opportunity only for shops the storm matters to (tenant-scoped)", async () => {
    const res = await processStormEvent(db, eventId);
    expect(res).toEqual({ shopsEvaluated: 2, opportunities: 1 });
    const opps = await db.query<{ shop_id: string; status: string; zip_count: number }>("SELECT shop_id, status, zip_count FROM opportunities");
    expect(opps).toHaveLength(1);
    expect(opps[0]).toMatchObject({ shop_id: A.shopId, status: "new", zip_count: 2 });
    const zips = await db.query<{ shop_id: string }>("SELECT shop_id FROM opportunity_zips");
    expect(zips.every((z) => z.shop_id === A.shopId)).toBe(true);
  });

  it("is idempotent: re-processing the same storm never creates a second opportunity or draft job", async () => {
    await processStormEvent(db, eventId);
    await processStormEvent(db, eventId);
    expect(await db.query("SELECT id FROM opportunities")).toHaveLength(1);
    expect(await db.query("SELECT id FROM jobs WHERE type='campaign.draft'")).toHaveLength(1);
  });

  it("drafts a campaign with four captions, three creatives, ad sets that sum to the budget — pending approval", async () => {
    const [opp] = await db.query<{ id: string }>("SELECT id FROM opportunities");
    const res = await draftCampaign(db, opp.id);
    expect(res.outcome).toBe("pending approval");
    const [c] = await db.query<{ status: string; zips: string[]; lifetime_budget_cents: number; copy: { captions: string[] }; auto_launched: boolean }>("SELECT * FROM campaigns");
    expect(c.status).toBe("pending_approval");
    expect(c.auto_launched).toBe(false);
    expect([...c.zips].sort()).toEqual(["76001", "76002"]);
    expect(c.copy.captions).toHaveLength(4);
    expect(c.lifetime_budget_cents).toBe(20000);
    const sets = await db.query<{ budget_cents: number }>("SELECT budget_cents FROM ad_sets");
    expect(sets.reduce((a, s) => a + s.budget_cents, 0)).toBe(20000);
    const cr = await db.query<{ format: string }>("SELECT format FROM creatives ORDER BY format");
    expect(cr.map((x) => x.format)).toEqual(["landscape", "square", "vertical"]);
    expect(await db.query("SELECT shop_id FROM meta_connections")).toHaveLength(0); // nothing published
  });

  it("prevents duplicate campaigns for one opportunity", async () => {
    const [opp] = await db.query<{ id: string; status: string }>("SELECT id, status FROM opportunities");
    expect(opp.status).toBe("pending_approval");
    expect((await draftCampaign(db, opp.id)).outcome).toMatch(/pending_approval/);
    await db.query("UPDATE opportunities SET status='new' WHERE id=$1", [opp.id]);
    expect((await draftCampaign(db, opp.id)).outcome).toBe("already drafted");
    await expect(db.query("INSERT INTO campaigns (shop_id, opportunity_id, storm_event_id, name, status, lifetime_budget_cents, daily_equiv_cents, duration_days, placements, copy) SELECT shop_id, id, storm_event_id, 'dup', 'draft', 100, 14, 7, '{}'::jsonb, '{}'::jsonb FROM opportunities")).rejects.toThrow(/campaigns_one_per_opportunity|duplicate key/);
    await db.query("UPDATE opportunities SET status='pending_approval' WHERE id=$1", [opp.id]);
  });

  it("holds back ZIPs already targeted recently (cooldown) when a nearby follow-up storm arrives", async () => {
    // 11 hours earlier than the first report: a separate storm event, still inside the 48 h actionable window.
    await ingestReports(db, [report({ lat: 32.9, lon: -97.0, sizeIn: 2.2, dedupeKey: "pipe-2", occurredAt: new Date(Date.now() - 12 * 3600_000) })]);
    const [ev2] = await db.query<{ id: string }>("SELECT storm_event_id AS id FROM hail_reports WHERE dedupe_key='pipe-2'");
    expect(ev2.id).not.toBe(eventId);
    await processStormEvent(db, ev2.id);
    const opp2 = (await db.query<{ status: string; skip_reason: string | null; zip_count: number }>("SELECT status, skip_reason, zip_count FROM opportunities WHERE storm_event_id=$1", [ev2.id]))[0];
    expect(opp2.zip_count).toBe(0);
    expect(opp2.status).toBe("skipped");
    expect(opp2.skip_reason).toMatch(/recently targeted/);
  });

  it("never triggers campaigns for historical storms (older than 48 hours)", async () => {
    const old = new Date(Date.now() - 5 * 86400_000);
    await ingestReports(db, [report({ lat: 33.7, lon: -97.0, sizeIn: 3, dedupeKey: "old-1", occurredAt: old })]);
    const [e] = await db.query<{ id: string }>("SELECT storm_event_id AS id FROM hail_reports WHERE dedupe_key='old-1'");
    await db.query("INSERT INTO shop_zip_overrides (shop_id, zip, mode) VALUES ($1,'76004','include') ON CONFLICT DO NOTHING", [A.shopId]);
    const before = (await db.query("SELECT id FROM opportunities")).length;
    expect(await processStormEvent(db, e.id)).toEqual({ shopsEvaluated: 0, opportunities: 0 });
    expect((await db.query("SELECT id FROM opportunities")).length).toBe(before);
  });

  it("manual ZIP overrides persist and validate input", async () => {
    await setZipOverride(db, A.shopId, "76003", "include");
    await setZipOverride(db, A.shopId, "76003", "exclude");
    expect((await db.query<{ mode: string }>("SELECT mode FROM shop_zip_overrides WHERE shop_id=$1 AND zip='76003'", [A.shopId]))[0].mode).toBe("exclude");
    await setZipOverride(db, A.shopId, "76003", "clear");
    expect(await db.query("SELECT 1 FROM shop_zip_overrides WHERE shop_id=$1 AND zip='76003'", [A.shopId])).toHaveLength(0);
    await expect(setZipOverride(db, A.shopId, "abc", "include")).rejects.toThrow();
  });
});

describe("auto-launch pipeline", () => {
  let db: Db;
  beforeAll(async () => { db = await testDb(); await seedZips(db, ZIPS); for (const z of ZIPS) await cacheBoundary(db, z.zip, z.lat, z.lon, 2); });
  afterAll(async () => { await db.close(); });

  async function scenario(name: string, settings: Record<string, unknown>, existing?: (shopId: string) => Promise<void>) {
    const { shopId } = await makeShop(db, name, 32.9, -97.0, { settings });
    if (existing) await existing(shopId);
    await ingestReports(db, [report({ lat: 32.9, lon: -97.0, sizeIn: 2.0, dedupeKey: `auto-${name}`, occurredAt: new Date(Date.now() - 3600_000 * (name.length)) })]);
    const [e] = await db.query<{ id: string }>("SELECT storm_event_id AS id FROM hail_reports WHERE dedupe_key=$1", [`auto-${name}`]);
    await processStormEvent(db, e.id);
    const [opp] = await db.query<{ id: string }>("SELECT id FROM opportunities WHERE shop_id=$1", [shopId]);
    return { shopId, oppId: opp.id, result: await draftCampaign(db, opp.id) };
  }
  const authorized = { auto_launch: true, require_approval: false, auto_launch_authorized_at: new Date().toISOString(), auto_launch_limits: { daily_budget_cents: 5000, per_storm_budget_cents: 20000, monthly_budget_cents: 100000, max_active_campaigns: 3, campaign_duration_days: 7 } };

  it("auto-launches (queues publishing) only when pre-authorized and within limits", async () => {
    const r = await scenario("AutoOne", authorized);
    expect(r.result.outcome).toBe("auto-launching");
    const [c] = await db.query<{ status: string; auto_launched: boolean }>("SELECT status, auto_launched FROM campaigns WHERE shop_id=$1", [r.shopId]);
    expect(c).toEqual({ status: "approved", auto_launched: true });
    expect(await db.query("SELECT id FROM jobs WHERE type='campaign.publish' AND shop_id=$1", [r.shopId])).toHaveLength(1);
  });
  it("falls back to manual approval when auto_launch lacks authorization", async () => {
    const r = await scenario("NoAuth", { auto_launch: true, require_approval: false });
    expect(r.result.outcome).toBe("pending approval");
  });
  it("holds an authorized auto-launch for approval if a budget limit would be exceeded", async () => {
    const r = await scenario("OverBudget", { ...authorized, monthly_budget_cents: 100000 }, async (shopId) => {
      await db.query("INSERT INTO campaigns (shop_id, name, status, lifetime_budget_cents, daily_equiv_cents, duration_days, placements, copy) VALUES ($1,'big','active',95000,100,7,'{}'::jsonb,'{}'::jsonb)", [shopId]);
    });
    expect(r.result.outcome).toBe("pending approval");
    const [c] = await db.query<{ last_error: string }>("SELECT last_error FROM campaigns WHERE shop_id=$1 AND opportunity_id IS NOT NULL", [r.shopId]);
    expect(c.last_error).toMatch(/Auto-launch held: .*Monthly budget limit/);
  });
});

export type _Unused = ShopSettings;
