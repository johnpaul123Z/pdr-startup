import Link from "next/link";
import { logoutAction } from "../auth-actions";
import { requireSession } from "@/lib/auth";
import { isSubscribed } from "@/lib/billing-plan";
import { getDb } from "@/lib/db";
import { isOperator } from "@/lib/payments";

export const dynamic = "force-dynamic";
// Server actions on /app/* (campaign publish, creative rendering, Meta calls) run under this limit on Vercel.
export const maxDuration = 120;

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const s = await requireSession();
  const db = await getDb();
  const [{ n }] = await db.query<{ n: number }>("SELECT count(*)::int n FROM campaigns WHERE shop_id=$1 AND status='pending_approval'", [s.shop.id]);
  const [{ unread }] = await db.query<{ unread: number }>("SELECT count(*)::int unread FROM notifications WHERE shop_id=$1 AND read_at IS NULL", [s.shop.id]);
  const operator = await isOperator(db, s.email);
  const links: [string, string, number?][] = [
    ["/app", "Overview"], ["/app/storms", "Storm map"], ["/app/opportunities", "Opportunities"],
    ["/app/campaigns", "Campaigns", n], ["/app/leads", "Leads"], ["/app/billing", "Billing"],
    ...(operator ? [["/app/customers", "Customers"] as [string, string]] : []),
    ["/app/settings", "Settings & automation"], ["/app/integrations", "Integrations"],
  ];
  return (
    <div className="shell">
      <aside className="side">
        <div className="logo">Storm<span>route</span></div>
        <nav>
          {links.map(([href, label, badge]) => (
            <Link key={href} href={href}>{label}{badge ? <span className="badge warn">{badge}</span> : null}</Link>
          ))}
        </nav>
        <div className="shopbox">
          <strong style={{ color: "#fff" }}>{s.shop.name}</strong><br />
          {s.email}{unread ? <><br />{unread} unread notification(s)</> : null}
          <form action={logoutAction}><button type="submit">Log out</button></form>
        </div>
      </aside>
      <main className="main">
        {!isSubscribed(s.shop.subscription_status) && (
          <div className="notice">Launch price: <strong>$20/month</strong>, 80% off the $100 price. <Link href="/app/billing">Subscribe</Link></div>
        )}
        {children}
      </main>
    </div>
  );
}
