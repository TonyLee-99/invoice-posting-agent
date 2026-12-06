// Same invoice received twice: does the intake guard catch re-sends, and does it leave different invoices alone?
// For each of the 40 eval documents (fields as the LLM extracted them, from the recorded run), ingest the invoice,
// then one second arrival, in a fresh database each time. No LLM calls.
//   npx tsx eval/duplicates.ts   -> results/duplicates.json
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { InvoiceFields, LlmExtraction } from "@ipa/domain";
import { applyStatedFx, toFields } from "@ipa/extract";
import { CONFIDENT, createHarness } from "../services/posting/src/index.ts";
import type { ManifestDoc } from "./prepare.ts";
import { procurementFor } from "./procure.ts";
import { wilson } from "./score.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const runs = JSON.parse(readFileSync(path.join(ROOT, "eval/data/demo_runs.json"), "utf8")) as { docId: string; text: string; extraction: LlmExtraction | null }[];
const manifest = JSON.parse(readFileSync(path.join(ROOT, "eval/data/manifest.json"), "utf8")) as { docs: ManifestDoc[] };

const shiftDate = (d: string | null, days: number) => (d ? new Date(Date.parse(`${d}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10) : null);
/** Swap the last two digits that differ (a keying slip); null when there are none. */
function typo(n: string): string | null {
  const m = [...n.matchAll(/\d/g)].map((x) => x.index!);
  for (let k = m.length - 1; k > 0; k--) if (n[m[k]!] !== n[m[k - 1]!]) { const a = [...n]; [a[m[k]!], a[m[k - 1]!]] = [a[m[k - 1]!]!, a[m[k]!]!]; return a.join(""); }
  return null;
}

type Variant = "same_file" | "rescan_same_fields" | "number_reformatted" | "number_typo" | "control_next_invoice";
const VARIANTS: { v: Variant; duplicate: boolean; make: (f: InvoiceFields) => InvoiceFields | null; sameFile?: boolean }[] = [
  { v: "same_file", duplicate: true, make: (f) => f, sameFile: true },
  { v: "rescan_same_fields", duplicate: true, make: (f) => f },
  { v: "number_reformatted", duplicate: true, make: (f) => ({ ...f, invoiceNumber: `Invoice No. ${f.invoiceNumber!.replace(/(\d+)/, "0$1")}` }) },
  { v: "number_typo", duplicate: true, make: (f) => { const t = typo(f.invoiceNumber!); return t ? { ...f, invoiceNumber: t } : null; } },
  // The vendor's next invoice: new number, different amount, a month later. Must not be held as a duplicate.
  { v: "control_next_invoice", duplicate: false, make: (f) => ({ ...f, invoiceNumber: `${f.invoiceNumber}-2`, invoiceDate: shiftDate(f.invoiceDate, 30), dueDate: shiftDate(f.dueDate, 30), totalMinor: Math.round(f.totalMinor! * 1.073), subtotalMinor: f.subtotalMinor === null ? null : Math.round(f.subtotalMinor * 1.073), lines: f.lines.map((l) => ({ ...l, amountMinor: Math.round(l.amountMinor * 1.073) })) }) },
];

const h = await createHarness({ dbPrefix: "ipa_dups" });
const rows: { docId: string; variant: Variant; duplicate: boolean; status: string; codes: string[]; flagged: boolean }[] = [];
const skipped: { docId: string; why: string }[] = [];
try {
  for (const r of runs) {
    const doc = manifest.docs.find((d) => d.docId === r.docId)!;
    if (!r.extraction) { skipped.push({ docId: r.docId, why: "no extraction" }); continue; }
    const f = applyStatedFx(toFields(r.extraction), r.text);
    if (!f.invoiceNumber || !f.vendorName || f.totalMinor === null) { skipped.push({ docId: r.docId, why: "no invoice number, vendor or total extracted" }); continue; }
    const proc = procurementFor(doc, r.text);
    for (const V of VARIANTS) {
      const second = V.make(f);
      if (!second) continue;
      await h.reset({});
      if (proc.vendor) await h.svc.upsertVendor(proc.vendor);
      for (const po of proc.pos) await h.svc.upsertPo(po).catch(() => undefined);
      for (const gr of proc.receipts) await h.svc.addReceipt(gr).catch(() => undefined);
      await h.svc.ingest({ fields: f, confidence: CONFIDENT, sourceSha256: `${doc.sha256}` });
      const got = await h.svc.ingest({ fields: second, confidence: CONFIDENT, sourceSha256: V.sameFile ? doc.sha256 : `${doc.sha256}-second` });
      const inv = await h.svc.get(got.id);
      const codes = [...new Set([...(inv.match?.route?.reasons ?? []), ...(inv.match?.discrepancies ?? [])].map((x: { code: string }) => x.code))];
      // Caught = rejected as a duplicate of the first arrival, or held with possible_duplicate.
      const flagged = (got.status === "REJECTED" && (inv.match as { duplicateOf?: number } | null)?.duplicateOf !== undefined) || codes.includes("possible_duplicate");
      rows.push({ docId: r.docId, variant: V.v, duplicate: V.duplicate, status: got.status, codes, flagged });
    }
  }
} finally {
  await h.close();
}

const by = (v: Variant) => {
  const xs = rows.filter((x) => x.variant === v);
  const k = xs.filter((x) => x.flagged).length;
  return { n: xs.length, flagged: k, rate: xs.length ? Math.round((k / xs.length) * 1000) / 1000 : null, ci95: wilson(k, xs.length) };
};
const dups = rows.filter((x) => x.duplicate), ctrl = rows.filter((x) => !x.duplicate);
const out = {
  note: "Second arrivals are constructed from the LLM-extracted fields of the 40 eval documents (Simulated re-sends); vendors/POs Simulated as in eval/procure.ts.",
  docs: runs.length, skipped,
  recall: { n: dups.length, caught: dups.filter((x) => x.flagged).length, ci95: wilson(dups.filter((x) => x.flagged).length, dups.length) },
  falseHoldOnNextInvoice: { n: ctrl.length, held: ctrl.filter((x) => x.flagged).length, ci95: wilson(ctrl.filter((x) => x.flagged).length, ctrl.length) },
  byVariant: Object.fromEntries(VARIANTS.map((V) => [V.v, by(V.v)])),
  // A duplicate that was not flagged as one can still have been stopped for another reason; what matters for money is
  // whether the second arrival reached AUTO_APPROVED.
  duplicateSecondArrivalAutoApproved: dups.filter((x) => x.status === "AUTO_APPROVED").length,
  missesStoppedForOtherReason: dups.filter((x) => !x.flagged && x.status !== "AUTO_APPROVED").length,
  misses: rows.filter((x) => x.duplicate !== x.flagged),
};
writeFileSync(path.join(ROOT, "results/duplicates.json"), JSON.stringify(out, null, 1) + "\n");
console.log(JSON.stringify({ recall: out.recall, falseHold: out.falseHoldOnNextInvoice, autoApprovedDuplicates: out.duplicateSecondArrivalAutoApproved, missesStoppedForOtherReason: out.missesStoppedForOtherReason }));
