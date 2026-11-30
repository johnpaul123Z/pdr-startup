import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { env } from "@/lib/env";
import { rateLimit } from "@/lib/ratelimit";
import { buildLoginUrl, createOAuthState } from "@/lib/meta/connection";

export const dynamic = "force-dynamic";

/** Starts Meta OAuth. Requires a Stormroute session; the state token is bound to that user. */
export async function GET() {
  const session = await getSession();
  if (!session) return NextResponse.redirect(`${env.appUrl}/login`);
  if (!env.metaConfigured) return NextResponse.redirect(`${env.appUrl}/app/integrations?err=${encodeURIComponent("Meta app credentials are not configured on the server (META_APP_ID / META_APP_SECRET).")}`);
  if (!(await rateLimit(`meta-connect:${session.userId}`, 10, 600))) return NextResponse.redirect(`${env.appUrl}/app/integrations?err=Too+many+attempts`);
  const state = await createOAuthState(await getDb(), session.shop.id, session.userId);
  return NextResponse.redirect(buildLoginUrl(state));
}
