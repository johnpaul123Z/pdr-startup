import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { liveFeedsHealthy, providerFreshness } from "@/lib/storms";

export const dynamic = "force-dynamic";

/** Liveness + data freshness for uptime monitors. Returns 503 if weather data is stale. */
export async function GET() {
  try {
    const db = await getDb();
    const fresh = await providerFreshness(db);
    const jobs = await db.query<{ status: string; n: number }>("SELECT status, count(*)::int n FROM jobs GROUP BY status");
    const [counts] = await db.query<{ zip_codes: number; hail_reports: number; migrations: number }>(
      "SELECT (SELECT count(*) FROM zip_codes)::int zip_codes, (SELECT count(*) FROM hail_reports)::int hail_reports, (SELECT count(*) FROM schema_migrations)::int migrations",
    );
    // Only live feeds (spc, nws) gate `ok`; the historical backfill is reported as a warning, never as stale.
    const ok = liveFeedsHealthy(fresh);
    const warnings = fresh.filter((f) => f.warning).map((f) => ({ provider: f.provider, reason: f.warning_reason }));
    return NextResponse.json({ ok, db: db.kind, counts, providers: fresh, warnings, jobs }, { status: ok ? 200 : 503 });
  } catch (e) {
    return NextResponse.json({ ok: false, error: String(e) }, { status: 500 });
  }
}
