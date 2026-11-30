import type { Db, Queryable, Row } from "../db";
import { generateCopy, validateCopy, type CampaignCopy } from "../ads/copy";
import { checkBudget, loadBudgetCampaigns, planBudget } from "../ads/budget";
import { ALL_FORMATS, renderCreative, type CreativeFormat } from "../ads/creative";
import { buildAdSetPlans } from "../ads/plan";
import { enqueue } from "../jobs/queue";
import { notify } from "../notify";
import { autoLaunchPermitted, getSettings, getShop } from "../shops";

export const MAX_ZIPS_PER_CAMPAIGN = 200;

/** ZIPs that will actually be targeted: manual per-opportunity override wins over computed eligibility. */
export interface OppZip {
  zip: string;
  city: string | null;
  state: string | null;
  hail_in: number;
  storm_date: string | Date | null;
  distance_mi: number | null;
  population: number | null;
  housing_units: number | null;
  eligible: boolean;
  ineligible_reason: string | null;
  user_override: "include" | "exclude" | null;
  boundary_source: string;
  meta_key: string | null;
  meta_supported: boolean | null;
  effective: boolean;
}

export async function effectiveZips(q: Queryable, shopId: string, opportunityId: string): Promise<OppZip[]> {
  const rows = await q.query<Omit<OppZip, "effective">>(
    `SELECT * FROM opportunity_zips WHERE opportunity_id=$1 AND shop_id=$2
     ORDER BY hail_in DESC, distance_mi ASC`,
    [opportunityId, shopId],
  );
  return rows.map((r) => ({ ...r, effective: r.user_override ? r.user_override === "include" : r.eligible }));
}

async function logoDataUri(q: Queryable, shopId: string, assetId: string | null): Promise<string | null> {
  if (!assetId) return null;
  const a = (await q.query<{ mime: string; data_b64: string }>("SELECT mime, data_b64 FROM assets WHERE id=$1 AND shop_id=$2", [assetId, shopId]))[0];
  return a ? `data:${a.mime};base64,${a.data_b64}` : null;
}

/** Render and store the three creative formats for a campaign (replaces any existing ones). */
export async function renderCampaignCreatives(db: Db, shopId: string, campaignId: string, copy: CampaignCopy) {
  const shop = await getShop(db, shopId);
  if (!shop) throw new Error("shop not found");
  const logo = await logoDataUri(db, shopId, shop.logo_asset_id);
  const ctaLabel = "Request an inspection";
  for (const format of ALL_FORMATS) {
    const png = await renderCreative(format as CreativeFormat, {
      shopName: shop.name, headline: copy.imageHeadline, subline: copy.imageSubline, cta: ctaLabel,
      phone: shop.phone, website: shop.website, logoDataUri: logo,
    });
    await db.tx(async (t) => {
      const old = await t.query<{ asset_id: string }>("DELETE FROM creatives WHERE campaign_id=$1 AND format=$2 AND shop_id=$3 RETURNING asset_id", [campaignId, format, shopId]);
      if (old.length) await t.query("DELETE FROM assets WHERE id = ANY($1::uuid[]) AND shop_id=$2", [old.map((o) => o.asset_id), shopId]);
      const [asset] = await t.query<{ id: string }>(
        "INSERT INTO assets (shop_id, kind, mime, data_b64) VALUES ($1,'creative','image/png',$2) RETURNING id",
        [shopId, png.toString("base64")],
      );
      await t.query("INSERT INTO creatives (campaign_id, shop_id, format, asset_id) VALUES ($1,$2,$3,$4)", [campaignId, shopId, format, asset.id]);
    });
  }
}

/**
 * Steps 5–7: build a campaign draft for an opportunity — territory ZIPs, budget plan, ad sets, four
 * caption variants, three creative formats — then route it to approval or (if the shop pre-authorized
 * it and limits allow) straight to publishing.
 */
export async function draftCampaign(db: Db, opportunityId: string): Promise<{ campaignId: string | null; outcome: string }> {
  const opp = (await db.query<Row>("SELECT * FROM opportunities WHERE id=$1", [opportunityId]))[0];
  if (!opp) return { campaignId: null, outcome: "opportunity missing" };
  const shopId: string = opp.shop_id;
  if (opp.status !== "new") return { campaignId: null, outcome: `opportunity is ${opp.status}` };
  const existing = (await db.query<Row>("SELECT id FROM campaigns WHERE opportunity_id=$1 AND status NOT IN ('cancelled','failed')", [opportunityId]))[0];
  if (existing) return { campaignId: existing.id, outcome: "already drafted" };

  const [shop, settings] = await Promise.all([getShop(db, shopId), getSettings(db, shopId)]);
  if (!shop) return { campaignId: null, outcome: "shop missing" };
  const zips = (await effectiveZips(db, shopId, opportunityId)).filter((z) => z.effective);
  if (!zips.length) return { campaignId: null, outcome: "no eligible zips" };
  const capped = zips.slice(0, MAX_ZIPS_PER_CAMPAIGN);

  const ev = (await db.query<Row>("SELECT city, state FROM storm_events WHERE id=$1", [opp.storm_event_id]))[0];
  const cityCount = new Map<string, number>();
  for (const z of capped) if (z.city) cityCount.set(z.city, (cityCount.get(z.city) ?? 0) + 1);
  const topCity = [...cityCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ev?.city ?? null;
  const stormDate = capped.filter((z) => z.storm_date).map((z) => new Date(z.storm_date as string)).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;

  const copy = generateCopy({ shopName: shop.name, area: topCity, stormDate, confirmed: opp.confidence === "confirmed" });
  const problems = validateCopy(copy);
  if (problems.length) throw new Error("Generated copy failed validation: " + problems.join("; "));

  const days = settings.campaign_duration_days;
  const budget = planBudget(settings, days);
  const plans = buildAdSetPlans({
    lifetimeCents: budget.lifetime_budget_cents,
    facebookEnabled: settings.facebook_enabled,
    instagramEnabled: settings.instagram_enabled,
    facebookPct: settings.facebook_pct,
    placements: settings.placements,
  });
  if (!plans.length) {
    await notify(db, shopId, { kind: "campaign_blocked", title: "Campaign not created: no placements enabled", body: "Enable at least one Facebook or Instagram placement in Automation settings.", link: "/app/settings" });
    return { campaignId: null, outcome: "no placements" };
  }

  const name = `Stormroute · ${topCity ?? "Hail"} ${stormDate ? stormDate.toISOString().slice(0, 10) : ""}`.trim();
  const auto = autoLaunchPermitted(settings);

  const campaignId = await db.tx(async (t) => {
    const [c] = await t.query<{ id: string }>(
      `INSERT INTO campaigns (shop_id, opportunity_id, storm_event_id, name, status, lifetime_budget_cents, daily_equiv_cents, duration_days,
         facebook_pct, placements, zips, copy, auto_launched)
       VALUES ($1,$2,$3,$4,'draft',$5,$6,$7,$8,$9::jsonb,$10::text[],$11::jsonb,$12) RETURNING id`,
      [
        shopId, opportunityId, opp.storm_event_id, name, budget.lifetime_budget_cents, budget.daily_equiv_cents, days,
        settings.facebook_pct, JSON.stringify(settings.placements), capped.map((z) => z.zip), JSON.stringify(copy), auto,
      ],
    );
    for (const p of plans)
      await t.query(
        "INSERT INTO ad_sets (campaign_id, shop_id, platform, placement_group, budget_cents, targeting) VALUES ($1,$2,$3,$4,$5,$6::jsonb)",
        [c.id, shopId, p.platform, p.group, p.budget_cents, JSON.stringify(p)],
      );
    return c.id;
  });

  await renderCampaignCreatives(db, shopId, campaignId, copy);

  const budgetCheck = checkBudget(settings, await loadBudgetCampaigns(db, shopId), {
    lifetime_budget_cents: budget.lifetime_budget_cents, daily_equiv_cents: budget.daily_equiv_cents, adSetCount: plans.length, durationDays: days,
  });

  if (auto && budgetCheck.ok) {
    await db.query("UPDATE campaigns SET status='approved', approved_at=now(), updated_at=now() WHERE id=$1", [campaignId]);
    await db.query("UPDATE opportunities SET status='launching', updated_at=now() WHERE id=$1", [opportunityId]);
    await enqueue(db, { type: "campaign.publish", payload: { campaignId }, dedupeKey: `campaign.publish:${campaignId}:auto`, shopId, maxAttempts: 8 });
    await notify(db, shopId, { kind: "campaign_auto", title: `Campaign auto-launching: ${name}`, body: `Within your authorized limits ($${(budget.lifetime_budget_cents / 100).toFixed(2)} over ${days} days, ${capped.length} ZIP codes).`, link: `/app/campaigns/${campaignId}` });
    return { campaignId, outcome: "auto-launching" };
  }

  const note = auto && !budgetCheck.ok ? `Auto-launch held: ${budgetCheck.reasons.join(" ")}` : null;
  await db.query("UPDATE campaigns SET status='pending_approval', last_error=$2, updated_at=now() WHERE id=$1", [campaignId, note]);
  await db.query("UPDATE opportunities SET status='pending_approval', updated_at=now() WHERE id=$1", [opportunityId]);
  await notify(db, shopId, {
    kind: "approval_needed",
    title: `Campaign awaiting your approval: ${name}`,
    body: note ?? `Review the ZIP codes, ad copy and budget ($${(budget.lifetime_budget_cents / 100).toFixed(2)} over ${days} days) before anything is spent.`,
    link: `/app/campaigns/${campaignId}`,
  });
  return { campaignId, outcome: "pending approval" };
}
