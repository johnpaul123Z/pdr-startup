import { backfillAction, disconnectMetaAction, finishMetaSetupAction, pollNowAction, refreshMetaAction } from "../actions";
import { Badge, Flash, type SP } from "@/components/ui";
import { requireSession } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { env } from "@/lib/env";
import { ago, when } from "@/lib/fmt";
import { MetaApiError } from "@/lib/meta/client";
import { getConnection, listAdAccounts, listPages, getTokens, missingPermissions, tokenState, type MetaAdAccount, type MetaPage } from "@/lib/meta/connection";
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
  const label: Record<string, string> = { spc: "NOAA SPC storm reports (confirmed hail)", nws: "NWS Severe Thunderstorm Warnings (radar-indicated)", spc_archive: "Historical backfill (SPC archive)" };
  const live = fresh.filter((f) => f.kind === "live");
  const backfill = fresh.filter((f) => f.kind === "backfill");

  return (
    <>
      <div className="pagehead"><div><h1>Integrations</h1><div className="muted">Connect Facebook and Instagram, then Stormroute can publish ads for this shop.</div></div></div>
      <Flash sp={searchParams} />

      <div className="card">
        <h2>Facebook and Instagram</h2>
        {!env.metaConfigured ? (
          <p>Facebook login is not turned on yet.</p>
        ) : !conn || !facebookReady ? (
          <>
            <p>Continue with the Facebook account that manages your shop&apos;s Page and ads. Instagram is linked automatically when the Page has a professional Instagram account.</p>
            <ol className="steps-plain">
              <li>Continue with Facebook. Stormroute never sees your password.</li>
              <li>If you have more than one ad account or Page, you choose them on the next screen.</li>
            </ol>
            {conn && conn.status !== "connected" && <div className="notice">Facebook needs to be connected again{conn.last_error ? `: ${conn.last_error}` : "."}</div>}
            {ts === "expired" && <div className="notice">The Facebook login expired. Connect again to keep publishing ads.</div>}
            <a className="btn primary" href="/api/meta/connect">{conn ? "Reconnect Facebook" : "Continue with Facebook"}</a>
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
                Facebook did not allow Stormroute to {missing.map((p) => permLabel[p] ?? "finish connecting").join(", ")}.
                Reconnect and accept every permission.
              </div>
            )}
            {ts === "expiring" && <div className="notice">This Facebook login expires {when(conn.token_expires_at)}. Reconnect before then so ads are not interrupted.</div>}
            {!conn.ig_user_id && pageReady && (
              <div className="notice">
                Instagram is linked automatically when <strong>{conn.page_name}</strong> has a professional Instagram account. Link one in Facebook, then click Check again.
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
              <a className="btn" href="/api/meta/connect">Reconnect Facebook</a>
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
            {live.length === 0 && <tr><td colSpan={4}><Badge tone="bad">Not connected yet</Badge> No poll has completed yet. Weather is checked about every 5 minutes.</td></tr>}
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
    </>
  );
}
