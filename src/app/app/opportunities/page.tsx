import Link from "next/link";
import { Flash, StatusBadge, type SP } from "@/components/ui";
import { requireSession } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { hail, miles, num, when } from "@/lib/fmt";

export default async function Opportunities({ searchParams }: { searchParams: SP }) {
  const { shop } = await requireSession();
  const rows = await (await getDb()).query<Record<string, any>>( // eslint-disable-line @typescript-eslint/no-explicit-any
    `SELECT o.id, o.status, o.skip_reason, o.distance_mi, o.max_hail_in, o.confidence, o.zip_count, o.est_housing_units, o.created_at, e.city, e.state, e.last_report_at
     FROM opportunities o JOIN storm_events e ON e.id=o.storm_event_id WHERE o.shop_id=$1 ORDER BY o.created_at DESC LIMIT 200`, [shop.id]);
  return (
    <>
      <div className="pagehead"><div><h1>Storm opportunities</h1><div className="muted">Hail events that matched your hail-size, distance and territory rules.</div></div></div>
      <Flash sp={searchParams} />
      <div className="card tablewrap">
        {rows.length === 0 ? <p className="muted">No opportunities yet. They are created automatically when qualifying hail is reported near you. Check the <Link href="/app/storms">storm map</Link> for current reports.</p> : (
          <table>
            <thead><tr><th>Storm</th><th>Hail</th><th>Last report</th><th>Distance</th><th>Eligible ZIPs</th><th>Housing units*</th><th>Status</th><th></th></tr></thead>
            <tbody>{rows.map((o) => (
              <tr key={o.id}>
                <td>{o.city ?? "Storm"}{o.state ? `, ${o.state}` : ""}<div className="small muted">{o.confidence === "confirmed" ? "Confirmed report" : "Radar-indicated"}</div></td>
                <td>{hail(o.max_hail_in)}</td><td>{when(o.last_report_at)}</td><td>{miles(o.distance_mi)}</td><td>{o.zip_count}</td>
                <td>{o.est_housing_units == null ? <span className="muted">unavailable</span> : num(o.est_housing_units)}</td>
                <td><StatusBadge status={o.status} />{o.skip_reason && <div className="small muted">{o.skip_reason}</div>}</td>
                <td><Link className="btn small" href={`/app/opportunities/${o.id}`}>Open</Link></td>
              </tr>))}</tbody>
          </table>)}
        <p className="small muted">*2020 Census housing units; shown only when loaded.</p>
      </div>
    </>
  );
}
