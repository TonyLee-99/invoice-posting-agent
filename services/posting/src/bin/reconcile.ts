// Scheduled reconciliation: `tsx services/posting/src/bin/reconcile.ts` runs every RECONCILE_INTERVAL_MS (default 24 h);
// RECONCILE_ONCE=1 runs once and exits (cron / k8s CronJob style). A failed run is recorded as failed and logged.
import { connect } from "../db.ts";
import { qboFromEnv } from "../config.ts";
import { reconcile } from "../reconcile.ts";

const db = connect(process.env.DATABASE_URL);
const qbo = qboFromEnv(db);
const every = Number(process.env.RECONCILE_INTERVAL_MS ?? 86_400_000);
const log = (o: Record<string, unknown>) => process.stdout.write(JSON.stringify({ at: new Date().toISOString(), ...o }) + "\n");
async function once() {
  try {
    log({ level: "info", msg: "reconciliation finished", ...(await reconcile(db, qbo)) });
  } catch (e) {
    log({ level: "error", msg: "reconciliation failed", error: (e as Error).message });
  }
}
await once();
if (process.env.RECONCILE_ONCE === "1") await db.end();
else setInterval(() => void once(), every);
