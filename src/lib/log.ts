import { getDb } from "./db";

type Level = "debug" | "info" | "warn" | "error";

export function log(level: Level, msg: string, ctx: Record<string, unknown> = {}) {
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...ctx });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

/** Persist an outbound API call (never include tokens or response bodies containing PII). */
export async function logApiCall(entry: {
  provider: string;
  method?: string;
  endpoint: string;
  status?: number;
  ok: boolean;
  durationMs?: number;
  error?: string;
  shopId?: string | null;
}) {
  try {
    const db = await getDb();
    await db.query(
      `INSERT INTO api_logs (provider, method, endpoint, status, ok, duration_ms, error, shop_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        entry.provider,
        entry.method ?? "GET",
        entry.endpoint.slice(0, 300),
        entry.status ?? null,
        entry.ok,
        entry.durationMs ?? null,
        entry.error?.slice(0, 1000) ?? null,
        entry.shopId ?? null,
      ],
    );
  } catch (e) {
    log("warn", "api log write failed", { err: String(e) });
  }
}

export async function audit(entry: {
  shopId?: string | null;
  userId?: string | null;
  action: string;
  entity?: string;
  entityId?: string;
  detail?: Record<string, unknown>;
  ip?: string | null;
}) {
  try {
    const db = await getDb();
    await db.query(
      `INSERT INTO audit_log (shop_id, user_id, action, entity, entity_id, detail, ip)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
      [
        entry.shopId ?? null,
        entry.userId ?? null,
        entry.action,
        entry.entity ?? null,
        entry.entityId ?? null,
        JSON.stringify(entry.detail ?? {}),
        entry.ip ?? null,
      ],
    );
  } catch (e) {
    log("warn", "audit write failed", { err: String(e) });
  }
}

/** Fetch wrapper: timeout, retry with exponential backoff on network/5xx/429, API logging. */
export async function fetchWithRetry(
  url: string,
  init: RequestInit & { provider: string; retries?: number; timeoutMs?: number; shopId?: string | null; logUrl?: string },
): Promise<Response> {
  const { provider, retries = 2, timeoutMs = 20000, shopId, logUrl, ...rest } = init;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const started = Date.now();
    try {
      const res = await fetch(url, { ...rest, signal: AbortSignal.timeout(timeoutMs) });
      await logApiCall({
        provider,
        method: rest.method ?? "GET",
        endpoint: logUrl ?? url.split("?")[0],
        status: res.status,
        ok: res.ok,
        durationMs: Date.now() - started,
        shopId,
      });
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        await sleep(backoffMs(attempt));
        continue;
      }
      return res;
    } catch (e) {
      lastErr = e;
      await logApiCall({
        provider,
        method: rest.method ?? "GET",
        endpoint: logUrl ?? url.split("?")[0],
        ok: false,
        durationMs: Date.now() - started,
        error: String(e),
        shopId,
      });
      if (attempt < retries) await sleep(backoffMs(attempt));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const backoffMs = (attempt: number) => Math.min(30000, 500 * 2 ** attempt) + Math.floor(Math.random() * 250);
