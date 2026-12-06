// API process (non-demo entry point): `tsx services/posting/src/bin/api.ts`. Configuration is validated at boot
// (src/settings_env.ts); without IPA_API_KEYS it refuses to start unless IPA_DEMO_MODE=1. Migrates on start
// (IPA_MIGRATE_ON_START=0 to skip), resumes intake left RECEIVED by a restart, and serves /api/health + /api/ready.
import path from "node:path";
import { Parser } from "@ipa/extract";
import { TracingClient, createClient } from "@ipa/llm";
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
const app = buildApi({ db, svc, qbo, pipeline, resolveDocument: () => null, keys, corsOrigins, logger: true });
await app.listen({ port: cfg.PORT, host: cfg.HOST });
const resumed = await resumeIntake(pipeline, 60_000).catch((e) => (app.log.error({ err: e }, "resume intake failed"), 0));
app.log.info({ resumed, demoMode: cfg.IPA_DEMO_MODE === "1", principals: keys.size }, "api ready");
const shutdown = async () => {
  await app.close();
  await parser.close();
  await db.end();
  await stopTracing?.();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
