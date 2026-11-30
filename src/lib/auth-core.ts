import { randomToken, sha256, hashPassword, verifyPassword } from "./crypto";
import type { Db, Queryable } from "./db";
import { geocode } from "./geocode";
import { createShopWithOwner, type Shop } from "./shops";

export const SESSION_DAYS = 14;

export interface SessionInfo {
  userId: string;
  email: string;
  role: string;
  shop: Shop;
}

export interface SignupInput {
  email: string;
  password: string;
  shopName: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  phone?: string;
  website?: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function validateSignup(i: SignupInput): string | null {
  if (!EMAIL_RE.test(i.email)) return "Enter a valid email address.";
  if (i.password.length < 10) return "Password must be at least 10 characters.";
  if (!i.shopName.trim()) return "Business name is required.";
  if (!i.address.trim() || !i.city.trim() || !/^[A-Za-z]{2}$/.test(i.state.trim()) || !/^\d{5}$/.test(i.zip.trim()))
    return "Enter the shop's street address, city, 2-letter state and 5-digit ZIP.";
  if (i.website && !/^https?:\/\/[^\s]+\.[^\s]+$/.test(i.website.trim())) return "Website must start with http:// or https://";
  return null;
}

export async function signup(db: Db, i: SignupInput): Promise<{ ok: true; userId: string; shopId: string } | { ok: false; error: string }> {
  const bad = validateSignup(i);
  if (bad) return { ok: false, error: bad };
  const existing = await db.query("SELECT 1 FROM users WHERE email=$1", [i.email.toLowerCase()]);
  if (existing.length) return { ok: false, error: "An account with that email already exists." };

  // The shop's location drives every distance calculation, so it must resolve to real coordinates.
  const full = `${i.address.trim()}, ${i.city.trim()}, ${i.state.trim().toUpperCase()} ${i.zip.trim()}`;
  const geo = (await geocode(db, full).catch(() => null)) ?? (await geocode(db, i.zip.trim()).catch(() => null));
  if (!geo) return { ok: false, error: "We couldn't locate that address. Check the address and ZIP code." };

  const { shopId, userId } = await createShopWithOwner(db, {
    email: i.email, passwordHash: await hashPassword(i.password), shopName: i.shopName.trim(),
    address: i.address.trim(), city: i.city.trim(), state: i.state.trim().toUpperCase(), zip: i.zip.trim(),
    lat: geo.lat, lon: geo.lon, phone: i.phone?.trim() || undefined, website: i.website?.trim() || undefined,
  });
  return { ok: true, userId, shopId };
}

export async function verifyLogin(q: Queryable, email: string, password: string): Promise<{ id: string } | null> {
  const u = (await q.query<{ id: string; password_hash: string }>("SELECT id, password_hash FROM users WHERE email=$1", [email.toLowerCase().trim()]))[0];
  // Always burn a hash comparison to avoid user-enumeration timing differences.
  const ok = await verifyPassword(password, u?.password_hash ?? "scrypt$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  return u && ok ? { id: u.id } : null;
}

export async function createSession(q: Queryable, userId: string): Promise<{ token: string; expiresAt: Date }> {
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400_000);
  await q.query("INSERT INTO sessions (id, user_id, expires_at) VALUES ($1,$2,$3)", [sha256(token), userId, expiresAt.toISOString()]);
  return { token, expiresAt };
}

export async function lookupSession(q: Queryable, token: string | undefined): Promise<SessionInfo | null> {
  if (!token) return null;
  const row = (
    await q.query<Record<string, unknown>>(
      `SELECT u.id AS user_id, u.email, u.role, row_to_json(s) AS shop FROM sessions se
       JOIN users u ON u.id = se.user_id JOIN shops s ON s.id = u.shop_id
       WHERE se.id=$1 AND se.expires_at > now()`,
      [sha256(token)],
    )
  )[0];
  return row ? { userId: row.user_id as string, email: row.email as string, role: row.role as string, shop: row.shop as Shop } : null;
}

export async function destroySession(q: Queryable, token: string | undefined) {
  if (token) await q.query("DELETE FROM sessions WHERE id=$1", [sha256(token)]);
}
