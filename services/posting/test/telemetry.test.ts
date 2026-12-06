// Tracing: GenAI-convention spans for model calls and agent tool calls, nested, written as JSONL.
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { LLMRequest } from "@ipa/llm";
import { TracingClient } from "@ipa/llm";
import { SnapshotSource, investigate, startTracing } from "../src/index.ts";
import type { CaseSnapshot } from "../src/index.ts";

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
