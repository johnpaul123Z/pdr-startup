import { startWorker } from "../src/lib/jobs/worker";

// Standalone worker: `npm run worker`. Requires DATABASE_URL (PGlite cannot be shared between processes).
if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required for the standalone worker (the embedded dev database is single-process; the web server runs the worker in-process instead).");
  process.exit(1);
}
const w = startWorker();
const stop = () => { w.stop(); setTimeout(() => process.exit(0), 500); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
