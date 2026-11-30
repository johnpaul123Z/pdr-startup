import { beforeAll, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db";
import { classifyProvider, liveFeedsHealthy, providerFreshness } from "@/lib/storms";
import { recordProviderResult } from "@/lib/weather/ingest";
import { testDb } from "./helpers";

const NOW = Date.parse("2026-11-30T12:00:00Z");
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const row = (over: Record<string, unknown>) => ({
  provider: "spc", last_success_at: ago(1), last_attempt_at: ago(1), last_error: null, last_error_at: null, consecutive_failures: 0, last_report_count: null, ...over,
});

describe("providerFreshness classification", () => {
  it("live feed is fresh within the window and stale after it", () => {
    expect(classifyProvider(row({ last_success_at: ago(5) }), 20, NOW)).toMatchObject({ kind: "live", stale: false, warning: false });
    expect(classifyProvider(row({ last_success_at: ago(25) }), 20, NOW)).toMatchObject({ kind: "live", stale: true });
    expect(classifyProvider(row({ provider: "nws", last_success_at: ago(21) }), 20, NOW).stale).toBe(true);
  });

  it("live feed that never succeeded is stale", () => {
    expect(classifyProvider(row({ last_success_at: null, consecutive_failures: 2, last_error: "boom" }), 20, NOW).stale).toBe(true);
  });

  it("backfill is never stale, however old its last success", () => {
    const f = classifyProvider(row({ provider: "spc_archive", last_success_at: ago(60 * 24 * 30), last_report_count: 42 }), 20, NOW);
    expect(f).toMatchObject({ kind: "backfill", stale: false, warning: false, warning_reason: null, last_report_count: 42 });
  });

  it("backfill warns when its last attempt failed (even if it succeeded long ago)", () => {
    const f = classifyProvider(row({ provider: "spc_archive", last_success_at: ago(600), last_error: "HTTP 500", consecutive_failures: 1 }), 20, NOW);
    expect(f.stale).toBe(false);
    expect(f.warning).toBe(true);
    expect(f.warning_reason).toContain("HTTP 500");
  });

  it("backfill warns when it has never completed", () => {
    const f = classifyProvider(row({ provider: "spc_archive", last_success_at: null }), 20, NOW);
    expect(f).toMatchObject({ stale: false, warning: true, warning_reason: "Never completed" });
  });
});

describe("overall health", () => {
  const f = (over: Record<string, unknown>) => classifyProvider(row(over), 20, NOW);
  it("an old backfill does not make health fail", () => {
    expect(liveFeedsHealthy([f({ provider: "spc" }), f({ provider: "nws" }), f({ provider: "spc_archive", last_success_at: ago(100000) })])).toBe(true);
  });
  it("a failed backfill does not make health fail", () => {
    expect(liveFeedsHealthy([f({ provider: "spc" }), f({ provider: "spc_archive", last_success_at: null, last_error: "x", consecutive_failures: 3 })])).toBe(true);
  });
  it("fails when every live feed is stale, and when there are no live feeds", () => {
    expect(liveFeedsHealthy([f({ provider: "spc", last_success_at: ago(90) }), f({ provider: "nws", last_success_at: ago(90) }), f({ provider: "spc_archive" })])).toBe(false);
    expect(liveFeedsHealthy([f({ provider: "spc_archive" })])).toBe(false);
    expect(liveFeedsHealthy([])).toBe(false);
  });
});

describe("providerFreshness against the database", () => {
  let db: Db;
  beforeAll(async () => { db = await testDb(); });

  it("a just-run, then aged, archive backfill is not stale; failure surfaces as a warning", async () => {
    await recordProviderResult(db, "spc", true, undefined, 3);
    await recordProviderResult(db, "spc_archive", true, undefined, 17);
    await db.query("UPDATE provider_status SET last_success_at = now() - interval '3 days', last_attempt_at = now() - interval '3 days' WHERE provider='spc_archive'");
    let fresh = await providerFreshness(db);
    let archive = fresh.find((x) => x.provider === "spc_archive")!;
    expect(archive).toMatchObject({ stale: false, warning: false, last_report_count: 17 });
    expect(liveFeedsHealthy(fresh)).toBe(true);

    await recordProviderResult(db, "spc_archive", false, "SPC archive 260101 -> HTTP 503");
    fresh = await providerFreshness(db);
    archive = fresh.find((x) => x.provider === "spc_archive")!;
    expect(archive).toMatchObject({ stale: false, warning: true, consecutive_failures: 1, last_report_count: 17 });
    expect(liveFeedsHealthy(fresh)).toBe(true);

    // A catch-up success (no count) clears the warning but keeps the full backfill's count.
    await recordProviderResult(db, "spc_archive", true, undefined, undefined);
    archive = (await providerFreshness(db)).find((x) => x.provider === "spc_archive")!;
    expect(archive).toMatchObject({ warning: false, last_report_count: 17 });
  });
});
