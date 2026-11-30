import { randomUUID } from "node:crypto";
import { getDb, type Db } from "../db";
import { log, sleep } from "../log";
import { ensureBootstrap, ensureSchedules, handlers, onJobDead } from "./handlers";
import { claimJob, completeJob, enqueueDueSchedules, failJob } from "./queue";

const workerId = `${process.env.HOSTNAME || "local"}:${process.pid}:${randomUUID().slice(0, 6)}`;

/** Claim and execute exactly one job. Returns false when the queue is empty. */
export async function runOne(db: Db): Promise<boolean> {
  const job = await claimJob(db, workerId);
  if (!job) return false;
  const started = Date.now();
  try {
    const handler = handlers[job.type];
    if (!handler) throw new Error(`No handler for job type "${job.type}"`);
    await handler(db, job);
    await completeJob(db, job.id);
    log("info", "job ok", { type: job.type, id: job.id, ms: Date.now() - started, attempt: job.attempts });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const outcome = await failJob(db, job, msg);
    log(outcome === "dead" ? "error" : "warn", "job failed", { type: job.type, id: job.id, attempt: job.attempts, outcome, error: msg });
    if (outcome === "dead") await onJobDead(db, job, msg).catch((err) => log("error", "onJobDead failed", { err: String(err) }));
  }
  return true;
}

/**
 * One scheduler tick: turn due schedules into jobs, then drain the queue within a time budget.
 * This is what the cron endpoint calls, so automation works on serverless hosts too.
 */
export async function tick(db?: Db, opts: { maxMs?: number; maxJobs?: number } = {}): Promise<{ ran: number; scheduled: number }> {
  const d = db ?? (await getDb());
  await ensureSchedules(d);
  await ensureBootstrap(d);
  const scheduled = await d.tx((q) => enqueueDueSchedules(q));
  const deadline = Date.now() + (opts.maxMs ?? 45_000);
  let ran = 0;
  while (Date.now() < deadline && ran < (opts.maxJobs ?? 50)) {
    if (!(await runOne(d))) break;
    ran++;
  }
  return { ran, scheduled };
}

const g = globalThis as unknown as { __stormrouteWorker?: { stop: () => void } };

/** Long-running loop (standalone worker or in-process). Survives errors; jobs survive restarts via DB locks. */
export function startWorker(pollMs = 3000): { stop: () => void } {
  if (g.__stormrouteWorker) return g.__stormrouteWorker;
  let stopped = false;
  (async () => {
    log("info", "worker started", { workerId });
    let lastSched = 0;
    while (!stopped) {
      try {
        const db = await getDb();
        if (Date.now() - lastSched > 15_000) {
          await ensureSchedules(db);
          await ensureBootstrap(db);
          await db.tx((q) => enqueueDueSchedules(q));
          lastSched = Date.now();
        }
        const did = await runOne(db);
        if (!did) await sleep(pollMs);
      } catch (e) {
        log("error", "worker loop error", { err: String(e) });
        await sleep(5000);
      }
    }
  })();
  g.__stormrouteWorker = { stop: () => { stopped = true; g.__stormrouteWorker = undefined; } };
  return g.__stormrouteWorker;
}
