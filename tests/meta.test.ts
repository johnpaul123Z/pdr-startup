import { createHmac } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { campaignMetrics, totals } from "@/lib/analytics";
import type { Db } from "@/lib/db";
import { claimJob } from "@/lib/jobs/queue";
import { buildLoginUrl, consumeOAuthState, createOAuthState, exchangeCodeForToken, getConnection, missingPermissions, saveConnection, selectAdAccount, selectPage, soleActiveAdAccount, soleManageablePage, tokenState } from "@/lib/meta/connection";
import { MetaApiError } from "@/lib/meta/client";
import { mapMetaStatus, pauseCampaign, publishCampaign, resumeCampaign, verifyCampaign } from "@/lib/meta/publish";
import { fetchAndIngestLead, ingestMetaLead, leadCountFromActions, monitorBudget, parseLeadFields, syncInsights } from "@/lib/meta/sync";
import { draftCampaign, effectiveZips } from "@/lib/pipeline/draft";
import { processStormEvent } from "@/lib/pipeline/opportunities";
import { ingestReports } from "@/lib/weather/ingest";
import { POST as webhookPost, GET as webhookGet } from "@/app/api/meta/webhook/route";
import { cacheBoundary, connectMeta, installFakeMeta, makeShop, report, seedZips, testDb, type FakeMeta } from "./helpers";

const ZIPS = [{ zip: "76001", lat: 32.9, lon: -97.0 }, { zip: "76002", lat: 32.93, lon: -97.03 }];
let db: Db;
let fake: FakeMeta;
let n = 0;

beforeAll(async () => {
  db = await testDb();
  await seedZips(db, ZIPS);
  for (const z of ZIPS) await cacheBoundary(db, z.zip, z.lat, z.lon, 2);
});
afterAll(async () => { await db.close(); });
beforeEach(() => { fake = installFakeMeta(); });
afterEach(() => fake.restore());

/** Build a shop with an approved campaign ready to publish (all fixture data; Meta is the fake above). */
async function approvedCampaign(opts: { settings?: Record<string, unknown>; connect?: Parameters<typeof connectMeta>[2] | false } = {}) {
  const name = `Meta Shop ${++n}`;
  const { shopId, userId } = await makeShop(db, name, 32.9, -97.0, { settings: opts.settings });
  if (opts.connect !== false) await connectMeta(db, shopId, opts.connect ?? {});
  await ingestReports(db, [report({ lat: 32.9, lon: -97.0, sizeIn: 2.0, dedupeKey: `m-${n}` })]);
  const [ev] = await db.query<{ id: string }>("SELECT storm_event_id AS id FROM hail_reports WHERE dedupe_key=$1", [`m-${n}`]);
  await processStormEvent(db, ev.id);
  const [opp] = await db.query<{ id: string }>("SELECT id FROM opportunities WHERE shop_id=$1", [shopId]);
  const { campaignId } = await draftCampaign(db, opp.id);
  await db.query("UPDATE campaigns SET status='approved', approved_at=now() WHERE id=$1", [campaignId]);
  return { shopId, userId, campaignId: campaignId!, oppId: opp.id };
}
const campaignRow = async (id: string) => (await db.query<Record<string, any>>("SELECT * FROM campaigns WHERE id=$1", [id]))[0];
const createdAdSets = () => Object.values(fake.state.adsets);

describe("Meta error classification", () => {
  const e = (info: Partial<MetaApiError["info"]>) => new MetaApiError("x", { status: 400, path: "p", ...info });
  it("recognises expired/revoked tokens and permission errors as auth errors", () => {
    expect(e({ code: 190 }).isAuthError).toBe(true);
    expect(e({ code: 200 }).isAuthError).toBe(true);
    expect(e({ code: 100 }).isAuthError).toBe(false);
  });
  it("treats rate limits and server errors as retryable, validation errors as not", () => {
    expect(e({ code: 17 }).isRetryable).toBe(true);
    expect(e({ code: 4 }).isRetryable).toBe(true);
    expect(e({ status: 503 }).isRetryable).toBe(true);
    expect(e({ transient: true }).isRetryable).toBe(true);
    expect(e({ code: 100, status: 400 }).isRetryable).toBe(false);
  });
  it("surfaces Meta's own user-facing explanation", () => {
    expect(e({ code: 100, subcode: 33, userTitle: "Invalid ZIP", userMessage: "ZIP not supported" }).display).toBe("Invalid ZIP: ZIP not supported (Meta error 100/33)");
  });
});

describe("Meta status mapping (campaign status sync)", () => {
  it.each([
    [{ campaignEffective: "ACTIVE", adEffective: ["ACTIVE", "ACTIVE"] }, "active"],
    [{ campaignEffective: "ACTIVE", adEffective: ["PENDING_REVIEW", "IN_PROCESS"] }, "in_review"],
    [{ campaignEffective: "ACTIVE", adEffective: ["DISAPPROVED", "DISAPPROVED"] }, "failed"],
    [{ campaignEffective: "ACTIVE", adEffective: ["ACTIVE", "DISAPPROVED"] }, "active"],
    [{ campaignEffective: "PAUSED", adEffective: ["CAMPAIGN_PAUSED"] }, "paused"],
    [{ campaignEffective: "ARCHIVED", adEffective: [] }, "cancelled"],
    [{ campaignEffective: "ACTIVE", adEffective: ["ACTIVE"], endAt: new Date(Date.now() - 1000) }, "completed"],
  ])("%j → %s", (input, expected) => expect(mapMetaStatus(input as never).status).toBe(expected));
  it("mentions partial disapprovals", () => expect(mapMetaStatus({ campaignEffective: "ACTIVE", adEffective: ["ACTIVE", "DISAPPROVED"] }).note).toMatch(/1 ad\(s\) were disapproved/));
});

describe("Meta OAuth", () => {
  it("builds a login URL with state, redirect and every required scope", () => {
    const u = new URL(buildLoginUrl("STATE123"));
    expect(u.searchParams.get("state")).toBe("STATE123");
    expect(u.searchParams.get("redirect_uri")).toBe("https://stormroute.test/api/meta/callback");
    expect(u.searchParams.get("scope")).toContain("ads_management");
    expect(u.searchParams.get("scope")).toContain("leads_retrieval");
  });
  it("validates state: user-bound, single-use, expiring", async () => {
    const a = await makeShop(db, `OAuth A ${++n}`, 32, -97);
    const b = await makeShop(db, `OAuth B ${++n}`, 32, -97);
    const s1 = await createOAuthState(db, a.shopId, a.userId);
    expect(await consumeOAuthState(db, s1, b.userId)).toBeNull(); // wrong user (and burned)
    expect(await consumeOAuthState(db, s1, a.userId)).toBeNull(); // already consumed
    const s2 = await createOAuthState(db, a.shopId, a.userId);
    expect(await consumeOAuthState(db, s2, a.userId)).toEqual({ shopId: a.shopId });
    expect(await consumeOAuthState(db, s2, a.userId)).toBeNull(); // replay
    const s3 = await createOAuthState(db, a.shopId, a.userId);
    await db.query("UPDATE meta_oauth_states SET expires_at = now() - interval '1 second' WHERE state=$1", [s3]);
    expect(await consumeOAuthState(db, s3, a.userId)).toBeNull();
    expect(await consumeOAuthState(db, null, a.userId)).toBeNull();
    expect(await consumeOAuthState(db, "never-issued", a.userId)).toBeNull();
  });
  it("exchanges the code for a long-lived token, stores it encrypted, and never exposes it", async () => {
    const { shopId } = await makeShop(db, `OAuth C ${++n}`, 32, -97);
    const tok = await exchangeCodeForToken("code123");
    expect(tok.token).toBe("LONG_TOKEN");
    expect(tok.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 50 * 86400_000);
    const exchange = fake.calls.filter((c) => c.path === "oauth/access_token");
    expect(exchange).toHaveLength(2);
    expect(exchange[1].params.grant_type).toBe("fb_exchange_token");
    const perms = await saveConnection(db, shopId, tok.token, tok.expiresAt);
    expect(perms.declined).toContain("leads_retrieval");
    const raw = (await db.query<{ user_token_enc: string }>("SELECT user_token_enc FROM meta_connections WHERE shop_id=$1", [shopId]))[0];
    expect(raw.user_token_enc).not.toContain("LONG_TOKEN");
    const conn = await getConnection(db, shopId);
    expect(JSON.stringify(conn)).not.toMatch(/token_enc|LONG_TOKEN/);
    expect(missingPermissions(conn!)).toContain("leads_retrieval");
    expect(tokenState(conn!)).toBe("ok");
    // every authorised call carries appsecret_proof
    expect(fake.calls.filter((c) => c.path === "me").every((c) => c.params.appsecret_proof?.length === 64)).toBe(true);
  });
  it("lets a shop select only ad accounts / pages that belong to the connected user, and flags missing Instagram", async () => {
    const { shopId } = await makeShop(db, `OAuth D ${++n}`, 32, -97);
    await saveConnection(db, shopId, "LONG_TOKEN", null);
    await expect(selectAdAccount(db, shopId, "act_999")).rejects.toThrow(/not available/);
    await selectAdAccount(db, shopId, "act_111");
    await expect(selectPage(db, shopId, "page_other")).rejects.toThrow(/not available/);
    const r = await selectPage(db, shopId, "page_222");
    expect(r.webhook).toBe(true);
    const c = await getConnection(db, shopId);
    expect(c).toMatchObject({ ad_account_id: "act_111", page_id: "page_222", ig_user_id: "ig_333" });
  });
  it("auto-picks only when there is a single usable ad account or Page", () => {
    const account = (id: string, status: number) => ({ id, account_id: id, name: id, currency: "USD", account_status: status });
    const page = (id: string, token?: string) => ({ id, name: id, access_token: token });
    expect(soleActiveAdAccount([account("act_1", 1)])?.id).toBe("act_1");
    expect(soleActiveAdAccount([account("act_1", 1), account("act_2", 1)])).toBeNull();
    expect(soleActiveAdAccount([account("act_1", 2), account("act_2", 1)])?.id).toBe("act_2");
    expect(soleManageablePage([page("p1", "tok")])?.id).toBe("p1");
    expect(soleManageablePage([page("p1", "tok"), page("p2", "tok")])).toBeNull();
    expect(soleManageablePage([page("p1")])).toBeNull();
  });
  it("token states", () => {
    expect(tokenState({ status: "connected", token_expires_at: new Date(Date.now() - 1000) })).toBe("expired");
    expect(tokenState({ status: "connected", token_expires_at: new Date(Date.now() + 3 * 86400_000) })).toBe("expiring");
    expect(tokenState({ status: "needs_reauth", token_expires_at: null })).toBe("needs_reauth");
  });
});

describe("publishing a campaign to Meta (against a simulated Graph API)", () => {
  it("creates campaign → ad sets → ads with ZIP targeting, caps spend, and activates only after everything exists", async () => {
    const { campaignId } = await approvedCampaign();
    expect(await publishCampaign(db, campaignId)).toBe("published");
    const c = await campaignRow(campaignId);
    expect(c.status).toBe("in_review");
    expect(c.meta_campaign_id).toMatch(/^camp_/);
    expect(c.lead_form_id).toMatch(/^form_/);
    const create = fake.calls.find((x) => x.method === "POST" && x.path === "act_111/campaigns")!;
    expect(create.params).toMatchObject({ objective: "OUTCOME_LEADS", status: "PAUSED" });
    const sets = createdAdSets();
    expect(sets).toHaveLength(4);
    expect(sets.reduce((a, s) => a + Number(s.lifetime_budget), 0)).toBe(20000);
    const creations = fake.calls.filter((x) => x.method === "POST" && x.path === "act_111/adsets").map((x) => x.params);
    expect(creations.every((s) => s.status === "PAUSED")).toBe(true); // created paused, activated last
    for (const s of sets) {
      const t = JSON.parse(s.targeting);
      expect(t.geo_locations.zips).toEqual([{ key: "US:76001" }, { key: "US:76002" }]);
      expect(t.geo_locations.location_types).toEqual(["home"]);
      expect(t.targeting_automation.advantage_audience).toBe(0); // no silent audience expansion
      expect(s.optimization_goal).toBe("LEAD_GENERATION");
    }
    expect(sets.filter((s) => JSON.parse(s.targeting).publisher_platforms[0] === "instagram")).toHaveLength(2);
    expect(Object.keys(fake.state.ads)).toHaveLength(12); // 2 platforms × (5 feed + 1 stories)
    expect(fake.state.images).toBe(3);
    // ads, then ad sets, then campaign are activated; the campaign last
    const activations = fake.calls.filter((x) => x.method === "POST" && x.params.status === "ACTIVE").map((x) => x.path.split("_")[0]);
    expect(activations[activations.length - 1]).toBe("camp");
    expect(fake.state.campaigns[c.meta_campaign_id].status).toBe("ACTIVE");
    // image creatives, copy and CTA go through to Meta
    const adCall = fake.calls.find((x) => x.path === "act_111/adcreatives")!;
    const spec = JSON.parse(adCall.params.object_story_spec);
    expect(spec.page_id).toBe("page_222");
    expect(spec.link_data.call_to_action.value.lead_gen_form_id).toBe(c.lead_form_id);
    expect(await db.query("SELECT id FROM jobs WHERE type='campaign.verify'")).not.toHaveLength(0);
    // Instagram ads carry the IG account only when it's configured
    const igSpecs = fake.calls.filter((x) => x.path === "act_111/adcreatives").map((x) => JSON.parse(x.params.object_story_spec)).filter((s) => s.instagram_user_id);
    expect(igSpecs.length).toBe(6);
  });

  it("is idempotent: publishing again does nothing, and a crash mid-way resumes without duplicating anything", async () => {
    const { campaignId } = await approvedCampaign();
    fake.failNext(/^POST act_111\/ads$/, { code: 2, message: "Service temporarily unavailable", status: 500, is_transient: true });
    await expect(publishCampaign(db, campaignId)).rejects.toBeInstanceOf(MetaApiError); // retryable → queue retries
    expect((await campaignRow(campaignId)).status).toBe("publishing");
    expect(Object.keys(fake.state.campaigns)).toHaveLength(1);
    const before = { campaigns: Object.keys(fake.state.campaigns).length, sets: createdAdSets().length };
    expect(await publishCampaign(db, campaignId)).toBe("published");
    expect(Object.keys(fake.state.campaigns)).toHaveLength(before.campaigns);
    expect(createdAdSets()).toHaveLength(before.sets);
    expect(Object.keys(fake.state.ads)).toHaveLength(12);
    expect(await publishCampaign(db, campaignId)).toBe("skipped");
    expect(Object.keys(fake.state.ads)).toHaveLength(12);
  });

  it("re-uses a Meta campaign it already created if the local ID was lost (find-before-create)", async () => {
    const { campaignId } = await approvedCampaign();
    fake.failNext(/^POST act_111\/adsets$/, { code: 2, message: "temporary", status: 500 });
    await expect(publishCampaign(db, campaignId)).rejects.toBeTruthy();
    await db.query("UPDATE campaigns SET meta_campaign_id=NULL WHERE id=$1", [campaignId]); // simulate crash before the ID was saved
    expect(await publishCampaign(db, campaignId)).toBe("published");
    expect(Object.keys(fake.state.campaigns)).toHaveLength(1);
  });

  it("drops ZIP codes Meta can't target, reports them, and never widens targeting", async () => {
    const { campaignId } = await approvedCampaign();
    fake.unsupportedZips.add("76002");
    await publishCampaign(db, campaignId);
    for (const s of createdAdSets()) expect(JSON.parse(s.targeting).geo_locations.zips).toEqual([{ key: "US:76001" }]);
    expect((await campaignRow(campaignId)).excluded_zips).toEqual([{ zip: "76002", reason: expect.stringMatching(/not offer/) }]);
  });

  it("launches nothing if Meta supports none of the ZIP codes", async () => {
    const { campaignId } = await approvedCampaign();
    fake.unsupportedZips.add("76001"); fake.unsupportedZips.add("76002");
    expect(await publishCampaign(db, campaignId)).toBe("blocked");
    const c = await campaignRow(campaignId);
    expect(c.status).toBe("failed");
    expect(c.last_error).toMatch(/never widens targeting/);
    expect(Object.keys(fake.state.campaigns)).toHaveLength(0);
  });

  it("refuses Instagram placements when no Instagram account is linked (never claims Instagram)", async () => {
    const { campaignId } = await approvedCampaign({ connect: { ig: false } });
    expect(await publishCampaign(db, campaignId)).toBe("blocked");
    expect((await campaignRow(campaignId)).last_error).toMatch(/no linked Instagram/);
    expect(fake.calls).toHaveLength(0);
  });

  it("publishes Facebook-only when Instagram is disabled in settings, without Instagram ad sets", async () => {
    const { campaignId } = await approvedCampaign({ settings: { instagram_enabled: false }, connect: { ig: false } });
    expect(await publishCampaign(db, campaignId)).toBe("published");
    expect(createdAdSets().every((s) => JSON.parse(s.targeting).publisher_platforms[0] === "facebook")).toBe(true);
    expect(await db.query("SELECT id FROM ad_sets WHERE campaign_id=$1 AND platform='instagram'", [campaignId])).toHaveLength(0);
  });

  it("blocks when required permissions are missing, or Meta isn't connected", async () => {
    const a = await approvedCampaign({ connect: { permissions: ["ads_management"] } });
    expect(await publishCampaign(db, a.campaignId)).toBe("blocked");
    expect((await campaignRow(a.campaignId)).last_error).toMatch(/permissions missing/);
    const b = await approvedCampaign({ connect: false });
    expect(await publishCampaign(db, b.campaignId)).toBe("blocked");
    expect((await campaignRow(b.campaignId)).last_error).toMatch(/not connected/);
    expect(fake.calls).toHaveLength(0);
  });

  it("marks the connection for re-authorisation and returns the campaign to approval on an expired token", async () => {
    const { campaignId, shopId } = await approvedCampaign();
    fake.failNext(/^GET search$/, { code: 190, message: "Error validating access token: Session has expired", status: 401 });
    expect(await publishCampaign(db, campaignId)).toBe("blocked");
    expect((await campaignRow(campaignId)).status).toBe("pending_approval");
    expect((await getConnection(db, shopId))!.status).toBe("needs_reauth");
    expect(await db.query("SELECT id FROM notifications WHERE shop_id=$1 AND kind='meta_reauth'", [shopId])).toHaveLength(1);
  });

  it("records a clear failure when Meta rejects the request (non-retryable)", async () => {
    const { campaignId } = await approvedCampaign();
    fake.failNext(/^POST act_111\/campaigns$/, { code: 100, subcode: 1815, message: "Invalid parameter", status: 400 });
    expect(await publishCampaign(db, campaignId)).toBe("blocked");
    const c = await campaignRow(campaignId);
    expect(c.status).toBe("failed");
    expect(c.last_error).toMatch(/Invalid parameter \(Meta error 100\/1815\)/);
  });

  it("re-checks budget limits at publish time and refuses to launch beyond them", async () => {
    const { campaignId, shopId } = await approvedCampaign({ settings: { max_active_campaigns: 1 } });
    await db.query("INSERT INTO campaigns (shop_id, name, status, lifetime_budget_cents, daily_equiv_cents, duration_days, placements, copy) VALUES ($1,'other','active',1000,100,7,'{}'::jsonb,'{}'::jsonb)", [shopId]);
    expect(await publishCampaign(db, campaignId)).toBe("blocked");
    const c = await campaignRow(campaignId);
    expect(c.status).toBe("pending_approval");
    expect(c.last_error).toMatch(/maximum of 1 active/);
    expect(fake.calls).toHaveLength(0);
  });

  it("serialises two simultaneous publishes so the budget gate can't be raced", async () => {
    const a = await approvedCampaign({ settings: { max_active_campaigns: 1 } });
    const { campaignId: second } = await (async () => {
      // second campaign for the same shop (different opportunity)
      await ingestReports(db, [report({ lat: 32.9, lon: -97.0, sizeIn: 2.0, dedupeKey: "race-1", occurredAt: new Date(Date.now() - 20 * 3600_000) })]);
      const [ev] = await db.query<{ id: string }>("SELECT storm_event_id AS id FROM hail_reports WHERE dedupe_key='race-1'");
      await db.query("UPDATE shop_settings SET cooldown_hours=0 WHERE shop_id=$1", [a.shopId]);
      await processStormEvent(db, ev.id);
      const [opp] = await db.query<{ id: string }>("SELECT id FROM opportunities WHERE shop_id=$1 AND storm_event_id=$2", [a.shopId, ev.id]);
      const d = await draftCampaign(db, opp.id);
      await db.query("UPDATE campaigns SET status='approved' WHERE id=$1", [d.campaignId]);
      return d;
    })();
    const results = await Promise.all([publishCampaign(db, a.campaignId), publishCampaign(db, second!)]);
    expect(results.filter((r) => r === "published")).toHaveLength(1);
    expect(results.filter((r) => r === "blocked")).toHaveLength(1);
  });
});

describe("campaign verification, pausing and budget monitoring", () => {
  it("reads the real status back from Meta and never claims 'active' while ads are in review", async () => {
    const { campaignId } = await approvedCampaign();
    await publishCampaign(db, campaignId);
    fake.effective = { campaign: "ACTIVE", ads: "PENDING_REVIEW" };
    expect((await verifyCampaign(db, campaignId)).status).toBe("in_review");
    expect((await campaignRow(campaignId)).status).toBe("in_review");
    fake.effective = { campaign: "ACTIVE", ads: "ACTIVE" };
    expect((await verifyCampaign(db, campaignId)).status).toBe("active");
    const c = await campaignRow(campaignId);
    expect(c).toMatchObject({ status: "active", meta_effective_status: "ACTIVE" });
    const ads = await db.query<{ meta_effective_status: string }>("SELECT meta_effective_status FROM ads WHERE campaign_id=$1", [campaignId]);
    expect(ads.every((a) => a.meta_effective_status === "ACTIVE")).toBe(true);
    fake.effective = { campaign: "ACTIVE", ads: "DISAPPROVED" };
    expect((await verifyCampaign(db, campaignId)).status).toBe("failed");
  });

  it("syncs real insights (idempotently) and computes totals", async () => {
    const { campaignId, shopId } = await approvedCampaign();
    await publishCampaign(db, campaignId);
    const today = new Date().toISOString().slice(0, 10);
    fake.insights = [
      { date_start: today, publisher_platform: "facebook", spend: "12.34", impressions: "1000", reach: "800", clicks: "25", actions: [{ action_type: "lead", value: "3" }] },
      { date_start: today, publisher_platform: "instagram", spend: "5.00", impressions: "400", reach: "300", clicks: "10", actions: [] },
    ];
    expect(await syncInsights(db, shopId)).toBe(2);
    expect(await syncInsights(db, shopId)).toBe(2);
    const [{ n: rows }] = await db.query<{ n: number }>("SELECT count(*)::int n FROM campaign_insights WHERE campaign_id=$1", [campaignId]);
    expect(rows).toBe(2);
    const m = (await campaignMetrics(db, shopId))[0];
    expect(m).toMatchObject({ spend_cents: 1734, impressions: 1400, clicks: 35, meta_leads: 3 });
    expect((await campaignMetrics(db, shopId, { platform: "instagram" }))[0].spend_cents).toBe(500);
    const t = totals([m]);
    expect(t.ctr).toBeCloseTo(35 / 1400);
    expect(t.cpl).toBeCloseTo(1734 / 3);
    expect(leadCountFromActions([{ action_type: "onsite_conversion.lead_grouped", value: "2" }])).toBe(2);
  });

  it("pauses live campaigns when actual Meta spend reaches the daily cap, then resumes them the next day", async () => {
    const { campaignId, shopId } = await approvedCampaign({ settings: { daily_budget_cents: 1000, per_storm_budget_cents: 5000, monthly_budget_cents: 50000 } });
    await publishCampaign(db, campaignId);
    fake.effective = { campaign: "ACTIVE", ads: "ACTIVE" };
    await verifyCampaign(db, campaignId);
    await db.query("INSERT INTO campaign_insights (campaign_id, shop_id, day, platform, spend_cents) VALUES ($1,$2,(now() AT TIME ZONE 'UTC')::date,'facebook',1000)", [campaignId, shopId]);
    expect(await monitorBudget(db, shopId)).toEqual({ paused: 1, resumed: 0 });
    const c = await campaignRow(campaignId);
    expect(c).toMatchObject({ status: "paused", paused_reason: "daily_budget" });
    expect(fake.state.campaigns[c.meta_campaign_id].status).toBe("PAUSED");
    expect(await db.query("SELECT id FROM notifications WHERE shop_id=$1 AND kind='budget_limit'", [shopId])).toHaveLength(1);
    expect(await db.query("SELECT id FROM audit_log WHERE shop_id=$1 AND action='budget.limit_reached'", [shopId])).toHaveLength(1);
    // next UTC day: yesterday's spend no longer counts
    await db.query("UPDATE campaign_insights SET day = day - 1 WHERE campaign_id=$1", [campaignId]);
    expect(await monitorBudget(db, shopId)).toEqual({ paused: 0, resumed: 1 });
    expect((await campaignRow(campaignId)).status).toBe("active");
    expect(fake.state.campaigns[c.meta_campaign_id].status).toBe("ACTIVE");
  });

  it("does not pause when the shop turned automatic pausing off (but still alerts)", async () => {
    const { campaignId, shopId } = await approvedCampaign({ settings: { daily_budget_cents: 1000, per_storm_budget_cents: 5000, pause_on_budget_limit: false } });
    await publishCampaign(db, campaignId);
    await db.query("INSERT INTO campaign_insights (campaign_id, shop_id, day, platform, spend_cents) VALUES ($1,$2,(now() AT TIME ZONE 'UTC')::date,'facebook',1500)", [campaignId, shopId]);
    expect((await monitorBudget(db, shopId)).paused).toBe(0);
    expect(await db.query("SELECT id FROM notifications WHERE shop_id=$1 AND kind='budget_limit'", [shopId])).toHaveLength(1);
  });

  it("manual pause/resume go through Meta and record the reason", async () => {
    const { campaignId } = await approvedCampaign();
    await publishCampaign(db, campaignId);
    await pauseCampaign(db, campaignId, "manual");
    expect(await campaignRow(campaignId)).toMatchObject({ status: "paused", paused_reason: "manual" });
    await resumeCampaign(db, campaignId);
    expect(await campaignRow(campaignId)).toMatchObject({ status: "active", paused_reason: null });
  });
});

describe("lead ingestion", () => {
  it("parses Meta lead form fields", () => {
    expect(parseLeadFields([{ name: "full_name", values: ["Pat Doe"] }, { name: "phone_number", values: ["+15550100"] }, { name: "email", values: ["p@x.test"] }, { name: "zip_code", values: ["76001"] }, { name: "vehicle", values: ["2019 F-150"] }]))
      .toEqual({ name: "Pat Doe", phone: "+15550100", email: "p@x.test", zip: "76001", vehicle: "2019 F-150" });
    expect(parseLeadFields([{ name: "first_name", values: ["Pat"] }, { name: "last_name", values: ["Doe"] }]).name).toBe("Pat Doe");
    expect(parseLeadFields(undefined).name).toBeNull();
  });

  it("attributes leads to the campaign/storm and ignores duplicates", async () => {
    const { campaignId, shopId } = await approvedCampaign();
    await publishCampaign(db, campaignId);
    const c = await campaignRow(campaignId);
    const lead = { id: "lead_dup1", created_time: "2025-06-02T10:00:00+0000", form_id: c.lead_form_id, campaign_id: c.meta_campaign_id, platform: "ig", field_data: [{ name: "full_name", values: ["Pat Doe"] }, { name: "phone_number", values: ["555"] }] };
    expect(await ingestMetaLead(db, shopId, lead)).toBe(true);
    expect(await ingestMetaLead(db, shopId, lead)).toBe(false);
    const [row] = await db.query<Record<string, any>>("SELECT * FROM leads WHERE meta_lead_id='lead_dup1'");
    expect(row).toMatchObject({ campaign_id: campaignId, storm_event_id: c.storm_event_id, platform: "instagram", source: "meta_lead_ad", status: "new", shop_id: shopId });
    expect(await db.query("SELECT id FROM notifications WHERE shop_id=$1 AND kind='new_lead'", [shopId])).toHaveLength(1);
    expect((await campaignMetrics(db, shopId))[0].captured_leads).toBe(1);
  });

  it("fetches a lead from the webhook id with the Page token", async () => {
    const { campaignId, shopId } = await approvedCampaign();
    await publishCampaign(db, campaignId);
    const c = await campaignRow(campaignId);
    fake.leads["lead_wh1"] = { id: "lead_wh1", form_id: c.lead_form_id, field_data: [{ name: "full_name", values: ["Webhook Lead"] }] };
    expect(await fetchAndIngestLead(db, shopId, "lead_wh1")).toBe(true);
    expect(fake.calls.find((x) => x.path === "lead_wh1")!.params.access_token).toBe("PAGE_TOKEN");
    expect((await db.query<{ campaign_id: string }>("SELECT campaign_id FROM leads WHERE meta_lead_id='lead_wh1'"))[0].campaign_id).toBe(campaignId);
  });

  it("never attributes a lead to another shop's campaign, even with matching Meta IDs", async () => {
    const a = await approvedCampaign();
    await publishCampaign(db, a.campaignId);
    const ca = await campaignRow(a.campaignId);
    const other = await makeShop(db, `Other ${++n}`, 40, -100);
    await ingestMetaLead(db, other.shopId, { id: "lead_x1", form_id: ca.lead_form_id, campaign_id: ca.meta_campaign_id, field_data: [{ name: "full_name", values: ["Eve"] }] });
    const [row] = await db.query<{ shop_id: string; campaign_id: string | null }>("SELECT shop_id, campaign_id FROM leads WHERE meta_lead_id='lead_x1'");
    expect(row).toEqual({ shop_id: other.shopId, campaign_id: null });
    expect((await campaignMetrics(db, a.shopId))[0].captured_leads).toBe(0);
  });
});

describe("Meta webhook endpoint", () => {
  const body = (pageId: string, leadgenId: string) => JSON.stringify({ entry: [{ id: pageId, changes: [{ field: "leadgen", value: { leadgen_id: leadgenId, page_id: pageId, form_id: "f" } }] }] });
  const sign = (raw: string, secret = "test_app_secret") => "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
  const post = (raw: string, sig: string | null) => webhookPost(new Request("https://stormroute.test/api/meta/webhook", { method: "POST", body: raw, headers: sig ? { "x-hub-signature-256": sig } : {} }));

  it("answers the verification handshake only with the right token", async () => {
    const ok = await webhookGet(new Request("https://x.test/api/meta/webhook?hub.mode=subscribe&hub.verify_token=test_verify_token&hub.challenge=abc"));
    expect(await ok.text()).toBe("abc");
    expect((await webhookGet(new Request("https://x.test/api/meta/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=abc"))).status).toBe(403);
  });
  it("rejects unsigned and wrongly signed payloads without queuing anything", async () => {
    const raw = body("page_222", "lead_sig1");
    expect((await post(raw, null)).status).toBe(401);
    expect((await post(raw, sign(raw, "wrong-secret"))).status).toBe(401);
    expect(await db.query("SELECT id FROM jobs WHERE dedupe_key='lead.fetch:lead_sig1'")).toHaveLength(0);
    expect((await db.query<{ signature_valid: boolean }>("SELECT signature_valid FROM webhook_events ORDER BY created_at DESC LIMIT 1"))[0].signature_valid).toBe(false);
  });
  it("queues one lead fetch per lead for the right shop, and ignores unknown pages", async () => {
    const { shopId } = await makeShop(db, `Hook ${++n}`, 32, -97);
    await db.query("INSERT INTO meta_connections (shop_id, meta_user_id, user_token_enc, status, page_id) VALUES ($1,'u','x','connected','page_hook')", [shopId]);
    const raw = body("page_hook", "lead_hook1");
    expect((await post(raw, sign(raw))).status).toBe(200);
    expect((await post(raw, sign(raw))).status).toBe(200); // Meta retries deliveries
    const jobs = await db.query<{ shop_id: string }>("SELECT shop_id FROM jobs WHERE dedupe_key='lead.fetch:lead_hook1'");
    expect(jobs).toEqual([{ shop_id: shopId }]);
    const unknown = body("page_unknown", "lead_hook2");
    await post(unknown, sign(unknown));
    expect(await db.query("SELECT id FROM jobs WHERE dedupe_key='lead.fetch:lead_hook2'")).toHaveLength(0);
    void claimJob;
  });
});

describe("tenant isolation", () => {
  it("scopes ZIP rows, metrics and connection data strictly to the shop", async () => {
    const a = await approvedCampaign();
    const b = await approvedCampaign();
    const aZips = await effectiveZips(db, a.shopId, a.oppId);
    expect(aZips.length).toBeGreaterThan(0);
    expect(await effectiveZips(db, b.shopId, a.oppId)).toEqual([]); // B cannot read A's opportunity ZIPs by ID
    expect((await campaignMetrics(db, b.shopId, { campaignId: a.campaignId }))).toEqual([]);
    expect((await campaignMetrics(db, b.shopId)).every((m) => m.id !== a.campaignId)).toBe(true);
    expect(await getConnection(db, "00000000-0000-0000-0000-000000000000")).toBeNull();
    // creatives/assets are only reachable with their own shop id
    const [asset] = await db.query<{ id: string }>("SELECT asset_id AS id FROM creatives WHERE campaign_id=$1 LIMIT 1", [a.campaignId]);
    expect(await db.query("SELECT id FROM assets WHERE id=$1 AND shop_id=$2", [asset.id, b.shopId])).toHaveLength(0);
    expect(await db.query("SELECT id FROM assets WHERE id=$1 AND shop_id=$2", [asset.id, a.shopId])).toHaveLength(1);
    // each shop's opportunity rows exist only for itself
    const opps = await db.query<{ shop_id: string }>("SELECT shop_id FROM opportunities WHERE id=$1", [a.oppId]);
    expect(opps).toEqual([{ shop_id: a.shopId }]);
  });
  it("keeps each shop's Meta tokens separate", async () => {
    const a = await makeShop(db, `Tok A ${++n}`, 32, -97);
    const b = await makeShop(db, `Tok B ${++n}`, 32, -97);
    await connectMeta(db, a.shopId);
    expect(await getConnection(db, b.shopId)).toBeNull();
    const { getTokens } = await import("@/lib/meta/connection");
    expect(await getTokens(db, b.shopId)).toBeNull();
    expect((await getTokens(db, a.shopId))!.userToken).toBe("USER_TOKEN");
  });
});
