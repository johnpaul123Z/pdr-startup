import Stripe from "stripe";
import { COUPON_ID, DISCOUNT_PERCENT, LIST_PRICE_CENTS, PRICE_LOOKUP_KEY } from "./billing-plan";
import type { Db } from "./db";
import { env } from "./env";
import { log } from "./log";
import { recordPayment } from "./payments";
import type { Shop } from "./shops";

export function getStripe() {
  if (!env.stripeSecretKey) throw new Error("STRIPE_SECRET_KEY is not set.");
  return new Stripe(env.stripeSecretKey);
}

export function subscriptionPeriodEnd(sub: Stripe.Subscription): string | null {
  const end = sub.items?.data?.[0]?.current_period_end;
  return typeof end === "number" ? new Date(end * 1000).toISOString() : null;
}

function customerIdOf(customer: string | Stripe.Customer | Stripe.DeletedCustomer | null | undefined) {
  if (!customer) return null;
  return typeof customer === "string" ? customer : customer.id;
}

export async function persistSubscription(db: Db, shopId: string, sub: Stripe.Subscription, customerId?: string | null) {
  await db.query(
    `UPDATE shops SET
       stripe_customer_id = COALESCE($2, stripe_customer_id),
       stripe_subscription_id = $3,
       subscription_status = $4,
       subscription_current_period_end = $5,
       updated_at = now()
     WHERE id = $1`,
    [shopId, customerId ?? customerIdOf(sub.customer), sub.id, sub.status, subscriptionPeriodEnd(sub)],
  );
}

async function launchCoupon(stripe: Stripe) {
  try {
    const existing = await stripe.coupons.retrieve(COUPON_ID);
    if (existing.percent_off !== DISCOUNT_PERCENT || existing.duration !== "forever") {
      throw new Error(`Stripe coupon ${COUPON_ID} exists but is not an ${DISCOUNT_PERCENT}% forever discount.`);
    }
    return existing;
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
  return stripe.coupons.create({
    id: COUPON_ID,
    percent_off: DISCOUNT_PERCENT,
    duration: "forever",
    name: "Launch price — 80% off",
  });
}

async function listPrice(stripe: Stripe) {
  const existing = await stripe.prices.list({ lookup_keys: [PRICE_LOOKUP_KEY], limit: 1 });
  const price = existing.data[0];
  if (price) {
    if (price.unit_amount !== LIST_PRICE_CENTS || price.recurring?.interval !== "month") {
      throw new Error(`Stripe price ${PRICE_LOOKUP_KEY} exists but is not $${LIST_PRICE_CENTS / 100}/month.`);
    }
    return price;
  }
  return stripe.prices.create({
    currency: "usd",
    unit_amount: LIST_PRICE_CENTS,
    recurring: { interval: "month" },
    lookup_key: PRICE_LOOKUP_KEY,
    product_data: { name: "Stormroute" },
  });
}

export async function ensureCustomer(db: Db, shop: Shop, email: string) {
  if (shop.stripe_customer_id) return shop.stripe_customer_id;
  const customer = await getStripe().customers.create({
    email,
    name: shop.name,
    metadata: { shop_id: shop.id },
  });
  await db.query(
    "UPDATE shops SET stripe_customer_id=$2, updated_at=now() WHERE id=$1 AND stripe_customer_id IS NULL",
    [shop.id, customer.id],
  );
  const row = (await db.query<{ stripe_customer_id: string }>("SELECT stripe_customer_id FROM shops WHERE id=$1", [shop.id]))[0];
  return row?.stripe_customer_id || customer.id;
}

export async function startSubscriptionCheckout(db: Db, shop: Shop, email: string) {
  const stripe = getStripe();
  const customerId = await ensureCustomer(db, shop, email);
  const [price, coupon] = await Promise.all([listPrice(stripe), launchCoupon(stripe)]);
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer: customerId,
    client_reference_id: shop.id,
    line_items: [{ price: price.id, quantity: 1 }],
    discounts: [{ coupon: coupon.id }],
    success_url: `${env.appUrl}/app/billing?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${env.appUrl}/app/billing?err=${encodeURIComponent("Checkout canceled. You have not been charged.")}`,
    metadata: { shop_id: shop.id },
    subscription_data: { metadata: { shop_id: shop.id } },
  });
  if (!session.url) throw new Error("Stripe did not return a checkout URL.");
  return session.url;
}

export async function startBillingPortal(shop: Shop) {
  if (!shop.stripe_customer_id) throw new Error("This shop has no Stripe customer yet.");
  const session = await getStripe().billingPortal.sessions.create({
    customer: shop.stripe_customer_id,
    return_url: `${env.appUrl}/app/billing`,
  });
  return session.url;
}

/** Confirm a Checkout return belongs to this shop, then store the subscription. */
export async function syncCheckoutSession(db: Db, shopId: string, sessionId: string) {
  if (!sessionId.startsWith("cs_")) return;
  const session = await getStripe().checkout.sessions.retrieve(sessionId);
  const owner = session.metadata?.shop_id || session.client_reference_id;
  if (owner !== shopId) return;
  const subId = typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
  if (!subId) return;
  const sub = await getStripe().subscriptions.retrieve(subId);
  await persistSubscription(db, shopId, sub, customerIdOf(session.customer));
  await rememberSubscriptionInvoices(db, shopId, subId, session.id);
}

async function shopIdForSubscription(db: Db, sub: Stripe.Subscription) {
  if (sub.metadata?.shop_id) return sub.metadata.shop_id;
  const customerId = customerIdOf(sub.customer);
  if (!customerId) return null;
  const row = (await db.query<{ id: string }>("SELECT id FROM shops WHERE stripe_customer_id=$1", [customerId]))[0];
  return row?.id ?? null;
}

export async function handleStripeEvent(db: Db, event: Stripe.Event) {
  const seen = await db.query("SELECT 1 FROM stripe_events WHERE id=$1", [event.id]);
  if (seen.length) return;

  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Stripe.Checkout.Session;
    const shopId = session.metadata?.shop_id || session.client_reference_id;
    const subId = typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
    if (shopId && subId) {
      const sub = await getStripe().subscriptions.retrieve(subId);
      await persistSubscription(db, shopId, sub, customerIdOf(session.customer));
      await rememberSubscriptionInvoices(db, shopId, subId, session.id);
    }
  } else if (event.type === "invoice.paid") {
    const invoice = event.data.object as Stripe.Invoice;
    const customerId = customerIdOf(invoice.customer);
    const shop = customerId
      ? (await db.query<{ id: string }>("SELECT id FROM shops WHERE stripe_customer_id=$1", [customerId]))[0]
      : null;
    if (shop) await rememberInvoice(db, shop.id, invoice);
  } else if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
    const sub = event.data.object as Stripe.Subscription;
    const shopId = await shopIdForSubscription(db, sub);
    if (shopId) await persistSubscription(db, shopId, sub);
  }

  await db.query("INSERT INTO stripe_events (id, type) VALUES ($1,$2) ON CONFLICT DO NOTHING", [event.id, event.type]);
}

async function rememberInvoice(db: Db, shopId: string, invoice: Stripe.Invoice, sessionId?: string | null) {
  if (invoice.status !== "paid" || !invoice.id || invoice.amount_paid <= 0) return;
  const paidAtUnix = invoice.status_transitions?.paid_at ?? invoice.created;
  await recordPayment(db, {
    shopId,
    invoiceId: invoice.id,
    sessionId,
    amountCents: invoice.amount_paid,
    currency: invoice.currency,
    paidAt: new Date(paidAtUnix * 1000).toISOString(),
  });
}

async function rememberSubscriptionInvoices(db: Db, shopId: string, subscriptionId: string, sessionId?: string | null) {
  try {
    const list = await getStripe().invoices.list({ subscription: subscriptionId, status: "paid", limit: 12 });
    for (const invoice of list.data) await rememberInvoice(db, shopId, invoice, sessionId);
  } catch (e) {
    log("warn", "could not record subscription payment", { shopId, err: e instanceof Error ? e.message : String(e) });
  }
}

function isMissing(e: unknown) {
  return typeof e === "object" && e !== null && "code" in e && (e as { code?: string }).code === "resource_missing";
}
