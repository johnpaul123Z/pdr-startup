"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { clientIp, requireSession } from "@/lib/auth";
import { renderCampaignCreatives, effectiveZips } from "@/lib/pipeline/draft";
import { checkBudget, loadBudgetCampaigns } from "@/lib/ads/budget";
import { CTA_LABELS, validateCopy, type CampaignCopy, type CtaType } from "@/lib/ads/copy";
import { getDb } from "@/lib/db";
import { geocode } from "@/lib/geocode";
import { enqueue } from "@/lib/jobs/queue";
import { audit } from "@/lib/log";
import { autoSelectConnection, disconnect, getConnection, missingPermissions, refreshConnectionStatus, selectAdAccount, selectPage, tokenState } from "@/lib/meta/connection";
import { pauseCampaign, resumeCampaign } from "@/lib/meta/publish";
import { saveSettings, setZipOverride, getSettings } from "@/lib/shops";
import { rateLimit } from "@/lib/ratelimit";

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const bool = (f: FormData, k: string) => f.get(k) === "on" || f.get(k) === "true";
function go(path: string, kind: "ok" | "err", msg: string): never {
  const sep = path.includes("?") ? "&" : "?";
  redirect(`${path}${sep}${kind}=${encodeURIComponent(msg)}`);
}

// ------------------------------------------------------------ profile & settings

export async function saveProfileAction(form: FormData) {
  const { shop, userId } = await requireSession();
  const db = await getDb();
  const name = str(form, "name");
  if (!name) go("/app/settings", "err", "Business name is required.");
  const website = str(form, "website");
  if (website && !/^https?:\/\/[^\s]+\.[^\s]+$/.test(website)) go("/app/settings", "err", "Website must start with http:// or https://");
  const privacy = str(form, "privacy_url");
  if (privacy && !/^https:\/\/[^\s]+$/.test(privacy)) go("/app/settings", "err", "Privacy policy URL must start with https:// (Meta requires HTTPS).");

  let { lat, lon } = shop;
  const addressLine = [str(form, "address"), str(form, "city"), str(form, "state"), str(form, "zip")].filter(Boolean).join(", ");
  if (addressLine !== [shop.address, shop.city, shop.state, shop.zip].filter(Boolean).join(", ")) {
    const g = (await geocode(db, addressLine).catch(() => null)) ?? (await geocode(db, str(form, "zip")).catch(() => null));
    if (!g) go("/app/settings", "err", "We couldn't locate that address.");
    else ({ lat, lon } = g);
  }

  let logoId = shop.logo_asset_id;
  const logo = form.get("logo");
  if (logo instanceof File && logo.size > 0) {
    if (!["image/png", "image/jpeg"].includes(logo.type)) go("/app/settings", "err", "Logo must be a PNG or JPEG.");
    if (logo.size > 1_000_000) go("/app/settings", "err", "Logo must be under 1 MB.");
    const buf = Buffer.from(await logo.arrayBuffer());
    const [a] = await db.query<{ id: string }>("INSERT INTO assets (shop_id, kind, mime, data_b64) VALUES ($1,'logo',$2,$3) RETURNING id", [shop.id, logo.type, buf.toString("base64")]);
    if (logoId) await db.query("DELETE FROM assets WHERE id=$1 AND shop_id=$2", [logoId, shop.id]);
    logoId = a.id;
  }
  await db.query(
    `UPDATE shops SET name=$2, address=$3, city=$4, state=$5, zip=$6, lat=$7, lon=$8, phone=$9, website=$10, privacy_url=$11, logo_asset_id=$12, updated_at=now() WHERE id=$1`,
    [shop.id, name, str(form, "address"), str(form, "city"), str(form, "state").toUpperCase(), str(form, "zip"), lat, lon, str(form, "phone") || null, website || null, privacy || null, logoId],
  );
  await audit({ shopId: shop.id, userId, action: "shop.profile_updated", ip: await clientIp() });
  revalidatePath("/app", "layout");
  go("/app/settings", "ok", "Business profile saved.");
}

export async function saveSettingsAction(form: FormData) {
  const { shop, userId } = await requireSession();
  const db = await getDb();
  const res = await saveSettings(db, shop.id, userId, {
    monitoring_enabled: bool(form, "monitoring_enabled"),
    min_hail_in: str(form, "min_hail_in") as never,
    max_distance_mi: str(form, "max_distance_mi") as never,
    service_radius_mi: str(form, "service_radius_mi") as never,
    allow_radar_indicated: bool(form, "allow_radar_indicated"),
    daily_budget: str(form, "daily_budget") as never,
    per_storm_budget: str(form, "per_storm_budget") as never,
    monthly_budget: str(form, "monthly_budget") as never,
    max_active_campaigns: str(form, "max_active_campaigns") as never,
    campaign_duration_days: str(form, "campaign_duration_days") as never,
    facebook_enabled: bool(form, "facebook_enabled"),
    instagram_enabled: bool(form, "instagram_enabled"),
    facebook_pct: str(form, "facebook_pct") as never,
    placements: { fb_feed: bool(form, "fb_feed"), fb_story: bool(form, "fb_story"), ig_feed: bool(form, "ig_feed"), ig_story: bool(form, "ig_story"), ig_reels: bool(form, "ig_reels") },
    auto_launch: bool(form, "auto_launch"),
    require_approval: bool(form, "require_approval"),
    authorize_auto_launch: bool(form, "authorize_auto_launch"),
    cooldown_hours: str(form, "cooldown_hours") as never,
    pause_on_budget_limit: bool(form, "pause_on_budget_limit"),
  });
  if (!res.ok) go("/app/settings#automation", "err", res.error);
  await audit({ shopId: shop.id, userId, action: "shop.settings_updated", detail: { auto_launch: bool(form, "auto_launch") }, ip: await clientIp() });
  go("/app/settings#automation", "ok", "Automation settings saved.");
}

export async function zipOverrideAction(form: FormData) {
  const { shop, userId } = await requireSession();
  const zip = str(form, "zip");
  const mode = str(form, "mode") as "include" | "exclude" | "clear";
  if (!/^\d{5}$/.test(zip)) go("/app/settings#zips", "err", "Enter a 5-digit ZIP code.");
  if (!["include", "exclude", "clear"].includes(mode)) go("/app/settings#zips", "err", "Invalid choice.");
  const db = await getDb();
  if (mode !== "clear" && !(await db.query("SELECT 1 FROM zip_codes WHERE zip=$1", [zip])).length) go("/app/settings#zips", "err", `${zip} is not a known US ZIP code.`);
  await setZipOverride(db, shop.id, zip, mode);
  await audit({ shopId: shop.id, userId, action: "shop.zip_override", detail: { zip, mode } });
  go("/app/settings#zips", "ok", mode === "clear" ? `Removed override for ${zip}.` : `${zip} will always be ${mode === "include" ? "included in" : "excluded from"} targeting.`);
}

// ------------------------------------------------------------ opportunities

export async function toggleOppZipAction(form: FormData) {
  const { shop, userId } = await requireSession();
  const oppId = str(form, "opportunity_id");
  const zip = str(form, "zip");
  const mode = str(form, "mode"); // include | exclude | clear
  const db = await getDb();
  const opp = (await db.query<{ status: string }>("SELECT status FROM opportunities WHERE id=$1 AND shop_id=$2", [oppId, shop.id]))[0];
  if (!opp) go("/app/opportunities", "err", "Opportunity not found.");
  if (!["new", "pending_approval"].includes(opp!.status)) go(`/app/opportunities/${oppId}`, "err", "This opportunity has already been launched or closed.");
  await db.query(
    "UPDATE opportunity_zips SET user_override=$4 WHERE opportunity_id=$1 AND shop_id=$2 AND zip=$3",
    [oppId, shop.id, zip, mode === "clear" ? null : mode === "include" || mode === "exclude" ? mode : null],
  );
  // Keep an existing draft in sync with the final ZIP list.
  const camp = (await db.query<{ id: string }>("SELECT id FROM campaigns WHERE opportunity_id=$1 AND shop_id=$2 AND status IN ('draft','pending_approval')", [oppId, shop.id]))[0];
  if (camp) {
    const zips = (await effectiveZips(db, shop.id, oppId)).filter((z) => z.effective).map((z) => z.zip).slice(0, 200);
    await db.query("UPDATE campaigns SET zips=$2::text[], updated_at=now() WHERE id=$1 AND shop_id=$3", [camp.id, zips, shop.id]);
  }
  await audit({ shopId: shop.id, userId, action: "opportunity.zip_override", entity: "opportunity", entityId: oppId, detail: { zip, mode } });
  revalidatePath(`/app/opportunities/${oppId}`);
  redirect(`/app/opportunities/${oppId}`);
}

export async function dismissOpportunityAction(form: FormData) {
  const { shop, userId } = await requireSession();
  const id = str(form, "opportunity_id");
  const db = await getDb();
  const upd = await db.query("UPDATE opportunities SET status='dismissed', updated_at=now() WHERE id=$1 AND shop_id=$2 AND status IN ('new','pending_approval') RETURNING id", [id, shop.id]);
  if (upd.length) {
    await db.query("UPDATE campaigns SET status='cancelled', updated_at=now() WHERE opportunity_id=$1 AND shop_id=$2 AND status IN ('draft','pending_approval')", [id, shop.id]);
    await audit({ shopId: shop.id, userId, action: "opportunity.dismissed", entity: "opportunity", entityId: id });
  }
  go("/app/opportunities", "ok", "Opportunity dismissed.");
}

export async function createDraftAction(form: FormData) {
  const { shop } = await requireSession();
  const id = str(form, "opportunity_id");
  const db = await getDb();
  const opp = (await db.query("SELECT 1 FROM opportunities WHERE id=$1 AND shop_id=$2 AND status='new'", [id, shop.id]))[0];
  if (!opp) go("/app/opportunities", "err", "Opportunity not found or already actioned.");
  await enqueue(db, { type: "campaign.draft", payload: { opportunityId: id }, dedupeKey: `campaign.draft:${id}:manual:${Date.now()}`, shopId: shop.id });
  go(`/app/opportunities/${id}`, "ok", "Building your campaign draft. This page will show it in a few seconds.");
}

// ------------------------------------------------------------ campaigns

async function ownCampaign(id: string, shopId: string) {
  const db = await getDb();
  const c = (await db.query<Record<string, any>>("SELECT * FROM campaigns WHERE id=$1 AND shop_id=$2", [id, shopId]))[0]; // eslint-disable-line @typescript-eslint/no-explicit-any
  if (!c) go("/app/campaigns", "err", "Campaign not found.");
  return c!;
}

export async function saveCopyAction(form: FormData) {
  const { shop, userId } = await requireSession();
  const id = str(form, "campaign_id");
  const c = await ownCampaign(id, shop.id);
  if (!["draft", "pending_approval"].includes(c.status)) go(`/app/campaigns/${id}`, "err", "Published campaigns can't be edited. Duplicate the opportunity instead.");
  const old = c.copy as CampaignCopy;
  const cta = str(form, "cta") as CtaType;
  const copy: CampaignCopy = {
    captions: [0, 1, 2, 3].map((i) => str(form, `caption_${i}`)),
    headline: str(form, "headline"), description: str(form, "description"),
    cta: cta in CTA_LABELS ? cta : old.cta,
    imageHeadline: str(form, "imageHeadline") || old.imageHeadline, imageSubline: str(form, "imageSubline") || old.imageSubline,
  };
  if (copy.imageHeadline.length > 60 || copy.imageSubline.length > 80) go(`/app/campaigns/${id}`, "err", "Image text is too long (max 60 / 80 characters).");
  // Same compliance rules apply to the text printed on the images.
  const problems = [...new Set([
    ...validateCopy(copy),
    ...validateCopy({ captions: [copy.imageHeadline, copy.imageSubline, copy.imageHeadline, copy.imageSubline], headline: "Hail", description: "" }),
  ])];
  if (problems.length) go(`/app/campaigns/${id}`, "err", problems.join(" "));
  const db = await getDb();
  await db.query("UPDATE campaigns SET copy=$2::jsonb, updated_at=now() WHERE id=$1 AND shop_id=$3", [id, JSON.stringify(copy), shop.id]);
  const regenerate = bool(form, "regenerate") || copy.imageHeadline !== old.imageHeadline || copy.imageSubline !== old.imageSubline;
  if (regenerate) await renderCampaignCreatives(db, shop.id, id, copy);
  await audit({ shopId: shop.id, userId, action: "campaign.copy_edited", entity: "campaign", entityId: id });
  go(`/app/campaigns/${id}`, "ok", regenerate ? "Copy saved and creatives regenerated." : "Copy saved.");
}

export async function regenerateCreativesAction(form: FormData) {
  const { shop } = await requireSession();
  const id = str(form, "campaign_id");
  const c = await ownCampaign(id, shop.id);
  if (!["draft", "pending_approval"].includes(c.status)) go(`/app/campaigns/${id}`, "err", "Published campaigns can't be changed.");
  await renderCampaignCreatives(await getDb(), shop.id, id, c.copy);
  go(`/app/campaigns/${id}`, "ok", "Creatives regenerated with your latest logo and contact details.");
}

export async function approveCampaignAction(form: FormData) {
  const { shop, userId } = await requireSession();
  const id = str(form, "campaign_id");
  const c = await ownCampaign(id, shop.id);
  const back = `/app/campaigns/${id}`;
  if (c.status !== "pending_approval") go(back, "err", `Campaign is ${c.status}; only campaigns awaiting approval can be launched.`);
  if (!bool(form, "confirm_spend")) go(back, "err", "Please confirm you authorize this ad spend.");
  const db = await getDb();
  const conn = await getConnection(db, shop.id);
  if (!conn || conn.status !== "connected") go(back, "err", "Connect your Facebook account on the Integrations page first.");
  if (!conn!.ad_account_id || !conn!.page_id) go(back, "err", "Choose an ad account and Facebook Page on the Integrations page first.");
  if (!["ok", "expiring"].includes(tokenState(conn!))) go(back, "err", "Your Meta token expired. Reconnect on the Integrations page.");
  const missing = missingPermissions(conn!);
  if (missing.length) go(back, "err", `Missing Meta permissions: ${missing.join(", ")}. Reconnect and accept all permissions.`);
  const problems = validateCopy(c.copy);
  if (problems.length) go(back, "err", problems.join(" "));
  if (!(c.zips as string[]).length) go(back, "err", "No ZIP codes selected.");
  // Early, friendly budget feedback (the authoritative check runs again, locked, at publish time).
  const settings = await getSettings(db, shop.id);
  const sets = await db.query("SELECT 1 FROM ad_sets WHERE campaign_id=$1", [id]);
  const check = checkBudget(settings, (await loadBudgetCampaigns(db, shop.id)).filter((x) => x.id !== id), {
    lifetime_budget_cents: c.lifetime_budget_cents, daily_equiv_cents: c.daily_equiv_cents, adSetCount: sets.length, durationDays: c.duration_days,
  });
  if (!check.ok) go(back, "err", "Budget limits prevent launching: " + check.reasons.join(" "));
  await db.query("UPDATE campaigns SET status='approved', approved_by=$2, approved_at=now(), last_error=NULL, updated_at=now() WHERE id=$1 AND shop_id=$3 AND status='pending_approval'", [id, userId, shop.id]);
  await db.query("UPDATE opportunities SET status='launching', updated_at=now() WHERE id=$1 AND shop_id=$2", [c.opportunity_id, shop.id]);
  await enqueue(db, { type: "campaign.publish", payload: { campaignId: id }, dedupeKey: `campaign.publish:${id}:${Date.now()}`, shopId: shop.id, maxAttempts: 8 });
  await audit({ shopId: shop.id, userId, action: "campaign.approved", entity: "campaign", entityId: id, detail: { lifetime_budget_cents: c.lifetime_budget_cents, zips: c.zips.length }, ip: await clientIp() });
  go(back, "ok", "Approved. Publishing to Meta now; the status below updates from Meta's real response.");
}

export async function cancelCampaignAction(form: FormData) {
  const { shop, userId } = await requireSession();
  const id = str(form, "campaign_id");
  const c = await ownCampaign(id, shop.id);
  const db = await getDb();
  if (c.meta_campaign_id && ["in_review", "active", "paused", "publishing"].includes(c.status)) {
    try { await pauseCampaign(db, id, "cancelled_by_user"); } catch (e) { go(`/app/campaigns/${id}`, "err", `Could not pause on Meta: ${String(e)}. Nothing was cancelled.`); }
  }
  await db.query("UPDATE campaigns SET status='cancelled', updated_at=now() WHERE id=$1 AND shop_id=$2 AND status NOT IN ('completed','cancelled')", [id, shop.id]);
  await audit({ shopId: shop.id, userId, action: "campaign.cancelled", entity: "campaign", entityId: id });
  go("/app/campaigns", "ok", "Campaign cancelled." + (c.meta_campaign_id ? " It was paused on Meta." : ""));
}

export async function pauseCampaignAction(form: FormData) {
  const { shop } = await requireSession();
  const id = str(form, "campaign_id");
  await ownCampaign(id, shop.id);
  try { await pauseCampaign(await getDb(), id, "paused_by_user"); } catch (e) { go(`/app/campaigns/${id}`, "err", String(e)); }
  go(`/app/campaigns/${id}`, "ok", "Paused on Meta.");
}

export async function resumeCampaignAction(form: FormData) {
  const { shop } = await requireSession();
  const id = str(form, "campaign_id");
  await ownCampaign(id, shop.id);
  try { await resumeCampaign(await getDb(), id); } catch (e) { go(`/app/campaigns/${id}`, "err", String(e)); }
  go(`/app/campaigns/${id}`, "ok", "Resumed on Meta.");
}

export async function retryPublishAction(form: FormData) {
  const { shop } = await requireSession();
  const id = str(form, "campaign_id");
  const c = await ownCampaign(id, shop.id);
  if (c.status !== "failed") go(`/app/campaigns/${id}`, "err", "Only failed campaigns can be retried.");
  const db = await getDb();
  await db.query("UPDATE campaigns SET status='pending_approval', last_error=NULL, updated_at=now() WHERE id=$1 AND shop_id=$2", [id, shop.id]);
  go(`/app/campaigns/${id}`, "ok", "Campaign returned to approval. Fix the cause listed above, then approve again.");
}

// ------------------------------------------------------------ Meta connection

export async function finishMetaSetupAction(form: FormData) {
  const { shop, userId } = await requireSession();
  const ad = str(form, "ad_account");
  const page = str(form, "page");
  if (!ad && !page) go("/app/integrations", "err", "Choose an ad account and a Facebook Page.");
  const db = await getDb();
  let warning: string | undefined;
  try {
    if (ad) await selectAdAccount(db, shop.id, ad);
    if (page) warning = (await selectPage(db, shop.id, page)).warning;
  } catch (e) {
    go("/app/integrations", "err", e instanceof Error ? e.message : String(e));
  }
  await audit({ shopId: shop.id, userId, action: "meta.setup_saved", detail: { ad: ad || null, page: page || null } });
  const conn = await getConnection(db, shop.id);
  const ig = conn?.ig_username ? ` Instagram @${conn.ig_username} is included.` : conn?.page_id ? " Instagram isn't linked to that Page yet, so Instagram ads stay off until you link it in Facebook and click Check again." : "";
  go("/app/integrations", "ok", "Saved." + ig + (warning ? ` ${warning}` : ""));
}

export async function refreshMetaAction() {
  const { shop, userId } = await requireSession();
  const db = await getDb();
  let conn;
  try {
    await refreshConnectionStatus(db, shop.id);
    conn = await getConnection(db, shop.id);
  } catch (e) {
    go("/app/integrations", "err", e instanceof Error ? e.message : String(e));
  }
  if (!conn || conn.status !== "connected") go("/app/integrations", "err", "Facebook needs to be connected again.");
  try {
    if (!conn.ad_account_id || !conn.page_id) await autoSelectConnection(db, shop.id);
    else await selectPage(db, shop.id, conn.page_id);
  } catch (e) {
    go("/app/integrations", "err", e instanceof Error ? e.message : String(e));
  }
  await audit({ shopId: shop.id, userId, action: "meta.refreshed" });
  go("/app/integrations", "ok", "Checked Facebook again.");
}

export async function selectAdAccountAction(form: FormData) {
  const { shop, userId } = await requireSession();
  try { await selectAdAccount(await getDb(), shop.id, str(form, "ad_account")); } catch (e) { go("/app/integrations", "err", e instanceof Error ? e.message : String(e)); }
  await audit({ shopId: shop.id, userId, action: "meta.ad_account_selected", detail: { id: str(form, "ad_account") } });
  go("/app/integrations", "ok", "Ad account selected.");
}

export async function selectPageAction(form: FormData) {
  const { shop, userId } = await requireSession();
  let warning: string | undefined;
  try { warning = (await selectPage(await getDb(), shop.id, str(form, "page"))).warning; } catch (e) { go("/app/integrations", "err", e instanceof Error ? e.message : String(e)); }
  await audit({ shopId: shop.id, userId, action: "meta.page_selected", detail: { id: str(form, "page") } });
  go("/app/integrations", "ok", "Page selected." + (warning ? ` Note: ${warning}` : ""));
}

export async function disconnectMetaAction() {
  const { shop, userId } = await requireSession();
  const db = await getDb();
  const live = await db.query("SELECT 1 FROM campaigns WHERE shop_id=$1 AND status IN ('in_review','active','publishing')", [shop.id]);
  if (live.length) go("/app/integrations", "err", "Pause or cancel your live campaigns before disconnecting Meta (Stormroute needs access to pause them).");
  await disconnect(db, shop.id);
  await audit({ shopId: shop.id, userId, action: "meta.disconnected" });
  go("/app/integrations", "ok", "Facebook and Instagram disconnected.");
}

// ------------------------------------------------------------ leads

const LEAD_STATUSES = ["new", "contacted", "appointment_scheduled", "completed", "lost"];

export async function updateLeadStatusAction(form: FormData) {
  const { shop, userId } = await requireSession();
  const status = str(form, "status");
  if (!LEAD_STATUSES.includes(status)) go("/app/leads", "err", "Invalid status.");
  await (await getDb()).query("UPDATE leads SET status=$3, notes=COALESCE(NULLIF($4,''), notes), updated_at=now() WHERE id=$1 AND shop_id=$2", [str(form, "lead_id"), shop.id, status, str(form, "notes")]);
  await audit({ shopId: shop.id, userId, action: "lead.status", entity: "lead", entityId: str(form, "lead_id"), detail: { status } });
  redirect("/app/leads");
}

export async function addManualLeadAction(form: FormData) {
  const { shop, userId } = await requireSession();
  const source = str(form, "source") === "phone" ? "phone" : "manual";
  const name = str(form, "name");
  const phone = str(form, "phone");
  if (!name && !phone) go("/app/leads", "err", "Enter at least a name or phone number.");
  const db = await getDb();
  const zip = str(form, "zip");
  const camp = str(form, "campaign_id");
  const owned = camp ? (await db.query<{ id: string; storm_event_id: string | null }>("SELECT id, storm_event_id FROM campaigns WHERE id=$1 AND shop_id=$2", [camp, shop.id]))[0] : null;
  await db.query(
    "INSERT INTO leads (shop_id, campaign_id, storm_event_id, zip, source, name, phone, email, vehicle, notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
    [shop.id, owned?.id ?? null, owned?.storm_event_id ?? null, /^\d{5}$/.test(zip) ? zip : null, source, name || null, phone || null, str(form, "email") || null, str(form, "vehicle") || null, str(form, "notes") || null],
  );
  await audit({ shopId: shop.id, userId, action: "lead.manual_added", detail: { source } });
  go("/app/leads", "ok", "Lead added.");
}

// ------------------------------------------------------------ data / ops

export async function backfillAction(form: FormData) {
  const { shop } = await requireSession();
  const days = Math.min(Math.max(Number(str(form, "days")) || 30, 1), 365);
  if (!(await rateLimit(`backfill:${shop.id}`, 3, 3600))) go("/app/integrations", "err", "Backfill was requested too often. Try later.");
  await enqueue(await getDb(), { type: "weather.backfill", payload: { days }, dedupeKey: `weather.backfill:${shop.id}:${Date.now()}`, maxAttempts: 4 });
  go("/app/integrations", "ok", `Historical import of the last ${days} days queued.`);
}

export async function pollNowAction() {
  const { shop } = await requireSession();
  if (!(await rateLimit(`pollnow:${shop.id}`, 6, 600))) go("/app/integrations", "err", "Slow down: weather was polled recently.");
  await enqueue(await getDb(), { type: "weather.poll", dedupeKey: `weather.poll:manual:${Date.now()}`, maxAttempts: 2 });
  go("/app/integrations", "ok", "Weather poll queued.");
}

export async function markNotificationsReadAction() {
  const { shop } = await requireSession();
  await (await getDb()).query("UPDATE notifications SET read_at=now() WHERE shop_id=$1 AND read_at IS NULL", [shop.id]);
  redirect("/app");
}
