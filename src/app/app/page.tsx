import Link from "next/link";
import { markNotificationsReadAction } from "./actions";
import { Badge, Flash, Stat, StatusBadge, type SP } from "@/components/ui";
import { campaignMetrics, totals } from "@/lib/analytics";
import { requireSession } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { ago, hail, miles, money, num, when } from "@/lib/fmt";
import { getConnection } from "@/lib/meta/connection";
import { getSettings } from "@/lib/shops";
import { providerFreshness } from "@/lib/storms";
import { zipCount } from "@/lib/zip/lookup";

export default async function Overview({ searchParams }: { searchParams: SP }) {
  const { shop } = await requireSession();
  const db = await getDb();
  const settings = await getSettings(db, shop.id);
  const conn = await getConnection(db, shop.id);
  const fresh = await providerFreshness(db);
  const zips = await zipCount(db);

  const [nat] = await db.query<{ n: number }>("SELECT count(*)::int n FROM hail_reports WHERE occurred_at > now() - interval '24 hours' AND classification='confirmed'");
  const [near] = await db.query<{ n: number }>(
    `SELECT count(*)::int n FROM storm_events e WHERE e.last_report_at > now() - interval '7 days'
       AND EXISTS (SELECT 1 FROM hail_reports r WHERE r.storm_event_id=e.id AND r.size_in >= $3
         AND r.lat BETWEEN $1::float8 - ($4::float8/69.0) AND $1::float8 + ($4::float8/69.0)
         AND r.lon BETWEEN $2::float8 - ($4::float8/(69.0*cos(radians($1::float8)))) AND $2::float8 + ($4::float8/(69.0*cos(radians($1::float8)))))`,
    [shop.lat ?? 0, shop.lon ?? 0, settings.min_hail_in, settings.max_distance_mi],
  );
  const opps = await db.query<Record<string, any>>( // eslint-disable-line @typescript-eslint/no-explicit-any
    `SELECT o.id, o.status, o.distance_mi, o.max_hail_in, o.confidence, o.zip_count, o.est_housing_units, o.created_at, e.city, e.state, e.last_report_at
     FROM opportunities o JOIN storm_events e ON e.id=o.storm_event_id
     WHERE o.shop_id=$1 AND o.status IN ('new','pending_approval') ORDER BY o.created_at DESC LIMIT 8`, [shop.id]);
  const [{ newOpps }] = await db.query<{ newOpps: number }>("SELECT count(*)::int AS \"newOpps\" FROM opportunities WHERE shop_id=$1 AND status IN ('new','pending_approval')", [shop.id]);
  const [{ pending }] = await db.query<{ pending: number }>("SELECT count(*)::int pending FROM campaigns WHERE shop_id=$1 AND status='pending_approval'", [shop.id]);
  const [{ active }] = await db.query<{ active: number }>("SELECT count(*)::int active FROM campaigns WHERE shop_id=$1 AND status IN ('active','in_review','publishing')", [shop.id]);
  const m = totals(await campaignMetrics(db, shop.id, { days: 30 }));
  const notes = await db.query<{ title: string; body: string | null; link: string | null; created_at: string; read_at: string | null }>(
    "SELECT title, body, link, created_at, read_at FROM notifications WHERE shop_id=$1 ORDER BY created_at DESC LIMIT 8", [shop.id]);

  const live = fresh.filter((f) => f.kind === "live"); // the historical backfill is never "stale"
  const stale = live.length === 0 || live.some((f) => f.stale);
  const setup: [boolean, string, string][] = [
    [Boolean(shop.logo_asset_id), "Upload your logo (used on ad creatives)", "/app/settings"],
    [Boolean(shop.phone && shop.website), "Add phone and website (shown on ads)", "/app/settings"],
    [conn?.status === "connected", "Connect Facebook / Instagram", "/app/integrations"],
    [Boolean(conn?.ad_account_id && conn?.page_id), "Choose ad account and Page", "/app/integrations"],
  ];

  return (
    <>
      <div className="pagehead"><div><h1>Overview</h1><div className="muted">{shop.name} · service radius {settings.service_radius_mi} mi · min hail {hail(settings.min_hail_in)}</div></div></div>
      <Flash sp={searchParams} />
      {zips < 30000 && <div className="notice info">US ZIP-code data is still loading in the background. Storm-to-ZIP matching starts once it finishes.</div>}
      {stale && <div className="notice">Weather data may be stale — {live.length === 0 ? "no provider has completed a poll yet." : "a provider hasn't succeeded recently."} See <Link href="/app/integrations">Integrations</Link>. Hail reports are also seasonal: it's normal to see few or none in winter.</div>}
      {!settings.monitoring_enabled && <div className="notice">Automatic storm monitoring is turned off in your settings.</div>}
      {setup.some((s) => !s[0]) && (
        <div className="card"><h2>Finish setup</h2>
          {setup.map(([ok, text, href]) => <div key={text} className="check">{ok ? "✅" : "⬜"} {ok ? text : <Link href={href}>{text}</Link>}</div>)}
        </div>
      )}
      <div className="grid g4" style={{ marginTop: 16 }}>
        <Stat label="Confirmed hail reports (US, 24h)" value={num(nat.n)} sub="From NOAA SPC storm reports" />
        <Stat label="Storms in your radius (7 days)" value={num(near.n)} sub={`≥ ${hail(settings.min_hail_in)} within ${settings.max_distance_mi} mi`} />
        <Stat label="Opportunities to review" value={num(newOpps)} sub={`${pending} campaign(s) awaiting approval`} />
        <Stat label="Active campaigns" value={num(active)} sub="Live or in Meta review" />
        <Stat label="Ad spend (30 days)" value={money(m.spend)} sub="Reported by Meta" />
        <Stat label="Leads (30 days)" value={num(Math.max(m.metaLeads, m.captured))} sub={`${m.captured} captured in Stormroute`} />
        <Stat label="Cost per lead" value={m.cpl == null ? "—" : money(Math.round(m.cpl))} sub="Spend ÷ leads" />
        <Stat label="Impressions (30 days)" value={num(m.impressions)} sub={m.ctr == null ? "" : `${(m.ctr * 100).toFixed(2)}% CTR`} />
      </div>

      <div className="card">
        <h2>Storm opportunities</h2>
        {opps.length === 0 ? <p className="muted">No open opportunities. When qualifying hail is reported inside your territory, it will appear here automatically.</p> : (
          <div className="tablewrap"><table>
            <thead><tr><th>Storm</th><th>Hail</th><th>Reported</th><th>Distance</th><th>ZIPs</th><th>Housing units*</th><th>Status</th><th></th></tr></thead>
            <tbody>{opps.map((o) => (
              <tr key={o.id}>
                <td>{o.city ?? "Storm"}{o.state ? `, ${o.state}` : ""} <div className="small muted">{o.confidence === "confirmed" ? "Confirmed report" : "Radar-indicated"}</div></td>
                <td>{hail(o.max_hail_in)}</td><td>{when(o.last_report_at)}</td><td>{miles(o.distance_mi)}</td><td>{o.zip_count}</td>
                <td>{o.est_housing_units == null ? <span className="muted">unavailable</span> : num(o.est_housing_units)}</td>
                <td><StatusBadge status={o.status} /></td><td><Link className="btn small primary" href={`/app/opportunities/${o.id}`}>Review</Link></td>
              </tr>))}</tbody>
          </table></div>
        )}
        <p className="small muted">*2020 Census housing units in eligible ZIP codes — shown only when the Census data has loaded.</p>
      </div>

      <div className="card">
        <div style={{ display: "flex", justifyContent: "space-between" }}><h2>Notifications</h2>
          <form action={markNotificationsReadAction}><button className="small" type="submit">Mark all read</button></form></div>
        {notes.length === 0 ? <p className="muted">Nothing yet.</p> : notes.map((n, i) => (
          <div key={i} style={{ padding: "8px 0", borderBottom: "1px solid var(--line)" }}>
            {!n.read_at && <Badge tone="info">new</Badge>} <strong>{n.link ? <Link href={n.link}>{n.title}</Link> : n.title}</strong>
            <div className="small muted">{n.body} · {ago(n.created_at)}</div>
          </div>))}
      </div>
    </>
  );
}
