import type { Queryable } from "./db";
import { env } from "./env";
import { log } from "./log";

/** In-app notification, plus an email when RESEND_API_KEY is configured. Never throws. */
export async function notify(q: Queryable, shopId: string, n: { kind: string; title: string; body?: string; link?: string }) {
  try {
    await q.query("INSERT INTO notifications (shop_id, kind, title, body, link) VALUES ($1,$2,$3,$4,$5)", [
      shopId, n.kind, n.title, n.body ?? null, n.link ?? null,
    ]);
    if (env.resendKey) {
      const owner = (await q.query<{ email: string }>("SELECT email FROM users WHERE shop_id=$1 AND role='owner' LIMIT 1", [shopId]))[0];
      if (owner) {
        await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${env.resendKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: env.emailFrom,
            to: owner.email,
            subject: `[Stormroute] ${n.title}`,
            text: `${n.body ?? ""}\n\n${n.link ? env.appUrl + n.link : env.appUrl}`,
          }),
          signal: AbortSignal.timeout(10000),
        }).catch((e) => log("warn", "email send failed", { err: String(e) }));
      }
    }
  } catch (e) {
    log("warn", "notify failed", { err: String(e) });
  }
}
