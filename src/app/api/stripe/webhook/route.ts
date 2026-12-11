import { NextResponse } from "next/server";
import { handleStripeEvent, getStripe } from "@/lib/billing";
import { getDb } from "@/lib/db";
import { env } from "@/lib/env";
import { log } from "@/lib/log";

export const dynamic = "force-dynamic";

/** Stripe subscription events. The body is verified against the raw bytes before anything is stored. */
export async function POST(req: Request) {
  const raw = await req.text();
  const db = await getDb();
  if (!env.stripeConfigured || !env.stripeWebhookSecret) {
    return new Response("stripe webhook is not configured", { status: 503 });
  }
  let event;
  try {
    event = getStripe().webhooks.constructEvent(raw, req.headers.get("stripe-signature") ?? "", env.stripeWebhookSecret);
  } catch (e) {
    await db.query(
      "INSERT INTO webhook_events (source, signature_valid, payload) VALUES ('stripe', false, $1::jsonb)",
      [JSON.stringify({ rejected: true })],
    );
    log("warn", "stripe webhook rejected", { err: e instanceof Error ? e.message : String(e) });
    return new Response("invalid signature", { status: 400 });
  }
  await db.query(
    "INSERT INTO webhook_events (source, signature_valid, payload) VALUES ('stripe', true, $1::jsonb)",
    [JSON.stringify({ id: event.id, type: event.type })],
  );
  try {
    await handleStripeEvent(db, event);
  } catch (e) {
    log("error", "stripe webhook failed", { eventId: event.id, type: event.type, err: e instanceof Error ? e.message : String(e) });
    return new Response("processing failed", { status: 500 });
  }
  return NextResponse.json({ received: true });
}
