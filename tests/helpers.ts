import { vi } from "vitest";
import { hashPassword } from "@/lib/crypto";
import { openDb, setDbForTests, type Db } from "@/lib/db";
import { encryptSecret } from "@/lib/crypto";
import { createShopWithOwner } from "@/lib/shops";
import { upsertZips } from "@/lib/zip/import";
import type { NormalizedReport } from "@/lib/weather/types";
import { estimateImpactRadiusMi } from "@/lib/weather/types";
import { circlePolygon } from "@/lib/geo";

/** Fresh in-memory database (TEST DATA ONLY) installed as the process singleton. */
export async function testDb(): Promise<Db> {
  const db = await openDb({ memory: true });
  setDbForTests(db);
  return db;
}

export async function makeShop(db: Db, name: string, lat: number, lon: number, opts: { settings?: Record<string, unknown> } = {}) {
  const email = `${name.toLowerCase().replace(/\W+/g, "")}@test.local`;
  const r = await createShopWithOwner(db, { email, passwordHash: await hashPassword("test-password-123"), shopName: name, lat, lon, phone: "555-0100", website: "https://example.test", state: "TX", city: "Testville", zip: "75001", address: "1 Test St" });
  for (const [k, v] of Object.entries(opts.settings ?? {})) {
    await db.query(`UPDATE shop_settings SET ${k}=$2 WHERE shop_id=$1`, [r.shopId, typeof v === "object" ? JSON.stringify(v) : v]);
  }
  return r;
}

/** Synthetic ZIP rows around a point (TEST DATA). Spacing in degrees. */
export async function seedZips(db: Db, rows: { zip: string; lat: number; lon: number; sqmi?: number; city?: string }[]) {
  await upsertZips(db, rows.map((r) => ({ zip: r.zip, city: r.city ?? "Testville", state: "TX", lat: r.lat, lon: r.lon, sqmi: r.sqmi ?? 12 })));
}

export function report(p: Partial<NormalizedReport> & { lat: number; lon: number; sizeIn: number }): NormalizedReport {
  const occurredAt = p.occurredAt ?? new Date(Date.now() - 3600_000);
  return {
    dedupeKey: p.dedupeKey ?? `test:${p.lat}:${p.lon}:${occurredAt.getTime()}`,
    source: "spc", classification: "confirmed", city: "Testville", state: "TX", county: null, occurredAt,
    impactRadiusMi: estimateImpactRadiusMi(p.sizeIn), polygon: null, externalId: null, comments: null, expiresAt: null, ...p,
  };
}

/** Cache a boundary polygon so tests never hit the network. */
export async function cacheBoundary(db: Db, zip: string, lat: number, lon: number, radiusMi: number) {
  await db.query("INSERT INTO zip_boundaries (zip, geojson, source) VALUES ($1,$2,'census_tiger') ON CONFLICT DO NOTHING", [zip, JSON.stringify(circlePolygon(lat, lon, radiusMi).geometry)]);
}

/** Give a shop a fully configured (fake) Meta connection. Tokens are encrypted exactly like production. */
export async function connectMeta(db: Db, shopId: string, over: Partial<{ ig: boolean; permissions: string[]; expires: Date | null }> = {}) {
  const perms = over.permissions ?? ["ads_management", "ads_read", "pages_show_list", "pages_read_engagement", "leads_retrieval", "pages_manage_ads", "business_management"];
  await db.query(
    `INSERT INTO meta_connections (shop_id, meta_user_id, meta_user_name, user_token_enc, token_expires_at, granted_permissions, status,
       ad_account_id, ad_account_name, ad_account_currency, page_id, page_name, page_token_enc, ig_user_id, ig_username)
     VALUES ($1,'u1','Test User',$2,$3,$4::text[],'connected','act_111','Test Account','USD','page_222','Test Page',$5,$6,$7)`,
    [shopId, encryptSecret("USER_TOKEN"), (over.expires === undefined ? new Date(Date.now() + 40 * 86400_000) : over.expires)?.toISOString() ?? null, perms, encryptSecret("PAGE_TOKEN"), over.ig === false ? null : "ig_333", over.ig === false ? null : "testshop_ig"],
  );
}

// ------------------------------------------------------------------ fake Meta Graph API (tests only)

export interface FakeMeta {
  calls: { method: string; path: string; params: Record<string, string> }[];
  state: { campaigns: Record<string, Record<string, string>>; adsets: Record<string, Record<string, string>>; ads: Record<string, Record<string, string>>; forms: Record<string, string>; images: number };
  unsupportedZips: Set<string>;
  failNext: (match: RegExp, error: { code: number; message: string; status?: number; is_transient?: boolean; subcode?: number }) => void;
  effective: { campaign: string; ads: string };
  insights: Record<string, unknown>[];
  leads: Record<string, Record<string, unknown>>;
  restore: () => void;
}

export function installFakeMeta(): FakeMeta {
  const fake: FakeMeta = {
    calls: [], state: { campaigns: {}, adsets: {}, ads: {}, forms: {}, images: 0 }, unsupportedZips: new Set(),
    failNext: (m, e) => failures.push({ m, e }), effective: { campaign: "ACTIVE", ads: "ACTIVE" }, insights: [], leads: {}, restore: () => {},
  };
  const failures: { m: RegExp; e: { code: number; message: string; status?: number; is_transient?: boolean; subcode?: number } }[] = [];
  let seq = 1000;
  const id = (p: string) => `${p}_${++seq}`;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const orig = globalThis.fetch;

  const handler = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== "graph.facebook.com") throw new Error(`Unexpected network call in test: ${url.href}`);
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.pathname.replace(/^\/v[\d.]+\//, "");
    const params: Record<string, string> = {};
    url.searchParams.forEach((v, k) => (params[k] = v));
    if (init?.body) new URLSearchParams(String(init.body)).forEach((v, k) => (params[k] = v));
    fake.calls.push({ method, path, params });
    if (!params.access_token && !path.startsWith("oauth")) return json({ error: { message: "no token", code: 190 } }, 401);

    const fi = failures.findIndex((f) => f.m.test(`${method} ${path}`));
    if (fi >= 0) {
      const { e } = failures.splice(fi, 1)[0];
      return json({ error: { message: e.message, code: e.code, error_subcode: e.subcode, is_transient: e.is_transient, fbtrace_id: "x" } }, e.status ?? 400);
    }

    if (path === "search") {
      const z = params.q;
      return json({ data: fake.unsupportedZips.has(z) ? [] : [{ key: `US:${z}`, name: z, type: "zip", country_code: "US" }] });
    }
    if (path === "oauth/access_token") return json({ access_token: "LONG_TOKEN", expires_in: 5184000 });
    if (path === "me") return json({ id: "u1", name: "Test User" });
    if (path === "me/permissions") return json({ data: [{ permission: "ads_management", status: "granted" }, { permission: "ads_read", status: "granted" }, { permission: "leads_retrieval", status: "declined" }] });
    if (path === "me/adaccounts") return json({ data: [{ id: "act_111", account_id: "111", name: "Test Account", currency: "USD", account_status: 1 }] });
    if (path === "me/accounts") return json({ data: [{ id: "page_222", name: "Test Page", access_token: "PAGE_TOKEN", instagram_business_account: { id: "ig_333", username: "testshop_ig" } }] });
    let m: RegExpMatchArray | null;
    if ((m = path.match(/^(page_\d+)\/subscribed_apps$/))) return json({ success: true });
    if ((m = path.match(/^(page_\d+)\/leadgen_forms$/))) {
      if (method === "POST") { const fid = id("form"); fake.state.forms[fid] = params.name; return json({ id: fid }); }
      return json({ data: Object.entries(fake.state.forms).map(([i, name]) => ({ id: i, name })) });
    }
    if ((m = path.match(/^(act_\d+)\/campaigns$/))) {
      if (method === "POST") { const cid = id("camp"); fake.state.campaigns[cid] = { ...params }; return json({ id: cid }); }
      const needle = (JSON.parse(params.filtering || "[]")[0]?.value as string) || "";
      return json({ data: Object.entries(fake.state.campaigns).filter(([, c]) => c.name?.includes(needle)).map(([i, c]) => ({ id: i, name: c.name })) });
    }
    if ((m = path.match(/^act_\d+\/adimages$/))) { fake.state.images++; return json({ images: { bytes: { hash: `hash${fake.state.images}` } } }); }
    if ((m = path.match(/^act_\d+\/adsets$/))) { const sid = id("adset"); fake.state.adsets[sid] = { ...params }; return json({ id: sid }); }
    if ((m = path.match(/^(camp_\d+)\/adsets$/))) return json({ data: Object.entries(fake.state.adsets).filter(([, a]) => a.campaign_id === m![1]).map(([i, a]) => ({ id: i, name: a.name, status: a.status, effective_status: fake.effective.campaign })) });
    if ((m = path.match(/^act_\d+\/adcreatives$/))) return json({ id: id("creative") });
    if ((m = path.match(/^act_\d+\/ads$/))) { const aid = id("ad"); fake.state.ads[aid] = { ...params }; return json({ id: aid }); }
    if ((m = path.match(/^(adset_\d+)\/ads$/))) return json({ data: Object.entries(fake.state.ads).filter(([, a]) => a.adset_id === m![1]).map(([i, a]) => ({ id: i, name: a.name })) });
    if ((m = path.match(/^(camp_\d+)\/ads$/))) {
      const sets = Object.entries(fake.state.adsets).filter(([, a]) => a.campaign_id === m![1]).map(([i]) => i);
      return json({ data: Object.entries(fake.state.ads).filter(([, a]) => sets.includes(a.adset_id)).map(([i, a]) => ({ id: i, status: a.status, effective_status: fake.effective.ads })) });
    }
    if ((m = path.match(/^(camp_\d+)\/insights$/))) return json({ data: fake.insights });
    if ((m = path.match(/^(camp_\d+)$/))) {
      if (method === "POST") { fake.state.campaigns[m[1]].status = params.status; return json({ success: true }); }
      return json({ status: fake.state.campaigns[m[1]]?.status, effective_status: fake.effective.campaign });
    }
    if ((m = path.match(/^(adset_\d+|ad_\d+)$/)) && method === "POST") {
      const bucket = m[1].startsWith("adset") ? fake.state.adsets : fake.state.ads;
      bucket[m[1]].status = params.status; return json({ success: true });
    }
    if ((m = path.match(/^(lead_\w+)$/))) return json(fake.leads[m[1]] ?? { error: { message: "not found", code: 100 } });
    if (path === "me/permissions" && method === "DELETE") return json({ success: true });
    return json({ error: { message: `fake meta: unhandled ${method} ${path}`, code: 100 } }, 400);
  };
  globalThis.fetch = handler as typeof fetch;
  fake.restore = () => { globalThis.fetch = orig; };
  return fake;
}

/** Make any accidental real network call fail loudly in tests that don't expect network. */
export function blockNetwork() {
  const orig = globalThis.fetch;
  globalThis.fetch = vi.fn(async (input: unknown) => { throw new Error(`Network blocked in test: ${String(input)}`); }) as unknown as typeof fetch;
  return () => { globalThis.fetch = orig; };
}
