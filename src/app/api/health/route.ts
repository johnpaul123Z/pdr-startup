import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { providerFreshness } from "@/lib/storms";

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
    const stale = fresh.length === 0 || fresh.every((f) => f.stale);
    return NextResponse.json({ ok: !stale, db: db.kind, counts, providers: fresh, jobs }, { status: stale ? 503 : 200 });
  } catch (e) {
    return NextResponse.json({ ok: false, error: String(e) }, { status: 500 });
  }
}
