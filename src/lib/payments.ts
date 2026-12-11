import type { Db, Queryable } from "./db";

export interface Payment {
  id: string;
  amount_cents: number;
  currency: string;
  status: string;
  paid_at: string;
  stripe_invoice_id: string | null;
}

/** Record a Stripe payment once. The same invoice updates the existing row instead of adding another. */
export async function recordPayment(
  db: Queryable,
  p: { shopId: string; amountCents: number; currency?: string; paidAt: string; invoiceId?: string | null; sessionId?: string | null },
) {
  if (p.amountCents <= 0) return;
  const currency = (p.currency || "usd").toLowerCase();
  if (p.invoiceId) {
    await db.query(
      `INSERT INTO payments (shop_id, stripe_invoice_id, stripe_checkout_session_id, amount_cents, currency, paid_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (stripe_invoice_id) DO UPDATE SET
         amount_cents = EXCLUDED.amount_cents,
         currency = EXCLUDED.currency,
         paid_at = EXCLUDED.paid_at,
         stripe_checkout_session_id = COALESCE(payments.stripe_checkout_session_id, EXCLUDED.stripe_checkout_session_id)`,
      [p.shopId, p.invoiceId, p.sessionId ?? null, p.amountCents, currency, p.paidAt],
    );
    return;
  }
  if (!p.sessionId) return;
  await db.query(
    `INSERT INTO payments (shop_id, stripe_checkout_session_id, amount_cents, currency, paid_at)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (stripe_checkout_session_id) DO NOTHING`,
    [p.shopId, p.sessionId, p.amountCents, currency, p.paidAt],
  );
}

export async function listShopPayments(db: Queryable, shopId: string): Promise<Payment[]> {
  return db.query<Payment>(
    `SELECT id, amount_cents, currency, status, paid_at, stripe_invoice_id
     FROM payments WHERE shop_id=$1 AND status='paid' ORDER BY paid_at DESC LIMIT 24`,
    [shopId],
  );
}

export interface CustomerBilling {
  shop_id: string;
  shop_name: string;
  city: string | null;
  state: string | null;
  email: string;
  subscription_status: string;
  subscription_current_period_end: string | null;
  created_at: string;
  payment_count: number;
  paid_cents: number;
  last_paid_at: string | null;
}

export async function listCustomerBilling(db: Queryable): Promise<CustomerBilling[]> {
  return db.query<CustomerBilling>(
    `SELECT s.id AS shop_id, s.name AS shop_name, s.city, s.state, u.email,
            s.subscription_status, s.subscription_current_period_end, s.created_at,
            COALESCE(p.n, 0)::int AS payment_count,
            COALESCE(p.total, 0)::int AS paid_cents,
            p.last_paid_at
     FROM shops s
     JOIN users u ON u.shop_id = s.id AND u.role = 'owner'
     LEFT JOIN (
       SELECT shop_id, count(*)::int AS n, sum(amount_cents)::int AS total, max(paid_at) AS last_paid_at
       FROM payments WHERE status = 'paid' GROUP BY shop_id
     ) p ON p.shop_id = s.id
     ORDER BY p.last_paid_at DESC NULLS LAST, s.created_at DESC`,
  );
}

/**
 * Who can see every shop's payments. An explicit email list wins.
 * With no list, the earliest account is the operator.
 */
export async function isOperator(db: Db, email: string): Promise<boolean> {
  const allow = (process.env.STORMROUTE_OPERATOR_EMAILS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const mine = email.toLowerCase();
  if (allow.length) return allow.includes(mine);
  const first = (await db.query<{ email: string }>("SELECT email FROM users ORDER BY created_at ASC, id ASC LIMIT 1"))[0];
  return first?.email.toLowerCase() === mine;
}
