import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db";
import { geocode, parseCityState } from "@/lib/geocode";
import { ingestReports } from "@/lib/weather/ingest";
import { blockNetwork, report, seedZips, testDb } from "./helpers";

describe("geocoding / location search", () => {
  let db: Db;
  let unblock: () => void;
  beforeAll(async () => {
    db = await testDb();
    await seedZips(db, [{ zip: "75001", lat: 32.96, lon: -96.84, city: "Addison" }, { zip: "75002", lat: 33.1, lon: -96.65, city: "Allen" }]);
    await ingestReports(db, [report({ lat: 32.64, lon: -97.28, sizeIn: 3, city: "Everman", dedupeKey: "g1" }), report({ lat: 32.66, lon: -97.3, sizeIn: 2, city: "Everman", dedupeKey: "g2" })]);
    unblock = blockNetwork(); // all of these resolve locally; any network call fails the test
  });
  afterAll(async () => { unblock(); await db.close(); });

  it("parses city/state input in several spellings", () => {
    expect(parseCityState("Dallas, TX")).toEqual({ city: "Dallas", state: "TX" });
    expect(parseCityState("Dallas TX")).toEqual({ city: "Dallas", state: "TX" });
    expect(parseCityState("Oklahoma City, Oklahoma")).toEqual({ city: "Oklahoma City", state: "OK" });
    expect(parseCityState("Nowhere, ZZ")).toBeNull();
  });
  it("finds ZIPs, cities and states from the local data", async () => {
    expect(await geocode(db, "75001")).toMatchObject({ kind: "zip", lat: 32.96, city: "Addison" });
    expect(await geocode(db, "Allen, TX")).toMatchObject({ kind: "city", lat: 33.1 });
    expect(await geocode(db, "Texas")).toMatchObject({ kind: "city", state: "TX" });
    expect(await geocode(db, "99999")).toBeNull();
  });
  it("finds towns that have no ZIP of their own via stored hail-report locations", async () => {
    const r = await geocode(db, "Everman, TX");
    expect(r).toMatchObject({ kind: "city", city: "Everman" });
    expect(r!.lat).toBeCloseTo(32.65, 2);
  });
});
