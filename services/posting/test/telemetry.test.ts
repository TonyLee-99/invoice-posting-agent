// Tracing: GenAI-convention spans for model calls and agent tool calls, nested, written as JSONL.
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import type { LLMRequest } from "@ipa/llm";
import { TracingClient } from "@ipa/llm";
import { CONFIDENT, SnapshotSource, createHarness, investigate, simInvoice, startTracing } from "../src/index.ts";
import type { CaseSnapshot, Harness } from "../src/index.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe("OpenTelemetry GenAI spans", () => {
  it("an investigation is one invoke_agent span with chat and execute_tool children carrying gen_ai attributes", async () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "ipa-trace-")), "t.jsonl");
    const stop = startTracing(file, "test");
    const replies = [JSON.stringify({ tool: "ledger_readable", args: {} }), JSON.stringify({ proposal: { action: "escalate", reason: "not sure yet", evidence: [] } })];
    const llm = new TracingClient({ name: "s", complete: async (r: LLMRequest) => ({ text: replies.shift()!, model: r.model, backend: "s", usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0.002, latencyMs: 3, cached: false, cacheKey: "k" }) });
    const snap: CaseSnapshot = { item: { id: 1, kind: "auth_failure", invoiceId: null, outboxId: null, billId: null, detail: {}, openedAt: "2026-12-06T00:00:00Z" }, invoices: [], jobs: [], postings: [], audit: [], ledger: [], ledgerReadable: false, lastAttemptAgeMs: {} };
    await investigate(new SnapshotSource(snap), llm, { model: "claude-sonnet-5-5" });
    await stop();
    const spans = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const root = spans.find((s) => s.name === "invoke_agent recovery-investigator");
    expect(root.attributes).toMatchObject({ "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "recovery-investigator", "ipa.proposal.action": "escalate", "ipa.steps": 2 });
    const kids = spans.filter((s) => s.parentSpanId === root.spanId).map((s) => s.name);
    expect(kids).toEqual(["chat claude-sonnet-5-5", "execute_tool ledger_readable", "chat claude-sonnet-5-5"]);
    const chat = spans.find((s) => s.name.startsWith("chat"));
    expect(chat.attributes).toMatchObject({ "gen_ai.provider.name": "anthropic", "gen_ai.request.model": "claude-sonnet-5-5", "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 5, "ipa.cost_usd": 0.002 });
    expect(spans.find((s) => s.name === "execute_tool ledger_readable").attributes["gen_ai.tool.name"]).toBe("ledger_readable");
  });
});

describe("tracing across processes", () => {
  it("worker process untraced (review 2026-12): bin/worker.ts writes a post_bill span linked to the approval's trace", async () => {
    h = await createHarness({ requestTimeoutMs: 300 });
    const dir = mkdtempSync(path.join(os.tmpdir(), "ipa-trace-"));
    const apiFile = path.join(dir, "api.jsonl"), workerFile = path.join(dir, "worker.jsonl");
    const stop = startTracing(apiFile, "api");
    const { id } = await h.svc.ingest({ fields: simInvoice(1, 5_000_000_00), confidence: CONFIDENT }); // held: over the cap
    await h.svc.approve(id, "maria.ap", (await h.svc.get(id)).content_hash);
    await stop();
    const approval = readFileSync(apiFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((s) => s.name === "approve_invoice");
    expect((await h.db.query("select traceparent from outbox")).rows[0].traceparent).toContain(approval.traceId);
    const tsx = path.resolve(import.meta.dirname, "../../../node_modules/.bin/tsx");
    const child = spawn(tsx, [path.resolve(import.meta.dirname, "../src/bin/worker.ts")], {
      env: { ...process.env, DATABASE_URL: h.url, QBO_API_BASE: h.emu.url, QBO_TOKEN_URL: `${h.emu.url}/oauth2/v1/tokens/bearer`, QBO_CLIENT_ID: h.emu.clientId, QBO_CLIENT_SECRET: h.emu.clientSecret, QBO_REALM_ID: h.emu.realmId, QBO_TIMEOUT_MS: "300", WORKER_IDLE_MS: "100", IPA_TRACE_FILE: workerFile },
      stdio: "ignore",
    });
    const t0 = Date.now();
    while (Date.now() - t0 < 20_000 && !(await h.db.query("select 1 from postings")).rows.length) await new Promise((r) => setTimeout(r, 200));
    child.kill("SIGTERM");
    await new Promise((r) => child.on("exit", r));
    const spans = readFileSync(workerFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const post = spans.find((s) => s.name === "post_bill");
    expect(post.attributes).toMatchObject({ "ipa.invoice_id": id, "ipa.outcome": "posted" });
    expect(post.resource["service.name"]).toBe("ipa-worker");
    expect(post.links).toEqual([{ traceId: approval.traceId, spanId: approval.spanId }]);
  }, 40_000);
});
