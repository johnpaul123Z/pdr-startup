import { saveProfileAction, saveSettingsAction, zipOverrideAction } from "../actions";
import { Flash, type SP } from "@/components/ui";
import { requireSession } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { money } from "@/lib/fmt";
import { RADIUS_OPTIONS } from "@/lib/geo";
import { autoLaunchPermitted, getSettings, getZipOverrides } from "@/lib/shops";

const dollars = (c: number) => (c / 100).toString();

export default async function Settings({ searchParams }: { searchParams: SP }) {
  const { shop } = await requireSession();
  const db = await getDb();
  const s = await getSettings(db, shop.id);
  const overrides = [...(await getZipOverrides(db, shop.id)).entries()];
  const permitted = autoLaunchPermitted(s);

  return (
    <>
      <div className="pagehead"><div><h1>Settings & automation</h1><div className="muted">Territory, budgets and what Stormroute is allowed to do on its own.</div></div></div>
      <Flash sp={searchParams} />

      <div className="card">
        <h2>Business profile</h2>
        <form action={saveProfileAction} encType="multipart/form-data">
          <div className="row">
            <div className="field"><label>Business name</label><input type="text" name="name" defaultValue={shop.name} required /></div>
            <div className="field"><label>Phone</label><input type="tel" name="phone" defaultValue={shop.phone ?? ""} /></div>
            <div className="field"><label>Website</label><input type="url" name="website" defaultValue={shop.website ?? ""} placeholder="https://" /></div>
          </div>
          <div className="row">
            <div className="field" style={{ flex: 2 }}><label>Street address</label><input type="text" name="address" defaultValue={shop.address ?? ""} required /></div>
            <div className="field"><label>City</label><input type="text" name="city" defaultValue={shop.city ?? ""} required /></div>
            <div className="field" style={{ maxWidth: 80, minWidth: 80 }}><label>State</label><input type="text" name="state" defaultValue={shop.state ?? ""} maxLength={2} required /></div>
            <div className="field" style={{ maxWidth: 110, minWidth: 100 }}><label>ZIP</label><input type="text" name="zip" defaultValue={shop.zip ?? ""} maxLength={5} required /></div>
          </div>
          <div className="row">
            <div className="field"><label>Privacy policy URL (HTTPS, used on Meta lead forms)</label><input type="url" name="privacy_url" defaultValue={shop.privacy_url ?? ""} placeholder="Leave blank to use Stormroute's default policy" /></div>
            <div className="field"><label>Logo (PNG/JPEG, under 1 MB)</label><input type="file" name="logo" accept="image/png,image/jpeg" />
              {shop.logo_asset_id && <div style={{ marginTop: 6 }}><img src={`/api/assets/${shop.logo_asset_id}`} alt="logo" height={48} style={{ background: "#fff", border: "1px solid var(--line)", borderRadius: 8 }} /></div>}</div>
          </div>
          <p className="small muted">Shop location: {shop.lat?.toFixed(4)}, {shop.lon?.toFixed(4)} (geocoded from your address).</p>
          <button className="primary">Save profile</button>
        </form>
      </div>

      <form action={saveSettingsAction} id="automation">
        <div className="card">
          <h2>Territory & storm rules</h2>
          <label className="check"><input type="checkbox" name="monitoring_enabled" defaultChecked={s.monitoring_enabled} /> Automatic storm monitoring (create opportunities when qualifying hail is reported)</label>
          <div className="row">
            <div className="field"><label>Service radius (ZIPs targeted within)</label><select name="service_radius_mi" defaultValue={s.service_radius_mi}>{RADIUS_OPTIONS.map((r) => <option key={r} value={r}>{r} miles</option>)}</select></div>
            <div className="field"><label>Max storm distance from shop</label><select name="max_distance_mi" defaultValue={s.max_distance_mi}>{RADIUS_OPTIONS.map((r) => <option key={r} value={r}>{r} miles</option>)}</select></div>
            <div className="field"><label>Minimum hail size (inches)</label><input type="number" step="0.25" min="0.5" max="4" name="min_hail_in" defaultValue={s.min_hail_in} /></div>
            <div className="field"><label>Cool-down for the same ZIP (hours)</label><input type="number" min="0" max="720" name="cooldown_hours" defaultValue={s.cooldown_hours} /></div>
          </div>
          <label className="check"><input type="checkbox" name="allow_radar_indicated" defaultChecked={s.allow_radar_indicated} /> <span>Also create opportunities from <strong>radar-indicated</strong> hail (NWS warnings without a ground report). Off by default: radar alone doesn&apos;t confirm hail reached the ground.</span></label>
          <p className="small muted">Duplicate prevention is always on: one opportunity per storm per shop, one campaign per opportunity, and ZIPs targeted in the cool-down window are held back.</p>
        </div>

        <div className="card">
          <h2>Advertising budgets</h2>
          <div className="row">
            <div className="field"><label>Max daily spend ($)</label><input type="number" step="1" min="0" name="daily_budget" defaultValue={dollars(s.daily_budget_cents)} /></div>
            <div className="field"><label>Per-storm budget ($)</label><input type="number" step="1" min="0" name="per_storm_budget" defaultValue={dollars(s.per_storm_budget_cents)} /></div>
            <div className="field"><label>Max monthly spend ($)</label><input type="number" step="1" min="0" name="monthly_budget" defaultValue={dollars(s.monthly_budget_cents)} /></div>
          </div>
          <div className="row">
            <div className="field"><label>Max active campaigns</label><input type="number" min="1" max="20" name="max_active_campaigns" defaultValue={s.max_active_campaigns} /></div>
            <div className="field"><label>Campaign duration (days)</label><input type="number" min="1" max="30" name="campaign_duration_days" defaultValue={s.campaign_duration_days} /></div>
          </div>
          <label className="check"><input type="checkbox" name="pause_on_budget_limit" defaultChecked={s.pause_on_budget_limit} /> Pause live campaigns and notify me if actual Meta spend reaches a limit</label>
          <p className="small muted">Each campaign gets a Meta <em>lifetime budget</em> = the smaller of (per-storm budget) and (daily budget × duration), so Meta itself cannot overspend it. Before every launch Stormroute checks the daily total of live campaigns, the worst-case monthly total, the per-storm limit and the active-campaign cap. Meta has no per-ZIP spend cap, so per-ZIP limits aren&apos;t available.</p>
        </div>

        <div className="card">
          <h2>Platforms & placements</h2>
          <div className="row">
            <div><label className="check"><input type="checkbox" name="facebook_enabled" defaultChecked={s.facebook_enabled} /> Facebook</label>
              <label className="check"><input type="checkbox" name="fb_feed" defaultChecked={s.placements.fb_feed} /> Feed</label>
              <label className="check"><input type="checkbox" name="fb_story" defaultChecked={s.placements.fb_story} /> Stories</label></div>
            <div><label className="check"><input type="checkbox" name="instagram_enabled" defaultChecked={s.instagram_enabled} /> Instagram</label>
              <label className="check"><input type="checkbox" name="ig_feed" defaultChecked={s.placements.ig_feed} /> Feed</label>
              <label className="check"><input type="checkbox" name="ig_story" defaultChecked={s.placements.ig_story} /> Stories</label>
              <label className="check"><input type="checkbox" name="ig_reels" defaultChecked={s.placements.ig_reels} /> Reels</label></div>
            <div className="field"><label>Budget share to Facebook (%) when both are on</label><input type="number" min="0" max="100" name="facebook_pct" defaultValue={s.facebook_pct} /></div>
          </div>
          <p className="small muted">Feed placements use square/landscape images; Stories and Reels use the vertical image, each in its own ad set so no creative is forced into a placement it doesn&apos;t fit. Instagram requires an Instagram professional account linked to your Facebook Page.</p>
        </div>

        <div className="card" style={{ borderColor: s.auto_launch ? "var(--warn)" : undefined }}>
          <h2>Approval & automatic launch</h2>
          <label className="check"><input type="checkbox" name="require_approval" defaultChecked={s.require_approval} /> Require my approval before any campaign is published (recommended)</label>
          <label className="check"><input type="checkbox" name="auto_launch" defaultChecked={s.auto_launch} /> Launch campaigns automatically when a qualifying storm is detected</label>
          <div className="notice">
            <strong>What automatic launch means:</strong> when a qualifying hail event is detected, Stormroute will build the campaign and publish it to Facebook/Instagram <em>without asking you</em>, spending your money on your ad account — but only inside the limits you authorize here: up to <strong>{money(s.per_storm_budget_cents)}</strong> per storm, <strong>{money(s.daily_budget_cents)}</strong> per day, <strong>{money(s.monthly_budget_cents)}</strong> per month, at most <strong>{s.max_active_campaigns}</strong> campaigns at once, for at most <strong>{s.campaign_duration_days}</strong> days, only in ZIP codes inside your service radius. If any limit would be exceeded, the campaign waits for your approval instead. Increasing a limit later requires you to authorize again.
          </div>
          <label className="check"><input type="checkbox" name="authorize_auto_launch" /> I authorize Stormroute to publish campaigns and spend within the limits above without further approval. (Required to turn on automatic launch, and again whenever limits increase. Turn off &quot;require approval&quot; to use it.)</label>
          <p className="small">{permitted ? <>✅ Auto-launch is authorized{s.auto_launch_authorized_at ? ` (since ${new Date(s.auto_launch_authorized_at).toLocaleDateString()})` : ""}.</> : "Auto-launch is currently off. Campaigns will always wait for your approval."}</p>
          <button className="primary">Save automation settings</button>
        </div>
      </form>

      <div className="card" id="zips">
        <h2>Always include / exclude ZIP codes</h2>
        <p className="small muted">Included ZIPs are eligible even outside your service radius when hail covers them. Excluded ZIPs are never targeted. You can also adjust ZIPs per storm on the opportunity page.</p>
        <form action={zipOverrideAction} className="filters">
          <div><label>ZIP</label><input type="text" name="zip" maxLength={5} inputMode="numeric" required /></div>
          <div><label>Rule</label><select name="mode"><option value="include">Always include</option><option value="exclude">Always exclude</option><option value="clear">Remove rule</option></select></div>
          <button className="primary">Apply</button>
        </form>
        {overrides.length > 0 ? <p>{overrides.map(([z, m]) => <span key={z} className={`badge ${m === "include" ? "ok" : "bad"}`} style={{ marginRight: 6 }}>{z} · {m}</span>)}</p> : <p className="muted small">No rules.</p>}
      </div>
    </>
  );
}
