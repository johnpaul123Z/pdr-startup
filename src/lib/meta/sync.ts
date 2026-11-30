import type { Db, Row } from "../db";
import { audit, log } from "../log";
import { notify } from "../notify";
import { getSettings } from "../shops";
import { graph, graphAll, MetaApiError } from "./client";
import { getTokens, markNeedsReauth } from "./connection";
import { pauseCampaign, resumeCampaign } from "./publish";

interface InsightRow {
  date_start: string;
  publisher_platform?: string;
  spend?: string;
  impressions?: string;
  reach?: string;
  clicks?: string;
  actions?: { action_type: string; value: string }[];
}

export const leadCountFromActions = (actions?: { action_type: string; value: string }[]) => {
  const pick = (t: string) => Number(actions?.find((a) => a.action_type === t)?.value ?? 0);
  return pick("lead") || pick("onsite_conversion.lead_grouped") || 0;
};

/** Pull real spend/impressions/reach/clicks/leads per day and platform from Meta's Insights API. */
export async function syncInsights(db: Db, shopId: string): Promise<number> {
  const tokens = await getTokens(db, shopId);
  if (!tokens) return 0;
  const camps = await db.query<Row>(
    `SELECT id, meta_campaign_id, published_at FROM campaigns
     WHERE shop_id=$1 AND meta_campaign_id IS NOT NULL AND published_at > now() - interval '120 days'`,
    [shopId],
  );
  let rows = 0;
  for (const c of camps) {
    try {
      const since = new Date(new Date(c.published_at).getTime() - 86400_000).toISOString().slice(0, 10);
      const until = new Date().toISOString().slice(0, 10);
      const data = await graphAll<InsightRow>(`${c.meta_campaign_id}/insights`, {
        token: tokens.userToken, shopId,
        params: { fields: "spend,impressions,reach,clicks,actions", time_increment: 1, breakdowns: "publisher_platform", time_range: { since, until }, limit: 500 },
      });
      for (const d of data) {
        await db.query(
          `INSERT INTO campaign_insights (campaign_id, shop_id, day, platform, spend_cents, impressions, reach, clicks, leads, synced_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now())
           ON CONFLICT (campaign_id, day, platform) DO UPDATE SET spend_cents=EXCLUDED.spend_cents, impressions=EXCLUDED.impressions,
             reach=EXCLUDED.reach, clicks=EXCLUDED.clicks, leads=EXCLUDED.leads, synced_at=now()`,
          [c.id, shopId, d.date_start, d.publisher_platform ?? "all", Math.round(parseFloat(d.spend ?? "0") * 100), Number(d.impressions ?? 0), Number(d.reach ?? 0), Number(d.clicks ?? 0), leadCountFromActions(d.actions)],
        );
        rows++;
      }
    } catch (e) {
      if (e instanceof MetaApiError && e.isAuthError) { await markNeedsReauth(db, shopId, e.display); return rows; }
      throw e;
    }
  }
  return rows;
}

// ---------------------------------------------------------------- leads

export interface MetaLead {
  id: string;
  created_time?: string;
  field_data?: { name: string; values: string[] }[];
  campaign_id?: string;
  adset_id?: string;
  ad_id?: string;
  form_id?: string;
  platform?: string;
  is_organic?: boolean;
}

export function parseLeadFields(fd: MetaLead["field_data"]) {
  const get = (...names: string[]) => fd?.find((f) => names.includes(f.name.toLowerCase()))?.values?.[0] ?? null;
  const first = get("first_name");
  const last = get("last_name");
  return {
    name: get("full_name") ?? ([first, last].filter(Boolean).join(" ") || null),
    phone: get("phone_number", "phone"),
    email: get("email"),
    zip: get("zip_code", "post_code", "zip"),
    vehicle: get("vehicle", "vehicle_year,_make_and_model", "vehicle_year__make_and_model"),
  };
}

/** Insert a Meta lead, attributed to the campaign/storm/ZIP/platform. Idempotent on meta_lead_id. */
export async function ingestMetaLead(db: Db, shopId: string, lead: MetaLead): Promise<boolean> {
  const f = parseLeadFields(lead.field_data);
  const camp = (
    await db.query<Row>(
      `SELECT id, storm_event_id FROM campaigns WHERE shop_id=$1 AND (meta_campaign_id=$2 OR lead_form_id=$3) ORDER BY (meta_campaign_id=$2) DESC NULLS LAST LIMIT 1`,
      [shopId, lead.campaign_id ?? null, lead.form_id ?? null],
    )
  )[0];
  const platform = lead.platform === "ig" ? "instagram" : lead.platform === "fb" ? "facebook" : lead.platform ?? null;
  const rows = await db.query<{ id: string }>(
    `INSERT INTO leads (shop_id, campaign_id, storm_event_id, zip, platform, source, name, phone, email, vehicle, meta_lead_id, raw, created_at)
     VALUES ($1,$2,$3,$4,$5,'meta_lead_ad',$6,$7,$8,$9,$10,$11::jsonb, COALESCE($12::timestamptz, now()))
     ON CONFLICT (meta_lead_id) DO NOTHING RETURNING id`,
    [shopId, camp?.id ?? null, camp?.storm_event_id ?? null, f.zip, platform, f.name, f.phone, f.email, f.vehicle, lead.id, JSON.stringify({ ad_id: lead.ad_id, adset_id: lead.adset_id, form_id: lead.form_id }), lead.created_time ?? null],
  );
  if (rows.length) {
    await notify(db, shopId, { kind: "new_lead", title: `New lead${f.name ? ": " + f.name : ""}`, body: [f.phone, f.email].filter(Boolean).join(" · "), link: "/app/leads" });
    return true;
  }
  return false;
}

const LEAD_FIELDS = "id,created_time,field_data,campaign_id,adset_id,ad_id,form_id,platform,is_organic";

/** Webhook path: fetch one lead by id using the Page token. */
export async function fetchAndIngestLead(db: Db, shopId: string, leadgenId: string): Promise<boolean> {
  const tokens = await getTokens(db, shopId);
  if (!tokens?.pageToken) throw new Error("No Page token for lead retrieval");
  const lead = await graph<MetaLead>(leadgenId, { token: tokens.pageToken, shopId, params: { fields: LEAD_FIELDS } });
  return ingestMetaLead(db, shopId, lead);
}

/** Safety net for missed webhooks: poll each campaign's lead form. */
export async function syncLeads(db: Db, shopId: string): Promise<number> {
  const tokens = await getTokens(db, shopId);
  if (!tokens?.pageToken) return 0;
  const forms = await db.query<{ lead_form_id: string }>(
    "SELECT DISTINCT lead_form_id FROM campaigns WHERE shop_id=$1 AND lead_form_id IS NOT NULL AND published_at > now() - interval '60 days'",
    [shopId],
  );
  let added = 0;
  for (const f of forms) {
    const leads = await graphAll<MetaLead>(`${f.lead_form_id}/leads`, { token: tokens.pageToken, shopId, params: { fields: LEAD_FIELDS, limit: 100 } }, 5);
    for (const l of leads) if (await ingestMetaLead(db, shopId, { ...l, form_id: l.form_id ?? f.lead_form_id })) added++;
  }
  return added;
}

// ---------------------------------------------------------------- budget monitor

/**
 * Last line of defence behind the pre-publish gate: compare *actual* Meta spend with the shop's
 * limits and pause live campaigns when a limit is hit (if the shop enabled pausing).
 */
export async function monitorBudget(db: Db, shopId: string): Promise<{ paused: number; resumed: number }> {
  const s = await getSettings(db, shopId);
  const [spend] = await db.query<{ month: number; today: number }>(
    `SELECT COALESCE(sum(spend_cents) FILTER (WHERE date_trunc('month', day) = date_trunc('month', now() AT TIME ZONE 'UTC')),0)::int AS month,
            COALESCE(sum(spend_cents) FILTER (WHERE day = (now() AT TIME ZONE 'UTC')::date),0)::int AS today
     FROM campaign_insights WHERE shop_id=$1`,
    [shopId],
  );
  const live = await db.query<Row>("SELECT id, name FROM campaigns WHERE shop_id=$1 AND status IN ('in_review','active')", [shopId]);
  let paused = 0;
  let resumed = 0;
  const monthHit = spend.month >= s.monthly_budget_cents;
  const dayHit = spend.today >= s.daily_budget_cents;

  if ((monthHit || dayHit) && live.length) {
    const reason = monthHit ? "monthly_budget" : "daily_budget";
    const msg = monthHit
      ? `Monthly ad budget of $${(s.monthly_budget_cents / 100).toFixed(2)} reached ($${(spend.month / 100).toFixed(2)} spent).`
      : `Daily ad budget of $${(s.daily_budget_cents / 100).toFixed(2)} reached ($${(spend.today / 100).toFixed(2)} spent today).`;
    await audit({ shopId, action: "budget.limit_reached", detail: { reason, spend } });
    log("warn", "budget limit reached", { shopId, reason });
    if (s.pause_on_budget_limit) {
      for (const c of live) {
        try { await pauseCampaign(db, c.id, reason); paused++; } catch (e) { log("error", "pause failed", { campaign: c.id, err: String(e) }); }
      }
    }
    await notify(db, shopId, {
      kind: "budget_limit", title: s.pause_on_budget_limit ? "Budget limit reached: campaigns paused" : "Budget limit reached",
      body: msg + (s.pause_on_budget_limit ? " Live campaigns were paused and no new campaigns will launch." : " Automatic pausing is off, so campaigns keep running — review them now."),
      link: "/app/campaigns",
    });
  } else if (!monthHit && !dayHit) {
    // A new UTC day: resume campaigns we paused only because of the daily cap.
    const dayPaused = await db.query<Row>("SELECT id FROM campaigns WHERE shop_id=$1 AND status='paused' AND paused_reason='daily_budget' AND end_at > now()", [shopId]);
    for (const c of dayPaused) {
      try { await resumeCampaign(db, c.id); resumed++; } catch (e) { log("warn", "resume failed", { campaign: c.id, err: String(e) }); }
    }
  }
  return { paused, resumed };
}
