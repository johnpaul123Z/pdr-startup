import { z } from "zod";
import { getDb, type Db, type Queryable, type Row } from "./db";
import { RADIUS_OPTIONS } from "./geo";

export interface ShopSettings {
  shop_id: string;
  monitoring_enabled: boolean;
  min_hail_in: number;
  max_distance_mi: number;
  service_radius_mi: number;
  allow_radar_indicated: boolean;
  daily_budget_cents: number;
  per_storm_budget_cents: number;
  monthly_budget_cents: number;
  max_active_campaigns: number;
  campaign_duration_days: number;
  facebook_enabled: boolean;
  instagram_enabled: boolean;
  facebook_pct: number;
  placements: Placements;
  auto_launch: boolean;
  require_approval: boolean;
  auto_launch_authorized_at: string | null;
  auto_launch_limits: AuthorizedLimits | null;
  cooldown_hours: number;
  pause_on_budget_limit: boolean;
}

export type Placements = { fb_feed: boolean; fb_story: boolean; ig_feed: boolean; ig_story: boolean; ig_reels: boolean };
export interface AuthorizedLimits {
  daily_budget_cents: number;
  per_storm_budget_cents: number;
  monthly_budget_cents: number;
  max_active_campaigns: number;
  campaign_duration_days: number;
}

export interface Shop {
  id: string;
  name: string;
  slug: string;
  address: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  lat: number | null;
  lon: number | null;
  phone: string | null;
  website: string | null;
  privacy_url: string | null;
  logo_asset_id: string | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  subscription_status: string;
  subscription_current_period_end: string | null;
}

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "shop";

export async function createShopWithOwner(
  db: Db,
  input: { email: string; passwordHash: string; shopName: string; address?: string; city?: string; state?: string; zip?: string; lat: number; lon: number; phone?: string; website?: string },
): Promise<{ shopId: string; userId: string }> {
  return db.tx(async (q) => {
    const slug = `${slugify(input.shopName)}-${Math.random().toString(36).slice(2, 6)}`;
    const [shop] = await q.query<{ id: string }>(
      `INSERT INTO shops (name, slug, address, city, state, zip, lat, lon, phone, website)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [input.shopName, slug, input.address ?? null, input.city ?? null, input.state ?? null, input.zip ?? null, input.lat, input.lon, input.phone ?? null, input.website ?? null],
    );
    await q.query("INSERT INTO shop_settings (shop_id) VALUES ($1)", [shop.id]);
    const [user] = await q.query<{ id: string }>(
      "INSERT INTO users (email, password_hash, shop_id, role) VALUES ($1,$2,$3,'owner') RETURNING id",
      [input.email.toLowerCase(), input.passwordHash, shop.id],
    );
    return { shopId: shop.id, userId: user.id };
  });
}

export async function getShop(q: Queryable, shopId: string): Promise<Shop | null> {
  return ((await q.query<Shop>("SELECT * FROM shops WHERE id=$1", [shopId]))[0]) ?? null;
}

export async function getSettings(q: Queryable, shopId: string): Promise<ShopSettings> {
  const r = (await q.query<ShopSettings>("SELECT * FROM shop_settings WHERE shop_id=$1", [shopId]))[0];
  if (!r) throw new Error("Shop settings missing");
  return r;
}

const money = z.coerce.number().min(0).max(1_000_000).transform((v) => Math.round(v * 100));
const radius = z.coerce.number().refine((v) => (RADIUS_OPTIONS as readonly number[]).includes(v), "Choose 5, 10, 25, 50 or 100 miles");

export const settingsInput = z.object({
  monitoring_enabled: z.boolean(),
  min_hail_in: z.coerce.number().min(0.5).max(4),
  max_distance_mi: radius,
  service_radius_mi: radius,
  allow_radar_indicated: z.boolean(),
  daily_budget: money,
  per_storm_budget: money,
  monthly_budget: money,
  max_active_campaigns: z.coerce.number().int().min(1).max(20),
  campaign_duration_days: z.coerce.number().int().min(1).max(30),
  facebook_enabled: z.boolean(),
  instagram_enabled: z.boolean(),
  facebook_pct: z.coerce.number().int().min(0).max(100),
  placements: z.object({ fb_feed: z.boolean(), fb_story: z.boolean(), ig_feed: z.boolean(), ig_story: z.boolean(), ig_reels: z.boolean() }),
  auto_launch: z.boolean(),
  require_approval: z.boolean(),
  authorize_auto_launch: z.boolean(),
  cooldown_hours: z.coerce.number().int().min(0).max(720),
  pause_on_budget_limit: z.boolean(),
});

export type SettingsInput = z.input<typeof settingsInput>;

export type SettingsResult = { ok: true } | { ok: false; error: string };

/** Validate and persist settings. Auto-launch can only be enabled with explicit authorization of the limits. */
export async function saveSettings(q: Queryable, shopId: string, userId: string, raw: SettingsInput): Promise<SettingsResult> {
  const parsed = settingsInput.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid settings" };
  const v = parsed.data;
  if (!v.facebook_enabled && !v.instagram_enabled) return { ok: false, error: "Enable at least one platform (Facebook or Instagram)." };
  if (v.per_storm_budget > v.monthly_budget) return { ok: false, error: "Per-storm budget cannot exceed the monthly budget." };
  if (v.daily_budget > v.monthly_budget) return { ok: false, error: "Daily budget cannot exceed the monthly budget." };
  if (v.auto_launch && v.require_approval) return { ok: false, error: "Turn off \"manual approval required\" to launch automatically, or turn off automatic launch." };

  const current = await getSettings(q, shopId);
  const limits: AuthorizedLimits = {
    daily_budget_cents: v.daily_budget,
    per_storm_budget_cents: v.per_storm_budget,
    monthly_budget_cents: v.monthly_budget,
    max_active_campaigns: v.max_active_campaigns,
    campaign_duration_days: v.campaign_duration_days,
  };
  let authorizedAt: string | null = current.auto_launch_authorized_at;
  let authorizedLimits: AuthorizedLimits | null = current.auto_launch_limits;
  let autoLaunch = v.auto_launch;
  if (v.auto_launch) {
    if (v.authorize_auto_launch) {
      authorizedAt = new Date().toISOString();
      authorizedLimits = limits;
    } else if (!authorizedAt || !authorizedLimits || exceedsLimits(limits, authorizedLimits)) {
      return { ok: false, error: "To launch campaigns automatically you must explicitly authorize the spending limits shown (tick the authorization box)." };
    }
  } else {
    authorizedAt = null;
    authorizedLimits = null;
    autoLaunch = false;
  }

  await q.query(
    `UPDATE shop_settings SET monitoring_enabled=$2, min_hail_in=$3, max_distance_mi=$4, service_radius_mi=$5, allow_radar_indicated=$6,
       daily_budget_cents=$7, per_storm_budget_cents=$8, monthly_budget_cents=$9, max_active_campaigns=$10, campaign_duration_days=$11,
       facebook_enabled=$12, instagram_enabled=$13, facebook_pct=$14, placements=$15::jsonb, auto_launch=$16, require_approval=$17,
       auto_launch_authorized_at=$18, auto_launch_authorized_by=$19, auto_launch_limits=$20::jsonb, cooldown_hours=$21,
       pause_on_budget_limit=$22, updated_at=now()
     WHERE shop_id=$1`,
    [
      shopId, v.monitoring_enabled, v.min_hail_in, v.max_distance_mi, v.service_radius_mi, v.allow_radar_indicated,
      v.daily_budget, v.per_storm_budget, v.monthly_budget, v.max_active_campaigns, v.campaign_duration_days,
      v.facebook_enabled, v.instagram_enabled, v.facebook_pct, JSON.stringify(v.placements), autoLaunch, v.require_approval,
      authorizedAt, autoLaunch ? userId : null, authorizedLimits ? JSON.stringify(authorizedLimits) : null,
      v.cooldown_hours, v.pause_on_budget_limit,
    ],
  );
  return { ok: true };
}

export function exceedsLimits(cur: AuthorizedLimits, auth: AuthorizedLimits): boolean {
  return (
    cur.daily_budget_cents > auth.daily_budget_cents ||
    cur.per_storm_budget_cents > auth.per_storm_budget_cents ||
    cur.monthly_budget_cents > auth.monthly_budget_cents ||
    cur.max_active_campaigns > auth.max_active_campaigns ||
    cur.campaign_duration_days > auth.campaign_duration_days
  );
}

/** True only if the shop explicitly authorized auto-launch AND current limits are within what was authorized. */
export function autoLaunchPermitted(s: ShopSettings): boolean {
  if (!s.auto_launch || s.require_approval || !s.auto_launch_authorized_at || !s.auto_launch_limits) return false;
  return !exceedsLimits(
    {
      daily_budget_cents: s.daily_budget_cents,
      per_storm_budget_cents: s.per_storm_budget_cents,
      monthly_budget_cents: s.monthly_budget_cents,
      max_active_campaigns: s.max_active_campaigns,
      campaign_duration_days: s.campaign_duration_days,
    },
    s.auto_launch_limits,
  );
}

export async function getZipOverrides(q: Queryable, shopId: string): Promise<Map<string, "include" | "exclude">> {
  const rows = await q.query<{ zip: string; mode: "include" | "exclude" }>("SELECT zip, mode FROM shop_zip_overrides WHERE shop_id=$1", [shopId]);
  return new Map(rows.map((r) => [r.zip, r.mode]));
}

export async function setZipOverride(q: Queryable, shopId: string, zip: string, mode: "include" | "exclude" | "clear") {
  if (!/^\d{5}$/.test(zip)) throw new Error("ZIP must be 5 digits");
  if (mode === "clear") await q.query("DELETE FROM shop_zip_overrides WHERE shop_id=$1 AND zip=$2", [shopId, zip]);
  else
    await q.query(
      `INSERT INTO shop_zip_overrides (shop_id, zip, mode) VALUES ($1,$2,$3)
       ON CONFLICT (shop_id, zip) DO UPDATE SET mode=EXCLUDED.mode`,
      [shopId, zip, mode],
    );
}

export async function allShopsForMatching(q: Queryable): Promise<(Shop & { settings: ShopSettings })[]> {
  const rows = await q.query<Row>(
    `SELECT s.*, row_to_json(st) AS settings FROM shops s JOIN shop_settings st ON st.shop_id = s.id
     WHERE s.lat IS NOT NULL AND s.lon IS NOT NULL AND st.monitoring_enabled`,
  );
  return rows as (Shop & { settings: ShopSettings })[];
}

export { getDb };
