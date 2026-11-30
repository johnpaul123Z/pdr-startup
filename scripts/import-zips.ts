import { getDb } from "../src/lib/db";
import { importPopulation, importZipCodes } from "../src/lib/zip/import";

async function main() {
  const db = await getDb();
  console.log("ZIPs imported:", await importZipCodes(db));
  try { console.log("Population rows:", await importPopulation(db)); } catch (e) { console.warn("Population import failed (will retry via worker):", String(e)); }
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
