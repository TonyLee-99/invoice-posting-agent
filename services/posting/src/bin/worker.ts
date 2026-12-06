// Outbox worker process: `tsx services/posting/src/bin/worker.ts`. Config from env (see src/config.ts).
// IPA_TRACE_FILE=<path> writes its post_bill spans (linked to the approval's trace) as JSONL.
// WORKER_PAUSE_AT=<crash point> makes it print "PAUSED <point>" and hang there (used by the SIGKILL test).
import { connect } from "../db.ts";
import { qboFromEnv } from "../config.ts";
import type { CrashPoint } from "../worker.ts";
import { OutboxWorker } from "../worker.ts";
import { startTracing } from "../telemetry.ts";

const stopTracing = process.env.IPA_TRACE_FILE ? startTracing(process.env.IPA_TRACE_FILE, "ipa-worker") : null;
const db = connect(process.env.DATABASE_URL);
const pauseAt = process.env.WORKER_PAUSE_AT as CrashPoint | undefined;
const worker = new OutboxWorker(db, qboFromEnv(db), {
  workerId: process.env.WORKER_ID,
  requestTimeoutMs: Number(process.env.QBO_TIMEOUT_MS ?? 15_000),
  ...(process.env.WORKER_LEASE_MS ? { leaseMs: Number(process.env.WORKER_LEASE_MS) } : {}),
  hooks: {
    async at(point) {
      if (point === pauseAt) {
        process.stdout.write(`PAUSED ${point}\n`);
        await new Promise(() => {}); // hang until killed
      }
    },
  },
});

let stopping = false;
process.on("SIGTERM", () => (stopping = true));
process.on("SIGINT", () => (stopping = true));
const idleMs = Number(process.env.WORKER_IDLE_MS ?? 500);
let failures = 0;
while (!stopping) {
  try {
    const done = await worker.tick();
    failures = 0;
    if (done.length === 0) await new Promise((r) => setTimeout(r, idleMs));
  } catch (e) {
    // A database blip or a bug in one job must not kill the process; the claimed job's lease expires and it is
    // picked up again. Back off so a persistent failure does not spin.
    failures++;
    const delay = Math.min(30_000, idleMs * 2 ** Math.min(failures, 6));
    process.stderr.write(JSON.stringify({ level: "error", msg: "worker tick failed", worker: worker.id, failures, delayMs: delay, error: (e as Error).message }) + "\n");
    await new Promise((r) => setTimeout(r, delay));
  }
}
await db.end();
await stopTracing?.();
