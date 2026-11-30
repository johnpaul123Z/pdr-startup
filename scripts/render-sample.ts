/** Dev helper: render the three ad creative formats with sample text to ./.data/creative-samples/ for a visual check. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ALL_FORMATS, renderCreative } from "../src/lib/ads/creative";

async function main() {
  const dir = join(process.cwd(), ".data", "creative-samples");
  mkdirSync(dir, { recursive: true });
  for (const f of ALL_FORMATS) {
    const png = await renderCreative(f, {
      shopName: "Sample PDR Shop", headline: "Hail damage on your vehicle?", subline: "Hail reported near Dallas", cta: "Request an inspection",
      phone: "(214) 555-0100", website: "https://example.com", logoDataUri: null,
    });
    writeFileSync(join(dir, `${f}.png`), png);
    console.log("wrote", join(dir, `${f}.png`));
  }
}
main();
