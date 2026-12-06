import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { Parser } from "@ipa/extract";
import { EXTRACTION_PROMPT_VERSION, applyStatedFx, fieldConfidence, llmExtract, toFields } from "@ipa/extract";
import type { LLMClient } from "@ipa/llm";
import { extractJson } from "@ipa/llm";
import { fromMinor } from "@ipa/domain";

import type { PostingService } from "./service.ts";
import { inSpan } from "./telemetry.ts";
import { DRAFT_SYSTEM, Draft, ungroundedNumbers } from "./drafts.ts";

export { DRAFT_SYSTEM } from "./drafts.ts";

export interface PipelineDeps {
  svc: PostingService;
  parser: Parser;
  llm: LLMClient;
  model: string;
  /** Intakes (parse + OCR + LLM extraction) running at once in this process; the rest wait. Default 2. */
  maxConcurrentIntake?: number;
}

/** Advisory-lock namespace for "this invoice's intake is running" (reconcile uses 7342001). */
export const INTAKE_LOCK = 7342002;

const slots = new WeakMap<PipelineDeps, { running: number; waiting: (() => void)[] }>();
async function withIntakeSlot<T>(d: PipelineDeps, fn: () => Promise<T>): Promise<T> {
  let s = slots.get(d);
  if (!s) slots.set(d, (s = { running: 0, waiting: [] }));
  const slot = s;
  while (slot.running >= (d.maxConcurrentIntake ?? 2)) await new Promise<void>((r) => slot.waiting.push(r));
  slot.running++;
  try {
    return await fn();
  } finally {
    slot.running--;
    slot.waiting.shift()?.();
  }
}

/** Intakes running at once in this process (for metrics and tests). */
export function intakeRunning(d: PipelineDeps): number {
  return slots.get(d)?.running ?? 0;
}

const EXT: Record<string, string> = { "application/pdf": ".pdf", "image/png": ".png", "image/jpeg": ".jpg" };

/**
 * Upload -> store the bytes and a RECEIVED invoice row (nothing after this point can lose the upload) -> parse (text
 * layer / OCR) -> LLM extraction (zod-validated, one repair) -> confidence -> deterministic match + route -> for held
 * invoices, an advisory explanation + vendor email draft. The LLM never decides. If parsing or the LLM call fails
 * (after the client's bounded retries), the invoice goes to a person as `extraction_failed` with its document attached.
 */
export async function receiveDocument(d: PipelineDeps, bytes: Buffer, mime: string, name: string): Promise<{ id: number; status: string }> {
  const { id } = await d.svc.receive({ bytes, mime, name });
  return processReceived(d, id);
}

/** Compatibility wrapper for callers that have a file on disk (demo script). */
export async function processDocument(d: PipelineDeps, file: string, mime: string, name: string): Promise<{ id: number; status: string }> {
  return receiveDocument(d, readFileSync(file), mime, name);
}

/** Run parse + extraction + routing for one RECEIVED invoice. Safe to call again for the same id (no-op unless RECEIVED). */
export async function processReceived(d: PipelineDeps, id: number): Promise<{ id: number; status: string; skipped?: string }> {
  return withIntakeSlot(d, async () => {
    // Claim the invoice's intake across processes: the start-up/recurring sweep must not run a second, paid
    // extraction of an upload that is still being processed elsewhere. The lock dies with the session.
    const c = await d.svc.db.connect();
    try {
      const got = (await c.query("select pg_try_advisory_lock($1, $2::int) as ok", [INTAKE_LOCK, id])).rows[0].ok as boolean;
      if (!got) return { id, status: (await d.svc.get(id)).status, skipped: "intake already running" };
      try {
        return await inSpan("intake", { "ipa.invoice_id": id, "gen_ai.request.model": d.model }, () => intake(d, id));
      } finally {
        await c.query("select pg_advisory_unlock($1, $2::int)", [INTAKE_LOCK, id]);
      }
    } finally {
      c.release();
    }
  });
}

async function intake(d: PipelineDeps, id: number): Promise<{ id: number; status: string }> {
  const doc = await d.svc.receivedDocument(id);
  if (!doc) return { id, status: (await d.svc.get(id)).status };
  // A private temp file per call: two uploads named "invoice.pdf" never share a path.
  const dir = path.join(os.tmpdir(), "ipa-intake", randomUUID());
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `doc${EXT[doc.mime] ?? ""}`);
  let res: { id: number; status: string };
  try {
    writeFileSync(file, doc.bytes);
    const parsed = await d.parser.parse(file, doc.mime, doc.sha256);
    const ex = await llmExtract(d.llm, parsed.text, d.model);
    const fields = ex.extraction ? applyStatedFx(toFields(ex.extraction), parsed.text) : null;
    const confidence = ex.extraction ? fieldConfidence(ex.extraction, parsed.text, { ocr: parsed.method !== "text_layer" }) : null;
    res = await d.svc.completeExtraction(id, {
      parsedText: parsed.text, extracted: ex.extraction,
      extractionMeta: { parse: { method: parsed.method, ocrConfidence: parsed.ocrConfidence, pages: parsed.pages }, model: d.model, promptVersion: EXTRACTION_PROMPT_VERSION, repaired: ex.repaired, error: ex.error, costUsd: ex.calls.reduce((s, c) => s + c.costUsd, 0), latencyMs: ex.calls.reduce((s, c) => s + c.latencyMs, 0) },
      fields, confidence,
    });
  } catch (e) {
    res = await d.svc.markExtractionFailed(id, (e as Error).message);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (res.status === "NEEDS_REVIEW" || res.status === "REJECTED") await draftExplanation(d, res.id);
  return res;
}

/** Re-run intake for invoices left RECEIVED by a crash or restart (called at API start-up). */
export async function resumeIntake(d: PipelineDeps, olderThanMs = 0): Promise<number> {
  const ids = (await d.svc.db.query("select id from invoices where status = 'RECEIVED' and created_at < now() - ($1 || ' milliseconds')::interval order by id", [String(olderThanMs)])).rows.map((r) => Number(r.id));
  for (const id of ids) await processReceived(d, id);
  return ids.length;
}

/**
 * Advisory draft for a held invoice. The reply must match the Draft schema, and every number in it must appear in the
 * input (same check as the eval); otherwise the email is withheld and only the deterministic reasons are shown.
 */
export async function draftExplanation(d: PipelineDeps, invoiceId: number): Promise<void> {
  const inv = await d.svc.get(invoiceId);
  const reasons = inv.match?.route?.reasons ?? inv.match?.discrepancies ?? [];
  if (!reasons.length) return;
  const f = inv.fields;
  const input = { invoice: { vendor: f.vendorName, invoiceNumber: f.invoiceNumber, invoiceDate: f.invoiceDate, currency: f.currency, total: f.totalMinor === null ? null : fromMinor(f.totalMinor, f.currency ?? "USD"), poNumber: inv.match?.poNumber ?? null }, findings: reasons.map((x) => ({ code: x.code, message: x.message, facts: x.facts })) };
  let stored: Record<string, unknown>;
  try {
    const resp = await d.llm.complete({ model: d.model, system: DRAFT_SYSTEM, prompt: JSON.stringify(input), purpose: "draft", effort: "low" });
    const parsed = Draft.safeParse(extractJson(resp.text));
    if (!parsed.success) stored = { error: "draft did not match the expected shape", withheld: true };
    else {
      const ungrounded = ungroundedNumbers(parsed.data, input);
      stored = { ...parsed.data, model: d.model, grounded: ungrounded.length === 0, ungroundedNumbers: ungrounded, withheld: ungrounded.length > 0 };
    }
  } catch (e) {
    // Drafts are advisory; a failure leaves the deterministic reasons visible and is recorded.
    stored = { error: (e as Error).message, withheld: true };
  }
  await d.svc.db.query("update invoices set explanation = $2 where id = $1", [invoiceId, JSON.stringify(stored)]);
}

