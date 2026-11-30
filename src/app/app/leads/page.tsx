import Link from "next/link";
import { addManualLeadAction, updateLeadStatusAction } from "../actions";
import { Badge, Flash, Stat, first, type SP } from "@/components/ui";
import { requireSession } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { env } from "@/lib/env";
import { when } from "@/lib/fmt";

type R = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const STATUSES: [string, string][] = [["new", "New"], ["contacted", "Contacted"], ["appointment_scheduled", "Appointment scheduled"], ["completed", "Completed"], ["lost", "Lost"]];
const SOURCES: Record<string, string> = { meta_lead_ad: "Meta lead ad", website: "Website form", phone: "Phone call", manual: "Manual entry" };

export default async function Leads({ searchParams }: { searchParams: SP }) {
  const { shop } = await requireSession();
  const sp = await searchParams;
  const db = await getDb();
  const p: unknown[] = [shop.id];
  const w = ["l.shop_id=$1"];
  for (const [k, col] of [["status", "l.status"], ["source", "l.source"], ["platform", "l.platform"], ["zip", "l.zip"], ["campaign", "l.campaign_id::text"]] as const) {
    const v = first(sp[k]);
    if (v) { p.push(v); w.push(`${col}=$${p.length}`); }
  }
  const rows = await db.query<R>(
    `SELECT l.*, c.name AS campaign_name FROM leads l LEFT JOIN campaigns c ON c.id=l.campaign_id AND c.shop_id=l.shop_id WHERE ${w.join(" AND ")} ORDER BY l.created_at DESC LIMIT 300`, p);
  const counts = await db.query<{ status: string; n: number }>("SELECT status, count(*)::int n FROM leads WHERE shop_id=$1 GROUP BY status", [shop.id]);
  const n = (s: string) => counts.find((c) => c.status === s)?.n ?? 0;
  const total = counts.reduce((a, c) => a + c.n, 0);
  const campaigns = await db.query<{ id: string; name: string }>("SELECT id, name FROM campaigns WHERE shop_id=$1 ORDER BY created_at DESC LIMIT 100", [shop.id]);
  const formUrl = `${env.appUrl}/lead/${shop.slug}`;

  return (
    <>
      <div className="pagehead"><div><h1>Leads</h1><div className="muted">Attributed to campaign, storm, ZIP and platform.</div></div></div>
      <Flash sp={searchParams} />
      <div className="grid g4">
        <Stat label="Total leads" value={total} /><Stat label="New" value={n("new")} />
        <Stat label="Appointments" value={n("appointment_scheduled")} />
        <Stat label="Completed" value={n("completed")} sub={total ? `${((n("completed") / total) * 100).toFixed(0)}% of leads` : ""} />
      </div>
      <div className="card">
        <p className="small" style={{ margin: 0 }}><strong>Website lead form:</strong> <a href={formUrl}>{formUrl}</a> — share it or link it from your site (append <code>?c=&lt;campaign id&gt;</code> to attribute to a campaign). Meta Lead Ads arrive automatically via webhook + periodic sync. Phone calls: log them below (automatic call tracking requires a call-tracking provider, which Stormroute doesn&apos;t include).</p>
      </div>
      <form className="card filters" method="get" style={{ marginTop: 16 }}>
        <div><label>Status</label><select name="status" defaultValue={first(sp.status) ?? ""}><option value="">All</option>{STATUSES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
        <div><label>Source</label><select name="source" defaultValue={first(sp.source) ?? ""}><option value="">All</option>{Object.entries(SOURCES).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
        <div><label>Platform</label><select name="platform" defaultValue={first(sp.platform) ?? ""}><option value="">All</option><option value="facebook">Facebook</option><option value="instagram">Instagram</option></select></div>
        <div className="grow"><label>Campaign</label><select name="campaign" defaultValue={first(sp.campaign) ?? ""}><option value="">All</option>{campaigns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>
        <div><label>ZIP</label><input type="text" name="zip" defaultValue={first(sp.zip) ?? ""} maxLength={5} /></div>
        <button className="primary">Filter</button>
      </form>
      <div className="card tablewrap">
        {rows.length === 0 ? <p className="muted">No leads yet.</p> : (
          <table>
            <thead><tr><th>Received</th><th>Contact</th><th>ZIP</th><th>Source</th><th>Campaign</th><th>Status</th></tr></thead>
            <tbody>{rows.map((l) => (
              <tr key={l.id}>
                <td className="nowrap">{when(l.created_at)}</td>
                <td><strong>{l.name ?? "—"}</strong><div className="small">{l.phone && <a href={`tel:${l.phone}`}>{l.phone}</a>} {l.email && <a href={`mailto:${l.email}`}>{l.email}</a>}</div>{l.vehicle && <div className="small muted">{l.vehicle}</div>}{l.notes && <div className="small muted">{l.notes}</div>}</td>
                <td>{l.zip ?? "—"}</td>
                <td>{SOURCES[l.source]}{l.platform && <div className="small muted">{l.platform}</div>}</td>
                <td>{l.campaign_id ? <Link href={`/app/campaigns/${l.campaign_id}`}>{l.campaign_name}</Link> : <span className="muted">—</span>}</td>
                <td>
                  <form action={updateLeadStatusAction} style={{ display: "flex", gap: 6, flexDirection: "column" }}>
                    <input type="hidden" name="lead_id" value={l.id} />
                    <select name="status" defaultValue={l.status}>{STATUSES.map(([v, label]) => <option key={v} value={v}>{label}</option>)}</select>
                    <input type="text" name="notes" placeholder="Add note" />
                    <button className="small">Update</button>
                  </form>
                  {l.status === "completed" && <Badge tone="ok">converted</Badge>}
                </td>
              </tr>))}</tbody>
          </table>)}
      </div>
      <div className="card">
        <h2>Log a phone call or manual lead</h2>
        <form action={addManualLeadAction}>
          <div className="row">
            <div className="field"><label>Name</label><input type="text" name="name" /></div>
            <div className="field"><label>Phone</label><input type="tel" name="phone" /></div>
            <div className="field"><label>Email</label><input type="email" name="email" /></div>
            <div className="field" style={{ maxWidth: 110 }}><label>ZIP</label><input type="text" name="zip" maxLength={5} /></div>
          </div>
          <div className="row">
            <div className="field"><label>Vehicle</label><input type="text" name="vehicle" /></div>
            <div className="field"><label>Source</label><select name="source"><option value="phone">Phone call</option><option value="manual">Other</option></select></div>
            <div className="field"><label>Campaign (optional)</label><select name="campaign_id"><option value="">—</option>{campaigns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>
          </div>
          <div className="field"><label>Notes</label><input type="text" name="notes" /></div>
          <button className="primary">Add lead</button>
        </form>
      </div>
    </>
  );
}
