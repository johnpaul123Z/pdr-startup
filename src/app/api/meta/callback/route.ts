import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { env } from "@/lib/env";
import { audit } from "@/lib/log";
import { MetaApiError } from "@/lib/meta/client";
import { autoSelectConnection, consumeOAuthState, exchangeCodeForToken, saveConnection } from "@/lib/meta/connection";

export const dynamic = "force-dynamic";

const back = (qs: string) => NextResponse.redirect(`${env.appUrl}/app/integrations?${qs}`);

export async function GET(req: Request) {
  const session = await getSession();
  if (!session) return NextResponse.redirect(`${env.appUrl}/login`);
  const sp = new URL(req.url).searchParams;
  const db = await getDb();

  // State is single-use, expires in 10 minutes and must belong to the logged-in user (CSRF / login-CSRF defence).
  const st = await consumeOAuthState(db, sp.get("state"), session.userId);
  if (!st || st.shopId !== session.shop.id) return back("err=" + encodeURIComponent("Invalid or expired Meta login attempt. Please try connecting again."));
  if (sp.get("error")) return back("err=" + encodeURIComponent(`Meta login was cancelled or denied: ${sp.get("error_description") || sp.get("error")}`));
  const code = sp.get("code");
  if (!code) return back("err=Missing+authorization+code");
  try {
    const { token, expiresAt } = await exchangeCodeForToken(code);
    const perms = await saveConnection(db, session.shop.id, token, expiresAt);
    await audit({ shopId: session.shop.id, userId: session.userId, action: "meta.connected", detail: { granted: perms.granted, declined: perms.declined } });
    let note = "Facebook is connected. Choose the ad account and Page to advertise from.";
    try {
      const picked = await autoSelectConnection(db, session.shop.id);
      if (picked.adAccount && picked.page) note = "Facebook is connected. Your only ad account and Page were selected for you.";
      else if (picked.adAccount || picked.page) note = "Facebook is connected. One choice is left below.";
      if (picked.warning) note += ` ${picked.warning}`;
    } catch {
      /* Listing accounts failed; the shop can still pick them on the integrations page. */
    }
    return back("ok=" + encodeURIComponent(note));
  } catch (e) {
    const msg = e instanceof MetaApiError ? e.display : e instanceof Error ? e.message : "Unknown error";
    return back("err=" + encodeURIComponent(`Could not complete Meta login: ${msg}`));
  }
}
