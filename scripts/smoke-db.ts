import { openDb } from "../src/lib/db";

async function main() {
  const db = await openDb({ memory: true });
  console.log("tables:", (await db.query<{ tablename: string }>("select tablename from pg_tables where schemaname='public' order by 1")).map((r) => r.tablename).join(","));
  const [{ id }] = await db.query<{ id: string }>("insert into shops (name, slug) values ('t','t') returning id");
  await db.tx(async (q) => {
    await q.query("insert into shop_settings (shop_id) values ($1)", [id]);
  });
  console.log((await db.query("select placements, min_hail_in from shop_settings"))[0]);
  await db.close();
}
main();
