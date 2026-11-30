import { tick } from "../src/lib/jobs/worker";

async function main() {
  console.log(await tick(undefined, { maxMs: 120_000, maxJobs: 200 }));
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
