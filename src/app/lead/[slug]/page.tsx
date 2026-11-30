import { notFound } from "next/navigation";
import { submitWebsiteLead } from "./actions";
import { Flash, first, type SP } from "@/components/ui";
import { getDb } from "@/lib/db";

export const dynamic = "force-dynamic";

/** Public, per-shop hail-inspection request form. Leads are attributed to the shop (and campaign via ?c=). */
export default async function LeadForm({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: SP }) {
  const { slug } = await params;
  const sp = await searchParams;
  const shop = (await (await getDb()).query<{ name: string; phone: string | null }>("SELECT name, phone FROM shops WHERE slug=$1", [slug]))[0];
  if (!shop) notFound();
  const done = first(sp.done);
  return (
    <div className="auth">
      <div className="card">
        <h1>{shop.name}</h1>
        <p className="muted">Request a hail damage inspection{shop.phone ? ` or call ${shop.phone}` : ""}.</p>
        <Flash sp={searchParams} />
        {done ? (
          <div className="notice ok">Thanks! {shop.name} will contact you soon.</div>
        ) : (
          <form action={submitWebsiteLead}>
            <input type="hidden" name="slug" value={slug} />
            <input type="hidden" name="campaign" value={first(sp.c) ?? ""} />
            <div style={{ position: "absolute", left: "-9999px" }} aria-hidden="true"><label>Leave empty<input name="website_hp" tabIndex={-1} autoComplete="off" /></label></div>
            <div className="field"><label htmlFor="name">Name</label><input id="name" name="name" type="text" required /></div>
            <div className="field"><label htmlFor="phone">Phone</label><input id="phone" name="phone" type="tel" required /></div>
            <div className="field"><label htmlFor="email">Email</label><input id="email" name="email" type="email" /></div>
            <div className="row">
              <div className="field" style={{ maxWidth: 140 }}><label htmlFor="zip">ZIP</label><input id="zip" name="zip" type="text" inputMode="numeric" maxLength={5} /></div>
              <div className="field"><label htmlFor="vehicle">Vehicle (year, make, model)</label><input id="vehicle" name="vehicle" type="text" /></div>
            </div>
            <p className="small muted">By submitting, you agree to be contacted by {shop.name} about your request. See our <a href="/privacy">privacy policy</a>.</p>
            <button className="primary" type="submit">Request inspection</button>
          </form>
        )}
      </div>
    </div>
  );
}
