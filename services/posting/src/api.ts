import Fastify from "fastify";
import type { FastifyRequest } from "fastify";
import { createReadStream } from "node:fs";
import { z, ZodError } from "zod";
import type { QboClient } from "@ipa/qbo";
import type { Db } from "./db.ts";
import type { PostingService } from "./service.ts";
import type { PipelineDeps } from "./pipeline.ts";
import { processReceived } from "./pipeline.ts";
import type { Principal, Role } from "./auth.ts";
import { AuthError, authenticate, requireRole } from "./auth.ts";
import { reconcile } from "./reconcile.ts";
import type { Resolution } from "./recovery.ts";
import { RecoveryDesk } from "./recovery.ts";
import type { LLMClient } from "@ipa/llm";
import { LiveSource } from "./investigator/source.ts";
import { runbookProposal, toResolution, validateProposal } from "./investigator/proposal.ts";
import { investigate } from "./investigator/agent.ts";
import type { AlertThresholds } from "./alerts.ts";
import { checkAlerts } from "./alerts.ts";

const UPLOAD_MIME = ["application/pdf", "image/png", "image/jpeg"];
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

export interface ApiDeps {
  db: Db;
  svc: PostingService;
  qbo: QboClient;
  pipeline: PipelineDeps | null;
  /** Map stored source names to files on disk (demo documents live under data/). Uploaded documents come from the DB. */
  resolveDocument: (sourceName: string) => string | null;
  /** API key hash -> principal (see auth.ts). Every route except health/readiness needs a key. */
  keys: Map<string, Principal>;
  /** Exact origins allowed to call the API from a browser (e.g. the review UI). Empty = no CORS headers. */
  corsOrigins?: string[];
  /** Structured request logs (pino via Fastify). */
  logger?: boolean;
  /** Readiness probe beyond the DB: e.g. "worker heartbeat recent". */
  ready?: () => Promise<{ ok: boolean; detail: Record<string, unknown> }>;
  /** Largest accepted upload (default 10 MB; larger requests get 413). */
  maxUploadBytes?: number;
  /** Uploads waiting for intake (status RECEIVED) above which new uploads get 429 (default 50). */
  maxIntakeBacklog?: number;
  /** Alert thresholds for /api/alerts (default: docs/RUNBOOK.md "Alerts"). */
  alertThresholds?: AlertThresholds;
  /** RecoveryDesk quiet period (default 120 s; tests use 0). */
  recoveryQuietPeriodMs?: number;
  /** LLM for the recovery investigator; without it the investigate route returns the runbook rules' proposal only. */
  investigator?: { llm: LLMClient; model?: string };
}

export async function listInvoices(db: Db, status?: string) {
  const r = await db.query(
    `select i.id, i.status, i.decision, i.source_name, i.source_mime, i.fields->>'vendorName' as vendor, i.fields->>'invoiceNumber' as invoice_number,
            (i.fields->>'totalMinor')::bigint as total_minor, i.fields->>'currency' as currency, i.updated_at,
            coalesce((select jsonb_agg(d->>'code') from jsonb_array_elements(i.match->'route'->'reasons') d), '[]') as reasons,
            (i.explanation ? 'explanation' and not (i.explanation ? 'error') and coalesce((i.explanation->>'withheld')::boolean, false) = false) as has_draft,
            (select count(*) from recovery_queue q where q.invoice_id = i.id and q.resolved_at is null)::int as open_recovery
       from invoices i ${status ? "where i.status = $1" : ""} order by i.id`,
    status ? [status] : [],
  );
  return r.rows;
}

export async function invoiceDetail(db: Db, id: number) {
  const inv = (await db.query("select * from invoices where id = $1", [id])).rows[0];
  if (!inv) return null;
  const [audit, attempts, posting, recovery, approvals] = await Promise.all([
    db.query("select id, at, actor, action, from_status, to_status, detail from audit_log where invoice_id = $1 order by id", [id]),
    db.query("select a.attempt_no, a.worker, a.request_id, a.started_at, a.finished_at, a.outcome, a.remote_bill_id, a.http_status, a.error from post_attempts a join outbox o on o.id = a.outbox_id where o.invoice_id = $1 order by a.id", [id]),
    db.query("select * from postings where invoice_id = $1", [id]),
    db.query("select * from recovery_queue where invoice_id = $1 order by id", [id]),
    db.query("select id, approved_content_hash, approved_version, approver, created_at, voided_at, void_reason from approvals where invoice_id = $1 order by id", [id]),
  ]);
  return { invoice: inv, audit: audit.rows, attempts: attempts.rows, posting: posting.rows[0] ?? null, recovery: recovery.rows, approvals: approvals.rows };
}

export async function stats(db: Db) {
  const byStatus = (await db.query("select status, count(*)::int as n from invoices group by status")).rows;
  const openRecovery = (await db.query("select count(*)::int as n from recovery_queue where resolved_at is null")).rows[0].n;
  const lastRecon = (await db.query("select * from reconciliation_runs order by id desc limit 1")).rows[0] ?? null;
  return { byStatus: Object.fromEntries(byStatus.map((r) => [r.status, r.n])), openRecovery, lastReconciliation: lastRecon };
}

export function buildApi(d: ApiDeps) {
  const app = Fastify({ logger: d.logger ? { level: process.env.LOG_LEVEL ?? "info" } : false, bodyLimit: 20 * 1024 * 1024, requestTimeout: 300_000 });
  app.setErrorHandler((err: Error & { status?: number; statusCode?: number; code?: string }, req, reply) => {
    if (err instanceof ZodError) return reply.status(400).send({ error: "invalid request", issues: err.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`) });
    const status = err instanceof AuthError ? err.status : err.status ?? err.statusCode ?? (err.code === "23505" ? 409 : 500);
    if (status >= 500 || err.code) req.log.error({ err }, "request failed");
    // Database errors (they carry a SQLSTATE code) are not echoed: their text names tables and constraints.
    const message = status >= 500 ? "internal error" : err.code === "23505" ? "conflicts with an existing record" : err.message;
    return reply.status(status).send({ error: message });
  });
  const origins = new Set(d.corsOrigins ?? []);
  app.addHook("onRequest", async (req, reply) => {
    const origin = req.headers.origin;
    if (origin && origins.has(origin)) {
      reply.header("access-control-allow-origin", origin);
      reply.header("vary", "origin");
      reply.header("access-control-allow-headers", "content-type, authorization");
    }
  });
  app.options("/*", async (_req, reply) => reply.status(204).send());
  app.addContentTypeParser(["application/pdf", "image/png", "image/jpeg"], { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  /** The caller, from the API key; never from the request body. */
  const who = (req: FastifyRequest, role: Role): Principal => {
    const p = authenticate(d.keys, req.headers.authorization);
    requireRole(p, role);
    return p;
  };
  const Id = z.object({ id: z.coerce.number().int().positive() });

  app.get("/api/health", async () => ({ ok: true }));
  app.get("/api/ready", async (_req, reply) => {
    const checks: Record<string, unknown> = {};
    try {
      const m = await d.db.query("select count(*)::int as n from schema_migrations");
      checks.db = "ok";
      checks.migrations = m.rows[0].n;
    } catch (e) {
      checks.db = (e as Error).message;
    }
    const extra = d.ready ? await d.ready() : { ok: true, detail: {} };
    const ok = checks.db === "ok" && extra.ok;
    return reply.status(ok ? 200 : 503).send({ ok, ...checks, ...extra.detail });
  });
  // For a monitor or pager: counts and ages only (no invoice data), so it is open like /api/ready. Always 200; the
  // caller alerts on `firing`. It reads the database, so it sees a stopped worker or reconciler.
  app.get("/api/alerts", async () => {
    const { metrics, alerts } = await checkAlerts(d.db, d.alertThresholds);
    return { firing: alerts.length, alerts, metrics };
  });
  app.get("/api/whoami", async (req) => who(req, "clerk"));
  app.get("/api/stats", async (req) => (who(req, "clerk"), stats(d.db)));
  app.get("/api/invoices", async (req) => {
    who(req, "clerk");
    const q = z.object({ status: z.string().regex(/^[A-Z_]+$/).optional() }).parse(req.query);
    return listInvoices(d.db, q.status);
  });
  app.get("/api/invoices/:id", async (req, reply) => {
    who(req, "clerk");
    return (await invoiceDetail(d.db, Id.parse(req.params).id)) ?? reply.status(404).send({ error: "not found" });
  });
  app.get("/api/invoices/:id/document", async (req, reply) => {
    who(req, "clerk");
    const id = Id.parse(req.params).id;
    const inv = (await d.db.query("select i.source_name, i.source_mime, d.bytes, d.mime from invoices i left join documents d on d.sha256 = i.source_sha256 where i.id = $1", [id])).rows[0];
    // A rendered preview (demo: page-1 PNG) wins over the stored original, which browsers cannot show in an <img>.
    const file = inv ? d.resolveDocument(inv.source_name) : null;
    if (!file && inv?.bytes) return reply.type(inv.mime).send(inv.bytes);
    if (!file) return reply.status(404).send({ error: "no document" });
    return reply.type(file.endsWith(".png") ? "image/png" : inv.source_mime).send(createReadStream(file));
  });
  /** Upload: raw body with the document's content type; ?name=<file name>. The bytes are stored before extraction. */
  app.post("/api/invoices", { bodyLimit: d.maxUploadBytes ?? MAX_UPLOAD_BYTES }, async (req, reply) => {
    const p = who(req, "clerk");
    if (!d.pipeline) return reply.status(503).send({ error: "pipeline disabled" });
    const mime = String(req.headers["content-type"] ?? "").split(";")[0]!;
    if (!UPLOAD_MIME.includes(mime)) return reply.status(415).send({ error: `unsupported document type ${mime || "(none)"}; send application/pdf, image/png or image/jpeg` });
    // Backlog bound: refuse before storing, so a burst cannot queue unbounded OCR/LLM work. The client retries.
    const backlog = Number((await d.db.query("select count(*) as n from invoices where status = 'RECEIVED'")).rows[0].n);
    if (backlog >= (d.maxIntakeBacklog ?? 50)) return reply.status(429).header("retry-after", "30").send({ error: `intake backlog is full (${backlog} documents waiting); retry later` });
    const q = z.object({ name: z.string().min(1).max(200).optional() }).parse(req.query);
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) return reply.status(400).send({ error: "send the document as the raw request body (application/pdf, image/png or image/jpeg)" });
    const { id } = await d.svc.receive({ bytes: req.body, mime, name: q.name ?? `upload-${Date.now()}` }, p.user);
    // Extraction runs after the row exists; a failure there routes the invoice to a person instead of losing it.
    const done = processReceived(d.pipeline, id).catch((e) => req.log.error({ err: e, invoiceId: id }, "intake failed"));
    if ((req.query as Record<string, string>).wait === "0") return reply.status(202).send({ id, status: "RECEIVED" });
    await done;
    return (await d.db.query("select id, status from invoices where id = $1", [id])).rows[0];
  });
  app.post("/api/invoices/:id/approve", async (req) => {
    const p = who(req, "approver");
    const id = Id.parse(req.params).id;
    const b = z.object({ contentHash: z.string().min(1) }).parse(req.body);
    await d.svc.approve(id, p.user, b.contentHash);
    return invoiceDetail(d.db, id);
  });
  app.post("/api/invoices/:id/reject", async (req) => {
    const p = who(req, "approver");
    const id = Id.parse(req.params).id;
    const b = z.object({ reason: z.string().min(1).max(500) }).parse(req.body);
    await d.svc.reject(id, p.user, b.reason);
    return invoiceDetail(d.db, id);
  });
  app.post("/api/invoices/:id/edit", async (req) => {
    const p = who(req, "clerk");
    const id = Id.parse(req.params).id;
    const b = z.object({ patch: z.record(z.string(), z.unknown()), version: z.number().int().optional() }).parse(req.body);
    await d.svc.edit(id, p.user, b.patch, b.version);
    return invoiceDetail(d.db, id);
  });
  app.get("/api/recovery", async (req) => (who(req, "clerk"), (await d.db.query("select q.*, i.fields->>'invoiceNumber' as invoice_number from recovery_queue q left join invoices i on i.id = q.invoice_id order by q.id")).rows));
  app.post("/api/recovery/:id/resolve", async (req) => {
    const p = who(req, "controller");
    const id = Id.parse(req.params).id;
    await new RecoveryDesk(d.db, d.qbo, { quietPeriodMs: d.recoveryQuietPeriodMs }).resolve(id, ResolutionBody.parse(req.body) as Resolution, p.user);
    return { ok: true };
  });
  // Read-only: what the runbook rules (and the LLM investigator, when configured) propose, each with the gate's
  // verdict and the RecoveryDesk call a controller would make. Nothing executes here.
  app.post("/api/recovery/:id/investigate", async (req) => {
    who(req, "approver");
    const id = Id.parse(req.params).id;
    const src = new LiveSource(d.db, d.qbo, id);
    const item = await src.item();
    const gate = { quietPeriodMs: d.recoveryQuietPeriodMs };
    const rules = await runbookProposal(src);
    const out: Record<string, unknown> = { item, rules: { proposal: rules, validation: await validateProposal(src, rules, gate), execute: toResolution(rules, item) } };
    if (d.investigator) {
      const inv = await investigate(src, d.investigator.llm, { model: d.investigator.model });
      out.agent = { proposal: inv.proposal, raw: inv.raw, validation: inv.validation, execute: toResolution(inv.proposal, item), steps: inv.steps, trace: inv.trace, costUsd: inv.costUsd };
    } else out.agent = null;
    return out;
  });
  app.get("/api/audit", async (req) => {
    who(req, "clerk");
    const q = z.object({ limit: z.coerce.number().int().min(1).max(1000).default(200) }).parse(req.query);
    return (await d.db.query("select a.*, i.fields->>'invoiceNumber' as invoice_number from audit_log a left join invoices i on i.id = a.invoice_id order by a.id desc limit $1", [q.limit])).rows;
  });
  app.post("/api/reconcile", async (req) => (who(req, "controller"), reconcile(d.db, d.qbo)));
  app.get("/api/settings", async (req) => (who(req, "clerk"), (await d.db.query("select key, value, updated_by, updated_at from settings order by key")).rows));
  app.post("/api/settings/:key", async (req) => {
    const p = who(req, "controller");
    const key = z.enum(["auto_approve_enabled", "posting_paused"]).parse((req.params as { key: string }).key);
    const b = z.object({ value: z.boolean() }).parse(req.body);
    await d.svc.setSetting(key, b.value, p.user);
    return { key, value: b.value };
  });
  return app;
}

const ResolutionBody = z.discriminatedUnion("action", [
  z.object({ action: z.literal("adopt"), billId: z.string().min(1), override: z.object({ reason: z.string().min(3) }).optional() }),
  z.object({ action: z.literal("retry") }),
  z.object({ action: z.literal("close_not_posted"), reason: z.string().min(3) }),
  z.object({ action: z.literal("accept_ledger") }),
  z.object({ action: z.literal("acknowledge_deleted"), reason: z.string().min(3) }),
  z.object({ action: z.literal("confirm_duplicate_voided") }),
  z.object({ action: z.literal("confirm_auth_restored") }),
]);
