import { openBillingPortalAction, startCheckoutAction } from "./actions";
import { Flash, type SP, first } from "@/components/ui";
import { requireSession } from "@/lib/auth";
import { syncCheckoutSession } from "@/lib/billing";
import { DISCOUNT_PERCENT, LIST_PRICE_CENTS, SALE_PRICE_CENTS, isSubscribed } from "@/lib/billing-plan";
import { getDb } from "@/lib/db";
import { env } from "@/lib/env";
import { money, when } from "@/lib/fmt";
import { listShopPayments } from "@/lib/payments";
import { getShop } from "@/lib/shops";

export default async function Billing({ searchParams }: { searchParams: SP }) {
  const { shop } = await requireSession();
  const sp = await searchParams;
  const sessionId = first(sp.session_id);
  const db = await getDb();
  let confirmError: string | null = null;
  if (sessionId && env.stripeConfigured) {
    try {
      await syncCheckoutSession(db, shop.id, sessionId);
    } catch (e) {
      confirmError = e instanceof Error ? e.message : "Could not confirm the payment.";
    }
  }
  const fresh = (await getShop(db, shop.id)) ?? shop;
  const payments = await listShopPayments(db, shop.id);
  const status = fresh.subscription_status || "none";
  const subscribed = isSubscribed(status);
  const renews = fresh.subscription_current_period_end ? new Date(fresh.subscription_current_period_end).toLocaleDateString() : null;

  return (
    <>
      <div className="pagehead">
        <div>
          <h1>Billing</h1>
          <div className="muted">Stormroute for {fresh.name}.</div>
        </div>
      </div>
      <Flash sp={searchParams} />
      {confirmError && <div className="flash err">{confirmError}</div>}
      {subscribed && sessionId && <div className="flash ok">Payment received. This shop is subscribed.</div>}

      <div className="card" style={{ maxWidth: 560 }}>
        <span className="badge warn">{DISCOUNT_PERCENT}% off</span>
        <h2 style={{ marginTop: 12 }}>Stormroute</h2>
        <p className="muted">Hail detection, ZIP matching, and Facebook/Instagram lead ads for one shop.</p>
        <p className="price-was">{money(LIST_PRICE_CENTS)}/month</p>
        <p className="price-now">{money(SALE_PRICE_CENTS)}<span> / month</span></p>
        <p className="small muted">Launch price. {DISCOUNT_PERCENT}% off the regular {money(LIST_PRICE_CENTS)} monthly price, for as long as the subscription stays active. Cancel anytime.</p>

        {subscribed ? (
          <div className="notice ok">
            Subscribed at {money(SALE_PRICE_CENTS)}/month.
            {renews ? ` Current period ends ${renews}.` : ""}
          </div>
        ) : status === "past_due" ? (
          <div className="notice bad">The last payment failed. Update the card to keep the shop subscribed.</div>
        ) : status === "canceled" ? (
          <div className="notice">This subscription is canceled. Subscribe again to keep using paid features.</div>
        ) : null}

        {!env.stripeConfigured ? (
          <div className="notice">
            Checkout is not connected yet. Set <code>STRIPE_SECRET_KEY</code> on the server (a Stripe test key works locally), then Subscribe opens Stripe Checkout.
          </div>
        ) : subscribed || status === "past_due" ? (
          <form action={openBillingPortalAction}>
            <button className="primary" type="submit">{status === "past_due" ? "Update payment method" : "Manage billing"}</button>
          </form>
        ) : (
          <form action={startCheckoutAction}>
            <button className="primary" type="submit">Subscribe for {money(SALE_PRICE_CENTS)}/month</button>
          </form>
        )}
      </div>

      <div className="card" style={{ maxWidth: 560 }}>
        <h2>Payments</h2>
        {payments.length === 0 ? <p className="muted">No payments yet.</p> : (
          <div className="tablewrap"><table>
            <thead><tr><th>When</th><th>Amount</th></tr></thead>
            <tbody>
              {payments.map((p) => (
                <tr key={p.id}><td>{when(p.paid_at)}</td><td>{money(p.amount_cents)}</td></tr>
              ))}
            </tbody>
          </table></div>
        )}
      </div>
    </>
  );
}
