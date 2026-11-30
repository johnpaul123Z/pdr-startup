"use client";

import "leaflet/dist/leaflet.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as Leaflet from "leaflet";

interface Report {
  id: string; source: string; classification: "confirmed" | "radar_indicated"; size_in: number; lat: number; lon: number;
  city: string | null; state: string | null; zip: string | null; occurred_at: string; impact_radius_mi: number; last_updated_at: string;
  comments: string | null; polygon: string | null; distance_mi?: number; storm_event_id: string | null;
}
interface ShopInfo { name: string; lat: number | null; lon: number | null; serviceRadiusMi: number; maxDistanceMi: number }
interface Fresh { provider: string; kind?: "live" | "backfill"; last_success_at: string | null; stale: boolean; last_error: string | null }
interface ZipRow { zip: string; city: string | null; state: string | null; hail_in: number; storm_date: string; distance_mi: number; population: number | null; housing_units: number | null; eligible: boolean; reason: string | null; boundary: string }

const TILE = process.env.NEXT_PUBLIC_MAP_TILE_URL || "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const ATTR = process.env.NEXT_PUBLIC_MAP_ATTRIBUTION || "&copy; OpenStreetMap contributors";
const MI = 1609.344;
const color = (s: number) => (s >= 2.5 ? "#7b2cbf" : s >= 1.75 ? "#d00000" : s >= 1 ? "#f77f00" : "#e9c46a");
const fmtHail = (n: number) => `${Number(n.toFixed(2))}"`;
const fmtWhen = (d: string) => new Date(d).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });

export default function StormMap({ initialCenter }: { initialCenter: { lat: number; lon: number } | null }) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<Leaflet.Map | null>(null);
  const L = useRef<typeof Leaflet | null>(null);
  const layers = useRef<{ reports?: Leaflet.LayerGroup; impact?: Leaflet.LayerGroup; shop?: Leaflet.LayerGroup; zips?: Leaflet.LayerGroup; center?: Leaflet.LayerGroup }>({});
  const pickMode = useRef(false);

  const [q, setQ] = useState("");
  const [radius, setRadius] = useState("25");
  const [min, setMin] = useState("0");
  const [max, setMax] = useState("");
  const [days, setDays] = useState("7");
  const [cls, setCls] = useState("");
  const [useRadius, setUseRadius] = useState(false);
  const [show, setShow] = useState({ confirmed: true, radar: true, impact: true, zips: true, territory: true });
  const [pick, setPick] = useState(false);
  const [center, setCenter] = useState<{ lat: number; lon: number; label: string } | null>(null);
  const [reports, setReports] = useState<Report[]>([]);
  const [shop, setShop] = useState<ShopInfo | null>(null);
  const [fresh, setFresh] = useState<Fresh[]>([]);
  const [msg, setMsg] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<Report | null>(null);
  const [zipRows, setZipRows] = useState<ZipRow[]>([]);
  const [zipGeo, setZipGeo] = useState<GeoJSON.FeatureCollection | null>(null);
  const [zipLoading, setZipLoading] = useState(false);

  useEffect(() => { pickMode.current = pick; }, [pick]);

  const search = useCallback(async (override?: { lat: number; lon: number }) => {
    setLoading(true); setMsg("");
    const p = new URLSearchParams({ days, min });
    if (max) p.set("max", max);
    if (cls) p.set("class", cls);
    if (override) { p.set("lat", String(override.lat)); p.set("lon", String(override.lon)); p.set("radius", radius); }
    else if (q.trim()) { p.set("q", q.trim()); p.set("radius", radius); }
    else if (useRadius && center) { p.set("lat", String(center.lat)); p.set("lon", String(center.lon)); p.set("radius", radius); }
    try {
      const res = await fetch(`/api/storms?${p}`);
      const j = await res.json();
      if (!res.ok) { setMsg(j.error || "Search failed"); return; }
      setReports(j.reports); setShop(j.shop); setFresh(j.freshness); setCenter(j.center);
      setMsg(j.reports.length ? "" : "No hail reports match these filters. Hail season is spring–fall; try a longer date range such as 90 days or All.");
      if (j.center && map.current) map.current.setView([j.center.lat, j.center.lon], radius === "100" ? 7 : radius === "50" ? 8 : radius === "25" ? 9 : 10);
    } catch { setMsg("Could not reach the server."); } finally { setLoading(false); }
  }, [days, min, max, cls, q, radius, useRadius, center]);

  // Map init
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const Lf = (await import("leaflet")).default;
      if (cancelled || !el.current || map.current) return;
      L.current = Lf;
      const m = Lf.map(el.current, { zoomControl: true }).setView(initialCenter ? [initialCenter.lat, initialCenter.lon] : [37.5, -96], initialCenter ? 8 : 4);
      Lf.tileLayer(TILE, { attribution: ATTR, maxZoom: 18 }).addTo(m);
      for (const k of ["impact", "zips", "reports", "shop", "center"] as const) layers.current[k] = Lf.layerGroup().addTo(m);
      m.on("click", (e: Leaflet.LeafletMouseEvent) => {
        if (!pickMode.current) return;
        setPick(false); setQ(""); setUseRadius(true);
        search({ lat: e.latlng.lat, lon: e.latlng.lng });
      });
      map.current = m;
      search();
    })();
    return () => { cancelled = true; map.current?.remove(); map.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const visible = useMemo(() => reports.filter((r) => (r.classification === "confirmed" ? show.confirmed : show.radar)), [reports, show.confirmed, show.radar]);

  const loadZips = useCallback(async (ids: string[]) => {
    if (!ids.length) return;
    setZipLoading(true);
    try {
      const res = await fetch(`/api/storms/zips?ids=${ids.join(",")}`);
      const j = await res.json();
      if (res.ok) { setZipRows(j.zips); setZipGeo(j.geojson); } else setMsg(j.error || "ZIP lookup failed");
    } finally { setZipLoading(false); }
  }, []);

  // Draw reports, impact areas, shop and territory
  useEffect(() => {
    const Lf = L.current; const g = layers.current;
    if (!Lf || !map.current || !g.reports) return;
    g.reports.clearLayers(); g.impact!.clearLayers(); g.shop!.clearLayers(); g.center!.clearLayers();
    for (const r of visible) {
      if (show.impact) {
        if (r.polygon) {
          try { Lf.geoJSON(JSON.parse(r.polygon), { style: { color: color(r.size_in), weight: 1, fillOpacity: 0.12, dashArray: "4" } }).addTo(g.impact!); } catch { /* ignore */ }
        } else Lf.circle([r.lat, r.lon], { radius: r.impact_radius_mi * MI, color: color(r.size_in), weight: 1, fillOpacity: 0.1, dashArray: "4" }).addTo(g.impact!);
      }
      const mk = Lf.circleMarker([r.lat, r.lon], { radius: 5 + Math.min(r.size_in * 2.5, 10), color: "#111", weight: r.classification === "confirmed" ? 1.5 : 1, dashArray: r.classification === "confirmed" ? undefined : "2", fillColor: color(r.size_in), fillOpacity: r.classification === "confirmed" ? 0.9 : 0.45 }).addTo(g.reports);
      // Popup built with DOM nodes + textContent so externally sourced strings can never inject HTML.
      const box = document.createElement("div");
      const add = (tag: string, text: string, bold = false) => { const n = document.createElement(tag); n.textContent = text; if (bold) n.style.fontWeight = "700"; box.appendChild(n); };
      add("div", `${fmtHail(r.size_in)} hail — ${r.classification === "confirmed" ? "Confirmed report" : "Radar-indicated (not confirmed on the ground)"}`, true);
      add("div", [r.city, r.state].filter(Boolean).join(", ") + (r.zip ? ` · nearest ZIP ${r.zip}` : ""));
      add("div", `Reported ${fmtWhen(r.occurred_at)}`);
      add("div", `Source: ${r.source === "spc" ? "NOAA SPC storm report" : "NWS Severe Thunderstorm Warning"}`);
      add("div", `Estimated impact radius: ${r.impact_radius_mi.toFixed(1)} mi`);
      add("div", `Updated ${fmtWhen(r.last_updated_at)}`);
      if (r.comments) add("div", r.comments);
      const btn = document.createElement("button"); btn.textContent = "Show affected ZIP codes"; btn.style.marginTop = "6px";
      btn.onclick = () => { setSelected(r); loadZips([r.id]); };
      box.appendChild(btn);
      mk.bindPopup(box, { maxWidth: 300 });
    }
    if (shop?.lat != null && shop.lon != null) {
      Lf.marker([shop.lat, shop.lon], { title: shop.name }).bindPopup(`${shop.name.replace(/</g, "&lt;")} (your shop)`).addTo(g.shop!);
      if (show.territory) {
        Lf.circle([shop.lat, shop.lon], { radius: shop.serviceRadiusMi * MI, color: "#1d6fd1", weight: 2, fillOpacity: 0.04 }).addTo(g.shop!);
      }
    }
    if (center) Lf.circleMarker([center.lat, center.lon], { radius: 6, color: "#1d6fd1", fillColor: "#fff", fillOpacity: 1 }).bindTooltip(center.label).addTo(g.center!);
    if (center && useRadius) Lf.circle([center.lat, center.lon], { radius: Number(radius) * MI, color: "#1d6fd1", weight: 1, dashArray: "6", fill: false }).addTo(g.center!);
  }, [visible, show.impact, show.territory, shop, center, radius, useRadius, loadZips]);

  // ZIP boundaries layer
  useEffect(() => {
    const Lf = L.current; const g = layers.current.zips;
    if (!Lf || !g) return;
    g.clearLayers();
    if (!show.zips || !zipGeo) return;
    const gj = Lf.geoJSON(zipGeo, {
      style: (f) => ({ color: f?.properties.eligible ? "#117a4d" : "#8a8fa3", weight: 1.5, fillOpacity: f?.properties.eligible ? 0.2 : 0.08, dashArray: f?.properties.boundary === "census_tiger" ? undefined : "3" }),
      onEachFeature: (f, layer) => layer.bindTooltip(`${f.properties.zip} · ${fmtHail(f.properties.hail_in)}${f.properties.eligible ? "" : " (outside territory)"}`),
    }).addTo(g);
    try { map.current?.fitBounds(gj.getBounds(), { maxZoom: 11, padding: [30, 30] }); } catch { /* empty */ }
  }, [zipGeo, show.zips]);

  const top = useMemo(() => [...visible].sort((a, b) => b.size_in - a.size_in).slice(0, 40), [visible]);

  return (
    <>
      <div className="card">
        <form className="filters" onSubmit={(e) => { e.preventDefault(); setUseRadius(Boolean(q.trim())); search(); }}>
          <div className="grow"><label>Search by ZIP, city, state or address</label><input type="text" value={q} onChange={(e) => setQ(e.target.value)} placeholder="75001 · Dallas, TX · Texas · 123 Main St, Plano TX" /></div>
          <div><label>Radius</label><select value={radius} onChange={(e) => setRadius(e.target.value)}>{[5, 10, 25, 50, 100].map((r) => <option key={r} value={r}>{r} miles</option>)}</select></div>
          <div><label>Min hail</label><select value={min} onChange={(e) => setMin(e.target.value)}>{["0", "0.75", "1", "1.25", "1.75", "2", "2.75"].map((v) => <option key={v} value={v}>{v === "0" ? "Any" : `${v}"+`}</option>)}</select></div>
          <div><label>Max hail</label><select value={max} onChange={(e) => setMax(e.target.value)}><option value="">Any</option>{["1", "1.75", "2.75", "4"].map((v) => <option key={v} value={v}>{`${v}"`}</option>)}</select></div>
          <div><label>Date</label><select value={days} onChange={(e) => setDays(e.target.value)}>{[["1", "Last 24 h"], ["3", "3 days"], ["7", "7 days"], ["30", "30 days"], ["90", "90 days"], ["365", "1 year"], ["all", "All stored"]].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
          <div><label>Type</label><select value={cls} onChange={(e) => setCls(e.target.value)}><option value="">All</option><option value="confirmed">Confirmed reports</option><option value="radar_indicated">Radar-indicated</option></select></div>
          <button className="primary" type="submit" disabled={loading}>{loading ? "Searching…" : "Search"}</button>
          <button type="button" onClick={() => { setPick(true); setMsg("Click the map to set the search center."); }}>{pick ? "Click the map…" : "Pick on map"}</button>
          <button type="button" onClick={() => { setQ(""); setUseRadius(false); setCenter(null); setZipGeo(null); setZipRows([]); setSelected(null); setTimeout(() => search(), 0); }}>Reset</button>
        </form>
        <div>
          {([["confirmed", "Confirmed reports"], ["radar", "Radar-indicated"], ["impact", "Impact areas"], ["zips", "ZIP boundaries"], ["territory", "My service area"]] as const).map(([k, label]) => (
            <label key={k} className="chip"><input type="checkbox" checked={show[k]} onChange={(e) => setShow({ ...show, [k]: e.target.checked })} /> {label}</label>
          ))}
        </div>
        <div className="small muted legend" style={{ marginTop: 6 }}>
          <i style={{ background: "#e9c46a" }} />&lt;1&quot; <i style={{ background: "#f77f00" }} />1–1.75&quot; <i style={{ background: "#d00000" }} />1.75–2.5&quot; <i style={{ background: "#7b2cbf" }} />2.5&quot;+ · solid = confirmed report, faded/dashed = radar-indicated · dashed circle = <em>estimated</em> impact radius
        </div>
        {msg && <div className="notice info" style={{ marginTop: 10, marginBottom: 0 }}>{msg}</div>}
        {fresh.map((f) => f.stale && <div key={f.provider} className="notice" style={{ marginTop: 10, marginBottom: 0 }}>{f.provider.toUpperCase()} data is stale{f.last_error ? ` (${f.last_error})` : ""}.</div>)}
      </div>

      <div className="mapwrap" style={{ marginTop: 16, cursor: pick ? "crosshair" : undefined }}><div ref={el} style={{ height: "100%" }} /></div>
      <div className="small muted" style={{ margin: "6px 2px" }}>{visible.length} report(s) shown{center ? ` near ${center.label}` : ""}. Map data © OpenStreetMap contributors. Hail data: NOAA SPC & NWS.</div>

      {selected && (
        <div className="card">
          <h2>Affected ZIP codes — {fmtHail(selected.size_in)} hail near {[selected.city, selected.state].filter(Boolean).join(", ")}</h2>
          {zipLoading ? <p className="muted">Intersecting Census ZIP boundaries with the hail footprint…</p> : (
            <div className="tablewrap"><table>
              <thead><tr><th>ZIP</th><th>City</th><th>Hail</th><th>Storm date</th><th>From shop</th><th>Population*</th><th>Housing units*</th><th>Targeting</th></tr></thead>
              <tbody>{zipRows.map((z) => (
                <tr key={z.zip}><td><strong>{z.zip}</strong>{z.boundary !== "census_tiger" && <div className="small muted">approx. area</div>}</td><td>{z.city}, {z.state}</td><td>{fmtHail(z.hail_in)}</td><td>{fmtWhen(z.storm_date)}</td>
                  <td>{Number.isFinite(z.distance_mi) ? `${z.distance_mi.toFixed(1)} mi` : "—"}</td>
                  <td>{z.population == null ? <span className="muted">unavailable</span> : z.population.toLocaleString()}</td>
                  <td>{z.housing_units == null ? <span className="muted">unavailable</span> : z.housing_units.toLocaleString()}</td>
                  <td>{z.eligible ? <span className="badge ok">Eligible</span> : <span className="badge">{z.reason}</span>}</td></tr>))}
              </tbody></table></div>)}
          <p className="small muted">*2020 Census counts for the ZIP Code Tabulation Area; shown only when available, never estimated. ZIP boundaries: US Census TIGERweb. &quot;approx. area&quot; = no Census polygon exists for this ZIP, so an equal-area circle around its centroid was used.</p>
        </div>
      )}

      <div className="card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <h2>Largest reports in view</h2>
          <button type="button" className="small" disabled={zipLoading || !top.length} onClick={() => { setSelected(top[0]); loadZips(top.map((r) => r.id)); }}>Show ZIP boundaries for these {top.length}</button>
        </div>
        <div className="tablewrap"><table>
          <thead><tr><th>Hail</th><th>Location</th><th>Time</th><th>Type</th><th>Source</th>{center && <th>Distance</th>}<th></th></tr></thead>
          <tbody>{top.map((r) => (
            <tr key={r.id}><td><strong>{fmtHail(r.size_in)}</strong></td><td>{[r.city, r.state].filter(Boolean).join(", ")}</td><td>{fmtWhen(r.occurred_at)}</td>
              <td>{r.classification === "confirmed" ? <span className="badge ok">Confirmed</span> : <span className="badge info">Radar-indicated</span>}</td>
              <td>{r.source === "spc" ? "SPC" : "NWS warning"}</td>{center && <td>{r.distance_mi?.toFixed(1)} mi</td>}
              <td><button className="small" type="button" onClick={() => { map.current?.setView([r.lat, r.lon], 11); setSelected(r); loadZips([r.id]); }}>Zoom + ZIPs</button></td></tr>))}
          </tbody></table></div>
      </div>
    </>
  );
}
