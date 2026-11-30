import type { Db, Queryable } from "../db";
import { bboxForRadius, distanceMi } from "../geo";
import { enqueue } from "../jobs/queue";
import { log } from "../log";
import { nearestZip } from "../zip/lookup";
import type { NormalizedReport } from "./types";

/** Reports within this distance (of the event centroid) and time window join the same storm event. */
export const CLUSTER_RADIUS_MI = 25;
export const CLUSTER_WINDOW_MS = 4 * 3600_000;

export interface IngestResult {
  received: number;
  inserted: number;
  updated: number;
  unchanged: number;
  touchedEvents: string[];
}

interface ExistingReport {
  id: string;
  size_in: number;
  comments: string | null;
  storm_event_id: string | null;
  classification: string;
}

/**
 * Upsert normalized reports.
 *  - Deduplication: unique `dedupe_key` (same report seen on every poll is a no-op).
 *  - A report that changes (size corrected, hail threat upgraded) is updated in place.
 *  - New reports are clustered into a storm event (time + distance), then the event aggregates
 *    are recomputed and a `storm.process` job is enqueued — idempotently — for each touched event.
 */
export async function ingestReports(db: Db, reports: NormalizedReport[]): Promise<IngestResult> {
  const res: IngestResult = { received: reports.length, inserted: 0, updated: 0, unchanged: 0, touchedEvents: [] };
  const touched = new Set<string>();
  // Chronological order makes clustering deterministic regardless of feed order.
  const sorted = [...reports].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());

  for (const r of sorted) {
    await db.tx(async (q) => {
      const existing = (
        await q.query<ExistingReport>(
          "SELECT id, size_in, comments, storm_event_id, classification FROM hail_reports WHERE dedupe_key=$1 FOR UPDATE",
          [r.dedupeKey],
        )
      )[0];

      if (existing) {
        const changed =
          Math.abs(existing.size_in - r.sizeIn) > 1e-9 || existing.comments !== r.comments || existing.classification !== r.classification;
        if (!changed) {
          res.unchanged++;
          return;
        }
        await q.query(
          `UPDATE hail_reports SET size_in=$2, comments=$3, classification=$4, impact_radius_mi=$5, polygon=COALESCE($6, polygon),
             expires_at=$7, last_updated_at=now() WHERE id=$1`,
          [existing.id, r.sizeIn, r.comments, r.classification, r.impactRadiusMi, r.polygon, r.expiresAt?.toISOString() ?? null],
        );
        res.updated++;
        if (existing.storm_event_id) {
          await recomputeEvent(q, existing.storm_event_id);
          touched.add(existing.storm_event_id);
        }
        return;
      }

      const zip = await nearestZip(q, r.lat, r.lon);
      const eventId = await findOrCreateEvent(q, r);
      await q.query(
        `INSERT INTO hail_reports (dedupe_key, source, classification, size_in, lat, lon, city, state, zip, county, occurred_at,
           impact_radius_mi, polygon, storm_event_id, external_id, comments, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [
          r.dedupeKey, r.source, r.classification, r.sizeIn, r.lat, r.lon, r.city, r.state ?? zip?.state ?? null, zip?.zip ?? null,
          r.county, r.occurredAt.toISOString(), r.impactRadiusMi, r.polygon, eventId, r.externalId, r.comments,
          r.expiresAt?.toISOString() ?? null,
        ],
      );
      // NWS warnings have no state in the payload; the nearest ZIP supplies it.
      await recomputeEvent(q, eventId);
      touched.add(eventId);
      res.inserted++;
    });
  }

  for (const id of touched) {
    const [ev] = await db.query<{ max_hail_in: number; report_count: number }>(
      "SELECT max_hail_in, report_count FROM storm_events WHERE id=$1",
      [id],
    );
    if (!ev) continue;
    // Re-evaluate whenever an event grows or its max size changes; identical states are deduped.
    await enqueue(db, {
      type: "storm.process",
      payload: { stormEventId: id },
      dedupeKey: `storm.process:${id}:${ev.max_hail_in}:${ev.report_count}`,
    });
  }
  res.touchedEvents = [...touched];
  log("info", "ingest complete", { ...res, touchedEvents: res.touchedEvents.length });
  return res;
}

async function findOrCreateEvent(q: Queryable, r: NormalizedReport): Promise<string> {
  const b = bboxForRadius(r.lat, r.lon, CLUSTER_RADIUS_MI);
  const from = new Date(r.occurredAt.getTime() - CLUSTER_WINDOW_MS).toISOString();
  const to = new Date(r.occurredAt.getTime() + CLUSTER_WINDOW_MS).toISOString();
  const candidates = await q.query<{ id: string; centroid_lat: number; centroid_lon: number }>(
    `SELECT id, centroid_lat, centroid_lon FROM storm_events
     WHERE centroid_lat BETWEEN $1 AND $2 AND centroid_lon BETWEEN $3 AND $4
       AND last_report_at >= $5 AND first_report_at <= $6`,
    [b.minLat, b.maxLat, b.minLon, b.maxLon, from, to],
  );
  let best: { id: string; d: number } | null = null;
  for (const c of candidates) {
    const d = distanceMi(r.lat, r.lon, c.centroid_lat, c.centroid_lon);
    if (d <= CLUSTER_RADIUS_MI && (!best || d < best.d)) best = { id: c.id, d };
  }
  if (best) return best.id;
  const rows = await q.query<{ id: string }>(
    `INSERT INTO storm_events (first_report_at, last_report_at, centroid_lat, centroid_lon, max_hail_in, city, state)
     VALUES ($1,$1,$2,$3,$4,$5,$6) RETURNING id`,
    [r.occurredAt.toISOString(), r.lat, r.lon, r.sizeIn, r.city, r.state],
  );
  return rows[0].id;
}

/** Recompute event aggregates from its reports (single source of truth, no incremental drift). */
export async function recomputeEvent(q: Queryable, eventId: string) {
  await q.query(
    `UPDATE storm_events e SET
       first_report_at = a.first_at, last_report_at = a.last_at,
       centroid_lat = a.lat, centroid_lon = a.lon,
       max_hail_in = a.max_size, report_count = a.n, confirmed_count = a.confirmed,
       city = COALESCE(a.city, e.city), state = COALESCE(a.state, e.state),
       updated_at = now()
     FROM (
       SELECT min(occurred_at) AS first_at, max(occurred_at) AS last_at, avg(lat) AS lat, avg(lon) AS lon,
              max(size_in) AS max_size, count(*)::int AS n,
              count(*) FILTER (WHERE classification='confirmed')::int AS confirmed,
              (array_agg(city ORDER BY size_in DESC) FILTER (WHERE city IS NOT NULL))[1] AS city,
              (array_agg(state ORDER BY size_in DESC) FILTER (WHERE state IS NOT NULL))[1] AS state
       FROM hail_reports WHERE storm_event_id = $1
     ) a
     WHERE e.id = $1 AND a.n > 0`,
    [eventId],
  );
}

/** Record provider health for the integrations page and freshness monitoring. */
export async function recordProviderResult(q: Queryable, provider: string, ok: boolean, error?: string, count?: number) {
  await q.query(
    `INSERT INTO provider_status (provider, last_attempt_at, last_success_at, last_error, last_error_at, consecutive_failures, last_report_count)
     VALUES ($1, now(), CASE WHEN $2 THEN now() END, $3, CASE WHEN $2 THEN NULL ELSE now() END, CASE WHEN $2 THEN 0 ELSE 1 END, $4)
     ON CONFLICT (provider) DO UPDATE SET
       last_attempt_at = now(),
       last_success_at = CASE WHEN $2 THEN now() ELSE provider_status.last_success_at END,
       last_error = CASE WHEN $2 THEN NULL ELSE $3 END,
       last_error_at = CASE WHEN $2 THEN provider_status.last_error_at ELSE now() END,
       consecutive_failures = CASE WHEN $2 THEN 0 ELSE provider_status.consecutive_failures + 1 END,
       last_report_count = COALESCE($4, provider_status.last_report_count)`,
    [provider, ok, error?.slice(0, 500) ?? null, count ?? null],
  );
}
