import type { Queryable, Row } from "./db";
import { bboxForRadius, distanceMi } from "./geo";

export interface StormSearch {
  lat?: number;
  lon?: number;
  radiusMi?: number;
  minHailIn?: number;
  maxHailIn?: number;
  since?: Date;
  until?: Date;
  state?: string;
  classification?: "confirmed" | "radar_indicated";
  limit?: number;
}

export interface ReportOut {
  id: string;
  dedupe_key: string;
  source: string;
  classification: "confirmed" | "radar_indicated";
  size_in: number;
  lat: number;
  lon: number;
  city: string | null;
  state: string | null;
  zip: string | null;
  occurred_at: string;
  impact_radius_mi: number;
  storm_event_id: string | null;
  last_updated_at: string;
  comments: string | null;
  polygon: string | null;
  distance_mi?: number;
}

/** Search hail reports. With lat/lon/radius: bbox (indexed) pre-filter + exact haversine. */
export async function searchReports(q: Queryable, s: StormSearch): Promise<ReportOut[]> {
  const where: string[] = [];
  const p: unknown[] = [];
  const add = (sql: string, v: unknown) => { p.push(v); where.push(sql.replace("?", `$${p.length}`)); };
  if (s.lat != null && s.lon != null && s.radiusMi != null) {
    const b = bboxForRadius(s.lat, s.lon, s.radiusMi + 10);
    add("lat >= ?", b.minLat); add("lat <= ?", b.maxLat); add("lon >= ?", b.minLon); add("lon <= ?", b.maxLon);
  }
  if (s.minHailIn != null) add("size_in >= ?", s.minHailIn);
  if (s.maxHailIn != null) add("size_in <= ?", s.maxHailIn);
  if (s.since) add("occurred_at >= ?", s.since.toISOString());
  if (s.until) add("occurred_at <= ?", s.until.toISOString());
  if (s.state) add("state = ?", s.state.toUpperCase());
  if (s.classification) add("classification = ?", s.classification);
  const rows = await q.query<Row>(
    `SELECT id, dedupe_key, source, classification, size_in, lat, lon, city, state, zip, occurred_at, impact_radius_mi,
            storm_event_id, last_updated_at, comments, polygon
     FROM hail_reports ${where.length ? "WHERE " + where.join(" AND ") : ""}
     ORDER BY occurred_at DESC LIMIT 5000`,
    p,
  );
  let out = rows as ReportOut[];
  if (s.lat != null && s.lon != null && s.radiusMi != null) {
    out = out
      .map((r) => ({ ...r, distance_mi: distanceMi(s.lat!, s.lon!, r.lat, r.lon) }))
      // A report counts if its estimated impact area reaches into the search circle.
      .filter((r) => r.distance_mi! <= s.radiusMi! + r.impact_radius_mi);
  }
  return out.slice(0, s.limit ?? 1500);
}

export interface Freshness {
  provider: string;
  last_success_at: string | null;
  last_attempt_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  consecutive_failures: number;
  last_report_count: number | null;
  /** "live" feeds are polled every few minutes; "backfill" providers are written by one-off/occasional jobs. */
  kind: "live" | "backfill";
  /** Live feeds only: no successful poll within the freshness window. Always false for backfill providers. */
  stale: boolean;
  /** Backfill providers only: last attempt failed, or it never completed. Always false for live feeds. */
  warning: boolean;
  warning_reason: string | null;
}

/** Providers written by the one-off / occasional `weather.backfill` job, not by the 5-minute poll. */
export const BACKFILL_PROVIDERS: ReadonlySet<string> = new Set(["spc_archive"]);

/** Pure classification of a provider_status row (exported for tests). */
export function classifyProvider(r: Row, maxAgeMin = 20, now = Date.now()): Freshness {
  const backfill = BACKFILL_PROVIDERS.has(r.provider);
  const succeeded = r.last_success_at != null;
  const failures = Number(r.consecutive_failures ?? 0);
  let warning_reason: string | null = null;
  if (backfill) {
    // Age is irrelevant for a historical backfill; only a failed attempt or no completion at all is a problem.
    if (failures > 0 || r.last_error) warning_reason = `Last attempt failed${r.last_error ? `: ${r.last_error}` : ""}`;
    else if (!succeeded) warning_reason = "Never completed";
  }
  return {
    provider: r.provider,
    last_success_at: r.last_success_at,
    last_attempt_at: r.last_attempt_at,
    last_error: r.last_error,
    last_error_at: r.last_error_at,
    consecutive_failures: failures,
    last_report_count: r.last_report_count ?? null,
    kind: backfill ? "backfill" : "live",
    stale: backfill ? false : !succeeded || now - new Date(r.last_success_at).getTime() > maxAgeMin * 60_000,
    warning: warning_reason != null,
    warning_reason,
  };
}

/** Data-freshness monitor: a live provider is stale if no successful poll within `maxAgeMin`. */
export async function providerFreshness(q: Queryable, maxAgeMin = 20): Promise<Freshness[]> {
  const rows = await q.query<Row>("SELECT * FROM provider_status ORDER BY provider");
  const now = Date.now();
  return rows.map((r) => classifyProvider(r, maxAgeMin, now));
}

/** Overall weather-data health: only live feeds count (backfill age/failure must never fail uptime checks). */
export function liveFeedsHealthy(fresh: Freshness[]): boolean {
  const live = fresh.filter((f) => f.kind === "live");
  return live.length > 0 && !live.every((f) => f.stale);
}
