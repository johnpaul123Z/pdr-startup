/** Starts the background worker inside the server process when configured (long-running hosts / local dev). */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { env } = await import("./lib/env");
  if (!env.inProcessWorker) return;
  const { startWorker } = await import("./lib/jobs/worker");
  startWorker();
}
