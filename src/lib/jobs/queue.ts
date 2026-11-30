import type { Queryable, Row } from "../db";

export interface Job {
  id: string;
  type: string;
  payload: Row;
  attempts: number;
  max_attempts: number;
  shop_id: string | null;
}

export interface EnqueueOpts {
  type: string;
  payload?: Row;
  /** Idempotency key: a second enqueue with the same key is silently ignored (even after completion). */
  dedupeKey?: string;
  delaySec?: number;
  maxAttempts?: number;
  shopId?: string | null;
}

export async function enqueue(q: Queryable, o: EnqueueOpts): Promise<string | null> {
  const rows = await q.query<{ id: string }>(
    `INSERT INTO jobs (type, payload, dedupe_key, run_at, max_attempts, shop_id)
     VALUES ($1, $2::jsonb, $3, now() + make_interval(secs => $4), $5, $6)
     ON CONFLICT (dedupe_key) DO NOTHING
     RETURNING id`,
    [o.type, JSON.stringify(o.payload ?? {}), o.dedupeKey ?? null, o.delaySec ?? 0, o.maxAttempts ?? 6, o.shopId ?? null],
  );
  return rows[0]?.id ?? null;
}

/**
 * Atomically claim the next runnable job. A job is runnable if it is queued and due, or if it was
 * running but its lock expired (the worker crashed) — which is what makes jobs survive restarts.
 */
export async function claimJob(q: Queryable, workerId: string, lockSec = 300): Promise<Job | null> {
  const rows = await q.query<Job>(
    `UPDATE jobs SET status='running', locked_by=$1, locked_until = now() + make_interval(secs => $2), attempts = attempts + 1
     WHERE id = (
       SELECT id FROM jobs
       WHERE (status='queued' AND run_at <= now()) OR (status='running' AND locked_until < now())
       ORDER BY run_at ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING id, type, payload, attempts, max_attempts, shop_id`,
    [workerId, lockSec],
  );
  return rows[0] ?? null;
}

export async function completeJob(q: Queryable, id: string) {
  await q.query(
    "UPDATE jobs SET status='succeeded', finished_at=now(), locked_by=NULL, locked_until=NULL, last_error=NULL WHERE id=$1",
    [id],
  );
}

export const backoffSeconds = (attempt: number) => Math.min(3600, 30 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 15);

/** Returns "dead" when retries are exhausted, otherwise "retry". */
export async function failJob(q: Queryable, job: Job, error: string): Promise<"retry" | "dead"> {
  const dead = job.attempts >= job.max_attempts;
  await q.query(
    `UPDATE jobs SET status=$2, last_error=$3, locked_by=NULL, locked_until=NULL,
       run_at = now() + make_interval(secs => $4), finished_at = CASE WHEN $2='dead' THEN now() ELSE NULL END
     WHERE id=$1`,
    [job.id, dead ? "dead" : "queued", error.slice(0, 2000), dead ? 0 : backoffSeconds(job.attempts)],
  );
  return dead ? "dead" : "retry";
}

/** Extend the lock for long-running handlers. */
export async function heartbeat(q: Queryable, id: string, lockSec = 300) {
  await q.query("UPDATE jobs SET locked_until = now() + make_interval(secs => $2) WHERE id=$1 AND status='running'", [id, lockSec]);
}

export async function upsertSchedule(q: Queryable, name: string, jobType: string, intervalSec: number) {
  await q.query(
    `INSERT INTO schedules (name, job_type, interval_sec) VALUES ($1,$2,$3)
     ON CONFLICT (name) DO UPDATE SET job_type=EXCLUDED.job_type, interval_sec=EXCLUDED.interval_sec`,
    [name, jobType, intervalSec],
  );
}

/**
 * Turn due schedules into jobs. The dedupe key embeds the schedule window, so concurrent
 * schedulers (several workers / cron + worker) can never enqueue the same run twice.
 */
export async function enqueueDueSchedules(q: Queryable): Promise<number> {
  const due = await q.query<{ name: string; job_type: string; interval_sec: number }>(
    "SELECT name, job_type, interval_sec FROM schedules WHERE next_run_at <= now() FOR UPDATE SKIP LOCKED",
  );
  let n = 0;
  for (const s of due) {
    const window = Math.floor(Date.now() / (s.interval_sec * 1000));
    const id = await enqueue(q, { type: s.job_type, dedupeKey: `sched:${s.name}:${window}`, maxAttempts: 3 });
    await q.query(
      "UPDATE schedules SET last_run_at=now(), next_run_at = now() + make_interval(secs => $2) WHERE name=$1",
      [s.name, s.interval_sec],
    );
    if (id) n++;
  }
  return n;
}
