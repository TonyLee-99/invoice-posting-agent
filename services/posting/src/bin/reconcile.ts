// Scheduled reconciliation: `tsx services/posting/src/bin/reconcile.ts` runs every RECONCILE_INTERVAL_MS (default 24 h);
// RECONCILE_ONCE=1 runs once and exits (cron / k8s CronJob style). A failed run is recorded as failed and logged.
import { connect } from "../db.ts";
import { qboFromEnv } from "../config.ts";
import { reconcile } from "../reconcile.ts";
import { inSpan, startTracing } from "../telemetry.ts";

const stopTracing = process.env.IPA_TRACE_FILE ? startTracing(process.env.IPA_TRACE_FILE, "ipa-reconcile") : null;
const db = connect(process.env.DATABASE_URL);
const qbo = qboFromEnv(db);
const every = Number(process.env.RECONCILE_INTERVAL_MS ?? 86_400_000);
const log = (o: Record<string, unknown>) => process.stdout.write(JSON.stringify({ at: new Date().toISOString(), ...o }) + "\n");
async function once() {
  // One run at a time across replicas: a session-level advisory lock held for the run.
  const c = await db.connect();
  try {
    if (!(await c.query("select pg_try_advisory_lock(7342001) as ok")).rows[0].ok) return log({ level: "info", msg: "reconciliation skipped: another run holds the lock" });
    try {
      log({ level: "info", msg: "reconciliation finished", ...(await inSpan("reconcile", {}, () => reconcile(db, qbo))) });
    } finally {
      await c.query("select pg_advisory_unlock(7342001)");
    }
  } catch (e) {
    log({ level: "error", msg: "reconciliation failed", error: (e as Error).message });
  } finally {
    c.release();
  }
}
await once();
if (process.env.RECONCILE_ONCE === "1") {
  await db.end();
  await stopTracing?.();
} else {
  // Sequential, not setInterval: a slow run never overlaps the next one.
  for (;;) {
    await new Promise((r) => setTimeout(r, every));
    await once();
  }
}
