import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS } from "./schema";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;

export interface Queryable {
  query<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  kind: "pglite" | "pg";
  tx<R>(fn: (q: Queryable) => Promise<R>): Promise<R>;
  close(): Promise<void>;
}

async function createPglite(dataDir?: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = dataDir ? new PGlite(dataDir) : new PGlite();
  await pg.waitReady;
  type Runner = { query: (sql: string, params?: never[]) => Promise<{ rows: unknown[] }> };
  const wrap = (c: Runner): Queryable => ({
    async query<T>(sql: string, params?: unknown[]) {
      const res = await c.query(sql, params as never[]);
      return res.rows as T[];
    },
  });
  return {
    kind: "pglite",
    ...wrap(pg),
    tx: (fn) => pg.transaction((t) => fn(wrap(t as never))),
    close: () => pg.close(),
  };
}

async function createPg(url: string): Promise<Db> {
  const { Pool, types } = await import("pg");
  types.setTypeParser(20, (v: string) => parseInt(v, 10)); // int8
  types.setTypeParser(1700, (v: string) => parseFloat(v)); // numeric
  const needsSsl = !/localhost|127\.0\.0\.1/.test(url) && !/sslmode=disable/.test(url);
  const pool = new Pool({
    connectionString: url,
    max: Number(process.env.DB_POOL_MAX || (process.env.VERCEL ? 3 : 5)),
    ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
  });
  return {
    kind: "pg",
    async query<T>(sql: string, params?: unknown[]) {
      const res = await pool.query(sql, params as never[]);
      return res.rows as T[];
    },
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const out = await fn({
          async query<T>(sql: string, params?: unknown[]) {
            const res = await client.query(sql, params as never[]);
            return res.rows as T[];
          },
        });
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

export async function migrate(db: Db): Promise<void> {
  await db.query(
    "CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  await db.tx(async (q) => {
    // Serialise concurrent boots (web + worker) on the same database.
    await q.query("SELECT pg_advisory_xact_lock(727274)");
    const done = new Set((await q.query<{ id: string }>("SELECT id FROM schema_migrations")).map((r) => r.id));
    for (const m of MIGRATIONS) {
      if (done.has(m.id)) continue;
      for (const stmt of splitStatements(m.sql)) await q.query(stmt);
      await q.query("INSERT INTO schema_migrations (id) VALUES ($1)", [m.id]);
    }
  });
}

/** Naive but sufficient splitter: our migrations contain no semicolons inside literals. */
function splitStatements(sql: string): string[] {
  return sql
    .split(/;\s*\n/)
    .map((s) => s.trim().replace(/;$/, ""))
    .filter(Boolean);
}

/** Open an isolated database. `memory: true` is used by the test-suite. */
export async function openDb(opts: { url?: string; memory?: boolean; dataDir?: string } = {}): Promise<Db> {
  let db: Db;
  if (opts.memory) db = await createPglite();
  else if (opts.url) db = await createPg(opts.url);
  else {
    const dir = opts.dataDir || join(process.cwd(), ".data", "pglite");
    mkdirSync(dir, { recursive: true });
    db = await createPglite(dir);
  }
  await migrate(db);
  return db;
}

const g = globalThis as unknown as { __stormrouteDb?: Promise<Db> };

/** Process-wide singleton (survives Next.js hot reloads). */
export function getDb(): Promise<Db> {
  if (!g.__stormrouteDb) {
    g.__stormrouteDb = openDb({ url: process.env.DATABASE_URL || undefined, dataDir: process.env.STORMROUTE_DATA_DIR || undefined }).catch((e) => {
      g.__stormrouteDb = undefined;
      throw e;
    });
  }
  return g.__stormrouteDb;
}

/** Test hook: swap the singleton for an in-memory database. */
export function setDbForTests(db: Db) {
  g.__stormrouteDb = Promise.resolve(db);
}

export async function query<T = Row>(sql: string, params?: unknown[]): Promise<T[]> {
  return (await getDb()).query<T>(sql, params);
}

export async function one<T = Row>(sql: string, params?: unknown[]): Promise<T | null> {
  const rows = await query<T>(sql, params);
  return rows[0] ?? null;
}
