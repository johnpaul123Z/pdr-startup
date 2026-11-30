import { getSession } from "@/lib/auth";
import { getDb } from "@/lib/db";

export const dynamic = "force-dynamic";

/** Shop-scoped asset (logo / creative) delivery. The shop_id comes from the session, never the URL. */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (!session) return new Response("unauthorized", { status: 401 });
  const { id } = await ctx.params;
  if (!/^[0-9a-f-]{36}$/.test(id)) return new Response("not found", { status: 404 });
  const a = (await (await getDb()).query<{ mime: string; data_b64: string }>("SELECT mime, data_b64 FROM assets WHERE id=$1 AND shop_id=$2", [id, session.shop.id]))[0];
  if (!a) return new Response("not found", { status: 404 });
  return new Response(Buffer.from(a.data_b64, "base64"), { headers: { "Content-Type": a.mime, "Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff" } });
}
