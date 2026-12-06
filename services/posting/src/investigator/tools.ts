import { z } from "zod";
import type { InvestigationSource } from "./source.ts";
import { sameAsJob } from "./source.ts";

/** Read-only tools over an InvestigationSource. The agent loop and the MCP server expose exactly this list. */
export interface ToolDef {
  name: string;
  description: string;
  args: z.ZodObject;
  run(src: InvestigationSource, args: Record<string, unknown>): Promise<unknown>;
}

const none = z.object({});
export const TOOLS: ToolDef[] = [
  { name: "get_item", description: "The recovery item being investigated: kind, invoice/outbox/bill ids, detail recorded when it was opened.", args: none, run: (s) => s.item() },
  { name: "get_invoice", description: "Invoice header and current status.", args: z.object({ invoice_id: z.number().int() }), run: (s, a) => s.invoice(a.invoice_id as number) },
  { name: "get_job", description: "Outbox posting job: status, DocNumber, vendor, requestid, approved payload summary, and every posting attempt with its outcome.", args: z.object({ outbox_id: z.number().int() }), run: (s, a) => s.job(a.outbox_id as number) },
  { name: "get_posting", description: "The live local posting record for an invoice (which ledger Bill it is recorded as), or null.", args: z.object({ invoice_id: z.number().int() }), run: (s, a) => s.posting(a.invoice_id as number) },
  { name: "get_audit", description: "The invoice's audit trail, oldest first.", args: z.object({ invoice_id: z.number().int(), limit: z.number().int().min(1).max(50).default(20) }), run: (s, a) => s.audit(a.invoice_id as number, (a.limit as number) ?? 20) },
  { name: "ledger_by_doc_number", description: "QBO Bills with exactly this DocNumber (any vendor). markerRequestId is set on Bills this integration created.", args: z.object({ doc_number: z.string().min(1) }), run: (s, a) => s.ledgerByDocNumber(a.doc_number as string) },
  { name: "ledger_bill", description: "One QBO Bill by Id, or null if it does not exist (deleted).", args: z.object({ bill_id: z.string().min(1) }), run: (s, a) => s.ledgerBill(a.bill_id as string) },
  { name: "ledger_search", description: "QBO Bills of a vendor with the same total under any DocNumber: finds copies keyed by hand with a different or mistyped number. complete=false means the scan stopped early and absence is not established.", args: z.object({ vendor_ref: z.string().min(1), total_amt: z.number() }), run: (s, a) => s.ledgerSearch(a.vendor_ref as string, a.total_amt as number) },
  {
    name: "compare_bill_to_job", description: "Field-by-field comparison of a ledger Bill against the job's approved payload (vendor, DocNumber, date, currency, line amounts and accounts) and whether the Bill carries this job's marker.",
    args: z.object({ bill_id: z.string().min(1), outbox_id: z.number().int() }),
    run: async (s, a) => {
      const [b, j] = [await s.ledgerBill(a.bill_id as string), await s.job(a.outbox_id as number)];
      if (!b || !j) return { error: !b ? "bill not found" : "job not found" };
      const diffs: string[] = [];
      if (b.vendorRef !== j.vendorRef) diffs.push(`vendor ${b.vendorRef} vs ${j.vendorRef}`);
      if (b.docNumber !== j.docNumber) diffs.push(`DocNumber ${b.docNumber} vs ${j.docNumber}`);
      if (j.payload.txnDate && b.txnDate !== j.payload.txnDate) diffs.push(`TxnDate ${b.txnDate} vs ${j.payload.txnDate}`);
      if (Math.abs(b.totalAmt - j.payload.totalAmt) >= 0.005) diffs.push(`total ${b.totalAmt} vs ${j.payload.totalAmt}`);
      const bl = b.lines.map((l) => `${l.amount}@${l.account}`).join(","), jl = j.payload.lines.map((l) => `${l.amount}@${l.account}`).join(",");
      if (bl !== jl) diffs.push(`lines ${bl} vs ${jl}`);
      return { sameContent: sameAsJob(b, j), carriesThisJobsMarker: b.markerRequestId === j.requestId, markerRequestId: b.markerRequestId, differences: diffs };
    },
  },
  { name: "ledger_readable", description: "Whether an authorized ledger read succeeds right now (QBO connection health).", args: none, run: async (s) => ({ readable: await s.ledgerReadable() }) },
];

export async function runTool(src: InvestigationSource, name: string, rawArgs: unknown): Promise<unknown> {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) return { error: `unknown tool ${name}; available: ${TOOLS.map((x) => x.name).join(", ")}` };
  const a = t.args.safeParse(rawArgs ?? {});
  if (!a.success) return { error: `bad arguments for ${name}: ${a.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
  try {
    // Local reads are scoped to the item under investigation: only its own invoice and posting job. Ledger reads are
    // realm-wide by design (finding a copy under another number is the point).
    const scope = await src.item();
    const args = a.data as Record<string, unknown>;
    if (args.invoice_id !== undefined && args.invoice_id !== scope.invoiceId) return { error: `invoice ${args.invoice_id} is outside this recovery item (its invoice is ${scope.invoiceId ?? "none"})` };
    if (args.outbox_id !== undefined && args.outbox_id !== scope.outboxId) return { error: `posting job ${args.outbox_id} is outside this recovery item (its job is ${scope.outboxId ?? "none"})` };
    return (await t.run(src, a.data as Record<string, unknown>)) ?? null;
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** Tool list as text for the model (name, description, JSON schema of arguments). */
export function toolCatalog(): string {
  return TOOLS.map((t) => `- ${t.name}: ${t.description}\n  args: ${JSON.stringify(z.toJSONSchema(t.args))}`).join("\n");
}
