import Link from "next/link";
import { notFound } from "next/navigation";
import { createDraftAction, dismissOpportunityAction, toggleOppZipAction } from "../../actions";
import { ClassBadge, Flash, StatusBadge, type SP } from "@/components/ui";
import { requireSession } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { hail, miles, money, num, when } from "@/lib/fmt";
import { effectiveZips } from "@/lib/pipeline/draft";

export default async function OpportunityPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: SP }) {
  const { shop } = await requireSession();
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const db = await getDb();
  // shop_id in the WHERE clause: another tenant's id simply 404s.
  const o = (await db.query<Record<string, any>>( // eslint-disable-line @typescript-eslint/no-explicit-any
    `SELECT o.*, e.city, e.state, e.first_report_at, e.last_report_at, e.report_count, e.centroid_lat, e.centroid_lon
     FROM opportunities o JOIN storm_events e ON e.id=o.storm_event_id WHERE o.id=$1 AND o.shop_id=$2`, [id, shop.id]))[0];
  if (!o) notFound();
  const zips = await effectiveZips(db, shop.id, id);
  const camp = (await db.query<{ id: string; status: string; lifetime_budget_cents: number }>("SELECT id, status, lifetime_budget_cents FROM campaigns WHERE opportunity_id=$1 AND shop_id=$2 AND status NOT IN ('cancelled','failed')", [id, shop.id]))[0];
  const eff = zips.filter((z) => z.effective);
  const editable = ["new", "pending_approval"].includes(o.status);
  const housing = eff.some((z) => z.housing_units != null) ? eff.reduce((a, z) => a + (z.housing_units ?? 0), 0) : null;

  return (
    <>
      <div className="pagehead"><div><h1>{o.city ?? "Storm"}{o.state ? `, ${o.state}` : ""} · {hail(o.max_hail_in)} hail</h1>
        <div className="muted"><ClassBadge c={o.confidence} /> <StatusBadge status={o.status} /> · {o.report_count} report(s) · {when(o.first_report_at)} → {when(o.last_report_at)}</div></div>
        <div style={{ display: "flex", gap: 8 }}>
          {camp ? <Link className="btn primary" href={`/app/campaigns/${camp.id}`}>{camp.status === "pending_approval" ? "Review & approve campaign" : "Open campaign"}</Link> : o.status === "new" && <form action={createDraftAction}><input type="hidden" name="opportunity_id" value={id} /><button className="primary">Build campaign draft</button></form>}
          {editable && <form action={dismissOpportunityAction}><input type="hidden" name="opportunity_id" value={id} /><button className="danger">Dismiss</button></form>}
        </div></div>
      <Flash sp={searchParams} />
      {o.skip_reason && <div className="notice">{o.skip_reason}</div>}
      <div className="card">
        <dl className="kv">
          <dt>Distance from shop</dt><dd>{miles(o.distance_mi)}</dd>
          <dt>Eligible ZIP codes</dt><dd>{eff.length} of {zips.length} in the hail footprint</dd>
          <dt>Housing units</dt><dd>{housing == null ? <span className="muted">unavailable (Census data not loaded)</span> : <>{num(housing)} <span className="muted small">(2020 Census, eligible ZIPs)</span></>}</dd>
          <dt>Evidence</dt><dd>{o.confidence === "confirmed" ? "At least one ground report (SPC / spotter) confirms hail of this size." : "Radar-indicated only: an NWS warning estimates hail; no ground report confirms it yet."}</dd>
          {camp && <><dt>Campaign budget</dt><dd>{money(camp.lifetime_budget_cents)}</dd></>}
        </dl>
      </div>
      <div className="card">
        <h2>ZIP codes in the hail footprint</h2>
        <p className="small muted">Real Census ZIP boundaries intersected with the estimated impact area. Only eligible ZIPs are targeted. Meta may not offer every ZIP; any dropped at publish time are listed on the campaign (targeting is never widened).</p>
        <div className="tablewrap"><table>
          <thead><tr><th>ZIP</th><th>City</th><th>Hail</th><th>Storm date</th><th>From shop</th><th>Pop.*</th><th>Housing*</th><th>Targeting</th><th>Boundary</th>{editable && <th></th>}</tr></thead>
          <tbody>{zips.map((z) => (
            <tr key={z.zip}>
              <td><strong>{z.zip}</strong></td><td>{z.city}, {z.state}</td><td>{hail(z.hail_in)}</td><td>{when(z.storm_date)}</td><td>{miles(z.distance_mi)}</td>
              <td>{z.population == null ? <span className="muted">—</span> : num(z.population)}</td><td>{z.housing_units == null ? <span className="muted">—</span> : num(z.housing_units)}</td>
              <td>{z.effective ? <span className="badge ok">Eligible{z.user_override === "include" ? " (manual)" : ""}</span> : <span className="badge">{z.user_override === "exclude" ? "Excluded (manual)" : z.ineligible_reason}</span>}
                {z.meta_supported === false && <div className="small" style={{ color: "var(--bad)" }}>Not supported by Meta</div>}</td>
              <td className="small muted">{z.boundary_source === "census_tiger" ? "Census polygon" : "Approx. area"}</td>
              {editable && <td className="nowrap">
                <form action={toggleOppZipAction} className="inline"><input type="hidden" name="opportunity_id" value={id} /><input type="hidden" name="zip" value={z.zip} />
                  {z.effective ? <button name="mode" value="exclude">Exclude</button> : <button name="mode" value="include">Include</button>}
                  {z.user_override && <button name="mode" value="clear">Reset</button>}</form></td>}
            </tr>))}</tbody>
        </table></div>
        <p className="small muted">*2020 Census counts; blank when not loaded. Never estimated.</p>
      </div>
    </>
  );
}
