import Link from "next/link";
import { redirect } from "next/navigation";
import { loginAction } from "../auth-actions";
import { Flash, type SP } from "@/components/ui";
import { getSession } from "@/lib/auth";

export default async function Login({ searchParams }: { searchParams: SP }) {
  if (await getSession()) redirect("/app");
  return (
    <div className="auth">
      <div className="card">
        <h1>Log in</h1>
        <p className="muted">Welcome back to Stormroute.</p>
        <Flash sp={searchParams} />
        <form action={loginAction}>
          <div className="field"><label htmlFor="email">Email</label><input id="email" name="email" type="email" required autoComplete="email" /></div>
          <div className="field"><label htmlFor="password">Password</label><input id="password" name="password" type="password" required autoComplete="current-password" /></div>
          <button className="primary" type="submit">Log in</button>
        </form>
        <p className="small muted" style={{ marginTop: 16 }}>New here? <Link href="/signup">Create a shop account</Link></p>
      </div>
    </div>
  );
}
