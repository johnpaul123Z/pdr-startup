import Link from "next/link";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";

export default async function Home() {
  if (await getSession()) redirect("/app");
  return (
    <div className="hero">
      <div className="in">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <strong style={{ fontSize: 22 }}>Storm<span style={{ color: "var(--accent)" }}>route</span></strong>
          <Link href="/login" style={{ color: "#fff" }}>Log in</Link>
        </div>
        <h1>Hail hits. Your shop is already advertising.</h1>
        <p>
          Stormroute watches NOAA/NWS hail reports across the United States, finds the ZIP codes in the hail path inside your
          service area, and runs Facebook and Instagram lead ads there — within the budget you authorize.
        </p>
        <p><strong style={{ color: "#fff" }}>$20/month</strong> right now — 80% off the $100 monthly price.</p>
        <div className="steps">
          {["Detect hail", "Map impact", "Find ZIP codes", "Match your shop", "Generate ads", "Launch on Meta", "Collect leads"].map((s, i) => (
            <div key={s}>{i + 1}. {s}</div>
          ))}
        </div>
        <Link className="btn" href="/signup">Create your shop account</Link>
      </div>
    </div>
  );
}
