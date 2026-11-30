"use server";

import { redirect } from "next/navigation";
import { clientIp } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { notify } from "@/lib/notify";
import { rateLimit } from "@/lib/ratelimit";

const s = (f: FormData, k: string, max = 200) => String(f.get(k) ?? "").trim().slice(0, max);

export async function submitWebsiteLead(form: FormData) {
  const slug = s(form, "slug", 80);
  const back = (q: string) => redirect(`/lead/${encodeURIComponent(slug)}?${q}`);
  if (s(form, "website_hp")) back("done=1"); // honeypot: pretend success to bots
  const ip = await clientIp();
  if (!(await rateLimit(`lead:${ip}`, 5, 600))) back("err=" + encodeURIComponent("Too many submissions. Please try again later."));
  const db = await getDb();
  const shop = (await db.query<{ id: string }>("SELECT id FROM shops WHERE slug=$1", [slug]))[0];
  if (!shop) return redirect("/");
  const name = s(form, "name");
  const phone = s(form, "phone", 40);
  const email = s(form, "email");
  if (!name || phone.replace(/\D/g, "").length < 7) back("err=" + encodeURIComponent("Please enter your name and a valid phone number."));
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) back("err=" + encodeURIComponent("Please enter a valid email."));
  const zip = s(form, "zip", 5);
  // Campaign attribution is only honoured if that campaign belongs to this same shop.
  const camp = s(form, "campaign", 40);
  const owned = /^[0-9a-f-]{36}$/.test(camp)
    ? (await db.query<{ id: string; storm_event_id: string | null }>("SELECT id, storm_event_id FROM campaigns WHERE id=$1 AND shop_id=$2", [camp, shop.id]))[0]
    : undefined;
  await db.query(
    "INSERT INTO leads (shop_id, campaign_id, storm_event_id, zip, source, name, phone, email, vehicle) VALUES ($1,$2,$3,$4,'website',$5,$6,$7,$8)",
    [shop.id, owned?.id ?? null, owned?.storm_event_id ?? null, /^\d{5}$/.test(zip) ? zip : null, name, phone, email || null, s(form, "vehicle") || null],
  );
  await notify(db, shop.id, { kind: "new_lead", title: `New website lead: ${name}`, body: phone, link: "/app/leads" });
  back("done=1");
}
