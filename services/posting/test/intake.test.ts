// Intake durability (2026-12 review): an upload must never be lost when parsing or the LLM fails, two uploads with
// the same file name must not share storage, and an ungrounded vendor draft must be withheld.
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { Parser } from "@ipa/extract";
import type { LLMClient, LLMRequest, LLMResponse } from "@ipa/llm";
import type { Harness, PipelineDeps } from "../src/index.ts";
import { CONFIDENT, createHarness, draftExplanation, processReceived, receiveDocument, resumeIntake, simInvoice } from "../src/index.ts";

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
