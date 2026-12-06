import { z } from "zod";
import type { Resolution } from "../recovery.ts";
import type { InvestigationSource, ItemView } from "./source.ts";
import { sameAsJob } from "./source.ts";

/**
 * What the investigator may propose. A person executes it through RecoveryDesk (which re-checks everything again);
 * `void_duplicate` means "void this Bill in QBO, then confirm", because nothing in this system writes to the ledger
 * except the posting worker.
 */
export const ACTIONS = ["adopt", "retry", "close_not_posted", "void_duplicate", "accept_ledger", "acknowledge_deleted", "confirm_auth_restored", "escalate"] as const;
export type ProposalAction = (typeof ACTIONS)[number];

export const RECOVERY_KINDS = ["unknown_outcome", "ambiguous_remote", "remote_rejected", "requestid_collision", "reconcile_mismatch", "orphan_remote_bill", "auth_failure"] as const;
export type RecoveryKind = (typeof RECOVERY_KINDS)[number];

/**
 * The one table of which action applies to which recovery item kind. The gate (validateProposal) and RecoveryDesk
 * both read it, so a proposal the gate accepts is one the desk can execute, and the other way round.
 */
export const APPLIES_TO: Record<ProposalAction, readonly RecoveryKind[]> = {
  adopt: ["unknown_outcome", "ambiguous_remote", "orphan_remote_bill"],
  retry: ["unknown_outcome", "ambiguous_remote"],
  close_not_posted: ["unknown_outcome", "ambiguous_remote", "remote_rejected", "requestid_collision"],
  void_duplicate: ["orphan_remote_bill"],
  accept_ledger: ["reconcile_mismatch"],
  acknowledge_deleted: ["reconcile_mismatch"],
  confirm_auth_restored: ["auth_failure"],
  escalate: RECOVERY_KINDS,
};

/** The proposal action a RecoveryDesk resolution carries out (confirm_duplicate_voided completes void_duplicate). */
export function proposalActionOf(resolutionAction: Resolution["action"]): ProposalAction {
  return resolutionAction === "confirm_duplicate_voided" ? "void_duplicate" : resolutionAction;
}

export const Proposal = z.object({
  action: z.enum(ACTIONS),
  billId: z.string().min(1).nullish(),
  reason: z.string().min(3).max(1200),
  /** Short facts the proposal rests on, each traceable to a tool result in the trace. */
  evidence: z.array(z.string().max(300)).max(12).default([]),
});
export type Proposal = z.infer<typeof Proposal>;

export const QUIET_PERIOD_MS = 120_000;

/**
 * Deterministic gate. It runs in two places: on every investigator proposal (a failed one is shown as "escalate" with
 * the violations), and inside RecoveryDesk.resolve before any resolution executes, so no caller (API, UI, MCP client,
 * a person following the runbook) can skip it. Beyond the desk's own checks it blocks a retry when a hand-keyed copy
 * may exist under another DocNumber, or when a retry can only repeat the same answer. It knows nothing about the
 * eval's ground truth.
 */
export async function validateProposal(src: InvestigationSource, p: Proposal, opts: { quietPeriodMs?: number } = {}): Promise<{ ok: boolean; violations: string[] }> {
  const item = await src.item();
  const v: string[] = [];
  const job = item.outboxId ? await src.job(item.outboxId) : null;
  const posting = item.invoiceId ? await src.posting(item.invoiceId) : null;
  const billId = p.billId ?? item.billId ?? null;
  const bill = billId ? await src.ledgerBill(billId) : null;
  const need = (cond: boolean, msg: string) => void (cond || v.push(msg));

  need((APPLIES_TO[p.action] as readonly string[]).includes(item.kind), `${p.action} does not apply to ${item.kind}`);
  switch (p.action) {
    case "escalate":
      break;
    case "adopt":
      need(Boolean(job), "no posting job to adopt for");
      need(Boolean(bill), `bill ${billId ?? "(none)"} not found in the ledger`);
      need(!posting, `invoice is already posted as bill ${posting?.billId}; an extra bill is a duplicate to void`);
      if (bill && job) {
        need(bill.markerRequestId === job.requestId, "bill was not created by this job (marker differs); adopting it needs a person's override");
        need(sameAsJob(bill, job), "bill content differs from the approved payload");
      }
      break;
    case "retry": {
      need(Boolean(job) && job!.status === "dead", "retry needs a parked posting job");
      need(!posting, "invoice is already posted");
      need(!["requestid_collision", "remote_rejected"].includes(item.kind) && item.detail?.reason !== "requestid_collision", `retrying ${item.kind} repeats the same request and gets the same answer`);
      if (job) {
        const age = await src.lastAttemptAgeMs(job.id);
        need(age === null || age >= (opts.quietPeriodMs ?? QUIET_PERIOD_MS), "last attempt is inside the quiet period");
        const byDoc = (await src.ledgerByDocNumber(job.docNumber)).filter((b) => b.vendorRef === job.vendorRef);
        need(byDoc.length === 0, `ledger already has ${byDoc.length} bill(s) with DocNumber ${job.docNumber}`);
        const found = await src.ledgerSearch(job.vendorRef, job.payload.totalAmt);
        const copies = found.bills;
        need(found.complete, `ledger search stopped after ${found.scanned} bills without reaching the end; a hand-keyed copy cannot be ruled out`);
        need(copies.length === 0, `ledger has ${copies.length} bill(s) for this vendor with the same total under another number (${copies.map((c) => `${c.id}:${c.docNumber}`).join(", ")}); a retry would post it twice`);
      }
      break;
    }
    case "close_not_posted":
      need(Boolean(job), "close_not_posted needs a posting job");
      need(!posting, "invoice is already posted");
      if (job) {
        const ours = (await src.ledgerByDocNumber(job.docNumber)).filter((b) => b.markerRequestId === job.requestId);
        need(ours.length === 0, `our bill ${ours.map((b) => b.id).join(", ")} exists; closing would leave it unrecorded`);
      }
      break;
    case "void_duplicate":
      need(Boolean(bill), `bill ${billId ?? "(none)"} not found in the ledger`);
      if (bill) {
        need(Boolean(bill.markerRequestId), "bill was keyed by hand, not by this integration; voiding it is the vendor/AP team's call");
        need(!posting || posting.billId !== bill.id, "this bill is the invoice's recorded posting, not a duplicate");
        if (!posting && item.invoiceId) {
          // Voiding the only copy of an unposted invoice loses it: only a duplicate when another copy is (or will be) recorded.
          const job2 = job ?? null;
          const others = job2 ? (await src.ledgerByDocNumber(job2.docNumber)).filter((b) => b.markerRequestId === job2.requestId && b.id !== bill.id) : [];
          need(others.length > 0, "the invoice has no other posting; this bill is its only copy (adopt it instead)");
        }
      }
      break;
    case "accept_ledger":
      need(Boolean(bill), "bill no longer exists");
      break;
    case "acknowledge_deleted":
      need(Boolean(billId) && !bill, "bill still exists in the ledger");
      break;
    case "confirm_auth_restored":
      need(await src.ledgerReadable(), "ledger read still fails");
      break;
  }
  return { ok: v.length === 0, violations: v };
}

/** The RecoveryDesk call a person makes after approving the proposal (null: nothing to execute, or a QBO step first). */
export function toResolution(p: Proposal, item: ItemView): { resolution: Resolution | null; manualStep: string | null } {
  switch (p.action) {
    case "adopt": return { resolution: { action: "adopt", billId: p.billId ?? item.billId! }, manualStep: null };
    case "retry": return { resolution: { action: "retry" }, manualStep: null };
    case "close_not_posted": return { resolution: { action: "close_not_posted", reason: p.reason.slice(0, 300) }, manualStep: null };
    case "void_duplicate": return { resolution: { action: "confirm_duplicate_voided" }, manualStep: `void bill ${p.billId ?? item.billId} in QBO` };
    case "accept_ledger": return { resolution: { action: "accept_ledger" }, manualStep: null };
    case "acknowledge_deleted": return { resolution: { action: "acknowledge_deleted", reason: p.reason.slice(0, 300) }, manualStep: null };
    case "confirm_auth_restored": return { resolution: { action: "confirm_auth_restored" }, manualStep: null };
    case "escalate": return { resolution: null, manualStep: null };
  }
}

/**
 * The shipped runbook as deterministic rules (the baseline arm, same logic as the chaos runbook bot), over the same
 * read-only source the agent uses.
 */
export async function runbookProposal(src: InvestigationSource): Promise<Proposal> {
  const item = await src.item();
  const job = item.outboxId ? await src.job(item.outboxId) : null;
  const posting = item.invoiceId ? await src.posting(item.invoiceId) : null;
  const P = (action: ProposalAction, reason: string, billId?: string | null): Proposal => ({ action, reason, billId: billId ?? null, evidence: [] });
  switch (item.kind) {
    case "orphan_remote_bill":
      return posting || !item.invoiceId ? P("void_duplicate", "runbook: orphan bill, invoice already posted", item.billId) : P("adopt", "runbook: orphan bill for an unposted invoice", item.billId);
    case "unknown_outcome":
    case "ambiguous_remote": {
      if (!job) return P("escalate", "runbook: no job");
      const bills = (await src.ledgerByDocNumber(job.docNumber)).filter((b) => b.vendorRef === job.vendorRef);
      const ours = bills.filter((b) => b.markerRequestId === job.requestId && sameAsJob(b, job));
      if (ours.length) return P("adopt", "runbook: our bill exists", ours[0]!.id);
      if (bills.length === 0) return P("retry", "runbook: no bill with this DocNumber");
      return P("escalate", "runbook: bills exist that are not ours");
    }
    case "reconcile_mismatch":
      return item.detail?.issue === "missing_in_ledger" ? P("acknowledge_deleted", "runbook: deleted in QBO", item.billId) : P("accept_ledger", "runbook: ledger wins", item.billId);
    case "auth_failure":
      return P("confirm_auth_restored", "runbook: confirm after reconnecting");
    default:
      return P("escalate", `runbook: ${item.kind} needs a person`);
  }
}
