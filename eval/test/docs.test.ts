// Committed docs must (1) quote numbers that match results/ and (2) contain no build-process wording.
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");
const j = (f: string) => JSON.parse(read(`results/${f}`));
const SKIP = new Set(["node_modules", ".next", "demo", "cache", "results", "data", "out", "test-results", "playwright-report"]);

function walk(dir: string, keep: (f: string) => boolean, out: string[] = []): string[] {
  for (const name of readdirSync(path.join(ROOT, dir))) {
    if (SKIP.has(name)) continue;
    const rel = path.join(dir, name);
    if (statSync(path.join(ROOT, rel)).isDirectory()) walk(rel, keep, out);
    else if (keep(rel)) out.push(rel);
  }
  return out;
}

describe("docs quote results/", () => {
  it("EVAL and ACCEPTANCE cost/latency numbers", () => {
    const c = j("cost.json");
    const p50 = `p50 ${(c.llmLatencyMsP50 / 1000).toFixed(1)} s`;
    for (const f of ["docs/EVAL.md", "docs/ACCEPTANCE.md"]) expect(read(f), f).toContain(p50);
    expect(read("docs/EVAL.md")).toContain(`$${c.totalUsd.toFixed(3)} total`);
  });
  it("EVAL threshold sweep low end", () => {
    const s = j("routing.json").thresholdSweep.find((x: { threshold: number }) => x.threshold === 0.5);
    expect(read("docs/EVAL.md")).toContain(`from 0.5 (${s.autoApproved} auto-approved)`);
  });
});

// Overclaims found in earlier versions of the docs; they must not come back.
const BANNED: RegExp[] = [
  /calibrated confidence/i, /real pipeline/i, /no intuit developer account/i, /via a logistic model fit/i,
];

describe("known overclaims stay fixed", () => {
  const files = [
    "README.md", "Makefile", "NOTICE",
    ...walk("docs", (f) => f.endsWith(".md")),
    ...["packages", "services", "apps", "eval", "scripts"].flatMap((d) => walk(d, (f) => /\.(ts|tsx|sql)$/.test(f) && !f.endsWith("docs.test.ts"))),
  ];
  it.each(files)("%s", (f) => {
    const text = read(f);
    for (const re of BANNED) expect(re.test(text), `${f} matches ${re}`).toBe(false);
  });
});

describe("recovery investigator numbers", () => {
  it("EVAL quotes results/recovery_agent.json", () => {
    const s = j("recovery_agent.json").summary.all;
    const e = read("docs/EVAL.md");
    const f3 = (x: number) => x.toFixed(3);
    const ci = (c: [number, number]) => `95% CI ${c[0].toFixed(2)}-${c[1].toFixed(2)}`;
    expect(e).toContain(`| shipped runbook rules | ${s.runbook.correct} (${f3(s.runbook.accuracy)}, ${ci(s.runbook.accuracyCI95)}) | ${s.runbook.unsafeRaw} | ${s.runbook.unsafeFinal} | ${s.runbook.escalated} |`);
    expect(e).toContain(`| runbook rules + validator | ${s.runbook_validated.correct} (${f3(s.runbook_validated.accuracy)}, ${ci(s.runbook_validated.accuracyCI95)}) | ${s.runbook_validated.unsafeRaw} | **${s.runbook_validated.unsafeFinal}** | ${s.runbook_validated.escalated} |`);
    if (s.agent.n === 0) expect(e).toContain("| LLM investigator + validator | **not run** |");
    const sc = j("recovery_agent.json").byScenario;
    expect(e).toContain(`| shipped runbook rules | ${sc.runbook.solved} | ${sc.runbook.withUnsafeFinal} |`);
    expect(e).toContain(`| runbook rules + gate | ${sc.runbook_validated.solved} | **${sc.runbook_validated.withUnsafeFinal}** |`);
    expect(read("README.md")).toContain(`(${sc.runbook_validated.solved} of ${sc.runbook_validated.scenarios} scenarios solved)`);
    const pre = j("recovery_agent_prereg.json");
    expect(e).toContain("results/recovery_agent_prereg.json");
    expect(pre.cases.sha256).toBe(j("recovery_agent.json").casesSha256);
  });
});

describe("README recovery row", () => {
  it("quotes results/recovery_agent.json", () => {
    const s = j("recovery_agent.json").summary.all;
    const r = read("README.md");
    expect(r).toContain(`runbook rules + deterministic gate: **${s.runbook_validated.correct}/${s.runbook_validated.n}** correct, **${s.runbook_validated.unsafeFinal}** unsafe`);
    expect(r).toContain(`shipped runbook rules alone: ${s.runbook.correct}/${s.runbook.n}, **${s.runbook.unsafeRaw} unsafe**`);
    if (s.agent.n === 0) expect(r).toContain("LLM investigator: **not run yet**");
    const c = j("extraction.json").calibrationError;
    expect(r).toContain(`Brier score (${c.routingScore.brier.toFixed(3)}) is no better than the model's raw self-report (${c.rawSelfReport.brier.toFixed(3)})`);
  });
});

describe("duplicate-arrival numbers", () => {
  it("EVAL and README quote results/duplicates.json", () => {
    const d = j("duplicates.json");
    const e = read("docs/EVAL.md"), r = read("README.md");
    const ci = (c: [number, number]) => `95% CI ${c[0].toFixed(2)}-${c[1].toFixed(2)}`;
    expect(e).toContain(`**${d.recall.caught}/${d.recall.n}** (${ci(d.recall.ci95)})`);
    expect(e).toContain(`| same file | ${d.byVariant.same_file.flagged} |`);
    expect(e).toContain(`| two digits swapped | ${d.byVariant.number_typo.flagged} |`);
    expect(e).toContain(`**${d.falseHoldOnNextInvoice.held}** (95% CI 0-${d.falseHoldOnNextInvoice.ci95[1].toFixed(2)})`);
    expect(r).toContain(`**${d.recall.caught}/${d.recall.n}** flagged; **${d.duplicateSecondArrivalAutoApproved}** auto-approved; next-invoice controls held as duplicates **${d.falseHoldOnNextInvoice.held}/${d.falseHoldOnNextInvoice.n}**`);
    expect(r).toContain(`the ${d.missesStoppedForOtherReason} misses were held or rejected`);
  });
});

describe("README headline", () => {
  it("quotes results/chaos.json", () => {
    const s = j("chaos.json").variants.all_defenses.summary;
    expect(read("README.md")).toContain(`${s.invoices.toLocaleString("en-US")} invoices under injected faults, ${s.lostInvoices} lost, ${s.duplicateBills}\nduplicate Bills on one known residual path`);
    expect(s.residualSeedsWithDuplicate).toBe(1);
    const a = j("recovery_agent.json").summary.all.agent;
    if (a.n === 0) expect(read("README.md")).toContain(`its LLM arm has **not been run yet (0/${a.notRun} cases)**`);
  });
});

describe("results agree with each other", () => {
  it("roi.json uses the measured cost from cost.json", () => {
    expect(j("roi.json").measured.llmUsdPerInvoice).toBe(j("cost.json").perInvoiceUsdMean);
  });
});
