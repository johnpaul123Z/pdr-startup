import Link from "next/link";
import { notFound } from "next/navigation";
import {
  approveCampaignAction, cancelCampaignAction, pauseCampaignAction, regenerateCreativesAction, resumeCampaignAction, retryPublishAction, saveCopyAction,
} from "../../actions";
import { Badge, Flash, StatusBadge, type SP } from "@/components/ui";
import { checkBudget, loadBudgetCampaigns } from "@/lib/ads/budget";
import { CTA_LABELS, type CampaignCopy } from "@/lib/ads/copy";
import { FORMAT_SIZES } from "@/lib/ads/creative";
import { requireSession } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { ago, money, num, pct, when } from "@/lib/fmt";
import { getSettings } from "@/lib/shops";

type R = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export default async function CampaignPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: SP }) {
  const { shop } = await requireSession();
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const db = await getDb();
  const c = (await db.query<R>("SELECT * FROM campaigns WHERE id=$1 AND shop_id=$2", [id, shop.id]))[0];
  if (!c) notFound();
  const copy = c.copy as CampaignCopy;
  const [creatives, adSets, ads, perPlatform, daily, leads, opp] = await Promise.all([
    db.query<R>("SELECT format, asset_id FROM creatives WHERE campaign_id=$1 AND shop_id=$2", [id, shop.id]),
    db.query<R>("SELECT * FROM ad_sets WHERE campaign_id=$1 AND shop_id=$2 ORDER BY platform, placement_group", [id, shop.id]),
    db.query<R>("SELECT a.*, s.platform, s.placement_group FROM ads a JOIN ad_sets s ON s.id=a.ad_set_id WHERE a.campaign_id=$1 AND a.shop_id=$2 ORDER BY s.platform, s.placement_group, a.format, a.variant", [id, shop.id]),
    db.query<R>("SELECT platform, sum(spend_cents)::int spend, sum(impressions)::int impressions, sum(reach)::int reach, sum(clicks)::int clicks, sum(leads)::int leads FROM campaign_insights WHERE campaign_id=$1 AND shop_id=$2 GROUP BY platform", [id, shop.id]),
    db.query<R>("SELECT day, sum(spend_cents)::int spend, sum(clicks)::int clicks, sum(leads)::int leads FROM campaign_insights WHERE campaign_id=$1 AND shop_id=$2 GROUP BY day ORDER BY day DESC LIMIT 14", [id, shop.id]),
    db.query<R>("SELECT zip, platform, count(*)::int n FROM leads WHERE campaign_id=$1 AND shop_id=$2 GROUP BY zip, platform ORDER BY n DESC", [id, shop.id]),
    c.opportunity_id ? db.query<R>("SELECT id FROM opportunities WHERE id=$1 AND shop_id=$2", [c.opportunity_id, shop.id]) : Promise.resolve([]),
  ]);
  const settings = await getSettings(db, shop.id);
  const budget = checkBudget(settings, (await loadBudgetCampaigns(db, shop.id)).filter((x) => x.id !== id), {
    lifetime_budget_cents: c.lifetime_budget_cents, daily_equiv_cents: c.daily_equiv_cents, adSetCount: adSets.length, durationDays: c.duration_days,
  });
  const editable = ["draft", "pending_approval"].includes(c.status);
  const spend = perPlatform.reduce((a, r) => a + r.spend, 0);
  const excluded = (c.excluded_zips as { zip: string; reason: string }[]) ?? [];
  const placementLabel = (a: R) => (a.platform === "facebook" ? (a.placement_group === "feed" ? "Facebook Feed" : "Facebook Stories") : a.placement_group === "feed" ? "Instagram Feed" : "Instagram Stories + Reels");

  return (
    <>
      <div className="pagehead"><div><h1>{c.name}</h1>
        <div className="muted"><StatusBadge status={c.status} /> {c.auto_launched && <Badge tone="info">auto-launch (pre-authorized)</Badge>} {c.meta_effective_status && <>· Meta says: <strong>{c.meta_effective_status}</strong> (verified {ago(c.verified_at)})</>}</div></div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {opp[0] && <Link className="btn" href={`/app/opportunities/${c.opportunity_id}`}>Storm & ZIP review</Link>}
          {["in_review", "active"].includes(c.status) && <form action={pauseCampaignAction}><input type="hidden" name="campaign_id" value={id} /><button>Pause on Meta</button></form>}
          {c.status === "paused" && <form action={resumeCampaignAction}><input type="hidden" name="campaign_id" value={id} /><button className="primary">Resume</button></form>}
          {c.status === "failed" && <form action={retryPublishAction}><input type="hidden" name="campaign_id" value={id} /><button>Return to approval</button></form>}
          {!["completed", "cancelled"].includes(c.status) && <form action={cancelCampaignAction}><input type="hidden" name="campaign_id" value={id} /><button className="danger">Cancel campaign</button></form>}
        </div></div>
      <Flash sp={searchParams} />
      {c.last_error && <div className={`notice ${c.status === "failed" ? "bad" : ""}`}><strong>{c.status === "failed" ? "Failed: " : "Note: "}</strong>{c.last_error}</div>}
      {c.paused_reason && c.status === "paused" && <div className="notice">Paused: {c.paused_reason.replace(/_/g, " ")}.</div>}

      {c.status === "pending_approval" && (
        <div className="card" style={{ borderColor: "var(--brand-2)" }}>
          <h2>Approve and launch</h2>
          <dl className="kv">
            <dt>Total budget (hard cap)</dt><dd><strong>{money(c.lifetime_budget_cents)}</strong> over {c.duration_days} days (≈ {money(c.daily_equiv_cents)}/day). Meta enforces this as a lifetime budget — it cannot spend more.</dd>
            <dt>Targeting</dt><dd>{c.zips.length} ZIP code(s), residents only. Never wider than the list below.</dd>
            <dt>Placements</dt><dd>{adSets.map(placementLabel).join(" · ")}</dd>
            <dt>Shop limits</dt><dd>{money(settings.daily_budget_cents)}/day · {money(settings.per_storm_budget_cents)}/storm · {money(settings.monthly_budget_cents)}/month · {settings.max_active_campaigns} active max</dd>
          </dl>
          {!budget.ok && <div className="notice bad" style={{ marginTop: 12 }}><strong>Budget limits currently prevent launching:</strong><ul style={{ margin: "6px 0 0 18px" }}>{budget.reasons.map((r) => <li key={r}>{r}</li>)}</ul></div>}
          <form action={approveCampaignAction} style={{ marginTop: 12 }}>
            <input type="hidden" name="campaign_id" value={id} />
            <label className="check"><input type="checkbox" name="confirm_spend" required /> I authorize Stormroute to create this campaign on my connected Meta ad account and spend up to {money(c.lifetime_budget_cents)}.</label>
            <button className="primary" disabled={!budget.ok}>Approve & publish to Meta</button>
          </form>
        </div>
      )}

      <div className="card">
        <h2>Creative previews</h2>
        <div className="creatives">
          {(["square", "landscape", "vertical"] as const).map((f) => {
            const cr = creatives.find((x) => x.format === f);
            const size = FORMAT_SIZES[f];
            return cr ? (<figure key={f}><img src={`/api/assets/${cr.asset_id}`} alt={`${f} creative`} width={f === "vertical" ? 190 : f === "landscape" ? 330 : 270} /><figcaption>{size.label}</figcaption></figure>) : null;
          })}
        </div>
        {editable && <form action={regenerateCreativesAction} style={{ marginTop: 10 }}><input type="hidden" name="campaign_id" value={id} /><button className="small">Regenerate images (uses current logo, phone, website)</button></form>}
      </div>

      <div className="card">
        <h2>Ad copy</h2>
        {editable ? (
          <form action={saveCopyAction}>
            <input type="hidden" name="campaign_id" value={id} />
            {copy.captions.map((t, i) => <div className="field" key={i}><label>Caption variant {i + 1}</label><textarea name={`caption_${i}`} defaultValue={t} maxLength={500} required /></div>)}
            <div className="row">
              <div className="field"><label>Headline (max 40)</label><input type="text" name="headline" defaultValue={copy.headline} maxLength={40} required /></div>
              <div className="field"><label>Description</label><input type="text" name="description" defaultValue={copy.description} maxLength={90} /></div>
              <div className="field"><label>Button</label><select name="cta" defaultValue={copy.cta}>{Object.entries(CTA_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
            </div>
            <div className="row">
              <div className="field"><label>Text on image — headline</label><input type="text" name="imageHeadline" defaultValue={copy.imageHeadline} maxLength={60} /></div>
              <div className="field"><label>Text on image — subline</label><input type="text" name="imageSubline" defaultValue={copy.imageSubline} maxLength={80} /></div>
            </div>
            <p className="small muted">Copy is checked for guarantees, &quot;free&quot; offers, false urgency, insurance/deductible promises and unsupported superlatives. Changing image text regenerates the images.</p>
            <button className="primary">Save copy</button>
          </form>
        ) : (<>
          {copy.captions.map((t, i) => <p key={i}><strong>Variant {i + 1}:</strong> {t}</p>)}
          <p><strong>Headline:</strong> {copy.headline} · <strong>Button:</strong> {CTA_LABELS[copy.cta]}</p></>)}
      </div>

      <div className="card">
        <h2>Targeted ZIP codes ({c.zips.length})</h2>
        <p>{c.zips.join(", ")}</p>
        {excluded.length > 0 && <div className="notice"><strong>{excluded.length} ZIP code(s) were left out because Meta does not offer them for targeting</strong> (targeting was <em>not</em> widened): {excluded.map((e) => e.zip).join(", ")}</div>}
      </div>

      <div className="card">
        <h2>Ad sets & ads on Meta</h2>
        <div className="tablewrap"><table>
          <thead><tr><th>Placement</th><th>Budget</th><th>Meta ad set</th><th>Meta status</th><th>Ads</th></tr></thead>
          <tbody>{adSets.map((a) => (
            <tr key={a.id}><td>{placementLabel(a)}</td><td>{money(a.budget_cents)}</td><td className="small">{a.meta_adset_id ?? <span className="muted">not created yet</span>}</td>
              <td>{a.meta_effective_status ?? <span className="muted">—</span>}</td>
              <td className="small">{ads.filter((x) => x.ad_set_id === a.id).map((x) => `${x.format} v${x.variant + 1}: ${x.meta_effective_status ?? (x.meta_ad_id ? "created" : "pending")}`).join(" · ") || <span className="muted">—</span>}</td></tr>))}</tbody>
        </table></div>
        <p className="small muted">Meta campaign ID: {c.meta_campaign_id ?? "not created"} · lead form: {c.lead_form_id ?? "—"} · publishing step: {c.publish_step ?? "—"} · window {when(c.start_at)} → {when(c.end_at)}</p>
      </div>

      <div className="card">
        <h2>Performance (from Meta Insights)</h2>
        {perPlatform.length === 0 ? <p className="muted">No insights yet. Data appears after Meta reports delivery (synced every 30 minutes).</p> : (
          <div className="tablewrap"><table>
            <thead><tr><th>Platform</th><th>Spend</th><th>Impressions</th><th>Reach†</th><th>Clicks</th><th>CTR</th><th>Leads</th><th>CPL</th></tr></thead>
            <tbody>{perPlatform.map((r) => (<tr key={r.platform}><td>{r.platform}</td><td>{money(r.spend)}</td><td>{num(r.impressions)}</td><td>{num(r.reach)}</td><td>{num(r.clicks)}</td><td>{r.impressions ? pct(r.clicks / r.impressions) : "—"}</td><td>{r.leads}</td><td>{r.leads ? money(Math.round(r.spend / r.leads)) : "—"}</td></tr>))}
              <tr><td><strong>Total</strong></td><td><strong>{money(spend)}</strong> of {money(c.lifetime_budget_cents)}</td><td colSpan={6}></td></tr></tbody>
          </table></div>)}
        {daily.length > 0 && <details style={{ marginTop: 10 }}><summary>Daily</summary><table><thead><tr><th>Day</th><th>Spend</th><th>Clicks</th><th>Leads</th></tr></thead><tbody>{daily.map((d) => <tr key={String(d.day)}><td>{new Date(d.day).toISOString().slice(0, 10)}</td><td>{money(d.spend)}</td><td>{d.clicks}</td><td>{d.leads}</td></tr>)}</tbody></table></details>}
        <p className="small muted">†Sum of daily reach. Leads captured in Stormroute for this campaign: {leads.reduce((a, l) => a + l.n, 0)}{leads.length ? " (" + leads.map((l) => `${l.zip ?? "no ZIP"}/${l.platform ?? "?"}: ${l.n}`).join(", ") + ")" : ""}.</p>
      </div>
    </>
  );
}
