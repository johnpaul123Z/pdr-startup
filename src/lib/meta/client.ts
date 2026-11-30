import { appSecretProof } from "../crypto";
import { env } from "../env";
import { logApiCall } from "../log";

export class MetaApiError extends Error {
  constructor(
    message: string,
    public readonly info: {
      status: number;
      code?: number;
      subcode?: number;
      type?: string;
      userTitle?: string;
      userMessage?: string;
      fbtraceId?: string;
      transient?: boolean;
      path: string;
    },
  ) {
    super(message);
    this.name = "MetaApiError";
  }
  /** Token expired / revoked / permission removed: user must reconnect. */
  get isAuthError() {
    const c = this.info.code;
    return c === 190 || c === 102 || c === 10 || (c != null && c >= 200 && c <= 299);
  }
  /** Rate limit / temporary failure: safe to retry later. */
  get isRetryable() {
    const c = this.info.code;
    return Boolean(this.info.transient) || this.info.status >= 500 || c === 1 || c === 2 || c === 4 || c === 17 || c === 32 || c === 341 || c === 613 || c === 80004;
  }
  /** Human-readable explanation for dashboards (prefers Meta's own user-facing text). */
  get display() {
    const i = this.info;
    return [i.userTitle, i.userMessage || this.message].filter(Boolean).join(": ") + (i.code ? ` (Meta error ${i.code}${i.subcode ? "/" + i.subcode : ""})` : "");
  }
}

type Params = Record<string, string | number | boolean | object | undefined | null>;

export interface GraphOpts {
  token?: string;
  method?: "GET" | "POST" | "DELETE";
  params?: Params;
  shopId?: string | null;
  /** Skip appsecret_proof (used only for the OAuth code exchange). */
  noProof?: boolean;
}

const serialize = (v: unknown) => (typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v));

function encode(params: Params): URLSearchParams {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) sp.set(k, serialize(v));
  return sp;
}

/** Single Graph API call. GET uses the query string, POST/DELETE use a form body. */
export async function graph<T = Record<string, unknown>>(path: string, o: GraphOpts = {}): Promise<T> {
  const method = o.method ?? "GET";
  const params: Params = { ...(o.params ?? {}) };
  if (o.token) {
    params.access_token = o.token;
    if (env.metaAppSecret && !o.noProof) params.appsecret_proof = appSecretProof(o.token, env.metaAppSecret);
  }
  const base = `https://graph.facebook.com/${env.metaApiVersion}/${path.replace(/^\//, "")}`;
  const started = Date.now();
  const sp = encode(params);
  let res: Response;
  try {
    res = await fetch(method === "GET" ? `${base}?${sp}` : base, {
      method,
      headers: method === "GET" ? undefined : { "Content-Type": "application/x-www-form-urlencoded" },
      body: method === "GET" ? undefined : sp,
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    await logApiCall({ provider: "meta", method, endpoint: path, ok: false, durationMs: Date.now() - started, error: String(e), shopId: o.shopId });
    throw new MetaApiError(`Network error calling Meta: ${String(e)}`, { status: 0, transient: true, path });
  }
  const json = (await res.json().catch(() => ({}))) as { error?: Record<string, unknown> } & Record<string, unknown>;
  const err = json.error as
    | { message?: string; type?: string; code?: number; error_subcode?: number; error_user_title?: string; error_user_msg?: string; fbtrace_id?: string; is_transient?: boolean }
    | undefined;
  await logApiCall({
    provider: "meta", method, endpoint: path, status: res.status, ok: res.ok && !err, durationMs: Date.now() - started,
    error: err ? `${err.code ?? ""}/${err.error_subcode ?? ""} ${err.message ?? ""}`.slice(0, 500) : undefined, shopId: o.shopId,
  });
  if (!res.ok || err) {
    throw new MetaApiError(err?.message || `Meta HTTP ${res.status}`, {
      status: res.status, code: err?.code, subcode: err?.error_subcode, type: err?.type, userTitle: err?.error_user_title,
      userMessage: err?.error_user_msg, fbtraceId: err?.fbtrace_id, transient: err?.is_transient, path,
    });
  }
  return json as T;
}

/** Follow `paging.next` for list endpoints (bounded). */
export async function graphAll<T>(path: string, o: GraphOpts = {}, maxPages = 10): Promise<T[]> {
  const out: T[] = [];
  let res = await graph<{ data?: T[]; paging?: { cursors?: { after?: string }; next?: string } }>(path, o);
  out.push(...(res.data ?? []));
  for (let i = 1; i < maxPages && res.paging?.next && res.paging.cursors?.after; i++) {
    res = await graph(path, { ...o, params: { ...(o.params ?? {}), after: res.paging.cursors.after } });
    out.push(...(res.data ?? []));
  }
  return out;
}

export function requireMetaConfig() {
  if (!env.metaConfigured) throw new Error("Meta app is not configured: set META_APP_ID and META_APP_SECRET.");
}
