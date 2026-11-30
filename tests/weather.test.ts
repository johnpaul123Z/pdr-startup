import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bboxForRadius, distanceMi, equivalentRadiusMi, RADIUS_OPTIONS } from "@/lib/geo";
import { parseNwsAlerts, vtecKey } from "@/lib/weather/nws";
import { cleanLocation, convectiveDayStart, parseCsvLine, parseSpcHailCsv } from "@/lib/weather/spc";
import { ingestReports } from "@/lib/weather/ingest";
import { hailSizeLabel } from "@/lib/weather/types";
import { searchReports } from "@/lib/storms";
import type { Db } from "@/lib/db";
import { report, testDb } from "./helpers";

describe("geospatial math", () => {
  it("computes great-circle distance accurately (Dallas ↔ Houston ≈ 225 mi)", () => {
    const d = distanceMi(32.7767, -96.797, 29.7604, -95.3698);
    expect(d).toBeGreaterThan(220);
    expect(d).toBeLessThan(230);
  });
  it("is zero for identical points and symmetric", () => {
    expect(distanceMi(40, -100, 40, -100)).toBe(0);
    expect(distanceMi(40, -100, 41, -99)).toBeCloseTo(distanceMi(41, -99, 40, -100), 9);
  });
  it("bounding box always contains every point within the radius", () => {
    const b = bboxForRadius(35, -97, 25);
    for (let bearing = 0; bearing < 360; bearing += 15) {
      const rad = (bearing * Math.PI) / 180;
      const lat = 35 + (24.9 / 69) * Math.cos(rad);
      const lon = -97 + ((24.9 / 69) / Math.cos((35 * Math.PI) / 180)) * Math.sin(rad);
      expect(distanceMi(35, -97, lat, lon)).toBeLessThanOrEqual(25.5);
      expect(lat >= b.minLat && lat <= b.maxLat && lon >= b.minLon && lon <= b.maxLon).toBe(true);
    }
  });
  it("offers exactly the required radius options", () => expect([...RADIUS_OPTIONS]).toEqual([5, 10, 25, 50, 100]));
  it("equal-area radius", () => expect(equivalentRadiusMi(Math.PI * 9)).toBeCloseTo(3, 6));
  it("labels hail sizes", () => { expect(hailSizeLabel(1)).toBe("quarter"); expect(hailSizeLabel(1.75)).toBe("golf ball"); expect(hailSizeLabel(2.75)).toBe("baseball"); });
});

describe("SPC hail CSV parsing", () => {
  const csv = [
    "Time,Size,Location,County,State,Lat,Lon,Comments",
    '1928,125,5 SSE Groesbeck,Limestone,TX,31.47,-96.49,"Half dollar, reported in Box Church. (FWD)"',
    "0030,175,2 N Plano,Collin,TX,33.05,-96.70,Golf ball (1.75 in.) (FWD)",
    "2203,100,4 S Golinda,Falls,TX,31.31,-97.08,Quarter (FWD)",
    "2300,UNK,Nowhere,X,TX,31.0,-97.0,bad size",
    "2300,100,Nowhere,X,TX,0,0,bad coordinates",
  ].join("\n");
  const conv = new Date(Date.UTC(2025, 5, 1, 12));

  it("parses sizes (hundredths of an inch), quoted commas, and skips invalid rows", () => {
    const r = parseSpcHailCsv(csv, conv);
    expect(r).toHaveLength(3);
    expect(r[0].sizeIn).toBe(1.25);
    expect(r[0].comments).toContain("Half dollar, reported");
    expect(r[0].city).toBe("Groesbeck");
    expect(r[0].classification).toBe("confirmed");
  });
  it("assigns times using the 12Z convective day (00–11Z belongs to the next calendar day)", () => {
    const r = parseSpcHailCsv(csv, conv);
    expect(r[0].occurredAt.toISOString()).toBe("2025-06-01T19:28:00.000Z");
    expect(r[1].occurredAt.toISOString()).toBe("2025-06-02T00:30:00.000Z");
  });
  it("creates stable dedupe keys", () => {
    expect(parseSpcHailCsv(csv, conv)[0].dedupeKey).toBe(parseSpcHailCsv(csv, conv)[0].dedupeKey);
  });
  it("rejects an unexpected header rather than guessing", () => expect(() => parseSpcHailCsv("a,b,c\n1,2,3", conv)).toThrow());
  it("helpers", () => {
    expect(parseCsvLine('a,"b,c",d')).toEqual(["a", "b,c", "d"]);
    expect(cleanLocation("12 NNW Springfield")).toBe("Springfield");
    expect(convectiveDayStart(new Date("2025-06-01T05:00:00Z")).toISOString()).toBe("2025-05-31T12:00:00.000Z");
    expect(convectiveDayStart(new Date("2025-06-01T13:00:00Z")).toISOString()).toBe("2025-06-01T12:00:00.000Z");
  });
});

describe("NWS warning parsing", () => {
  const poly = { type: "Polygon" as const, coordinates: [[[-97.2, 32.9], [-96.8, 32.9], [-96.8, 33.2], [-97.2, 33.2], [-97.2, 32.9]]] };
  const mk = (over: Record<string, unknown> = {}, geometry: unknown = poly) => ({
    id: "urn:oid:1", geometry,
    properties: { id: "urn:oid:1", event: "Severe Thunderstorm Warning", areaDesc: "Tarrant; Dallas", onset: "2025-06-01T21:00:00Z", expires: "2025-06-01T21:45:00Z",
      parameters: { maxHailSize: ["1.75"], hailThreat: ["RADAR INDICATED"], VTEC: ["/O.NEW.KFWD.SV.W.0123.250601T2100Z-250601T2145Z/"] }, ...over },
  });
  it("extracts hail size, polygon, radar-indicated classification and stable key", () => {
    const [r] = parseNwsAlerts([mk() as never]);
    expect(r.sizeIn).toBe(1.75);
    expect(r.classification).toBe("radar_indicated");
    expect(r.dedupeKey).toBe("nws:KFWD.SV.W.0123.2025");
    expect(r.polygon).toContain("Polygon");
    expect(r.lat).toBeGreaterThan(32.9);
  });
  it("treats forecaster-OBSERVED hail as confirmed", () => {
    const [r] = parseNwsAlerts([mk({ parameters: { maxHailSize: ["2.00"], hailThreat: ["OBSERVED"] } }) as never]);
    expect(r.classification).toBe("confirmed");
  });
  it("ignores warnings without hail size or geometry, and other events", () => {
    expect(parseNwsAlerts([mk({ parameters: { maxHailSize: ["0.00"] } }) as never])).toHaveLength(0);
    expect(parseNwsAlerts([mk({}, null) as never])).toHaveLength(0);
    expect(parseNwsAlerts([mk({ event: "Tornado Warning" }) as never])).toHaveLength(0);
  });
  it("vtec key is stable across updates", () => expect(vtecKey("/O.CON.KFWD.SV.W.0123.250601T2100Z-250601T2145Z/")).toBe(vtecKey("/O.NEW.KFWD.SV.W.0123.250601T2100Z-250601T2145Z/")));
});

describe("hail report ingestion, deduplication and storm clustering", () => {
  let db: Db;
  beforeAll(async () => { db = await testDb(); });
  afterAll(async () => { await db.close(); });

  it("inserts reports, groups nearby reports in time into one storm event, separates distant ones", async () => {
    const t = new Date(Date.now() - 2 * 3600_000);
    const res = await ingestReports(db, [
      report({ lat: 32.9, lon: -97.0, sizeIn: 1.0, occurredAt: t, dedupeKey: "a" }),
      report({ lat: 32.95, lon: -97.05, sizeIn: 1.75, occurredAt: new Date(t.getTime() + 20 * 60_000), dedupeKey: "b" }),
      report({ lat: 35.5, lon: -97.5, sizeIn: 1.25, occurredAt: t, dedupeKey: "c" }), // ~190 mi away
      report({ lat: 32.92, lon: -97.01, sizeIn: 1.5, occurredAt: new Date(t.getTime() + 9 * 3600_000), dedupeKey: "d" }), // same place, 9 h later
    ]);
    expect(res.inserted).toBe(4);
    const events = await db.query<{ report_count: number; max_hail_in: number }>("SELECT report_count, max_hail_in FROM storm_events ORDER BY report_count DESC");
    expect(events).toHaveLength(3);
    expect(events[0].report_count).toBe(2);
    expect(events[0].max_hail_in).toBe(1.75);
  });

  it("does not duplicate reports when the same feed is ingested again", async () => {
    const r = report({ lat: 30.1, lon: -95.1, sizeIn: 1.0, dedupeKey: "dup-1" });
    expect((await ingestReports(db, [r])).inserted).toBe(1);
    const again = await ingestReports(db, [r, r]);
    expect(again.inserted).toBe(0);
    expect(again.unchanged).toBe(2);
    const [{ n }] = await db.query<{ n: number }>("SELECT count(*)::int n FROM hail_reports WHERE dedupe_key='dup-1'");
    expect(n).toBe(1);
  });

  it("updates a report in place when its size is corrected and refreshes the event", async () => {
    await ingestReports(db, [report({ lat: 31.1, lon: -94.1, sizeIn: 1.0, dedupeKey: "chg-1" })]);
    const res = await ingestReports(db, [report({ lat: 31.1, lon: -94.1, sizeIn: 2.0, dedupeKey: "chg-1" })]);
    expect(res.updated).toBe(1);
    const [e] = await db.query<{ max_hail_in: number }>("SELECT e.max_hail_in FROM storm_events e JOIN hail_reports r ON r.storm_event_id=e.id WHERE r.dedupe_key='chg-1'");
    expect(e.max_hail_in).toBe(2.0);
  });

  it("enqueues exactly one processing job per event state (idempotent)", async () => {
    const r = report({ lat: 29.5, lon: -98.5, sizeIn: 1.5, dedupeKey: "job-1" });
    await ingestReports(db, [r]);
    await ingestReports(db, [r]);
    const [ev] = await db.query<{ id: string }>("SELECT e.id FROM storm_events e JOIN hail_reports r ON r.storm_event_id=e.id WHERE r.dedupe_key='job-1'");
    const jobs = await db.query("SELECT id FROM jobs WHERE type='storm.process' AND payload->>'stormEventId'=$1", [ev.id]);
    expect(jobs).toHaveLength(1);
  });

  it("stores confirmed vs radar-indicated separately and can filter on it", async () => {
    await ingestReports(db, [
      report({ lat: 28.1, lon: -99.1, sizeIn: 1.5, dedupeKey: "cls-c", classification: "confirmed" }),
      report({ lat: 28.2, lon: -99.2, sizeIn: 1.5, dedupeKey: "cls-r", classification: "radar_indicated", source: "nws_warning" }),
    ]);
    const conf = await searchReports(db, { lat: 28.15, lon: -99.15, radiusMi: 30, classification: "confirmed" });
    const radar = await searchReports(db, { lat: 28.15, lon: -99.15, radiusMi: 30, classification: "radar_indicated" });
    expect(conf.every((r) => r.classification === "confirmed")).toBe(true);
    expect(radar.every((r) => r.classification === "radar_indicated")).toBe(true);
    expect(conf.length).toBeGreaterThan(0);
    expect(radar.length).toBeGreaterThan(0);
  });

  it("radius search uses exact distance and hail-size/date filters", async () => {
    await ingestReports(db, [
      report({ lat: 27.0, lon: -97.0, sizeIn: 2.5, dedupeKey: "geo-near" }),
      report({ lat: 27.0, lon: -95.5, sizeIn: 2.5, dedupeKey: "geo-far" }), // ~92 mi east
      report({ lat: 27.01, lon: -97.01, sizeIn: 0.75, dedupeKey: "geo-small" }),
      report({ lat: 27.02, lon: -97.02, sizeIn: 2.0, dedupeKey: "geo-old", occurredAt: new Date(Date.now() - 40 * 86400_000) }),
    ]);
    const near = await searchReports(db, { lat: 27.0, lon: -97.0, radiusMi: 25, minHailIn: 1, since: new Date(Date.now() - 7 * 86400_000) });
    expect(near.map((r) => r.dedupe_key).sort()).toEqual(["geo-near"]);
    const wide = await searchReports(db, { lat: 27.0, lon: -97.0, radiusMi: 100, minHailIn: 1, since: new Date(Date.now() - 7 * 86400_000) });
    expect(wide.map((r) => r.dedupe_key).sort()).toEqual(["geo-far", "geo-near"]);
  });
});
