// Intake durability: an upload must never be lost when parsing or the LLM fails, two uploads with
// the same file name must not share storage, and an ungrounded vendor draft must be withheld.
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Parser } from "@ipa/extract";
import type { LLMClient, LLMRequest, LLMResponse } from "@ipa/llm";
import type { Harness, PipelineDeps } from "../src/index.ts";
import { CONFIDENT, DEMO_KEYS, INTAKE_LOCK, buildApi, createHarness, demoKeys, draftExplanation, intakeRunning, processReceived, receiveDocument, resumeIntake, simInvoice } from "../src/index.ts";

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
/** Parser stand-in: the "text layer" is the file's own bytes, so different uploads parse differently. */
const fakeParser = { parse: async (file: string) => ({ method: "text_layer", pages: 1, text: (await import("node:fs")).readFileSync(file, "utf8"), ocrConfidence: null, sha256: "", ms: 0 }) } as unknown as Parser;
const reply = (text: string, req: LLMRequest): LLMResponse => ({ text, model: req.model, backend: "fake", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, latencyMs: 0, cached: false, cacheKey: "k" });
const throwing: LLMClient = { name: "down", complete: async () => { throw new Error("claude-cli timed out after 120000 ms"); } };
const deps = (llm: LLMClient): PipelineDeps => ({ svc: h.svc, parser: fakeParser, llm, model: "claude-haiku-5-5" });

describe("upload survives extraction failure", () => {
  it("LLM down: exactly one invoice row, NEEDS_REVIEW with extraction_failed, document still retrievable", async () => {
    h = await createHarness();
    const bytes = Buffer.from("INVOICE 1 total 100.00");
    const r = await receiveDocument(deps(throwing), bytes, "application/pdf", "invoice.pdf");
    expect(r.status).toBe("NEEDS_REVIEW");
    const rows = (await h.db.query("select id, status, source_sha256, match from invoices")).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].match.route.reasons.map((x: { code: string }) => x.code)).toContain("extraction_failed");
    expect((await h.svc.receivedDocument(r.id))).toBeNull(); // no longer RECEIVED
    const doc = (await h.db.query("select bytes from documents where sha256 = $1", [rows[0].source_sha256])).rows[0];
    expect(Buffer.compare(doc.bytes, bytes)).toBe(0);
  });

  it("a crash between receive and extraction leaves a RECEIVED row that the resume sweep finishes", async () => {
    h = await createHarness();
    const { id } = await h.svc.receive({ bytes: Buffer.from("x"), mime: "application/pdf", name: "a.pdf" });
    expect((await h.svc.get(id)).status).toBe("RECEIVED");
    expect(await resumeIntake(deps(throwing))).toBe(1);
    expect((await h.svc.get(id)).status).toBe("NEEDS_REVIEW");
    expect((await processReceived(deps(throwing), id)).status).toBe("NEEDS_REVIEW"); // idempotent
  });
});

describe("intake duplicate race", () => {
  it("two re-scans of one invoice finishing extraction together: one proceeds, the other is rejected as its duplicate (no extraction_failed)", async () => {
    h = await createHarness();
    for (let round = 0; round < 5; round++) {
      await h.reset({});
      const a = await h.svc.receive({ bytes: Buffer.from(`scan A ${round}`), mime: "application/pdf", name: "a.pdf" });
      const b = await h.svc.receive({ bytes: Buffer.from(`scan B ${round}`), mime: "application/pdf", name: "b.pdf" });
      const fields = simInvoice(round + 1, 100_00);
      const done = await Promise.all([a.id, b.id].map((id) => h.svc.completeExtraction(id, { fields, confidence: CONFIDENT })));
      expect(done.map((d) => d.status).filter((s) => s === "REJECTED")).toHaveLength(1);
      const audit = (await h.db.query("select action from audit_log where invoice_id = any($1)", [[a.id, b.id]])).rows.map((r) => r.action);
      expect(audit).toContain("reject_duplicate");
      expect(audit).not.toContain("extraction_failed");
    }
  });

  it("the same file uploaded twice at once: exactly one copy survives and the other names it", async () => {
    h = await createHarness();
    const bytes = Buffer.from("identical bytes");
    const a = await h.svc.receive({ bytes, mime: "application/pdf", name: "a.pdf" });
    const b = await h.svc.receive({ bytes, mime: "application/pdf", name: "a.pdf" });
    const done = await Promise.all([a.id, b.id].map((id) => h.svc.completeExtraction(id, { fields: simInvoice(9, 100_00), confidence: CONFIDENT })));
    const rejected = done.filter((d) => d.status === "REJECTED");
    expect(rejected).toHaveLength(1);
    const survivor = done.find((d) => d.status !== "REJECTED")!;
    expect(((await h.svc.get(rejected[0]!.id)).match as { duplicateOf?: number } | null)?.duplicateOf).toBe(survivor.id);
  });
});

describe("upload storage", () => {
  it("two concurrent uploads named invoice.pdf keep their own bytes and hashes", async () => {
    h = await createHarness();
    const a = Buffer.from("first document"), b = Buffer.from("second document");
    const [ra, rb] = await Promise.all([receiveDocument(deps(throwing), a, "application/pdf", "invoice.pdf"), receiveDocument(deps(throwing), b, "application/pdf", "invoice.pdf")]);
    const shaOf = async (id: number) => (await h.db.query("select source_sha256 from invoices where id = $1", [id])).rows[0].source_sha256;
    expect(await shaOf(ra.id)).toBe(sha(a));
    expect(await shaOf(rb.id)).toBe(sha(b));
  });
});

describe("vendor draft grounding at runtime", () => {
  it("a draft that invents a number is withheld; a grounded one is kept", async () => {
    h = await createHarness();
    const r = await h.svc.ingest({ fields: simInvoice(1, 2_000_000), confidence: CONFIDENT });
    expect(r.status).toBe("NEEDS_REVIEW");
    const invent: LLMClient = { name: "f", complete: async (q) => reply(JSON.stringify({ explanation: "The total is above the auto-approval cap.", email_subject: "Invoice", email_body: "Please credit 999.99 on this invoice." }), q) };
    await draftExplanation(deps(invent), r.id);
    const ex = (await h.db.query("select explanation from invoices where id = $1", [r.id])).rows[0].explanation;
    expect(ex).toMatchObject({ withheld: true, ungroundedNumbers: ["999.99"] });
    const good: LLMClient = { name: "f", complete: async (q) => reply(JSON.stringify({ explanation: "The total 20000 is above the auto-approval cap.", email_subject: "Invoice", email_body: "Could you confirm the amount?" }), q) };
    await draftExplanation(deps(good), r.id);
    expect((await h.db.query("select explanation from invoices where id = $1", [r.id])).rows[0].explanation).toMatchObject({ withheld: false, grounded: true });
  });
});

describe("intake has no resource envelope", () => {
  it("at most maxConcurrentIntake extractions run at once; the rest wait and all finish", async () => {
    h = await createHarness();
    let now = 0, peak = 0;
    const slow = { parse: async (file: string) => {
      peak = Math.max(peak, ++now);
      await new Promise((r) => setTimeout(r, 40));
      now--;
      return fakeParser.parse(file, "application/pdf");
    } } as unknown as Parser;
    const d: PipelineDeps = { ...deps(throwing), parser: slow, maxConcurrentIntake: 2 };
    const out = await Promise.all(Array.from({ length: 6 }, (_, i) => receiveDocument(d, Buffer.from(`doc ${i}`), "application/pdf", `d${i}.pdf`)));
    expect(peak).toBe(2);
    expect(out.map((r) => r.status)).toEqual(Array(6).fill("NEEDS_REVIEW"));
    expect(intakeRunning(d)).toBe(0);
  });

  it("an intake already running elsewhere is not extracted a second time by the sweep", async () => {
    h = await createHarness();
    let parses = 0;
    const counting = { parse: async (file: string) => (parses++, fakeParser.parse(file, "application/pdf")) } as unknown as Parser;
    const d: PipelineDeps = { ...deps(throwing), parser: counting };
    const { id } = await h.svc.receive({ bytes: Buffer.from("busy"), mime: "application/pdf", name: "busy.pdf" });
    const other = await h.db.connect(); // another process holding this invoice's intake claim
    await other.query("select pg_advisory_lock($1, $2::int)", [INTAKE_LOCK, id]);
    expect(await processReceived(d, id)).toMatchObject({ status: "RECEIVED", skipped: "intake already running" });
    await resumeIntake(d);
    expect(parses).toBe(0);
    await other.query("select pg_advisory_unlock($1, $2::int)", [INTAKE_LOCK, id]);
    other.release();
    await resumeIntake(d);
    expect(parses).toBe(1);
    expect((await h.svc.get(id)).status).toBe("NEEDS_REVIEW");
  });

  it("a PDF over the page limit goes to a person with the reason, and its upload is kept", async () => {
    h = await createHarness();
    const dir = mkdtempSync(path.join(os.tmpdir(), "ipa-pages-"));
    const parser = new Parser({ cacheDir: path.join(dir, "cache"), tessdataDir: dir, maxPages: 1 });
    const two = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj\n4 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n", "latin1");
    const r = await receiveDocument({ ...deps(throwing), parser }, two, "application/pdf", "two.pdf");
    expect(r.status).toBe("NEEDS_REVIEW");
    const audit = (await h.db.query("select detail from audit_log where invoice_id = $1 and action = 'extraction_failed'", [r.id])).rows;
    expect(JSON.stringify(audit)).toMatch(/2 pages; the intake limit is 1/);
    expect((await h.db.query("select count(*)::int as n from documents d join invoices i on i.source_sha256 = d.sha256 where i.id = $1", [r.id])).rows[0].n).toBe(1);
  });

  it("the upload route refuses oversize (413), unsupported (415) and backlogged (429) uploads before storing anything", async () => {
    h = await createHarness();
    const pipeline: PipelineDeps = deps(throwing);
    const app = buildApi({ db: h.db, svc: h.svc, qbo: h.qbo, pipeline, resolveDocument: () => null, keys: demoKeys(), corsOrigins: [], maxUploadBytes: 1000, maxIntakeBacklog: 2 });
    await app.ready();
    const clerk = { authorization: `Bearer ${DEMO_KEYS.clerk}` };
    const post = (body: Buffer, type = "application/pdf") => app.inject({ method: "POST", url: "/api/invoices?wait=0", headers: { ...clerk, "content-type": type }, payload: body });
    expect((await post(Buffer.alloc(1001, 65))).statusCode).toBe(413);
    expect((await post(Buffer.from("hello"), "text/plain")).statusCode).toBe(415);
    await h.svc.receive({ bytes: Buffer.from("w1"), mime: "application/pdf", name: "w1.pdf" });
    await h.svc.receive({ bytes: Buffer.from("w2"), mime: "application/pdf", name: "w2.pdf" });
    const busy = await post(Buffer.from("third"));
    expect(busy.statusCode).toBe(429);
    expect(busy.headers["retry-after"]).toBe("30");
    expect((await h.db.query("select count(*)::int as n from invoices")).rows[0].n).toBe(2);
    await resumeIntake(pipeline);
    expect((await post(Buffer.from("third"))).statusCode).toBe(202);
    await app.close();
  });
});
