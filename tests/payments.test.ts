import { afterAll, describe, expect, it } from "vitest";
import { openDb, type Db } from "@/lib/db";
import { listCustomerBilling, recordPayment } from "@/lib/payments";

describe("paid customers", () => {
  let db: Db;
  afterAll(async () => { await db?.close(); });

  it("records each invoice once and lists who has paid", async () => {
    db = await openDb({ memory: true });
    const [shop] = await db.query<{ id: string }>("INSERT INTO shops (name, slug) VALUES ('North Hail','north-hail') RETURNING id");
    await db.query("INSERT INTO users (email, password_hash, shop_id, role) VALUES ('owner@north.test','x',$1,'owner')", [shop.id]);
    const paidAt = new Date().toISOString();
    await recordPayment(db, { shopId: shop.id, invoiceId: "in_1", amountCents: 2000, paidAt });
    await recordPayment(db, { shopId: shop.id, invoiceId: "in_1", amountCents: 2000, paidAt, sessionId: "cs_1" });
    const rows = await listCustomerBilling(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ email: "owner@north.test", payment_count: 1, paid_cents: 2000, subscription_status: "none" });
  });
});