import Link from "next/link";
import { Flash, Stat, StatusBadge, first, type SP } from "@/components/ui";
import { campaignMetrics, totals } from "@/lib/analytics";
import { requireSession } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { money, num, pct } from "@/lib/fmt";
import { getSettings } from "@/lib/shops";

export default async function Campaigns({ searchParams }: { searchParams: SP }) {
  const { shop } = await requireSession();
  const sp = await searchParams;
  const db = await getDb();
  const days = Number(first(sp.days) ?? 30) || undefined;
  const platform = first(sp.platform) === "facebook" || first(sp.platform) === "instagram" ? (first(sp.platform) as "facebook" | "instagram") : undefined;
  const zip = /^\d{5}$/.test(first(sp.zip) ?? "") ? first(sp.zip) : undefined;
  const campaignId = /^[0-9a-f-]{36}$/.test(first(sp.campaign) ?? "") ? first(sp.campaign) : undefined;
  const storm = /^[0-9a-f-]{36}$/.test(first(sp.storm) ?? "") ? first(sp.storm) : undefined;
  const status = first(sp.status);
  let rows = await campaignMetrics(db, shop.id, { days, platform, zip, campaignId, stormEventId: storm });
  if (status) rows = rows.filter((r) => (status === "live" ? ["active", "in_review", "publishing"].includes(r.status) : r.status === status));
  const t = totals(rows);
  const s = await getSettings(db, shop.id);
  const all = await db.query<{ id: string; name: string }>("SELECT id, name FROM campaigns WHERE shop_id=$1 ORDER BY created_at DESC LIMIT 100", [shop.id]);
  const storms = await db.query<{ id: string; label: string }>(
    `SELECT DISTINCT e.id, (COALESCE(e.city,'Storm') || ', ' || COALESCE(e.state,'') || ' · ' || to_char(e.last_report_at,'Mon DD')) AS label, e.last_report_at
     FROM campaigns c JOIN storm_events e ON e.id=c.storm_event_id WHERE c.shop_id=$1 ORDER BY e.last_report_at DESC LIMIT 50`, [shop.id]);
  const groups: [string, string[]][] = [["Awaiting approval", ["pending_approval"]], ["Live", ["publishing", "in_review", "active"]], ["Paused", ["paused"]], ["Completed", ["completed"]], ["Failed / cancelled", ["failed", "cancelled"]]];

  return (
    <>
      <div className="pagehead"><div><h1>Campaigns</h1><div className="muted">Status, spend and results come from Meta; nothing here is simulated.</div></div></div>
      <Flash sp={searchParams} />
      <div className="grid g4">
        <Stat label="Spend" value={money(t.spend)} sub={`Monthly limit ${money(s.monthly_budget_cents)}`} />
        <Stat label="Impressions · clicks" value={`${num(t.impressions)} · ${num(t.clicks)}`} sub={`CTR ${pct(t.ctr)}`} />
        <Stat label="Leads" value={num(Math.max(t.metaLeads, t.captured))} sub={`${t.captured} captured · ${t.completed} completed${t.closeRate != null ? ` (${(t.closeRate * 100).toFixed(0)}% close)` : ""}`} />
        <Stat label="Cost per lead" value={t.cpl == null ? "—" : money(Math.round(t.cpl))} sub="Spend ÷ leads" />
      </div>
      <form className="card filters" method="get" style={{ marginTop: 16 }}>
        <div><label>Period</label><select name="days" defaultValue={String(days ?? "")}><option value="7">7 days</option><option value="30">30 days</option><option value="90">90 days</option><option value="">All time</option></select></div>
        <div><label>Platform</label><select name="platform" defaultValue={platform ?? ""}><option value="">Both</option><option value="facebook">Facebook</option><option value="instagram">Instagram</option></select></div>
        <div><label>Status</label><select name="status" defaultValue={status ?? ""}><option value="">All</option><option value="live">Live</option>{["pending_approval", "paused", "completed", "failed", "cancelled"].map((v) => <option key={v} value={v}>{v.replace("_", " ")}</option>)}</select></div>
        <div className="grow"><label>Storm</label><select name="storm" defaultValue={storm ?? ""}><option value="">All storms</option>{storms.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</select></div>
        <div className="grow"><label>Campaign</label><select name="campaign" defaultValue={campaignId ?? ""}><option value="">All campaigns</option>{all.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></div>
        <div><label>Targeted ZIP</label><input type="text" name="zip" defaultValue={zip ?? ""} maxLength={5} placeholder="75001" /></div>
        <button className="primary">Filter</button>
      </form>
      {groups.map(([title, sts]) => {
        const g = rows.filter((r) => sts.includes(r.status));
        if (!g.length) return null;
        return (
          <div className="card" key={title}>
            <h2>{title} ({g.length})</h2>
            <div className="tablewrap"><table>
              <thead><tr><th>Campaign</th><th>Status</th><th>Budget</th><th>Spend</th><th>Impr.</th><th>Reach†</th><th>Clicks</th><th>CTR</th><th>Leads</th><th>CPL</th><th>ZIPs</th></tr></thead>
              <tbody>{g.map((r) => {
                const leads = Math.max(r.meta_leads, r.captured_leads);
                return (<tr key={r.id}>
                  <td><Link href={`/app/campaigns/${r.id}`}>{r.name}</Link></td>
                  <td><StatusBadge status={r.status} />{r.meta_effective_status && <div className="small muted">Meta: {r.meta_effective_status}</div>}</td>
                  <td>{money(r.lifetime_budget_cents)}</td><td>{money(r.spend_cents)}</td><td>{num(r.impressions)}</td><td>{num(r.reach)}</td><td>{num(r.clicks)}</td>
                  <td>{r.impressions ? pct(r.clicks / r.impressions) : "—"}</td><td>{leads}</td><td>{leads ? money(Math.round(r.spend_cents / leads)) : "—"}</td><td>{r.zips.length}</td>
                </tr>);
              })}</tbody>
            </table></div>
          </div>);
      })}
      {rows.length === 0 && <div className="card"><p className="muted">No campaigns match. Campaigns are drafted automatically from <Link href="/app/opportunities">storm opportunities</Link>.</p></div>}
      <p className="small muted">†Reach is the sum of Meta&apos;s daily reach, so it over-counts people reached on more than one day. Meta does not report spend by ZIP code; the ZIP filter shows campaigns that targeted that ZIP, and leads carry their own ZIP.</p>
    </>
  );
}
