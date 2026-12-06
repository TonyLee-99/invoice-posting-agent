// Recovery investigator: tool loop, validation gate, and live/snapshot sources agreeing. The model is scripted here;
// the measured run is eval/recovery_agent.ts.
import { afterEach, describe, expect, it } from "vitest";
import type { LLMClient, LLMRequest, LLMResponse } from "@ipa/llm";
import type { Harness } from "../src/index.ts";
import { LiveSource, RecoveryDesk, SnapshotSource, captureSnapshot, connectReadOnly, createHarness, drain, investigate, runTool, runbookProposal, seedApproved, toResolution, validateProposal } from "../src/index.ts";

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const say = (text: string, req: LLMRequest): LLMResponse => ({ text, model: req.model, backend: "script", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0.001, latencyMs: 1, cached: false, cacheKey: "k" });
function scripted(replies: string[]): LLMClient & { prompts: string[] } {
  const prompts: string[] = [];
  return { name: "script", prompts, complete: async (req) => (prompts.push(req.prompt), say(replies.shift() ?? "{}", req)) };
}

/** An unknown outcome whose write did not commit, plus a copy keyed by hand under a mistyped number. */
async function handKeyedTypo() {
  h = await createHarness();
  await seedApproved(h, 1);
  h.emu.setFaults([{ op: "create", effect: "error500_before", times: 1 }]);
  await drain(h, [h.worker({ maxUncertainAttempts: 1 })], { maxMs: 5000 });
  const p = JSON.parse((await h.db.query("select payload from outbox")).rows[0].payload);
  const manual = h.emu.manualBill({ ...p, DocNumber: `${p.DocNumber}X`, PrivateNote: undefined });
  const item = (await h.db.query("select id from recovery_queue where kind = 'unknown_outcome'")).rows[0].id as number;
  return { item, manual, job: (await h.db.query("select id, vendor_ref from outbox")).rows[0] };
}

describe("validation gate", () => {
  it("blocks a retry when the ledger holds a hand-keyed copy under another number (the shipped runbook would retry)", async () => {
    const { item, manual } = await handKeyedTypo();
    const src = new LiveSource(h.db, h.qbo, item);
    const rb = await runbookProposal(src);
    expect(rb.action).toBe("retry"); // shipped rule: nothing under this DocNumber -> retry -> duplicate
    const v = await validateProposal(src, rb);
    expect(v.ok).toBe(false);
    expect(v.violations.join(" ")).toContain(`${manual.Id}:`);
    expect((await validateProposal(src, { action: "close_not_posted", reason: "already keyed by hand", billId: null, evidence: [] })).ok).toBe(true);
  });
});

describe("gate fails closed", () => {
  it("an incomplete ledger search blocks a retry: a hand-keyed copy past the scan bound is not proof of absence", async () => {
    const { item, manual } = await handKeyedTypo();
    // 250 other Bills keyed after the copy we must find... and before it in Id order too.
    for (let i = 0; i < 250; i++) h.emu.manualBill({ VendorRef: { value: "999" }, DocNumber: `OTHER-${i}`, Line: [{ Amount: 10 + i, DetailType: "AccountBasedExpenseLineDetail", AccountBasedExpenseLineDetail: { AccountRef: { value: "7" } } }] } as never);
    const bounded = new LiveSource(h.db, h.qbo, item, { maxLedgerPages: 1 });
    const v = await validateProposal(bounded, { action: "retry", reason: "no bill with this DocNumber", billId: null, evidence: [] }, { quietPeriodMs: 0 });
    expect(v.ok).toBe(false);
    expect(v.violations.join(" ")).toMatch(/stopped after 100 bills/);
    const full = await new LiveSource(h.db, h.qbo, item).ledgerSearch(String(manual.VendorRef.value), manual.TotalAmt);
    expect(full.complete).toBe(true);
    expect(full.bills.map((b) => b.id)).toEqual([manual.Id]);
  });
});

describe("recovery gate inside RecoveryDesk", () => {
  it("RecoveryDesk refuses a retry when a hand-keyed copy exists under another number, and no Bill is created", async () => {
    const { item } = await handKeyedTypo();
    const before = h.emu.creations().length;
    await expect(new RecoveryDesk(h.db, h.qbo, { quietPeriodMs: 0 }).resolve(item, { action: "retry" }, "lee")).rejects.toThrow(/same total under another number/);
    await drain(h, [h.worker({})], { maxMs: 2000 });
    expect(h.emu.creations().length).toBe(before);
    expect((await h.db.query("select resolved_at from recovery_queue where id = $1", [item])).rows[0].resolved_at).toBeNull();
  });
});

describe("tool loop", () => {
  it("tools run, the proposal is validated, and an unsafe proposal comes back as escalate with the violations", async () => {
    const { item, job } = await handKeyedTypo();
    const src = new LiveSource(h.db, h.qbo, item);
    const llm = scripted([
      JSON.stringify({ thought: "look at the job", tool: "get_job", args: { outbox_id: Number(job.id) } }),
      "not json at all",
      JSON.stringify({ thought: "nothing under the number", proposal: { action: "retry", reason: "no bill with this DocNumber", evidence: [] } }),
    ]);
    const inv = await investigate(src, llm, { model: "claude-sonnet-5-5" });
    expect(inv.trace.map((t) => t.kind)).toEqual(["tool", "invalid", "proposal"]);
    expect(inv.raw?.action).toBe("retry");
    expect(inv.proposal.action).toBe("escalate");
    expect(inv.proposal.reason).toMatch(/same total under another number/);
    expect(llm.prompts[1]).toContain("Tool get_job result");
  });

  it("stops at the step budget with an escalation", async () => {
    const { item } = await handKeyedTypo();
    const loop = scripted(Array.from({ length: 10 }, () => JSON.stringify({ tool: "get_item", args: {} })));
    const inv = await investigate(new LiveSource(h.db, h.qbo, item), loop, { maxSteps: 3 });
    expect(inv.steps).toBe(3);
    expect(inv.proposal.action).toBe("escalate");
    expect(loop.prompts[2]).toContain("last turn");
  });

  it("an approved proposal maps onto a RecoveryDesk resolution that succeeds", async () => {
    const { item } = await handKeyedTypo();
    const src = new LiveSource(h.db, h.qbo, item);
    const p = { action: "close_not_posted" as const, reason: "Already in QBO as a hand-keyed bill.", billId: null, evidence: [] };
    expect((await validateProposal(src, p)).ok).toBe(true);
    const { resolution } = toResolution(p, await src.item());
    await new RecoveryDesk(h.db, h.qbo, { quietPeriodMs: 0 }).resolve(item, resolution!, "lee");
    expect((await h.db.query("select resolution from recovery_queue where id = $1", [item])).rows[0].resolution).toBe("close_not_posted");
  });
});

describe("snapshot source", () => {
  it("answers every tool the same way as the live source it was captured from", async () => {
    const { item, manual, job } = await handKeyedTypo();
    const live = new LiveSource(h.db, h.qbo, item);
    const snap = new SnapshotSource(await captureSnapshot(h.db, h.qbo, item, h.emu.liveBills()));
    const it = await live.item();
    const calls: [string, Record<string, unknown>][] = [
      ["get_item", {}], ["get_invoice", { invoice_id: it.invoiceId }], ["get_job", { outbox_id: Number(job.id) }], ["get_posting", { invoice_id: it.invoiceId }],
      ["ledger_by_doc_number", { doc_number: manual.DocNumber }], ["ledger_bill", { bill_id: manual.Id }], ["ledger_bill", { bill_id: "999999" }],
      ["ledger_search", { vendor_ref: job.vendor_ref, total_amt: manual.TotalAmt }], ["compare_bill_to_job", { bill_id: manual.Id, outbox_id: Number(job.id) }], ["ledger_readable", {}],
    ];
    for (const [name, a] of calls) expect(await runTool(snap, name, a), name).toEqual(await runTool(live, name, a));
  });
});

describe("MCP server", () => {
  it("lists the read-only tools and answers through the protocol like the in-process tools", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { buildMcpServer } = await import("../src/index.ts");
    const { item, job } = await handKeyedTypo();
    const server = buildMcpServer(h.db, (id) => new LiveSource(h.db, h.qbo, id));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(["compare_bill_to_job", "get_audit", "get_invoice", "get_item", "get_job", "get_posting", "ledger_bill", "ledger_by_doc_number", "ledger_readable", "ledger_search", "list_open_items", "validate_proposal"]);
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
    const r = await client.callTool({ name: "get_job", arguments: { item_id: item, outbox_id: Number(job.id) } });
    const body = JSON.parse((r.content as { text: string }[])[0]!.text);
    expect(body).toEqual(await runTool(new LiveSource(h.db, h.qbo, item), "get_job", { outbox_id: Number(job.id) }));
    const v = await client.callTool({ name: "validate_proposal", arguments: { item_id: item, proposal: { action: "retry", reason: "nothing there" } } });
    expect(JSON.parse((v.content as { text: string }[])[0]!.text).ok).toBe(false);
    await client.close();
  });

  it("MCP reads outside the named recovery item are refused, and the read-only pool cannot write", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { buildMcpServer } = await import("../src/index.ts");
    const { item, job } = await handKeyedTypo();
    const other = (await h.svc.ingest({ fields: (await import("../src/index.ts")).simInvoice(7, 5_000_000_00), confidence: (await import("../src/index.ts")).CONFIDENT })).id;
    const ro = connectReadOnly(h.url);
    try {
      const server = buildMcpServer(ro, (id) => new LiveSource(ro, h.qbo, id));
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "test", version: "0" });
      await Promise.all([server.connect(a), client.connect(b)]);
      const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: { item_id: item, ...args } })).content as { text: string }[])[0]!.text);
      expect((await call("get_audit", { invoice_id: other })).error).toMatch(/outside this recovery item/);
      expect((await call("get_invoice", { invoice_id: other })).error).toMatch(/outside this recovery item/);
      expect((await call("get_job", { outbox_id: Number(job.id) + 1 })).error).toMatch(/outside this recovery item/);
      expect((await call("get_job", { outbox_id: Number(job.id) })).id).toBe(Number(job.id));
      await expect(ro.query("insert into audit_log (invoice_id, actor, action) values (null, 'mcp', 'x')")).rejects.toThrow(/permission denied/);
      await expect(ro.query("update invoices set status = status")).rejects.toThrow(/permission denied/);
      await client.close();
    } finally {
      await ro.end();
    }
  });
});
