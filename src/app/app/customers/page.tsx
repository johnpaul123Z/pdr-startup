import { redirect } from "next/navigation";
import { Badge } from "@/components/ui";
import { requireSession } from "@/lib/auth";
import { isSubscribed } from "@/lib/billing-plan";
import { getDb } from "@/lib/db";
import { money, when } from "@/lib/fmt";
import { isOperator, listCustomerBilling } from "@/lib/payments";

export default async function Customers() {
  const session = await requireSession();
  const db = await getDb();
  if (!(await isOperator(db, session.email))) redirect("/app");
  const rows = await listCustomerBilling(db);
  const paid = rows.filter((r) => r.payment_count > 0);
  const current = rows.filter((r) => isSubscribed(r.subscription_status));

  return (
    <>
      <div className="pagehead">
        <div>
          <h1>Customers</h1>
          <div className="muted">Shops that have paid for Stormroute, and shops that have not.</div>
        </div>
      </div>
      <div className="grid g3">
        <div className="card stat"><div className="label">Have paid</div><div className="value">{paid.length}</div><div className="sub">at least one successful charge</div></div>
        <div className="card stat"><div className="label">Active now</div><div className="value">{current.length}</div><div className="sub">subscription currently paid</div></div>
        <div className="card stat"><div className="label">Not paid</div><div className="value">{rows.length - paid.length}</div><div className="sub">signed up, no charge yet</div></div>
      </div>
      <div className="card">
        {rows.length === 0 ? <p className="muted">No shops yet.</p> : (
          <div className="tablewrap"><table>
            <thead><tr><th>Shop</th><th>Email</th><th>Paid</th><th>Subscription</th><th>Last payment</th><th>Total</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.shop_id}>
                  <td>{r.shop_name}{r.city && r.state ? <div className="small muted">{r.city}, {r.state}</div> : null}</td>
                  <td>{r.email}</td>
                  <td>{r.payment_count > 0 ? <Badge tone="ok">Paid · {r.payment_count}</Badge> : <Badge tone="warn">Not paid</Badge>}</td>
                  <td>{isSubscribed(r.subscription_status) ? <Badge tone="ok">Active</Badge> : <Badge>{r.subscription_status || "none"}</Badge>}</td>
                  <td>{r.last_paid_at ? when(r.last_paid_at) : "—"}</td>
                  <td>{r.payment_count > 0 ? money(r.paid_cents) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </div>
    </>
  );
}
