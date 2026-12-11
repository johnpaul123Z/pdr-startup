import { backfillAction, disconnectMetaAction, finishMetaSetupAction, pollNowAction, refreshMetaAction } from "../actions";
import { Badge, Flash, type SP } from "@/components/ui";
import { requireSession } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { env, META_SCOPES } from "@/lib/env";
import { ago, when } from "@/lib/fmt";
import { MetaApiError } from "@/lib/meta/client";
import { getConnection, listAdAccounts, listPages, getTokens, missingPermissions, redirectUri, tokenState, type MetaAdAccount, type MetaPage } from "@/lib/meta/connection";
import { providerFreshness } from "@/lib/storms";
import { zipCount } from "@/lib/zip/lookup";

type R = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export default async function Integrations({ searchParams }: { searchParams: SP }) {
  const { shop } = await requireSession();
  const db = await getDb();
  const fresh = await providerFreshness(db);
  const zips = await zipCount(db);
  const [{ withPop }] = await db.query<{ withPop: number }>("SELECT count(*)::int AS \"withPop\" FROM zip_codes WHERE population IS NOT NULL");
  const [{ reports }] = await db.query<{ reports: number }>("SELECT count(*)::int AS reports FROM hail_reports");
  const conn = await getConnection(db, shop.id);
  const jobs = await db.query<R>("SELECT status, count(*)::int n FROM jobs GROUP BY status");
  const dead = await db.query<R>("SELECT type, last_error, finished_at FROM jobs WHERE status='dead' ORDER BY finished_at DESC LIMIT 5");
  const lastOk = (await db.query<R>("SELECT name, published_at FROM campaigns WHERE shop_id=$1 AND published_at IS NOT NULL ORDER BY published_at DESC LIMIT 1", [shop.id]))[0];
  const lastFail = (await db.query<R>("SELECT name, last_error, updated_at FROM campaigns WHERE shop_id=$1 AND status='failed' ORDER BY updated_at DESC LIMIT 1", [shop.id]))[0];
  const [{ pending }] = await db.query<{ pending: number }>("SELECT count(*)::int pending FROM campaigns WHERE shop_id=$1 AND status IN ('pending_approval','approved','publishing')", [shop.id]);

  let accounts: MetaAdAccount[] = [];
  let pages: MetaPage[] = [];
  let listError: string | null = null;
  if (conn?.status === "connected") {
    const t = await getTokens(db, shop.id);
    if (t) {
      try { [accounts, pages] = await Promise.all([listAdAccounts(t.userToken), listPages(t.userToken)]); }
      catch (e) { listError = e instanceof MetaApiError ? e.display : String(e); }
    }
  }
  const missing = conn ? missingPermissions(conn) : [];
  const ts = conn ? tokenState(conn) : null;
  const permLabel: Record<string, string> = {
    ads_management: "create ads",
    ads_read: "see ad results",
    pages_show_list: "see your Pages",
    pages_read_engagement: "read your Page",
    leads_retrieval: "collect leads",
    pages_manage_ads: "advertise from your Page",
  };
  const facebookReady = conn?.status === "connected" && ts !== "expired" && ts !== "needs_reauth";
  const adsReady = Boolean(conn?.ad_account_id);
  const pageReady = Boolean(conn?.page_id);
  const setupDone = facebookReady && adsReady && pageReady && missing.length === 0;
  const webhookUrl = `${env.appUrl}/api/meta/webhook`;
  const label: Record<string, string> = { spc: "NOAA SPC storm reports (confirmed hail)", nws: "NWS Severe Thunderstorm Warnings (radar-indicated)", spc_archive: "Historical backfill (SPC archive)" };
  const live = fresh.filter((f) => f.kind === "live");
  const backfill = fresh.filter((f) => f.kind === "backfill");

  return (
    <>
      <div className="pagehead"><div><h1>Integrations</h1><div className="muted">Connect Facebook and Instagram, then Stormroute can publish ads for this shop.</div></div></div>
      <Flash sp={searchParams} />

      <div className="card">
        <h2>Facebook and Instagram</h2>
        {!env.metaConfigured && (
          <div className="notice bad">Facebook login is not turned on for this server yet, so shops cannot connect. Campaigns can still be drafted.</div>
        )}
        {!conn || !facebookReady ? (
          <>
            <p>Sign in with the Facebook account that manages your shop&apos;s Page and ad account. If that Page has a professional Instagram account linked to it, Instagram is included automatically.</p>
            <ol className="steps-plain">
              <li>Continue with Facebook and accept the permissions. Stormroute never sees your password.</li>
              <li>If you have one ad account and one Page, they are selected for you. Otherwise you pick them on the next screen.</li>
              <li>Instagram ads turn on only when that Page is linked to an Instagram professional account.</li>
            </ol>
            {conn && conn.status !== "connected" && <div className="notice">Facebook needs to be connected again{conn.last_error ? `: ${conn.last_error}` : "."}</div>}
            {ts === "expired" && <div className="notice">The Facebook login expired. Connect again to keep publishing ads.</div>}
            {env.metaConfigured && <a className="btn primary" href="/api/meta/connect">{conn ? "Reconnect Facebook" : "Continue with Facebook"}</a>}
          </>
        ) : (
          <>
            {setupDone ? (
              <div className="notice ok">
                Ready. Ads run from <strong>{conn.ad_account_name}</strong> on the <strong>{conn.page_name}</strong> Page
                {conn.ig_username ? <> and Instagram <strong>@{conn.ig_username}</strong></> : null}.
              </div>
            ) : (
              <div className="notice">Facebook is connected as {conn.meta_user_name ?? "your account"}. Finish the choices below.</div>
            )}
            {missing.length > 0 && (
              <div className="notice bad">
                Facebook did not allow Stormroute to {missing.map((p) => permLabel[p] ?? p).join(", ")}.
                Reconnect and accept every permission.
              </div>
            )}
            {ts === "expiring" && <div className="notice">This Facebook login expires {when(conn.token_expires_at)}. Reconnect before then so ads are not interrupted.</div>}
            {!conn.ig_user_id && pageReady && (
              <div className="notice">
                Instagram ads are off. Link a professional Instagram account to <strong>{conn.page_name}</strong> in Facebook, then click Check again.
              </div>
            )}
            {listError && <div className="notice bad">Couldn&apos;t load your Facebook accounts: {listError}</div>}
            {conn.last_error && <div className="notice bad">{conn.last_error}</div>}

            {(!adsReady || !pageReady) && (
              <form action={finishMetaSetupAction} style={{ marginTop: 12 }}>
                <div className="grid g2">
                  {!adsReady && (
                    <div>
                      <label htmlFor="ad_account">Which ad account should pay for ads?</label>
                      <select id="ad_account" name="ad_account" defaultValue="" required>
                        <option value="" disabled>Choose an ad account</option>
                        {accounts.map((a) => <option key={a.id} value={a.id} disabled={a.account_status !== 1}>{a.name}{a.account_status !== 1 ? " — not active in Facebook" : ""}</option>)}
                      </select>
                      {accounts.length === 0 && <p className="small muted">No ad account showed up. Create one in Facebook Ads Manager, add a payment method, then click Check again.</p>}
                    </div>
                  )}
                  {!pageReady && (
                    <div>
                      <label htmlFor="page">Which Facebook Page should the ads come from?</label>
                      <select id="page" name="page" defaultValue="" required>
                        <option value="" disabled>Choose a Page</option>
                        {pages.map((p) => <option key={p.id} value={p.id}>{p.name}{p.instagram_business_account ? ` and @${p.instagram_business_account.username ?? "instagram"}` : " — no Instagram linked"}</option>)}
                      </select>
                      {pages.length === 0 && <p className="small muted">No Page showed up. You need a Facebook Page that this login is allowed to manage.</p>}
                    </div>
                  )}
                </div>
                <div style={{ marginTop: 12 }}><button className="primary" type="submit">Save and continue</button></div>
              </form>
            )}

            <details style={{ marginTop: 14 }}>
              <summary>{setupDone ? "Change ad account or Page" : "Connection details"}</summary>
              <dl className="kv" style={{ marginTop: 12 }}>
                <dt>Facebook login</dt><dd>{conn.meta_user_name ?? "Connected"}{conn.token_expires_at && ts === "ok" ? <span className="muted small"> until {when(conn.token_expires_at)}</span> : null}</dd>
                <dt>Ad account</dt><dd>{conn.ad_account_id ? <>{conn.ad_account_name}</> : "Not chosen yet"}</dd>
                <dt>Page</dt><dd>{conn.page_id ? conn.page_name : "Not chosen yet"}</dd>
                <dt>Instagram</dt><dd>{conn.ig_username ? `@${conn.ig_username}` : "Not linked"}</dd>
                <dt>New leads</dt><dd>{conn.webhook_subscribed ? "Facebook sends them as they come in" : "Checked automatically every 15 minutes"}</dd>
              </dl>
              {setupDone && (
                <form action={finishMetaSetupAction} style={{ marginTop: 12 }}>
                  <div className="grid g2">
                    <div>
                      <label htmlFor="ad_account_change">Ad account</label>
                      <select id="ad_account_change" name="ad_account" defaultValue={conn.ad_account_id ?? ""}>
                        {accounts.map((a) => <option key={a.id} value={a.id} disabled={a.account_status !== 1}>{a.name}{a.account_status !== 1 ? " — not active" : ""}</option>)}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="page_change">Facebook Page</label>
                      <select id="page_change" name="page" defaultValue={conn.page_id ?? ""}>
                        {pages.map((p) => <option key={p.id} value={p.id}>{p.name}{p.instagram_business_account ? ` and @${p.instagram_business_account.username ?? "instagram"}` : ""}</option>)}
                      </select>
                    </div>
                  </div>
                  <div style={{ marginTop: 12 }}><button className="primary" type="submit">Use these</button></div>
                </form>
              )}
            </details>

            <div style={{ display: "flex", gap: 10, marginTop: 14, flexWrap: "wrap" }}>
              <form action={refreshMetaAction}><button type="submit">Check again</button></form>
              {env.metaConfigured && <a className="btn" href="/api/meta/connect">Reconnect Facebook</a>}
              <form action={disconnectMetaAction}><button className="danger" type="submit">Disconnect</button></form>
            </div>
          </>
        )}
      </div>

      <div className="card">
        <h2>Weather data</h2>
        <div className="tablewrap"><table>
          <thead><tr><th>Provider</th><th>Status</th><th>Last successful fetch</th><th>Last error</th></tr></thead>
          <tbody>
            {live.length === 0 && <tr><td colSpan={4}><Badge tone="bad">Not connected yet</Badge> No poll has completed. The background worker polls every 5 minutes (it may not be running — see Background jobs below).</td></tr>}
            {live.map((f) => (
              <tr key={f.provider}><td>{label[f.provider] ?? f.provider}</td>
                <td>{f.stale ? <Badge tone="bad">Stale / failing</Badge> : <Badge tone="ok">Working</Badge>}</td>
                <td>{when(f.last_success_at)} <span className="muted small">({ago(f.last_success_at)})</span></td>
                <td className="small">{f.last_error ? <>{f.last_error} <span className="muted">({ago(f.last_error_at)}, {f.consecutive_failures} in a row)</span></> : <span className="muted">none</span>}</td></tr>))}
            {backfill.map((f) => (
              <tr key={f.provider}><td>{label[f.provider] ?? f.provider}</td>
                <td>{f.warning ? <Badge tone="warn">{f.last_success_at ? "Last attempt failed" : "Never completed"}</Badge> : <Badge tone="ok">Complete</Badge>}</td>
                <td>{f.last_success_at ? <>{when(f.last_success_at)} <span className="muted small">({ago(f.last_success_at)}{f.last_report_count != null ? `, ${f.last_report_count.toLocaleString()} report${f.last_report_count === 1 ? "" : "s"} imported` : ""})</span></> : <span className="muted">not completed yet</span>}</td>
                <td className="small">{f.last_error ? <>{f.last_error} <span className="muted">({ago(f.last_error_at)}, {f.consecutive_failures} in a row)</span></> : <span className="muted">none · re-checked daily for late SPC edits (last 3 days)</span>}</td></tr>))}
          </tbody></table></div>
        <p className="small muted">{reports.toLocaleString()} hail report(s) stored · ZIP dataset: {zips.toLocaleString()} ZIPs ({zips >= 30000 ? "loaded" : "NOT loaded yet"}), Census population/housing for {withPop.toLocaleString()} {withPop === 0 && "(Census service unavailable so far; retried automatically — counts shown as “unavailable” until then)"}</p>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <form action={pollNowAction}><button>Poll weather now</button></form>
          <form action={backfillAction} className="filters" style={{ margin: 0 }}><div><select name="days" defaultValue="30">{[7, 30, 90, 180, 365].map((d) => <option key={d} value={d}>{d} days</option>)}</select></div><button>Import SPC history</button></form>
        </div>
      </div>

      <div className="card">
        <h2>Campaign publishing</h2>
        <dl className="kv">
          <dt>Last successful publication</dt><dd>{lastOk ? <>{lastOk.name} · {when(lastOk.published_at)}</> : <span className="muted">none yet</span>}</dd>
          <dt>Last failure</dt><dd>{lastFail ? <>{lastFail.name} · {when(lastFail.updated_at)}<div className="small" style={{ color: "var(--bad)" }}>{lastFail.last_error}</div></> : <span className="muted">none</span>}</dd>
          <dt>Pending campaigns</dt><dd>{pending}</dd>
        </dl>
        <p className="small muted">Publishing is only reported as successful after Meta accepts every object; &quot;live&quot; is only shown once Meta&apos;s own status confirms it.</p>
      </div>

      <div className="card">
        <h2>Background jobs</h2>
        <p className="small">{jobs.length ? jobs.map((j) => `${j.status}: ${j.n}`).join(" · ") : "No jobs have run yet — the worker may not be running."} {dead.length > 0 && <Badge tone="bad">{dead.length} permanently failed</Badge>}</p>
        {dead.map((d, i) => <div key={i} className="small" style={{ color: "var(--bad)" }}>{d.type}: {d.last_error}</div>)}
        <p className="small muted">The worker runs independently of this page (in-process on a long-running server, as <code>npm run worker</code>, or via the cron endpoint), so automation doesn&apos;t need a browser open.</p>
      </div>

      <details className="card">
        <summary>Meta developer setup guide (for the operator)</summary>
        <ol>
          <li>Create an app at <a href="https://developers.facebook.com/apps">developers.facebook.com/apps</a> (type <em>Business</em>) and add the <em>Facebook Login for Business</em> / <em>Facebook Login</em> and <em>Marketing API</em> products.</li>
          <li>Valid OAuth Redirect URI: <code>{redirectUri()}</code></li>
          <li>Set <code>META_APP_ID</code>, <code>META_APP_SECRET</code>, <code>META_WEBHOOK_VERIFY_TOKEN</code> (any random string) and <code>APP_URL</code> in the server environment.</li>
          <li>Webhooks → <em>Page</em> object → callback URL <code>{webhookUrl}</code>, verify token = your <code>META_WEBHOOK_VERIFY_TOKEN</code>, subscribe to field <code>leadgen</code>.</li>
          <li>Permissions requested: <code>{META_SCOPES.join(", ")}</code>. In development mode these work for people with a role on the app. To serve other businesses, complete <strong>App Review / Advanced Access</strong> for <code>ads_management</code>, <code>ads_read</code>, <code>leads_retrieval</code>, <code>pages_manage_ads</code>, <code>pages_read_engagement</code> and <code>business_management</code>, plus Business Verification.</li>
          <li>Each shop connects with a Facebook user who can manage the ad account and Page, the Page must have a payment-enabled ad account, and Instagram placements need an Instagram professional account linked to the Page.</li>
        </ol>
      </details>
    </>
  );
}
