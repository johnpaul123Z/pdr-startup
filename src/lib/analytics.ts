import type { Queryable, Row } from "./db";

export interface MetricsFilter {
  days?: number; // look-back window by insight day
  platform?: "facebook" | "instagram";
  campaignId?: string;
  stormEventId?: string;
  zip?: string;
}

export interface CampaignMetrics {
  id: string;
  name: string;
  status: string;
  meta_effective_status: string | null;
  lifetime_budget_cents: number;
  zips: string[];
  storm_event_id: string | null;
  created_at: string;
  published_at: string | null;
  spend_cents: number;
  impressions: number;
  reach: number;
  clicks: number;
  meta_leads: number;
  captured_leads: number;
  completed_leads: number;
}

/**
 * Real numbers only: spend/impressions/reach/clicks/leads come from synced Meta Insights;
 * captured leads and completions come from the leads table. Always scoped to one shop.
 * Meta does not report spend by ZIP, so a ZIP filter restricts to campaigns that targeted it.
 */
export async function campaignMetrics(q: Queryable, shopId: string, f: MetricsFilter = {}): Promise<CampaignMetrics[]> {
  const p: unknown[] = [shopId];
  const camp: string[] = ["c.shop_id = $1"];
  const ins: string[] = ["i.campaign_id = c.id"];
  if (f.campaignId) { p.push(f.campaignId); camp.push(`c.id = $${p.length}`); }
  if (f.stormEventId) { p.push(f.stormEventId); camp.push(`c.storm_event_id = $${p.length}`); }
  if (f.zip) { p.push(f.zip); camp.push(`$${p.length} = ANY(c.zips)`); }
  if (f.days) { p.push(f.days); ins.push(`i.day >= (now() AT TIME ZONE 'UTC')::date - $${p.length}::int`); }
  if (f.platform) { p.push(f.platform); ins.push(`i.platform = $${p.length}`); }
  const rows = await q.query<Row>(
    `SELECT c.id, c.name, c.status, c.meta_effective_status, c.lifetime_budget_cents, c.zips, c.storm_event_id, c.created_at, c.published_at,
       COALESCE((SELECT sum(spend_cents) FROM campaign_insights i WHERE ${ins.join(" AND ")}),0)::int AS spend_cents,
       COALESCE((SELECT sum(impressions) FROM campaign_insights i WHERE ${ins.join(" AND ")}),0)::int AS impressions,
       COALESCE((SELECT sum(reach) FROM campaign_insights i WHERE ${ins.join(" AND ")}),0)::int AS reach,
       COALESCE((SELECT sum(clicks) FROM campaign_insights i WHERE ${ins.join(" AND ")}),0)::int AS clicks,
       COALESCE((SELECT sum(leads) FROM campaign_insights i WHERE ${ins.join(" AND ")}),0)::int AS meta_leads,
       (SELECT count(*) FROM leads l WHERE l.campaign_id = c.id AND l.shop_id = c.shop_id)::int AS captured_leads,
       (SELECT count(*) FROM leads l WHERE l.campaign_id = c.id AND l.shop_id = c.shop_id AND l.status = 'completed')::int AS completed_leads
     FROM campaigns c WHERE ${camp.join(" AND ")} ORDER BY c.created_at DESC LIMIT 200`,
    p,
  );
  return rows as CampaignMetrics[];
}

export function totals(rows: CampaignMetrics[]) {
  const t = rows.reduce(
    (a, r) => ({ spend: a.spend + r.spend_cents, impressions: a.impressions + r.impressions, reach: a.reach + r.reach, clicks: a.clicks + r.clicks, metaLeads: a.metaLeads + r.meta_leads, captured: a.captured + r.captured_leads, completed: a.completed + r.completed_leads }),
    { spend: 0, impressions: 0, reach: 0, clicks: 0, metaLeads: 0, captured: 0, completed: 0 },
  );
  return {
    ...t,
    ctr: t.impressions ? t.clicks / t.impressions : null,
    cpl: Math.max(t.metaLeads, t.captured) > 0 ? t.spend / Math.max(t.metaLeads, t.captured) : null,
    closeRate: t.captured ? t.completed / t.captured : null,
  };
}
