import { NextResponse } from "next/server";
import { safeEqual, verifyMetaSignature } from "@/lib/crypto";
import { getDb } from "@/lib/db";
import { env } from "@/lib/env";
import { enqueue } from "@/lib/jobs/queue";
import { log } from "@/lib/log";

export const dynamic = "force-dynamic";

/** Webhook verification handshake (Meta calls this once when you save the webhook in the app dashboard). */
export async function GET(req: Request) {
  const sp = new URL(req.url).searchParams;
  const token = env.metaWebhookVerifyToken;
  if (sp.get("hub.mode") === "subscribe" && token && safeEqual(sp.get("hub.verify_token") || "", token)) {
    return new Response(sp.get("hub.challenge") || "", { status: 200 });
  }
  return new Response("forbidden", { status: 403 });
}

interface LeadgenChange { field: string; value: { leadgen_id?: string; page_id?: string; form_id?: string } }

/** Leadgen events. The body signature (X-Hub-Signature-256) is verified against the raw bytes before anything is trusted. */
export async function POST(req: Request) {
  const raw = await req.text();
  const valid = verifyMetaSignature(raw, req.headers.get("x-hub-signature-256"), env.metaAppSecret);
  const db = await getDb();
  let payload: { entry?: { id?: string; changes?: LeadgenChange[] }[] } = {};
  try { payload = JSON.parse(raw); } catch { /* ignore */ }
  await db.query("INSERT INTO webhook_events (source, signature_valid, payload) VALUES ('meta', $1, $2::jsonb)", [valid, valid ? JSON.stringify(payload) : JSON.stringify({ rejected: true })]);
  if (!valid) return new Response("invalid signature", { status: 401 });

  for (const entry of payload.entry ?? []) {
    for (const ch of entry.changes ?? []) {
      if (ch.field !== "leadgen" || !ch.value.leadgen_id) continue;
      const pageId = ch.value.page_id || entry.id;
      const conn = (await db.query<{ shop_id: string }>("SELECT shop_id FROM meta_connections WHERE page_id=$1", [pageId]))[0];
      if (!conn) { log("warn", "leadgen for unknown page", { pageId }); continue; }
      await enqueue(db, { type: "lead.fetch", payload: { leadgenId: ch.value.leadgen_id }, dedupeKey: `lead.fetch:${ch.value.leadgen_id}`, shopId: conn.shop_id, maxAttempts: 8 });
    }
  }
  return NextResponse.json({ ok: true });
}
