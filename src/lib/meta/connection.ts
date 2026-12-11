import type { Db, Queryable, Row } from "../db";
import { decryptSecret, encryptSecret, randomToken } from "../crypto";
import { env, META_SCOPES } from "../env";
import { graph, graphAll, MetaApiError, requireMetaConfig } from "./client";

/** Permissions Stormroute cannot operate without. */
export const REQUIRED_PERMISSIONS = ["ads_management", "ads_read", "pages_show_list", "pages_read_engagement", "leads_retrieval", "pages_manage_ads"] as const;

export const redirectUri = () => `${env.appUrl}/api/meta/callback`;

export function buildLoginUrl(state: string): string {
  requireMetaConfig();
  const p = new URLSearchParams({
    client_id: env.metaAppId,
    redirect_uri: redirectUri(),
    state,
    response_type: "code",
    scope: META_SCOPES.join(","),
  });
  return `https://www.facebook.com/${env.metaApiVersion}/dialog/oauth?${p}`;
}

/** One-time, user-bound, 10-minute OAuth state (CSRF protection for the callback). */
export async function createOAuthState(q: Queryable, shopId: string, userId: string): Promise<string> {
  const state = randomToken(24);
  await q.query(
    "INSERT INTO meta_oauth_states (state, shop_id, user_id, expires_at) VALUES ($1,$2,$3, now() + interval '10 minutes')",
    [state, shopId, userId],
  );
  await q.query("DELETE FROM meta_oauth_states WHERE expires_at < now()");
  return state;
}

/** Validates AND burns the state. Must match the logged-in user and be unexpired. */
export async function consumeOAuthState(q: Queryable, state: string | null, userId: string): Promise<{ shopId: string } | null> {
  if (!state) return null;
  const rows = await q.query<{ shop_id: string; user_id: string; expires_at: Date }>(
    "DELETE FROM meta_oauth_states WHERE state=$1 RETURNING shop_id, user_id, expires_at",
    [state],
  );
  const r = rows[0];
  if (!r || r.user_id !== userId || new Date(r.expires_at).getTime() < Date.now()) return null;
  return { shopId: r.shop_id };
}

export async function exchangeCodeForToken(code: string): Promise<{ token: string; expiresAt: Date | null }> {
  requireMetaConfig();
  const short = await graph<{ access_token: string }>("oauth/access_token", {
    noProof: true,
    params: { client_id: env.metaAppId, client_secret: env.metaAppSecret, redirect_uri: redirectUri(), code },
  });
  const long = await graph<{ access_token: string; expires_in?: number }>("oauth/access_token", {
    noProof: true,
    params: { grant_type: "fb_exchange_token", client_id: env.metaAppId, client_secret: env.metaAppSecret, fb_exchange_token: short.access_token },
  });
  return { token: long.access_token, expiresAt: long.expires_in ? new Date(Date.now() + long.expires_in * 1000) : null };
}

export interface MetaAdAccount { id: string; account_id: string; name: string; currency: string; account_status: number; disable_reason?: number }
export interface MetaPage { id: string; name: string; access_token?: string; instagram_business_account?: { id: string; username?: string }; tasks?: string[] }

export const listAdAccounts = (token: string) =>
  graphAll<MetaAdAccount>("me/adaccounts", { token, params: { fields: "id,account_id,name,currency,account_status,disable_reason", limit: 100 } });

export const listPages = (token: string) =>
  graphAll<MetaPage>("me/accounts", { token, params: { fields: "id,name,access_token,tasks,instagram_business_account{id,username}", limit: 100 } });

export async function fetchPermissions(token: string): Promise<{ granted: string[]; declined: string[] }> {
  const rows = await graphAll<{ permission: string; status: string }>("me/permissions", { token });
  return {
    granted: rows.filter((r) => r.status === "granted").map((r) => r.permission),
    declined: rows.filter((r) => r.status !== "granted").map((r) => r.permission),
  };
}

/** Persist a fresh OAuth login. Clears any previous account/page selection (user picks again). */
export async function saveConnection(q: Queryable, shopId: string, token: string, expiresAt: Date | null) {
  const me = await graph<{ id: string; name?: string }>("me", { token, params: { fields: "id,name" } });
  const perms = await fetchPermissions(token);
  await q.query(
    `INSERT INTO meta_connections (shop_id, meta_user_id, meta_user_name, user_token_enc, token_expires_at, granted_permissions, declined_permissions, status, last_checked_at, last_error)
     VALUES ($1,$2,$3,$4,$5,$6::text[],$7::text[],'connected', now(), NULL)
     ON CONFLICT (shop_id) DO UPDATE SET meta_user_id=EXCLUDED.meta_user_id, meta_user_name=EXCLUDED.meta_user_name,
       user_token_enc=EXCLUDED.user_token_enc, token_expires_at=EXCLUDED.token_expires_at,
       granted_permissions=EXCLUDED.granted_permissions, declined_permissions=EXCLUDED.declined_permissions,
       status='connected', last_checked_at=now(), last_error=NULL,
       ad_account_id=NULL, ad_account_name=NULL, ad_account_currency=NULL, page_id=NULL, page_name=NULL, page_token_enc=NULL,
       ig_user_id=NULL, ig_username=NULL, webhook_subscribed=false, connected_at=now()`,
    [shopId, me.id, me.name ?? null, encryptSecret(token), expiresAt?.toISOString() ?? null, perms.granted, perms.declined],
  );
  return perms;
}

export interface Connection extends Row {
  shop_id: string;
  status: string;
  token_expires_at: Date | null;
  granted_permissions: string[];
  declined_permissions: string[];
  ad_account_id: string | null;
  ad_account_name: string | null;
  ad_account_currency: string | null;
  page_id: string | null;
  page_name: string | null;
  ig_user_id: string | null;
  ig_username: string | null;
  webhook_subscribed: boolean;
  last_checked_at: Date | null;
  last_error: string | null;
  meta_user_name: string | null;
}

/** Safe-to-render connection summary (never includes token columns). */
export async function getConnection(q: Queryable, shopId: string): Promise<Connection | null> {
  return (
    (await q.query<Connection>(
      `SELECT shop_id, status, token_expires_at, granted_permissions, declined_permissions, ad_account_id, ad_account_name, ad_account_currency,
              page_id, page_name, ig_user_id, ig_username, webhook_subscribed, last_checked_at, last_error, meta_user_name
       FROM meta_connections WHERE shop_id=$1`,
      [shopId],
    ))[0] ?? null
  );
}

/** Server-only: decrypted tokens for API calls. */
export async function getTokens(q: Queryable, shopId: string): Promise<{ userToken: string; pageToken: string | null } | null> {
  const r = (await q.query<{ user_token_enc: string; page_token_enc: string | null }>(
    "SELECT user_token_enc, page_token_enc FROM meta_connections WHERE shop_id=$1 AND status='connected'",
    [shopId],
  ))[0];
  if (!r) return null;
  return { userToken: decryptSecret(r.user_token_enc), pageToken: r.page_token_enc ? decryptSecret(r.page_token_enc) : null };
}

export async function markNeedsReauth(q: Queryable, shopId: string, error: string) {
  await q.query("UPDATE meta_connections SET status='needs_reauth', last_error=$2, last_checked_at=now() WHERE shop_id=$1", [shopId, error.slice(0, 500)]);
}

/** The one active ad account, when the shop doesn't have a real choice to make. */
export function soleActiveAdAccount(accounts: MetaAdAccount[]): MetaAdAccount | null {
  const active = accounts.filter((a) => a.account_status === 1);
  return active.length === 1 ? active[0] : null;
}

/** The one Page this user can manage, when there isn't a real choice. */
export function soleManageablePage(pages: MetaPage[]): MetaPage | null {
  const usable = pages.filter((p) => p.access_token);
  return usable.length === 1 ? usable[0] : null;
}

/**
 * After Facebook login, fill in the ad account and Page when there is only one usable option.
 * Several accounts or Pages are left for the shop to choose. Never widens access.
 */
export async function autoSelectConnection(db: Db, shopId: string): Promise<{ adAccount: boolean; page: boolean; warning?: string }> {
  const t = await getTokens(db, shopId);
  if (!t) return { adAccount: false, page: false };
  const [accounts, pages] = await Promise.all([listAdAccounts(t.userToken), listPages(t.userToken)]);
  const account = soleActiveAdAccount(accounts);
  const page = soleManageablePage(pages);
  let warning: string | undefined;
  if (account) await selectAdAccount(db, shopId, account.id);
  if (page) warning = (await selectPage(db, shopId, page.id)).warning;
  return { adAccount: Boolean(account), page: Boolean(page), warning };
}

/** Select the ad account the shop will advertise from; verifies it belongs to the connected user and is active. */
export async function selectAdAccount(q: Queryable, shopId: string, accountId: string): Promise<void> {
  const t = await getTokens(q, shopId);
  if (!t) throw new Error("Meta is not connected");
  const accounts = await listAdAccounts(t.userToken);
  const acc = accounts.find((a) => a.id === accountId || a.account_id === accountId);
  if (!acc) throw new Error("That ad account is not available to the connected Facebook user.");
  if (acc.account_status !== 1) throw new Error(`Ad account "${acc.name}" is not active (Meta status ${acc.account_status}). Resolve it in Meta Business Manager first.`);
  await q.query(
    "UPDATE meta_connections SET ad_account_id=$2, ad_account_name=$3, ad_account_currency=$4 WHERE shop_id=$1",
    [shopId, acc.id, acc.name, acc.currency],
  );
}

/** Select the Facebook Page (+ linked Instagram professional account) and subscribe the app to lead webhooks. */
export async function selectPage(q: Queryable, shopId: string, pageId: string): Promise<{ webhook: boolean; warning?: string }> {
  const t = await getTokens(q, shopId);
  if (!t) throw new Error("Meta is not connected");
  const pages = await listPages(t.userToken);
  const page = pages.find((p) => p.id === pageId);
  if (!page?.access_token) throw new Error("That Page is not available, or you lack the permissions to manage ads/leads for it.");
  let webhook = false;
  let warning: string | undefined;
  try {
    await graph(`${page.id}/subscribed_apps`, { method: "POST", token: page.access_token, params: { subscribed_fields: "leadgen" } });
    webhook = true;
  } catch (e) {
    warning = `Could not subscribe to lead webhooks (${e instanceof MetaApiError ? e.display : String(e)}). Leads will still be pulled by the periodic sync.`;
  }
  await q.query(
    `UPDATE meta_connections SET page_id=$2, page_name=$3, page_token_enc=$4, ig_user_id=$5, ig_username=$6, webhook_subscribed=$7 WHERE shop_id=$1`,
    [shopId, page.id, page.name, encryptSecret(page.access_token), page.instagram_business_account?.id ?? null, page.instagram_business_account?.username ?? null, webhook],
  );
  return { webhook, warning };
}

/** Re-check token validity and permissions; flags the connection if Meta rejects the token. */
export async function refreshConnectionStatus(q: Queryable, shopId: string): Promise<void> {
  const t = await getTokens(q, shopId);
  if (!t) return;
  try {
    const perms = await fetchPermissions(t.userToken);
    await q.query(
      "UPDATE meta_connections SET granted_permissions=$2::text[], declined_permissions=$3::text[], last_checked_at=now(), last_error=NULL WHERE shop_id=$1",
      [shopId, perms.granted, perms.declined],
    );
  } catch (e) {
    if (e instanceof MetaApiError && e.isAuthError) await markNeedsReauth(q, shopId, e.display);
    else throw e;
  }
}

export async function disconnect(db: Db, shopId: string): Promise<void> {
  const t = await getTokens(db, shopId);
  if (t) {
    // Best effort: revoke the app's permissions on Meta's side too.
    await graph("me/permissions", { method: "DELETE", token: t.userToken, shopId }).catch(() => {});
  }
  await db.query("DELETE FROM meta_connections WHERE shop_id=$1", [shopId]);
}

export function missingPermissions(c: Pick<Connection, "granted_permissions">): string[] {
  return REQUIRED_PERMISSIONS.filter((p) => !c.granted_permissions.includes(p));
}

export function tokenState(c: Pick<Connection, "status" | "token_expires_at">): "ok" | "expiring" | "expired" | "needs_reauth" {
  if (c.status !== "connected") return "needs_reauth";
  if (!c.token_expires_at) return "ok";
  const ms = new Date(c.token_expires_at).getTime() - Date.now();
  if (ms <= 0) return "expired";
  return ms < 7 * 86400_000 ? "expiring" : "ok";
}
