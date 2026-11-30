import type { Db, Row } from "../db";
import { checkBudget, loadBudgetCampaigns } from "../ads/budget";
import type { CampaignCopy } from "../ads/copy";
import { env } from "../env";
import { enqueue } from "../jobs/queue";
import { audit, log } from "../log";
import { notify } from "../notify";
import { getSettings, getShop } from "../shops";
import { graph, graphAll, MetaApiError } from "./client";
import { getConnection, getTokens, markNeedsReauth, missingPermissions, tokenState } from "./connection";

/** Thrown for problems the shop must fix (not worth retrying). */
export class PublishBlocked extends Error {}

type Step = "zips" | "form" | "campaign" | "images" | "adsets" | "ads" | "activate" | "done";
const short = (id: string) => `SR-${id.replace(/-/g, "").slice(0, 8)}`;

async function setStep(db: Db, id: string, step: Step) {
  await db.query("UPDATE campaigns SET publish_step=$2, updated_at=now() WHERE id=$1", [id, step]);
}

/** Pure mapping from Meta statuses to Stormroute campaign status (unit-tested). */
export function mapMetaStatus(input: {
  campaignEffective?: string;
  campaignConfigured?: string;
  adEffective: string[];
  endAt?: Date | string | null;
  now?: Date;
}): { status: "in_review" | "active" | "paused" | "completed" | "failed" | "cancelled"; note?: string } {
  const c = (input.campaignEffective || "").toUpperCase();
  const ads = input.adEffective.map((s) => s.toUpperCase());
  const now = input.now ?? new Date();
  if (c === "DELETED" || c === "ARCHIVED") return { status: "cancelled", note: "Campaign is archived or deleted on Meta." };
  if (c === "COMPLETED" || (input.endAt && new Date(input.endAt) < now && c !== "PENDING_REVIEW")) return { status: "completed" };
  const disapproved = ads.filter((s) => s === "DISAPPROVED").length;
  if (ads.length && disapproved === ads.length) return { status: "failed", note: "Meta disapproved every ad in this campaign." };
  const active = ads.filter((s) => s === "ACTIVE").length;
  if (active > 0 && (c === "ACTIVE" || c === "WITH_ISSUES" || c === ""))
    return { status: "active", note: disapproved ? `${disapproved} ad(s) were disapproved by Meta; the rest are delivering.` : undefined };
  if (c === "PAUSED" || c === "CAMPAIGN_PAUSED" || input.campaignConfigured === "PAUSED") return { status: "paused" };
  return { status: "in_review", note: c === "WITH_ISSUES" ? "Meta reports issues with this campaign." : undefined };
}

/**
 * Publish an approved campaign through the Meta Marketing API. Resumable and idempotent: every Meta
 * object ID is persisted immediately, and before creating anything we look for an object we may
 * already have created (names carry an SR-<id> marker), so a crash or retry never duplicates ads.
 */
export async function publishCampaign(db: Db, campaignId: string): Promise<"published" | "blocked" | "skipped"> {
  // ---- Gate (serialised per shop so two campaigns can't both pass the budget check) ----
  const gate = await db.tx(async (q) => {
    const c = (await q.query<Row>("SELECT * FROM campaigns WHERE id=$1 FOR UPDATE", [campaignId]))[0];
    if (!c) return { kind: "skip" as const };
    if (!["approved", "publishing"].includes(c.status)) return { kind: "skip" as const };
    await q.query("SELECT 1 FROM shop_settings WHERE shop_id=$1 FOR UPDATE", [c.shop_id]);
    if (c.status === "approved") {
      const settings = await getSettings(q, c.shop_id);
      const others = (await loadBudgetCampaigns(q, c.shop_id)).filter((x) => x.id !== c.id);
      const adSets = await q.query("SELECT 1 FROM ad_sets WHERE campaign_id=$1", [c.id]);
      const check = checkBudget(settings, others, {
        lifetime_budget_cents: c.lifetime_budget_cents, daily_equiv_cents: c.daily_equiv_cents, adSetCount: adSets.length, durationDays: c.duration_days,
      });
      if (!check.ok) {
        const reason = check.reasons.join(" ");
        await q.query("UPDATE campaigns SET status='pending_approval', last_error=$2, updated_at=now() WHERE id=$1", [c.id, `Not launched: ${reason}`]);
        return { kind: "blocked" as const, shopId: c.shop_id, reason, name: c.name };
      }
      const start = new Date(Date.now() + 10 * 60_000);
      const end = new Date(start.getTime() + c.duration_days * 86400_000);
      await q.query("UPDATE campaigns SET status='publishing', publish_step='zips', start_at=$2, end_at=$3, last_error=NULL, updated_at=now() WHERE id=$1", [c.id, start.toISOString(), end.toISOString()]);
    }
    return { kind: "go" as const };
  });
  if (gate.kind === "skip") return "skipped";
  if (gate.kind === "blocked") {
    await notify(db, gate.shopId, { kind: "budget_blocked", title: `Campaign not launched (budget limit): ${gate.name}`, body: gate.reason, link: `/app/campaigns/${campaignId}` });
    await audit({ shopId: gate.shopId, action: "campaign.budget_blocked", entity: "campaign", entityId: campaignId, detail: { reason: gate.reason } });
    return "blocked";
  }

  const campaign = (await db.query<Row>("SELECT * FROM campaigns WHERE id=$1", [campaignId]))[0];
  const shopId: string = campaign.shop_id;
  try {
    await runPublishSteps(db, campaign);
    return "published";
  } catch (e) {
    if (e instanceof MetaApiError && e.isRetryable) throw e; // queue retries with backoff; state is resumable
    if (e instanceof MetaApiError && e.isAuthError) {
      await markNeedsReauth(db, shopId, e.display);
      await db.query("UPDATE campaigns SET status='pending_approval', last_error=$2, updated_at=now() WHERE id=$1", [campaignId, `Reconnect Meta, then approve again: ${e.display}`]);
      await notify(db, shopId, { kind: "meta_reauth", title: "Meta connection needs attention", body: e.display, link: "/app/integrations" });
      return "blocked";
    }
    if (e instanceof MetaApiError || e instanceof PublishBlocked) {
      const msg = e instanceof MetaApiError ? e.display : e.message;
      await db.query("UPDATE campaigns SET status='failed', last_error=$2, updated_at=now() WHERE id=$1", [campaignId, msg.slice(0, 1000)]);
      await db.query("UPDATE opportunities SET status='failed', updated_at=now() WHERE id=(SELECT opportunity_id FROM campaigns WHERE id=$1)", [campaignId]);
      await notify(db, shopId, { kind: "publish_failed", title: `Campaign failed to publish: ${campaign.name}`, body: msg, link: `/app/campaigns/${campaignId}` });
      await audit({ shopId, action: "campaign.publish_failed", entity: "campaign", entityId: campaignId, detail: { error: msg } });
      return "blocked";
    }
    throw e;
  }
}

async function runPublishSteps(db: Db, c: Row) {
  const shopId: string = c.shop_id;
  const id: string = c.id;
  const [conn, tokens, shop] = await Promise.all([getConnection(db, shopId), getTokens(db, shopId), getShop(db, shopId)]);
  if (!conn || !tokens || !shop) throw new PublishBlocked("Meta is not connected. Connect your Facebook account on the Integrations page.");
  if (tokenState(conn) !== "ok" && tokenState(conn) !== "expiring") throw new PublishBlocked("Your Meta access token expired. Reconnect on the Integrations page.");
  if (!conn.ad_account_id) throw new PublishBlocked("No ad account selected on the Integrations page.");
  if (!conn.page_id || !tokens.pageToken) throw new PublishBlocked("No Facebook Page selected on the Integrations page.");
  const missing = missingPermissions(conn);
  if (missing.length) throw new PublishBlocked(`Meta permissions missing: ${missing.join(", ")}. Reconnect and accept all permissions.`);

  const adSets = await db.query<Row>("SELECT * FROM ad_sets WHERE campaign_id=$1 AND shop_id=$2 ORDER BY platform, placement_group", [id, shopId]);
  if (adSets.some((a) => a.platform === "instagram") && !conn.ig_user_id)
    throw new PublishBlocked("Instagram placements are enabled but the selected Facebook Page has no linked Instagram professional account. Link one in Meta Business Suite or disable Instagram.");

  const copy = c.copy as CampaignCopy;
  const acct = conn.ad_account_id; // "act_123"
  const opts = { token: tokens.userToken, shopId };
  const tag = short(id);

  // ---- 1. Resolve ZIP codes to Meta geo keys. Unsupported ZIPs are dropped (never widened) and reported. ----
  await setStep(db, id, "zips");
  const zipKeys: string[] = [];
  const unsupported: { zip: string; reason: string }[] = [];
  const cached = new Map((await db.query<{ zip: string; meta_key: string | null; meta_supported: boolean | null }>(
    "SELECT zip, meta_key, meta_supported FROM opportunity_zips WHERE opportunity_id=$1 AND zip = ANY($2::text[])", [c.opportunity_id, c.zips])).map((r) => [r.zip, r]));
  const todo = (c.zips as string[]).filter((z) => cached.get(z)?.meta_supported == null);
  for (let i = 0; i < todo.length; i += 5) {
    await Promise.all(todo.slice(i, i + 5).map(async (zip) => {
      const res = await graph<{ data?: { key: string; name: string; type: string }[] }>("search", {
        ...opts, params: { type: "adgeolocation", location_types: ["zip"], country_code: "US", q: zip, limit: 5 },
      });
      const hit = (res.data ?? []).find((d) => d.type === "zip" && (d.key === `US:${zip}` || d.name === zip));
      await db.query("UPDATE opportunity_zips SET meta_key=$3, meta_supported=$4 WHERE opportunity_id=$1 AND zip=$2", [c.opportunity_id, zip, hit?.key ?? null, Boolean(hit)]);
      cached.set(zip, { zip, meta_key: hit?.key ?? null, meta_supported: Boolean(hit) });
    }));
  }
  for (const zip of c.zips as string[]) {
    const r = cached.get(zip);
    if (r?.meta_key) zipKeys.push(r.meta_key);
    else unsupported.push({ zip, reason: "Meta does not offer this ZIP code for targeting" });
  }
  if (!zipKeys.length) throw new PublishBlocked("Meta does not support ZIP-code targeting for any of the selected ZIP codes, so nothing was launched (Stormroute never widens targeting beyond the ZIP codes you chose).");
  await db.query("UPDATE campaigns SET excluded_zips=$2::jsonb WHERE id=$1", [id, JSON.stringify(unsupported)]);

  // ---- 2. Lead form (Page token) ----
  await setStep(db, id, "form");
  let formId: string | null = c.lead_form_id;
  if (!formId) {
    const formName = `Stormroute hail inspection ${tag}`;
    const forms = await graphAll<{ id: string; name: string }>(`${conn.page_id}/leadgen_forms`, { token: tokens.pageToken, shopId, params: { fields: "id,name", limit: 100 } });
    formId = forms.find((f) => f.name === formName)?.id ?? null;
    if (!formId) {
      const site = shop.website || env.appUrl;
      const res = await graph<{ id: string }>(`${conn.page_id}/leadgen_forms`, {
        method: "POST", token: tokens.pageToken, shopId,
        params: {
          name: formName,
          questions: [
            { type: "FULL_NAME" }, { type: "PHONE" }, { type: "EMAIL" }, { type: "ZIP" },
            { type: "CUSTOM", key: "vehicle", label: "Vehicle year, make and model" },
          ],
          privacy_policy: { url: shop.privacy_url || `${env.appUrl}/privacy`, link_text: "Privacy Policy" },
          follow_up_action_url: site,
          thank_you_page: { title: "Thanks!", body: `${shop.name} will contact you about your hail damage inspection.`, button_type: "VIEW_WEBSITE", button_text: "Visit website", website_url: site },
        },
      });
      formId = res.id;
    }
    await db.query("UPDATE campaigns SET lead_form_id=$2 WHERE id=$1", [id, formId]);
  }

  // ---- 3. Campaign (paused until everything exists) ----
  await setStep(db, id, "campaign");
  let metaCampaignId: string | null = c.meta_campaign_id;
  if (!metaCampaignId) {
    const found = await graphAll<{ id: string; name: string }>(`${acct}/campaigns`, {
      ...opts, params: { fields: "id,name", filtering: [{ field: "name", operator: "CONTAIN", value: tag }], limit: 5 },
    });
    metaCampaignId = found[0]?.id ?? null;
    if (!metaCampaignId) {
      const res = await graph<{ id: string }>(`${acct}/campaigns`, {
        ...opts, method: "POST",
        params: { name: `${c.name} [${tag}]`, objective: "OUTCOME_LEADS", status: "PAUSED", special_ad_categories: [], buying_type: "AUCTION", is_adset_budget_sharing_enabled: false },
      });
      metaCampaignId = res.id;
    }
    await db.query("UPDATE campaigns SET meta_campaign_id=$2 WHERE id=$1", [id, metaCampaignId]);
  }

  // ---- 4. Images ----
  await setStep(db, id, "images");
  const creatives = await db.query<Row>("SELECT c.id, c.format, c.meta_image_hash, a.data_b64 FROM creatives c JOIN assets a ON a.id=c.asset_id WHERE c.campaign_id=$1 AND c.shop_id=$2", [id, shopId]);
  const hashByFormat = new Map<string, string>();
  for (const cr of creatives) {
    let hash: string | null = cr.meta_image_hash;
    if (!hash) {
      const res = await graph<{ images?: Record<string, { hash: string }> }>(`${acct}/adimages`, { ...opts, method: "POST", params: { bytes: cr.data_b64, name: `${tag}-${cr.format}.png` } });
      hash = Object.values(res.images ?? {})[0]?.hash ?? null;
      if (!hash) throw new PublishBlocked(`Meta did not return an image hash for the ${cr.format} creative.`);
      await db.query("UPDATE creatives SET meta_image_hash=$2 WHERE id=$1", [cr.id, hash]);
    }
    hashByFormat.set(cr.format, hash);
  }

  // ---- 5. Ad sets (ZIP geo targeting + placements + lifetime budget as a hard cap) ----
  await setStep(db, id, "adsets");
  const existingSets = await graphAll<{ id: string; name: string }>(`${metaCampaignId}/adsets`, { ...opts, params: { fields: "id,name", limit: 50 } });
  for (const a of adSets) {
    if (a.meta_adset_id) continue;
    const name = `${a.platform} ${a.placement_group} [${tag}]`;
    let adsetId = existingSets.find((s) => s.name === name)?.id ?? null;
    if (!adsetId) {
      const plan = a.targeting as { publisher_platforms: string[]; facebook_positions?: string[]; instagram_positions?: string[] };
      const targeting: Record<string, unknown> = {
        geo_locations: { zips: zipKeys.map((key) => ({ key })), location_types: ["home"] },
        age_min: 18, age_max: 65,
        publisher_platforms: plan.publisher_platforms,
        targeting_automation: { advantage_audience: 0 },
      };
      if (plan.facebook_positions) targeting.facebook_positions = plan.facebook_positions;
      if (plan.instagram_positions) targeting.instagram_positions = plan.instagram_positions;
      const res = await graph<{ id: string }>(`${acct}/adsets`, {
        ...opts, method: "POST",
        params: {
          name, campaign_id: metaCampaignId, lifetime_budget: a.budget_cents,
          start_time: new Date(c.start_at).toISOString(), end_time: new Date(c.end_at).toISOString(),
          billing_event: "IMPRESSIONS", optimization_goal: "LEAD_GENERATION", bid_strategy: "LOWEST_COST_WITHOUT_CAP",
          destination_type: "ON_AD", promoted_object: { page_id: conn.page_id }, targeting, status: "PAUSED",
        },
      });
      adsetId = res.id;
    }
    await db.query("UPDATE ad_sets SET meta_adset_id=$2, targeting = targeting || $3::jsonb WHERE id=$1", [a.id, adsetId, JSON.stringify({ zip_count: zipKeys.length })]);
    a.meta_adset_id = adsetId;
  }

  // ---- 6. Creatives + ads ----
  await setStep(db, id, "ads");
  for (const a of adSets) {
    const variants: { variant: number; format: "square" | "landscape" | "vertical" }[] =
      a.placement_group === "feed"
        ? [0, 1, 2, 3].map((v) => ({ variant: v, format: "square" as const })).concat([{ variant: 0, format: "landscape" as never }])
        : [{ variant: 0, format: "vertical" }];
    for (const v of variants) {
      await db.query("INSERT INTO ads (ad_set_id, campaign_id, shop_id, variant, format) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING", [a.id, id, shopId, v.variant, v.format]);
    }
    const adRows = await db.query<Row>("SELECT * FROM ads WHERE ad_set_id=$1 ORDER BY format, variant", [a.id]);
    const existingAds = await graphAll<{ id: string; name: string }>(`${a.meta_adset_id}/ads`, { ...opts, params: { fields: "id,name", limit: 50 } });
    for (const ad of adRows) {
      if (ad.meta_ad_id) continue;
      const hash = hashByFormat.get(ad.format);
      if (!hash) throw new PublishBlocked(`Missing ${ad.format} creative image.`);
      const adName = `${tag} ${a.platform}-${a.placement_group} v${ad.variant + 1} ${ad.format}`;
      let metaAdId = existingAds.find((x) => x.name === adName)?.id ?? null;
      if (!metaAdId) {
        const spec: Record<string, unknown> = {
          page_id: conn.page_id,
          link_data: {
            image_hash: hash, message: copy.captions[ad.variant] ?? copy.captions[0], name: copy.headline, description: copy.description,
            link: shop.website || "https://fb.me/", call_to_action: { type: copy.cta, value: { lead_gen_form_id: formId } },
          },
        };
        if (a.platform === "instagram" && conn.ig_user_id) spec.instagram_user_id = conn.ig_user_id;
        const cr = await graph<{ id: string }>(`${acct}/adcreatives`, { ...opts, method: "POST", params: { name: `${adName} creative`, object_story_spec: spec } });
        const res = await graph<{ id: string }>(`${acct}/ads`, {
          ...opts, method: "POST", params: { name: adName, adset_id: a.meta_adset_id, creative: { creative_id: cr.id }, status: "PAUSED" },
        });
        metaAdId = res.id;
        await db.query("UPDATE ads SET meta_creative_id=$2 WHERE id=$1", [ad.id, cr.id]);
      }
      await db.query("UPDATE ads SET meta_ad_id=$2 WHERE id=$1", [ad.id, metaAdId]);
    }
  }

  // ---- 7. Activate (submits ads for Meta review) ----
  await setStep(db, id, "activate");
  const allAds = await db.query<Row>("SELECT meta_ad_id FROM ads WHERE campaign_id=$1 AND meta_ad_id IS NOT NULL", [id]);
  for (const ad of allAds) await graph(ad.meta_ad_id, { ...opts, method: "POST", params: { status: "ACTIVE" } });
  for (const a of adSets) await graph(a.meta_adset_id, { ...opts, method: "POST", params: { status: "ACTIVE" } });
  await graph(metaCampaignId!, { ...opts, method: "POST", params: { status: "ACTIVE" } });

  await db.query("UPDATE campaigns SET status='in_review', publish_step='done', published_at=now(), last_error=NULL, updated_at=now() WHERE id=$1", [id]);
  await db.query("UPDATE opportunities SET status='launched', updated_at=now() WHERE id=$1", [c.opportunity_id]);
  await audit({ shopId, action: "campaign.published", entity: "campaign", entityId: id, detail: { metaCampaignId, zips: zipKeys.length, unsupported: unsupported.length } });
  await enqueue(db, { type: "campaign.verify", payload: { campaignId: id }, dedupeKey: `campaign.verify:${id}:first`, delaySec: 60, shopId });
  log("info", "campaign published to Meta", { campaignId: id, metaCampaignId });
  await notify(db, shopId, {
    kind: "campaign_published", title: `Submitted to Meta: ${c.name}`,
    body: `Created on Meta and submitted for review. ${unsupported.length ? `${unsupported.length} ZIP code(s) are not supported by Meta and were left out. ` : ""}We'll confirm the live status.`,
    link: `/app/campaigns/${id}`,
  });
}

/** Step 9: read the real status back from Meta and reconcile our records. */
export async function verifyCampaign(db: Db, campaignId: string): Promise<{ status: string; recheckInSec: number | null }> {
  const c = (await db.query<Row>("SELECT * FROM campaigns WHERE id=$1", [campaignId]))[0];
  if (!c?.meta_campaign_id) return { status: c?.status ?? "missing", recheckInSec: null };
  const tokens = await getTokens(db, c.shop_id);
  if (!tokens) return { status: c.status, recheckInSec: null };
  const opts = { token: tokens.userToken, shopId: c.shop_id as string };
  try {
    const info = await graph<{ status: string; effective_status: string }>(c.meta_campaign_id, { ...opts, params: { fields: "status,effective_status" } });
    const ads = await graphAll<{ id: string; status: string; effective_status: string; ad_review_feedback?: unknown }>(`${c.meta_campaign_id}/ads`, { ...opts, params: { fields: "id,status,effective_status,ad_review_feedback", limit: 100 } });
    const sets = await graphAll<{ id: string; status: string; effective_status: string }>(`${c.meta_campaign_id}/adsets`, { ...opts, params: { fields: "id,status,effective_status", limit: 50 } });
    for (const ad of ads) await db.query("UPDATE ads SET meta_status=$2, meta_effective_status=$3 WHERE meta_ad_id=$1 AND campaign_id=$4", [ad.id, ad.status, ad.effective_status, campaignId]);
    for (const s of sets) await db.query("UPDATE ad_sets SET meta_status=$2, meta_effective_status=$3 WHERE meta_adset_id=$1 AND campaign_id=$4", [s.id, s.status, s.effective_status, campaignId]);
    const mapped = mapMetaStatus({ campaignEffective: info.effective_status, campaignConfigured: info.status, adEffective: ads.map((a) => a.effective_status), endAt: c.end_at });
    // Keep a Stormroute-initiated pause distinguishable from a Meta-side one.
    const keep = c.status === "paused" && c.paused_reason && mapped.status === "paused";
    await db.query(
      `UPDATE campaigns SET meta_status=$2, meta_effective_status=$3, status=$4, verified_at=now(), updated_at=now(),
         last_error = COALESCE($5, CASE WHEN $4 IN ('active','in_review') THEN NULL ELSE last_error END) WHERE id=$1`,
      [campaignId, info.status, info.effective_status, keep ? c.status : mapped.status, mapped.note ?? null],
    );
    if (c.status !== mapped.status && ["failed", "active"].includes(mapped.status))
      await notify(db, c.shop_id, {
        kind: mapped.status === "active" ? "campaign_live" : "campaign_rejected",
        title: mapped.status === "active" ? `Live on Meta: ${c.name}` : `Meta rejected: ${c.name}`,
        body: mapped.note ?? (mapped.status === "active" ? "Meta confirmed your ads are delivering." : undefined), link: `/app/campaigns/${campaignId}`,
      });
    const recheck = mapped.status === "in_review" ? 600 : mapped.status === "active" ? 3600 : null;
    return { status: mapped.status, recheckInSec: recheck };
  } catch (e) {
    if (e instanceof MetaApiError && e.isAuthError) {
      await markNeedsReauth(db, c.shop_id, e.display);
      return { status: c.status, recheckInSec: null };
    }
    throw e;
  }
}

/** Pause on Meta and record why. Used by budget monitoring and the manual pause button. */
export async function pauseCampaign(db: Db, campaignId: string, reason: string): Promise<void> {
  const c = (await db.query<Row>("SELECT id, shop_id, meta_campaign_id, status FROM campaigns WHERE id=$1", [campaignId]))[0];
  if (!c?.meta_campaign_id) return;
  const tokens = await getTokens(db, c.shop_id);
  if (!tokens) throw new Error("Meta not connected; cannot pause");
  await graph(c.meta_campaign_id, { token: tokens.userToken, method: "POST", params: { status: "PAUSED" }, shopId: c.shop_id });
  await db.query("UPDATE campaigns SET status='paused', paused_reason=$2, updated_at=now() WHERE id=$1", [campaignId, reason]);
  await audit({ shopId: c.shop_id, action: "campaign.paused", entity: "campaign", entityId: campaignId, detail: { reason } });
}

export async function resumeCampaign(db: Db, campaignId: string): Promise<void> {
  const c = (await db.query<Row>("SELECT id, shop_id, meta_campaign_id, end_at FROM campaigns WHERE id=$1", [campaignId]))[0];
  if (!c?.meta_campaign_id) return;
  if (c.end_at && new Date(c.end_at) < new Date()) throw new Error("Campaign has already ended");
  const tokens = await getTokens(db, c.shop_id);
  if (!tokens) throw new Error("Meta not connected; cannot resume");
  await graph(c.meta_campaign_id, { token: tokens.userToken, method: "POST", params: { status: "ACTIVE" }, shopId: c.shop_id });
  await db.query("UPDATE campaigns SET status='active', paused_reason=NULL, updated_at=now() WHERE id=$1", [campaignId]);
  await audit({ shopId: c.shop_id, action: "campaign.resumed", entity: "campaign", entityId: campaignId });
}
