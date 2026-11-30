import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createSession, destroySession, lookupSession, signup, validateSignup, verifyLogin } from "@/lib/auth-core";
import { decryptSecret, encryptSecret, hashPassword, verifyMetaSignature, verifyPassword } from "@/lib/crypto";
import type { Db } from "@/lib/db";
import { claimJob, completeJob, enqueue, enqueueDueSchedules, failJob, upsertSchedule } from "@/lib/jobs/queue";
import { rateLimit } from "@/lib/ratelimit";
import { createHmac } from "node:crypto";
import { seedZips, testDb } from "./helpers";

let db: Db;
beforeAll(async () => { db = await testDb(); });
afterAll(async () => { await db.close(); });

describe("job queue (survives restarts, retries, idempotency)", () => {
  it("dedupes by key, even after the first job finished", async () => {
    const a = await enqueue(db, { type: "t", dedupeKey: "k1" });
    const b = await enqueue(db, { type: "t", dedupeKey: "k1" });
    expect(a).toBeTruthy();
    expect(b).toBeNull();
    const job = await claimJob(db, "w1");
    expect(job?.id).toBe(a);
    await completeJob(db, job!.id);
    expect(await enqueue(db, { type: "t", dedupeKey: "k1" })).toBeNull();
  });

  it("locks: a claimed job is not handed to a second worker", async () => {
    await enqueue(db, { type: "lock-test" });
    const j1 = await claimJob(db, "w1");
    const j2 = await claimJob(db, "w2");
    expect(j1?.type).toBe("lock-test");
    expect(j2 === null || j2.id !== j1!.id).toBe(true);
    await completeJob(db, j1!.id);
    if (j2) await completeJob(db, j2.id);
  });

  it("re-claims a job whose worker died (expired lock) so work survives restarts", async () => {
    const id = (await enqueue(db, { type: "crash-test" }))!;
    const first = await claimJob(db, "dead-worker", 300);
    expect(first?.id).toBe(id);
    await db.query("UPDATE jobs SET locked_until = now() - interval '1 minute' WHERE id=$1", [id]);
    const again = await claimJob(db, "new-worker");
    expect(again?.id).toBe(id);
    expect(again?.attempts).toBe(2);
    await completeJob(db, id);
  });

  it("retries with exponential backoff, then marks the job dead", async () => {
    const id = (await enqueue(db, { type: "fail-test", maxAttempts: 3 }))!;
    const delays: number[] = [];
    for (let i = 1; i <= 3; i++) {
      await db.query("UPDATE jobs SET run_at = now() WHERE id=$1", [id]);
      const job = await claimJob(db, "w");
      expect(job?.id).toBe(id);
      const outcome = await failJob(db, job!, `boom ${i}`);
      const [row] = await db.query<{ status: string; secs: number }>("SELECT status, extract(epoch from run_at - now())::float AS secs FROM jobs WHERE id=$1", [id]);
      delays.push(row.secs);
      expect(outcome).toBe(i < 3 ? "retry" : "dead");
      expect(row.status).toBe(i < 3 ? "queued" : "dead");
    }
    expect(delays[1]).toBeGreaterThan(delays[0]); // backoff grows
    const [{ last_error }] = await db.query<{ last_error: string }>("SELECT last_error FROM jobs WHERE id=$1", [id]);
    expect(last_error).toBe("boom 3");
  });

  it("scheduler enqueues each window once even when run concurrently", async () => {
    await upsertSchedule(db, "unit.sched", "unit.type", 3600);
    await db.tx((q) => enqueueDueSchedules(q));
    await db.query("UPDATE schedules SET next_run_at = now() - interval '1 second' WHERE name='unit.sched'");
    await db.tx((q) => enqueueDueSchedules(q));
    const jobs = await db.query("SELECT id FROM jobs WHERE type='unit.type'");
    expect(jobs).toHaveLength(1);
  });
});

describe("crypto", () => {
  it("encrypts tokens with AES-GCM and detects tampering", () => {
    const enc = encryptSecret("EAAB-secret-token");
    expect(enc).not.toContain("EAAB");
    expect(decryptSecret(enc)).toBe("EAAB-secret-token");
    const parts = enc.split(".");
    parts[3] = Buffer.from("tampered").toString("base64url");
    expect(() => decryptSecret(parts.join("."))).toThrow();
  });
  it("hashes passwords with scrypt and verifies them", async () => {
    const h = await hashPassword("correct horse battery");
    expect(h.startsWith("scrypt$")).toBe(true);
    expect(await verifyPassword("correct horse battery", h)).toBe(true);
    expect(await verifyPassword("wrong", h)).toBe(false);
  });
  it("validates Meta webhook signatures against the raw body", () => {
    const body = '{"entry":[]}';
    const sig = "sha256=" + createHmac("sha256", "s3cret").update(body).digest("hex");
    expect(verifyMetaSignature(body, sig, "s3cret")).toBe(true);
    expect(verifyMetaSignature(body + " ", sig, "s3cret")).toBe(false);
    expect(verifyMetaSignature(body, null, "s3cret")).toBe(false);
    expect(verifyMetaSignature(body, sig, "")).toBe(false);
  });
});

describe("accounts and sessions", () => {
  const input = { email: "owner@shop.test", password: "a-long-password!", shopName: "Dent Co", address: "100 Main St", city: "Plano", state: "TX", zip: "75001" };

  it("validates signup input", () => {
    expect(validateSignup({ ...input, email: "nope" })).toMatch(/email/i);
    expect(validateSignup({ ...input, password: "short" })).toMatch(/10 characters/);
    expect(validateSignup({ ...input, zip: "1" })).toMatch(/ZIP/);
    expect(validateSignup(input)).toBeNull();
  });

  it("creates a shop + owner + default settings, geocoding the address (Census geocoder stubbed)", async () => {
    await seedZips(db, [{ zip: "75001", lat: 32.96, lon: -96.84 }]);
    const orig = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ result: { addressMatches: [{ matchedAddress: "100 MAIN ST, PLANO, TX, 75001", coordinates: { x: -96.85, y: 32.97 }, addressComponents: { zip: "75001" } }] } }))) as never;
    const res = await signup(db, input);
    globalThis.fetch = orig;
    expect(res.ok).toBe(true);
    const [shop] = await db.query<{ lat: number }>("SELECT lat FROM shops WHERE name='Dent Co'");
    expect(shop.lat).toBeCloseTo(32.97, 2);
    const [s] = await db.query<{ auto_launch: boolean; require_approval: boolean }>("SELECT auto_launch, require_approval FROM shop_settings");
    expect(s.auto_launch).toBe(false); // spending automation is opt-in
    expect(s.require_approval).toBe(true);
    expect((await signup(db, input)).ok).toBe(false); // duplicate email
  });

  it("logs in, resolves sessions by hashed token, expires and destroys them", async () => {
    expect(await verifyLogin(db, "owner@shop.test", "wrong-password!")).toBeNull();
    expect(await verifyLogin(db, "nobody@shop.test", "a-long-password!")).toBeNull();
    const u = await verifyLogin(db, "OWNER@shop.test", "a-long-password!");
    expect(u).toBeTruthy();
    const { token } = await createSession(db, u!.id);
    const stored = await db.query<{ id: string }>("SELECT id FROM sessions");
    expect(stored.every((s) => s.id !== token)).toBe(true); // only a hash is stored
    expect((await lookupSession(db, token))?.shop.name).toBe("Dent Co");
    await db.query("UPDATE sessions SET expires_at = now() - interval '1 second'");
    expect(await lookupSession(db, token)).toBeNull();
    const t2 = (await createSession(db, u!.id)).token;
    await destroySession(db, t2);
    expect(await lookupSession(db, t2)).toBeNull();
    expect(await lookupSession(db, undefined)).toBeNull();
  });

  it("rate limits repeated attempts", async () => {
    const results: boolean[] = [];
    for (let i = 0; i < 5; i++) results.push(await rateLimit("t:login", 3, 60));
    expect(results).toEqual([true, true, true, false, false]);
  });
});
