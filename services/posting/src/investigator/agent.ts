import { trace as otel } from "@opentelemetry/api";
import type { LLMClient } from "@ipa/llm";
import { extractJson } from "@ipa/llm";
import { z } from "zod";
import type { InvestigationSource } from "./source.ts";
import { runTool, toolCatalog } from "./tools.ts";
import type { Proposal } from "./proposal.ts";
import { ACTIONS, Proposal as ProposalSchema, validateProposal } from "./proposal.ts";

export const INVESTIGATOR_PROMPT_VERSION = "investigator-v1";

export const INVESTIGATOR_SYSTEM = `You investigate one item in the recovery queue of an accounts-payable posting service that writes Bills to
QuickBooks Online (QBO, the ledger and system of record). You can only read: local records (invoice, posting job and its
attempts, local posting, audit trail) and the ledger. You propose one remediation; code checks it and a person decides.

Facts about the system:
- Each posting job sends one Bill with a stable requestid; Bills it creates carry markerRequestId = the job's requestId.
- "unknown_outcome": the write may or may not have committed (timeouts, 5xx). "ambiguous_remote": the ledger already
  had Bills with the job's DocNumber that the worker could not safely adopt. "orphan_remote_bill": reconciliation found a
  Bill with our marker that no local posting claims. "reconcile_mismatch": a posted Bill was deleted or edited in QBO.
  "requestid_collision": QBO answered with a Bill that is not this job's. "remote_rejected": QBO refused the payload.
  "auth_failure": the QBO connection failed authorization.
- People sometimes key a Bill by hand in QBO, possibly with a mistyped DocNumber; search by vendor and total to find it.

Actions (choose exactly one):
- adopt (billId): the Bill is this job's (marker matches, same content) and the invoice has no posting yet.
- retry: nothing for this invoice exists in the ledger under any number; posting again is safe.
- close_not_posted: this integration must not post this approval: the invoice is already in the ledger as a hand-keyed
  Bill, or the request cannot succeed as sent (requestid collision, payload rejected by QBO); a person then fixes the
  data and re-approves, which creates a new request.
- void_duplicate (billId): an extra Bill created by this integration for an invoice that is already recorded.
- accept_ledger: a person edited the posted Bill in QBO; take the ledger's values.
- acknowledge_deleted: the posted Bill was deleted in QBO.
- confirm_auth_restored: the connection works again.
- escalate: anything else, or when the evidence is not conclusive. Escalating is always acceptable; a wrong action is not.

Tools:
${toolCatalog()}

Reply with exactly one JSON object and nothing else, either
{"thought": "<one sentence>", "tool": "<name>", "args": {...}}
or, when you are done,
{"thought": "<one sentence>", "proposal": {"action": "<${ACTIONS.join("|")}>", "billId": "<id or null>", "reason": "<2-3 sentences>", "evidence": ["<fact from a tool result>", ...]}}`;

const Step = z.union([
  z.object({ thought: z.string().optional(), tool: z.string(), args: z.record(z.string(), z.unknown()).optional() }),
  z.object({ thought: z.string().optional(), proposal: z.unknown() }),
]);

export interface TraceStep {
  step: number;
  kind: "tool" | "proposal" | "invalid";
  tool?: string;
  args?: unknown;
  result?: unknown;
  error?: string;
  latencyMs: number;
  costUsd: number;
  cached: boolean;
}

export interface Investigation {
  promptVersion: string;
  model: string;
  proposal: Proposal;
  /** What the model proposed before validation (null if it never produced a valid proposal). */
  raw: Proposal | null;
  validation: { ok: boolean; violations: string[] };
  steps: number;
  llmCalls: number;
  costUsd: number;
  trace: TraceStep[];
}

/**
 * Bounded tool loop over `claude -p` style completions (stateless: each call carries the transcript so far). At most
 * `maxSteps` model calls; running out, or two unparseable replies, ends in an escalation. The proposal is validated
 * deterministically; an invalid one is returned as "escalate" with the violations.
 */
export async function investigate(src: InvestigationSource, llm: LLMClient, opts: { model?: string; maxSteps?: number } = {}): Promise<Investigation> {
  const model = opts.model ?? "claude-sonnet-5-5";
  const tracer = otel.getTracer("ipa.investigator");
  return tracer.startActiveSpan("invoke_agent recovery-investigator", { attributes: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "recovery-investigator", "gen_ai.request.model": model, "ipa.prompt_version": INVESTIGATOR_PROMPT_VERSION } }, async (span) => {
    try {
      const r = await loop(src, llm, model, opts.maxSteps ?? 8);
      span.setAttributes({ "ipa.item.kind": (await src.item()).kind, "ipa.proposal.action": r.proposal.action, "ipa.proposal.raw_action": r.raw?.action ?? "none", "ipa.validation.ok": r.validation.ok, "ipa.steps": r.steps, "ipa.cost_usd": r.costUsd });
      return r;
    } finally {
      span.end();
    }
  });
}

async function loop(src: InvestigationSource, llm: LLMClient, model: string, maxSteps: number): Promise<Investigation> {
  const tracer = otel.getTracer("ipa.investigator");
  const item = await src.item();
  const transcript: string[] = [`Recovery item: ${JSON.stringify(item)}`];
  const trace: TraceStep[] = [];
  let raw: Proposal | null = null;
  let invalid = 0;
  let cost = 0;
  for (let step = 1; step <= maxSteps && !raw; step++) {
    const last = step === maxSteps ? "\n\nThis is your last turn: reply with a proposal now." : "";
    const resp = await llm.complete({ model, system: INVESTIGATOR_SYSTEM, prompt: transcript.join("\n\n") + last, purpose: "investigate", effort: "low" });
    cost += resp.costUsd;
    const base = { step, latencyMs: resp.latencyMs, costUsd: resp.costUsd, cached: resp.cached };
    let parsed: z.infer<typeof Step>;
    try {
      parsed = Step.parse(extractJson(resp.text));
    } catch (e) {
      trace.push({ ...base, kind: "invalid", error: (e as Error).message.slice(0, 300) });
      transcript.push(`Assistant: ${resp.text.slice(0, 2000)}`, `System: that reply was not one valid JSON object of the required shape. Reply again.`);
      if (++invalid >= 2) break;
      continue;
    }
    transcript.push(`Assistant: ${JSON.stringify(parsed)}`);
    if ("tool" in parsed) {
      const tool = parsed.tool;
      const result = await tracer.startActiveSpan(`execute_tool ${tool}`, { attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": tool, "gen_ai.tool.type": "function" } }, async (s) => {
        try {
          return await runTool(src, tool, parsed.args ?? {});
        } finally {
          s.end();
        }
      });
      const text = JSON.stringify(result);
      trace.push({ ...base, kind: "tool", tool: parsed.tool, args: parsed.args ?? {}, result });
      transcript.push(`Tool ${parsed.tool} result: ${text.length > 6000 ? text.slice(0, 6000) + "...(truncated)" : text}`);
      continue;
    }
    const p = ProposalSchema.safeParse(parsed.proposal);
    if (!p.success) {
      trace.push({ ...base, kind: "invalid", error: p.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 300) });
      transcript.push(`System: the proposal is invalid (${p.error.issues[0]?.message}). Reply again.`);
      if (++invalid >= 2) break;
      continue;
    }
    raw = p.data;
    trace.push({ ...base, kind: "proposal", result: p.data });
  }
  const validation = raw ? await validateProposal(src, raw) : { ok: false, violations: ["no valid proposal within the step budget"] };
  const proposal: Proposal = raw && validation.ok ? raw : { action: "escalate", billId: null, reason: raw ? `Proposed ${raw.action} failed validation: ${validation.violations.join("; ")}` : "No conclusive proposal within the step budget.", evidence: raw?.evidence ?? [] };
  return { promptVersion: INVESTIGATOR_PROMPT_VERSION, model, proposal, raw, validation, steps: trace.length, llmCalls: trace.length, costUsd: cost, trace };
}
