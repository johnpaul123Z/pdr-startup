import { NextResponse } from "next/server";
import { safeEqual } from "@/lib/crypto";
import { env } from "@/lib/env";
import { tick } from "@/lib/jobs/worker";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Scheduler entry point for hosts without a long-running worker (Vercel Cron, GitHub Actions,
 * cron-job.org...). Authorised with `Authorization: Bearer $CRON_SECRET`. Safe to call concurrently:
 * schedule windows and job claims are deduplicated/locked in the database.
 */
async function handle(req: Request) {
  const secret = env.cronSecret;
  const auth = req.headers.get("authorization") || "";
  if (!secret || !safeEqual(auth, `Bearer ${secret}`)) return new Response("unauthorized", { status: 401 });
  const res = await tick(undefined, { maxMs: 240_000, maxJobs: 100 });
  return NextResponse.json({ ok: true, ...res });
}
export const GET = handle;
export const POST = handle;
