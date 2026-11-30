import { getDb } from "./db";

/**
 * Fixed-window rate limiter backed by the database so limits hold across serverless
 * instances and restarts. Returns true if the request is allowed.
 */
export async function rateLimit(key: string, limit: number, windowSec: number): Promise<boolean> {
  const db = await getDb();
  const windowStart = new Date(Math.floor(Date.now() / (windowSec * 1000)) * windowSec * 1000);
  const rows = await db.query<{ count: number }>(
    `INSERT INTO rate_limits (key, window_start, count) VALUES ($1, $2, 1)
     ON CONFLICT (key, window_start) DO UPDATE SET count = rate_limits.count + 1
     RETURNING count`,
    [key, windowStart.toISOString()],
  );
  // Opportunistic cleanup keeps the table small.
  if (Math.random() < 0.01) {
    await db.query("DELETE FROM rate_limits WHERE window_start < now() - interval '1 day'");
  }
  return rows[0].count <= limit;
}

/** Global outbound limiter for provider APIs (used by the weather pollers). */
export async function takeToken(provider: string, perMinute: number): Promise<boolean> {
  return rateLimit(`out:${provider}`, perMinute, 60);
}
