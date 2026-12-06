// API process (non-demo entry point): `tsx services/posting/src/bin/api.ts`. Configuration is validated at boot
// (src/settings_env.ts); without IPA_API_KEYS it refuses to start unless IPA_DEMO_MODE=1. Migrates on start
// (IPA_MIGRATE_ON_START=0 to skip), resumes intake left RECEIVED (at start and every IPA_INTAKE_SWEEP_MS), and serves /api/health + /api/ready.
import path from "node:path";
import { Parser } from "@ipa/extract";
import { TracingClient, createClient } from "@ipa/llm";
import type { AlertCode } from "../alerts.ts";
import { checkAlerts } from "../alerts.ts";
import { buildApi } from "../api.ts";
import { qboFromEnv } from "../config.ts";
import { connect, migrate } from "../db.ts";
import { resumeIntake } from "../pipeline.ts";
import { PostingService } from "../service.ts";
import { loadApiEnv } from "../settings_env.ts";
import { startTracing } from "../telemetry.ts";

let loaded: ReturnType<typeof loadApiEnv>;
try {
  loaded = loadApiEnv();
} catch (e) {
  process.stderr.write(`${(e as Error).message}\n`);
  process.exit(2);
}
const { cfg, keys, corsOrigins } = loaded;
const stopTracing = cfg.IPA_TRACE_FILE ? startTracing(cfg.IPA_TRACE_FILE) : null;
const db = connect(cfg.DATABASE_URL);
if (cfg.IPA_MIGRATE_ON_START === "1") await migrate(db);
const qbo = qboFromEnv(db);
const svc = new PostingService(db, { realmId: cfg.QBO_REALM_ID ?? cfg.IPA_REALM_ID ?? "" });
const root = path.resolve(import.meta.dirname, "../../../..");
const parser = new Parser({ cacheDir: path.join(root, "cache/replay/parse"), tessdataDir: path.join(root, "data/tessdata"), offline: cfg.IPA_LLM_BACKEND === "replay" });
const pipeline = { svc, parser, llm: new TracingClient(createClient(cfg.IPA_LLM_BACKEND, { concurrency: 2 })), model: cfg.IPA_MODEL };
// The investigate route calls the LLM investigator only when a model is configured; otherwise it shows the rules.
const investigator = process.env.IPA_INVESTIGATOR_MODEL ? { llm: pipeline.llm, model: process.env.IPA_INVESTIGATOR_MODEL } : undefined;
const app = buildApi({ db, svc, qbo, pipeline, resolveDocument: () => null, keys, corsOrigins, logger: true, investigator });
await app.listen({ port: cfg.PORT, host: cfg.HOST });
const resumed = await resumeIntake(pipeline, 60_000).catch((e) => (app.log.error({ err: e }, "resume intake failed"), 0));
app.log.info({ resumed, demoMode: cfg.IPA_DEMO_MODE === "1", principals: keys.size }, "api ready");
// Recurring sweep, not only at start: an upload younger than the age limit when the process restarted, or one whose
// failure could not be recorded (DB blip), is still finished. Each intake runs under a per-invoice advisory claim, so
// replicas sweeping together extract it once.
let sweeping = false;
const sweep = setInterval(() => {
  if (sweeping) return;
  sweeping = true;
  void resumeIntake(pipeline, 60_000)
    .then((n) => n && app.log.info({ resumed: n }, "intake sweep"))
    .catch((e) => app.log.error({ err: e }, "intake sweep failed"))
    .finally(() => (sweeping = false));
}, Number(process.env.IPA_INTAKE_SWEEP_MS ?? 30_000));
// Minimal alert path: every minute, log each alert when it starts and when it clears (one structured line each, for a
// log-based pager), and keep /api/alerts for a poller.
const firing = new Set<AlertCode>();
const alertTimer = setInterval(() => {
  void checkAlerts(db)
    .then(({ alerts }) => {
      const now = new Set(alerts.map((a) => a.code));
      for (const a of alerts) if (!firing.has(a.code)) app.log.warn({ alert: a.code, value: a.value, threshold: a.threshold }, `alert firing: ${a.message}`);
      for (const c of firing) if (!now.has(c)) app.log.info({ alert: c }, "alert cleared");
      firing.clear();
      for (const c of now) firing.add(c);
    })
    .catch((e) => app.log.error({ err: e }, "alert check failed"));
}, Number(process.env.IPA_ALERT_CHECK_MS ?? 60_000));
const shutdown = async () => {
  clearInterval(sweep);
  clearInterval(alertTimer);
  await app.close();
  await parser.close();
  await db.end();
  await stopTracing?.();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
