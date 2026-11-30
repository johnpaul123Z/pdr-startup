import Link from "next/link";
import { redirect } from "next/navigation";
import { signupAction } from "../auth-actions";
import { Flash, type SP } from "@/components/ui";
import { getSession } from "@/lib/auth";

export default async function Signup({ searchParams }: { searchParams: SP }) {
  if (await getSession()) redirect("/app");
  return (
    <div className="auth">
      <div className="card" style={{ maxWidth: 560 }}>
        <h1>Create your shop account</h1>
        <p className="muted">Your shop address sets your service area. We verify it against the US Census geocoder.</p>
        <Flash sp={searchParams} />
        <form action={signupAction}>
          <div className="field"><label htmlFor="shopName">Business name</label><input id="shopName" name="shopName" type="text" required /></div>
          <div className="field"><label htmlFor="address">Street address</label><input id="address" name="address" type="text" required autoComplete="street-address" /></div>
          <div className="row">
            <div className="field"><label htmlFor="city">City</label><input id="city" name="city" type="text" required /></div>
            <div className="field" style={{ maxWidth: 90 }}><label htmlFor="state">State</label><input id="state" name="state" type="text" maxLength={2} required placeholder="TX" /></div>
            <div className="field" style={{ maxWidth: 120 }}><label htmlFor="zip">ZIP</label><input id="zip" name="zip" type="text" inputMode="numeric" maxLength={5} required /></div>
          </div>
          <div className="row">
            <div className="field"><label htmlFor="phone">Phone</label><input id="phone" name="phone" type="tel" /></div>
            <div className="field"><label htmlFor="website">Website</label><input id="website" name="website" type="url" placeholder="https://" /></div>
          </div>
          <div className="field"><label htmlFor="email">Email</label><input id="email" name="email" type="email" required autoComplete="email" /></div>
          <div className="field"><label htmlFor="password">Password (10+ characters)</label><input id="password" name="password" type="password" minLength={10} required autoComplete="new-password" /></div>
          <button className="primary" type="submit">Create account</button>
        </form>
        <p className="small muted" style={{ marginTop: 16 }}>Already registered? <Link href="/login">Log in</Link></p>
      </div>
    </div>
  );
}
