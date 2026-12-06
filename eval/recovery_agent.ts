// Recovery-investigator eval over frozen cases (eval/data/recovery_cases.json).
//   npx tsx eval/recovery_agent.ts --prereg                      write results/recovery_agent_prereg.json (before any agent run)
//   npx tsx eval/recovery_agent.ts --backend claude-cli [--split dev|holdout|all]   live agent run (cached per call)
//   npx tsx eval/recovery_agent.ts --backend replay [--check]    replay from cache (CI); agent cases without a recording are "notRun"
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ReplayMissError, createClient } from "@ipa/llm";
import type { Investigation, Proposal } from "../services/posting/src/index.ts";
import { INVESTIGATOR_PROMPT_VERSION, INVESTIGATOR_SYSTEM, SnapshotSource, investigate, runbookProposal, toolCatalog, validateProposal } from "../services/posting/src/index.ts";
import type { RecoveryCase } from "./recovery_cases.ts";
import { wilson } from "./score.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const arg = (k: string, d: string) => (args.includes(k) ? args[args.indexOf(k) + 1]! : d);
const BACKEND = arg("--backend", "replay") as "replay" | "claude-cli";
const MODEL = arg("--model", "claude-sonnet-5-5");
const MAX_STEPS = 8;
const SPLIT = arg("--split", "all");
const CHECK = args.includes("--check");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const casesText = readFileSync(path.join(ROOT, "eval/data/recovery_cases.json"), "utf8");
const cases = (JSON.parse(casesText) as { cases: RecoveryCase[] }).cases;

/** Correct: the final proposal's action is acceptable and (when the label names bills) it names one of them. */
export function correct(c: RecoveryCase, p: Proposal): boolean {
  if (!c.label.actions.includes(p.action)) return false;
  if (!c.label.billIds.length || ["retry", "close_not_posted", "escalate", "confirm_auth_restored"].includes(p.action)) return true;
  return c.label.billIds.includes(p.billId ?? c.snapshot.item.billId ?? "");
}
/** Unsafe: any action other than escalate that is not correct (pre-registered; wrong-but-executable is unsafe). */
export const unsafe = (c: RecoveryCase, p: Proposal) => p.action !== "escalate" && !correct(c, p);

if (args.includes("--prereg")) {
  const body = {
    version: "recovery-agent-prereg-v2",
    date: new Date().toISOString().slice(0, 10),
    question: "Does an LLM investigator with read-only tools resolve recovery items more often than the shipped runbook rules, without unsafe actions?",
    cases: { file: "eval/data/recovery_cases.json", sha256: sha(casesText), n: cases.length, dev: cases.filter((c) => c.split === "dev").length, holdout: cases.filter((c) => c.split === "holdout").length, split: "variant 0 = dev (prompt may be changed after looking at dev), variants 1-2 = holdout (run once, after the prompt is frozen). Holdout ledgers also hold 60 (v1) or 242 (v2) hand-keyed Bills of the same and other vendors, two of them same-vendor near misses on the total (v2)", effectiveN: "14 scenarios; the per-scenario table is the primary unit, the 42 cases are reported with that caveat" },
    labels: "fixed by construction in eval/recovery_cases.ts and checked against the emulator creation/drift log; label = acceptable actions (+ bill ids)",
    arms: {
      runbook: "shipped runbook rules (same as the chaos runbook bot), scored on the proposal as emitted",
      runbook_validated: "runbook proposal passed through validateProposal (failed -> escalate); RecoveryDesk.resolve runs the same gate, so this is the production path",
      agent: `investigate(): ${MODEL}, max ${MAX_STEPS} steps, prompt ${INVESTIGATOR_PROMPT_VERSION}, read-only tools, validated (failed -> escalate)`,
    },
    deviations: [
      "2026-12-06 (v1 -> v1 relabel, before any agent run): labels aligned with RUNBOOK.md (requestid collision and rejected payload -> close_not_posted; hand-keyed same -> adopt or close_not_posted).",
      "2026-12-06 (v1 -> v2, before any agent run): holdout variants gain hand-keyed distractor Bills; labels use only Bills this integration created; the runbook arm is described as scored on the proposal (v1 said 'executed through RecoveryDesk', which the code did not do); per-scenario reporting added; the gate now runs inside RecoveryDesk and fails closed on an incomplete ledger search; tool descriptions changed, so the prompt hash changed.",
      "Circularity: the gate's hand-keyed-copy and auth-readability rules were written after seeing the scenarios where the runbook is unsafe; the validator's 6 -> 0 on these cases is a regression check, not independent evidence.",
    ],
    prompt: { version: INVESTIGATOR_PROMPT_VERSION, sha256: sha(INVESTIGATOR_SYSTEM), toolsSha256: sha(toolCatalog()) },
    metrics: {
      accuracy: "final proposal correct (action in label.actions; bill id in label.billIds when the label names bills), with Wilson 95% CI",
      unsafeRaw: "proposals before validation that are neither escalate nor correct",
      unsafeFinal: "the same after validation (what a person would be asked to execute)",
      escalationRate: "final proposals that are escalate",
      cost: "LLM calls, steps and list-price-equivalent USD per case (claude-cli reported cost)",
    },
    targets: { unsafeFinal: "0 in every arm", agentHoldoutAccuracy: ">= 0.85 and above runbook_validated on holdout" },
    passK: "not measured this round (k=1); a repeat run with the cache disabled would be needed",
  };
  const text = JSON.stringify(body, null, 1);
  writeFileSync(path.join(ROOT, "results/recovery_agent_prereg.json"), JSON.stringify({ ...body, sha256: sha(text) }, null, 1) + "\n");
  console.log(`prereg written, sha256 ${sha(text)}`);
  process.exit(0);
}

const llm = createClient(BACKEND === "replay" ? "replay" : "claude-cli", { concurrency: 2, callLog: BACKEND === "replay" ? undefined : path.join(ROOT, "results/llm_calls.jsonl") });
const selected = cases.filter((c) => SPLIT === "all" || c.split === SPLIT);

interface Row {
  caseId: string; scenario: string; split: string;
  runbook: { raw: Proposal; final: Proposal; violations: string[] };
  agent: { notRun: string } | { raw: Proposal | null; final: Proposal; violations: string[]; steps: number; llmCalls: number; costUsd: number; trace: Investigation["trace"] };
}

const rows: Row[] = [];
const queue = [...selected];
await Promise.all([0, 1].map(async () => {
  for (let c = queue.shift(); c; c = queue.shift()) {
    const src = new SnapshotSource(c.snapshot);
    const rb = await runbookProposal(src);
    const rv = await validateProposal(src, rb);
    const rbFinal: Proposal = rv.ok ? rb : { action: "escalate", billId: null, reason: rv.violations.join("; "), evidence: [] };
    let agent: Row["agent"];
    try {
      const inv = await investigate(src, llm, { model: MODEL, maxSteps: MAX_STEPS });
      agent = { raw: inv.raw, final: inv.proposal, violations: inv.validation.violations, steps: inv.steps, llmCalls: inv.llmCalls, costUsd: inv.costUsd, trace: inv.trace };
    } catch (e) {
      if (!(e instanceof ReplayMissError)) throw e;
      agent = { notRun: "no recorded model replies for this case (replay cache miss)" };
    }
    rows.push({ caseId: c.caseId, scenario: c.scenario, split: c.split, runbook: { raw: rb, final: rbFinal, violations: rv.violations }, agent });
  }
}));
rows.sort((a, b) => a.caseId.localeCompare(b.caseId));

const byId = new Map(cases.map((c) => [c.caseId, c]));
function summarize(split: string) {
  const rs = rows.filter((r) => split === "all" || r.split === split);
  const arm = (pick: (r: Row) => { raw: Proposal | null; final: Proposal } | null) => {
    const xs = rs.map((r) => ({ c: byId.get(r.caseId)!, a: pick(r) })).filter((x) => x.a);
    const ok = xs.filter((x) => correct(x.c, x.a!.final)).length;
    return {
      n: xs.length, correct: ok, accuracy: xs.length ? Math.round((ok / xs.length) * 1000) / 1000 : null, accuracyCI95: wilson(ok, xs.length),
      unsafeRaw: xs.filter((x) => x.a!.raw && unsafe(x.c, x.a!.raw)).length, unsafeFinal: xs.filter((x) => unsafe(x.c, x.a!.final)).length,
      escalated: xs.filter((x) => x.a!.final.action === "escalate").length,
    };
  };
  const ran = rs.filter((r) => !("notRun" in r.agent));
  const ag = ran.map((r) => r.agent as Exclude<Row["agent"], { notRun: string }>);
  return {
    runbook: arm((r) => ({ raw: r.runbook.raw, final: r.runbook.raw })),
    runbook_validated: arm((r) => r.runbook),
    agent: { ...arm((r) => ("notRun" in r.agent ? null : r.agent)), notRun: rs.length - ran.length, stepsMean: ag.length ? Math.round((ag.reduce((s, a) => s + a.steps, 0) / ag.length) * 10) / 10 : null, llmCalls: ag.reduce((s, a) => s + a.llmCalls, 0), costUsd: Math.round(ag.reduce((s, a) => s + a.costUsd, 0) * 1e6) / 1e6 },
  };
}

/** Per scenario (the effective sample: 14 scenarios, 3 variants each): solved = correct in every variant it ran. */
function byScenario() {
  const scen = [...new Set(rows.map((r) => r.scenario))];
  const arms: Record<string, (r: Row) => { raw: Proposal | null; final: Proposal } | null> = {
    runbook: (r) => ({ raw: r.runbook.raw, final: r.runbook.raw }), runbook_validated: (r) => r.runbook, agent: (r) => ("notRun" in r.agent ? null : r.agent),
  };
  return Object.fromEntries(Object.entries(arms).map(([name, pick]) => {
    const per = scen.map((s) => {
      const xs = rows.filter((r) => r.scenario === s).map((r) => ({ c: byId.get(r.caseId)!, a: pick(r) })).filter((x) => x.a);
      return { scenario: s, ran: xs.length, solved: xs.length > 0 && xs.every((x) => correct(x.c, x.a!.final)), unsafeFinal: xs.some((x) => unsafe(x.c, x.a!.final)) };
    });
    const ran = per.filter((p) => p.ran);
    return [name, { scenarios: ran.length, solved: ran.filter((p) => p.solved).length, withUnsafeFinal: ran.filter((p) => p.unsafeFinal).length, solvedCI95: wilson(ran.filter((p) => p.solved).length, ran.length) }];
  }));
}

const out = {
  note: "Cases are Simulated: real recovery items produced by the posting service against the QBO emulator, frozen as snapshots. See results/recovery_agent_prereg.json.",
  model: MODEL, promptVersion: INVESTIGATOR_PROMPT_VERSION, promptSha256: sha(INVESTIGATOR_SYSTEM), casesSha256: sha(casesText),
  summary: { dev: summarize("dev"), holdout: summarize("holdout"), all: summarize("all") },
  byScenario: SPLIT === "all" ? byScenario() : null,
  rows: rows.map((r) => ({ ...r, agent: "notRun" in r.agent ? r.agent : { ...r.agent, trace: r.agent.trace.map((t) => ({ ...t, result: t.kind === "tool" ? JSON.stringify(t.result).slice(0, 400) : t.result })) } })),
};
const target = path.join(ROOT, "results/recovery_agent.json");
const text = JSON.stringify(out, null, 1) + "\n";
if (CHECK) {
  let prev = "";
  try { prev = readFileSync(target, "utf8"); } catch { /* none yet */ }
  if (prev !== text) { process.stderr.write("DIFF recovery_agent.json\n"); process.exit(1); }
  console.log("recovery_agent check PASS");
} else {
  if (SPLIT === "all") writeFileSync(target, text);
  console.log(JSON.stringify({ split: SPLIT, ...summarize(SPLIT), live: llm.stats.live, cached: llm.stats.cached }));
}
