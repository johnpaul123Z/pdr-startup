import type { Db, Row } from "../db";
import { fetchAndIngestLead, monitorBudget, syncInsights, syncLeads } from "../meta/sync";
import { refreshConnectionStatus } from "../meta/connection";
import { publishCampaign, verifyCampaign } from "../meta/publish";
import { draftCampaign } from "../pipeline/draft";
import { processStormEvent } from "../pipeline/opportunities";
import { log } from "../log";
import { notify } from "../notify";
import { takeToken } from "../ratelimit";
import { fetchNwsLive } from "../weather/nws";
import { ingestReports, recordProviderResult } from "../weather/ingest";
import { fetchSpcArchive, fetchSpcLive } from "../weather/spc";
import type { NormalizedReport } from "../weather/types";
import { importPopulation, importZipCodes } from "../zip/import";
import { zipCount } from "../zip/lookup";
import { enqueue, heartbeat, upsertSchedule, type Job } from "./queue";

type Handler = (db: Db, job: Job) => Promise<void>;

export const SCHEDULES: { name: string; type: string; intervalSec: number }[] = [
  { name: "weather.poll", type: "weather.poll", intervalSec: 300 },
  { name: "insights.sync", type: "insights.sync", intervalSec: 1800 },
  { name: "leads.sync", type: "leads.sync", intervalSec: 900 },
  { name: "budget.monitor", type: "budget.monitor", intervalSec: 900 },
  { name: "meta.token_check", type: "meta.token_check", intervalSec: 86400 },
  { name: "maintenance", type: "maintenance", intervalSec: 86400 },
];

/** Days of SPC archive files re-checked by the daily maintenance catch-up. */
export const CATCHUP_DAYS = 3;

export async function ensureSchedules(db: Db) {
  for (const s of SCHEDULES) await upsertSchedule(db, s.name, s.type, s.intervalSec);
}

/** First-boot data loading: ZIP dataset and a historical backfill of SPC reports. Idempotent. */
export async function ensureBootstrap(db: Db) {
  if ((await zipCount(db)) < 30000) await enqueue(db, { type: "zips.import", dedupeKey: "zips.import:bootstrap", maxAttempts: 8 });
  const days = Number(process.env.STORMROUTE_BACKFILL_DAYS ?? 30);
  if (days > 0) await enqueue(db, { type: "weather.backfill", payload: { days }, dedupeKey: "weather.backfill:bootstrap", maxAttempts: 8, delaySec: 5 });
}

async function pollProvider(db: Db, provider: string, perMinute: number, fetcher: () => Promise<NormalizedReport[]>): Promise<{ ok: boolean; error?: string }> {
  if (!(await takeToken(provider, perMinute))) return { ok: true }; // rate limited: skip this cycle, not an error
  try {
    const reports = await fetcher();
    const res = await ingestReports(db, reports);
    await recordProviderResult(db, provider, true, undefined, reports.length);
    log("info", "provider poll ok", { provider, reports: reports.length, inserted: res.inserted, updated: res.updated });
    return { ok: true };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await recordProviderResult(db, provider, false, error);
    log("error", "provider poll failed", { provider, error });
    return { ok: false, error };
  }
}

export const handlers: Record<string, Handler> = {
  /** Providers fail independently: one outage never blocks the other. */
  async "weather.poll"(db) {
    const [spc, nws] = await Promise.all([
      pollProvider(db, "spc", 6, () => fetchSpcLive()),
      pollProvider(db, "nws", 6, () => fetchNwsLive()),
    ]);
    if (!spc.ok && !nws.ok) throw new Error(`All weather providers failed. SPC: ${spc.error}; NWS: ${nws.error}`);
  },

  async "weather.backfill"(db, job) {
    if ((await zipCount(db)) < 30000) await importZipCodes(db);
    const days = Math.min(Number(job.payload.days ?? 30), 365);
    let total = 0;
    const base = Date.now();
    try {
      for (let i = days; i >= 1; i--) {
        await heartbeat(db, job.id);
        const reports = await fetchSpcArchive(new Date(base - i * 86400_000));
        if (reports.length) total += (await ingestReports(db, reports)).inserted;
      }
    } catch (e) {
      // Surface a failed backfill on Integrations / health (as a warning), then let the queue retry.
      await recordProviderResult(db, "spc_archive", false, e instanceof Error ? e.message : String(e));
      throw e;
    }
    // The daily catch-up (small window) must not overwrite the full backfill's report count.
    await recordProviderResult(db, "spc_archive", true, undefined, job.payload.catchup ? undefined : total);
    log("info", "backfill complete", { days, inserted: total, catchup: Boolean(job.payload.catchup) });
  },

  async "zips.import"(db) {
    await importZipCodes(db);
    await enqueue(db, { type: "zips.population", dedupeKey: "zips.population:bootstrap", maxAttempts: 10 });
  },

  async "zips.population"(db) {
    await importPopulation(db);
  },

  async "storm.process"(db, job) {
    if ((await zipCount(db)) < 30000) throw new Error("ZIP dataset not loaded yet; will retry");
    const r = await processStormEvent(db, String(job.payload.stormEventId));
    log("info", "storm processed", { event: job.payload.stormEventId, ...r });
  },

  async "campaign.draft"(db, job) {
    const r = await draftCampaign(db, String(job.payload.opportunityId));
    log("info", "campaign draft", { opportunity: job.payload.opportunityId, ...r });
  },

  async "campaign.publish"(db, job) {
    const r = await publishCampaign(db, String(job.payload.campaignId));
    log("info", "campaign publish", { campaign: job.payload.campaignId, result: r });
  },

  async "campaign.verify"(db, job) {
    const id = String(job.payload.campaignId);
    const r = await verifyCampaign(db, id);
    if (r.recheckInSec) {
      const window = Math.floor(Date.now() / (r.recheckInSec * 1000)) + 1;
      await enqueue(db, { type: "campaign.verify", payload: { campaignId: id }, dedupeKey: `campaign.verify:${id}:${window}`, delaySec: r.recheckInSec });
    }
  },

  async "lead.fetch"(db, job) {
    await fetchAndIngestLead(db, String(job.shop_id), String(job.payload.leadgenId));
  },

  async "insights.sync"(db) {
    const shops = await db.query<{ shop_id: string }>("SELECT shop_id FROM meta_connections WHERE status='connected' AND ad_account_id IS NOT NULL");
    for (const s of shops) {
      try { await syncInsights(db, s.shop_id); } catch (e) { log("error", "insights sync failed", { shop: s.shop_id, err: String(e) }); }
    }
    // Reconcile live statuses with Meta at least hourly.
    const live = await db.query<Row>("SELECT id FROM campaigns WHERE status IN ('in_review','active','paused') AND meta_campaign_id IS NOT NULL");
    const hour = Math.floor(Date.now() / 3600_000);
    for (const c of live) await enqueue(db, { type: "campaign.verify", payload: { campaignId: c.id }, dedupeKey: `campaign.verify:${c.id}:h${hour}` });
  },

  async "leads.sync"(db) {
    const shops = await db.query<{ shop_id: string }>("SELECT shop_id FROM meta_connections WHERE status='connected' AND page_id IS NOT NULL");
    for (const s of shops) {
      try { await syncLeads(db, s.shop_id); } catch (e) { log("error", "lead sync failed", { shop: s.shop_id, err: String(e) }); }
    }
  },

  async "budget.monitor"(db) {
    const shops = await db.query<{ shop_id: string }>("SELECT DISTINCT shop_id FROM campaigns WHERE status IN ('in_review','active','paused')");
    for (const s of shops) {
      try {
        await syncInsights(db, s.shop_id); // use fresh spend, not stale numbers
        await monitorBudget(db, s.shop_id);
      } catch (e) { log("error", "budget monitor failed", { shop: s.shop_id, err: String(e) }); }
    }
  },

  async "meta.token_check"(db) {
    const shops = await db.query<{ shop_id: string; token_expires_at: Date | null; status: string }>("SELECT shop_id, token_expires_at, status FROM meta_connections");
    for (const s of shops) {
      try {
        await refreshConnectionStatus(db, s.shop_id);
        const days = s.token_expires_at ? (new Date(s.token_expires_at).getTime() - Date.now()) / 86400_000 : null;
        if (days != null && days < 7)
          await notify(db, s.shop_id, { kind: "token_expiring", title: "Your Meta connection expires soon", body: "Reconnect Facebook to keep campaigns running without interruption.", link: "/app/integrations" });
      } catch (e) { log("error", "token check failed", { shop: s.shop_id, err: String(e) }); }
    }
  },

  async maintenance(db) {
    await db.query("DELETE FROM sessions WHERE expires_at < now()");
    await db.query("DELETE FROM rate_limits WHERE window_start < now() - interval '2 days'");
    await db.query("DELETE FROM api_logs WHERE created_at < now() - interval '30 days'");
    await db.query("DELETE FROM jobs WHERE status IN ('succeeded') AND finished_at < now() - interval '14 days'");
    await db.query("DELETE FROM meta_oauth_states WHERE expires_at < now()");
    // SPC sometimes edits/adds reports after the fact: re-import the last few daily archive files.
    // Idempotent (reports dedupe on their key); one job per UTC day.
    await enqueue(db, { type: "weather.backfill", payload: { days: CATCHUP_DAYS, catchup: true }, dedupeKey: `weather.backfill:catchup:${new Date().toISOString().slice(0, 10)}`, maxAttempts: 3 });
  },
};

/** Called when a job exhausts its retries. */
export async function onJobDead(db: Db, job: Job, error: string) {
  log("error", "job dead", { type: job.type, id: job.id, error });
  if (job.type === "campaign.publish") {
    const id = String(job.payload.campaignId);
    const c = (await db.query<Row>("UPDATE campaigns SET status='failed', last_error=$2, updated_at=now() WHERE id=$1 AND status IN ('publishing','approved') RETURNING shop_id, name", [id, `Publishing failed after repeated attempts: ${error}`.slice(0, 1000)]))[0];
    if (c) await notify(db, c.shop_id, { kind: "publish_failed", title: `Campaign failed to publish: ${c.name}`, body: error.slice(0, 300), link: `/app/campaigns/${id}` });
  } else if (job.shop_id) {
    await notify(db, job.shop_id, { kind: "job_failed", title: `Background task failed: ${job.type}`, body: error.slice(0, 300) });
  }
}
