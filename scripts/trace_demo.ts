// Writes an OpenTelemetry trace (GenAI semantic conventions) of a short end-to-end run to results/traces/trace_demo.jsonl:
// extraction of 5 benchmark documents (LLM calls served from the replay cache, so $0 and deterministic inputs), then
// 3 invoices posted against the emulator with one lost response, and the recovery item checked by the runbook gate.
//   make trace-demo        then e.g.  jq -c '{name, durationMs, a: .attributes}' results/traces/trace_demo.jsonl
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { Parser, llmExtract } from "@ipa/extract";
import { TracingClient, createClient } from "@ipa/llm";
import type { ManifestDoc } from "../eval/prepare.ts";
import { LiveSource, createHarness, drain, inSpan, runbookProposal, seedApproved, startTracing, validateProposal } from "../services/posting/src/index.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT = path.join(ROOT, "results/traces/trace_demo.jsonl");
rmSync(OUT, { force: true });
const stop = startTracing(OUT, "invoice-posting-agent-demo");

const manifest = JSON.parse(readFileSync(path.join(ROOT, "eval/data/manifest.json"), "utf8")) as { docs: ManifestDoc[] };
// The first five documents of the recorded 40-document eval run (their parse output and model replies are cached).
const evalIds = (JSON.parse(readFileSync(path.join(ROOT, "eval/data/demo_runs.json"), "utf8")) as { docId: string }[]).map((r) => r.docId).slice(0, 5);
const docs = evalIds.map((id) => manifest.docs.find((d) => d.docId === id)!);
const llm = new TracingClient(createClient("replay"));
const parser = new Parser({ cacheDir: path.join(ROOT, "cache/replay/parse"), tessdataDir: path.join(ROOT, "data/tessdata"), offline: true });
for (const d of docs) {
  await inSpan("extract_document", { "ipa.doc_id": d.docId }, async () => {
    const p = await inSpan("parse", { "ipa.mime": d.mime }, () => parser.parse(path.join(ROOT, d.file), d.mime, d.sha256));
    await llmExtract(llm, p.text, "claude-haiku-5-5").catch(() => null); // a replay miss is recorded on the span
  });
}

const h = await createHarness({ dbPrefix: "ipa_trace" });
try {
  await inSpan("posting_run", { "ipa.invoices": 3 }, async () => {
    await seedApproved(h, 3);
    h.emu.setFaults([{ op: "create", effect: "hang_after_commit", times: 1 }]);
    await drain(h, [h.worker({ maxUncertainAttempts: 1 })], { maxMs: 5000 });
  });
  const item = (await h.db.query("select id from recovery_queue order by id limit 1")).rows[0]?.id as number | undefined;
  if (item) {
    await inSpan("recovery_check", { "ipa.item_id": item }, async () => {
      const src = new LiveSource(h.db, h.qbo, item);
      const p = await runbookProposal(src);
      const v = await validateProposal(src, p);
      console.log(`recovery item ${item}: runbook proposes ${p.action}; gate ${v.ok ? "passes" : `blocks (${v.violations.join("; ")})`}`);
    });
  }
} finally {
  await h.close();
  await stop();
}
const spans = readFileSync(OUT, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { name: string });
const byName: Record<string, number> = {};
for (const s of spans) byName[s.name.replace(/ .*/, "")] = (byName[s.name.replace(/ .*/, "")] ?? 0) + 1;
console.log(JSON.stringify({ file: path.relative(ROOT, OUT), spans: spans.length, byName }));
