"use server";

import { redirect } from "next/navigation";
import { clientIp, endSession, startSession } from "@/lib/auth";
import { signup, verifyLogin } from "@/lib/auth-core";
import { getDb } from "@/lib/db";
import { audit } from "@/lib/log";
import { rateLimit } from "@/lib/ratelimit";

const s = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const fail = (path: string, msg: string): never => redirect(`${path}?err=${encodeURIComponent(msg)}`);

export async function signupAction(form: FormData) {
  const ip = await clientIp();
  if (!(await rateLimit(`signup:${ip}`, 5, 3600))) fail("/signup", "Too many sign-ups from this network. Try again later.");
  const db = await getDb();
  const res = await signup(db, {
    email: s(form, "email"), password: String(form.get("password") ?? ""), shopName: s(form, "shopName"),
    address: s(form, "address"), city: s(form, "city"), state: s(form, "state"), zip: s(form, "zip"),
    phone: s(form, "phone"), website: s(form, "website"),
  });
  if (!res.ok) fail("/signup", res.error);
  else {
    await startSession(res.userId);
    await audit({ shopId: res.shopId, userId: res.userId, action: "account.created", ip });
    redirect("/app/settings?ok=" + encodeURIComponent("Welcome! Review your territory and automation settings, then connect Meta."));
  }
}

export async function loginAction(form: FormData) {
  const ip = await clientIp();
  const email = s(form, "email").toLowerCase();
  // Throttle by IP and by account to slow credential stuffing.
  if (!(await rateLimit(`login:ip:${ip}`, 20, 900)) || !(await rateLimit(`login:email:${email}`, 8, 900))) fail("/login", "Too many attempts. Try again in 15 minutes.");
  const db = await getDb();
  const u = await verifyLogin(db, email, String(form.get("password") ?? ""));
  if (!u) fail("/login", "Incorrect email or password.");
  else {
    await startSession(u.id);
    await audit({ userId: u.id, action: "auth.login", ip });
    redirect("/app");
  }
}

export async function logoutAction() {
  await endSession();
  redirect("/");
}
