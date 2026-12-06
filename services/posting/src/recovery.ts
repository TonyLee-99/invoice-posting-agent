import type { Bill, QboClient } from "@ipa/qbo";
import type { Db, Tx } from "./db.ts";
import { withTx } from "./db.ts";
import { markerFor } from "./payload.ts";
import { ConflictError, NotFoundError, audit, setStatus } from "./transitions.ts";
import { sameContent } from "./worker.ts";
import { toMinor } from "@ipa/domain";
import { LiveSource } from "./investigator/source.ts";
import { APPLIES_TO, proposalActionOf, validateProposal } from "./investigator/proposal.ts";
import type { Proposal } from "./investigator/proposal.ts";

export type Resolution =
  | { action: "adopt"; billId: string; override?: { reason: string } }
  | { action: "retry" }
  | { action: "close_not_posted"; reason: string }
  | { action: "accept_ledger" }
  | { action: "acknowledge_deleted"; reason: string }
  | { action: "confirm_duplicate_voided" }
  | { action: "confirm_auth_restored" };

export interface RecoveryItem {
  id: number;
  invoice_id: number | null;
  outbox_id: number | null;
  bill_id: string | null;
  kind: string;
  detail: Record<string, unknown>;
  opened_at: string;
  resolved_at: string | null;
}

/**
 * Runbook procedures (docs/RUNBOOK.md) as code. Every resolution re-checks the ledger first and records the
 * evidence it relied on. Nothing here writes to QBO: duplicates are voided by a person in QBO, then confirmed.
 */
export class RecoveryDesk {
  constructor(private readonly db: Db, private readonly qbo: QboClient, private readonly opts: { quietPeriodMs?: number } = {}) {}

  async open(): Promise<RecoveryItem[]> {
    return (await this.db.query("select * from recovery_queue where resolved_at is null order by id")).rows as RecoveryItem[];
  }

  async resolve(itemId: number, r: Resolution, actor: string): Promise<void> {
    // Remote evidence is read first (no locks held during HTTP calls); everything local is re-checked under locks.
    const item = (await this.db.query("select * from recovery_queue where id = $1", [itemId])).rows[0] as RecoveryItem | undefined;
    if (!item) throw new NotFoundError(`recovery item ${itemId} not found`);
    if (item.resolved_at) throw new ConflictError("already resolved");
    const job = item.outbox_id ? (await this.db.query("select * from outbox where id = $1", [item.outbox_id])).rows[0] : null;
    let evidence: Record<string, unknown> = {};
    const pa = proposalActionOf(r.action);
    if (!(APPLIES_TO[pa] as readonly string[]).includes(item.kind)) throw new ConflictError(`${r.action} does not apply to a ${item.kind} item`);

    // The same deterministic gate the investigator's proposals pass, on the execution path: whoever calls this (API,
    // UI, a person following the runbook, a future auto-executor) cannot run a resolution the gate refuses. The only
    // waivable violation is adopting a Bill without this integration's marker, which needs an explicit override.
    const gated = asProposal(r);
    if (gated) {
      const g = await validateProposal(new LiveSource(this.db, this.qbo, itemId), gated, { quietPeriodMs: this.opts.quietPeriodMs });
      const left = g.violations.filter((x) => !(r.action === "adopt" && r.override && x.startsWith("bill was not created by this job")));
      if (left.length) throw new ConflictError(`refused by the recovery gate: ${left.join("; ")}`);
    }

    /**
     * One transaction per resolution: lock the item (a second resolver waits, then sees it resolved), then the invoice,
     * then the outbox row, the same order the worker uses, so a resolver and a worker cannot deadlock.
     */
    const locked = async <T>(fn: (tx: Tx, cur: { job: OutboxRow | null }) => Promise<T>): Promise<T> =>
      withTx(this.db, async (tx) => {
        const it = (await tx.query("select resolved_at from recovery_queue where id = $1 for update", [item.id])).rows[0];
        if (!it || it.resolved_at) throw new ConflictError("already resolved");
        if (item.invoice_id) await tx.query("select 1 from invoices where id = $1 for update", [item.invoice_id]);
        const cur = item.outbox_id ? ((await tx.query("select * from outbox where id = $1 for update", [item.outbox_id])).rows[0] as OutboxRow) : null;
        return fn(tx, { job: cur });
      });
    const postedElsewhere = async (tx: Tx) => (await tx.query("select bill_id from postings where invoice_id = $1 and voided_at is null", [item.invoice_id])).rows[0]?.bill_id as string | undefined;

    if (r.action === "adopt") {
      if (!job || !item.invoice_id) throw new ConflictError("adopt needs an invoice with a posting job");
      const bill = await this.qbo.getBill(r.billId);
      if (!bill) throw new ConflictError(`bill ${r.billId} not found in the ledger`);
      const ours = (bill.PrivateNote ?? "").startsWith(markerFor(job.request_id));
      if (!sameContent(bill, job.payload)) throw new ConflictError("bill content differs from the approved payload");
      if (!ours && !r.override) throw new ConflictError("bill was not created by this integration; adopting needs an explicit override with a reason");
      evidence = { bill: summarize(bill), ours, override: r.override ?? null };
      await locked(async (tx, cur) => {
        if (cur.job?.status === "pending" || cur.job?.status === "in_flight") throw new ConflictError("the posting job is active again; let it finish or wait for it to fail");
        const other = await postedElsewhere(tx);
        if (other) throw new ConflictError(`invoice is already posted as bill ${other}; the extra bill is a duplicate to void`);
        await tx.query(
          `insert into postings (invoice_id, outbox_id, realm_id, bill_id, doc_number, vendor_ref, total_minor, currency, payload_hash, adopted)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,true)`,
          [item.invoice_id, job.id, job.realm_id, bill.Id, job.doc_number, job.vendor_ref, toMinor(bill.TotalAmt, bill.CurrencyRef?.value ?? "USD"), bill.CurrencyRef?.value ?? "USD", job.payload_hash],
        );
        await tx.query("update outbox set status = 'done', updated_at = now() where id = $1", [job.id]);
        await this.toStatus(tx, item.invoice_id!, "POSTED", actor, "recovery_adopt", evidence);
        await this.close(tx, item.id, r.action, actor, evidence);
      });
      return;
    }

    if (r.action === "retry" || r.action === "close_not_posted") {
      if (!job || !item.invoice_id) throw new ConflictError(`${r.action} needs an invoice with a posting job`);
      // No request of ours may still be able to land: the newest attempt must be older than the quiet period.
      const last = (await this.db.query("select extract(epoch from (now() - max(started_at))) * 1000 as age_ms from post_attempts where outbox_id = $1", [job.id])).rows[0];
      const quiet = this.opts.quietPeriodMs ?? 120_000;
      if (last.age_ms !== null && Number(last.age_ms) < quiet) throw new ConflictError(`last attempt is ${Math.round(Number(last.age_ms))} ms old; wait ${quiet} ms so no in-flight request can still commit`);
      const bills = (await this.qbo.queryBillsByDocNumber(job.doc_number)).filter((b) => b.VendorRef.value === job.vendor_ref);
      // A retry is refused while any Bill has this number. Closing is refused only while one of them is ours (closing
      // would leave our Bill unrecorded); a Bill keyed by hand under the same number is exactly why one closes.
      const ours = bills.filter((b) => (b.PrivateNote ?? "").startsWith(markerFor(job.request_id)));
      if (r.action === "retry" && bills.length) throw new ConflictError(`ledger has ${bills.length} bill(s) with DocNumber ${job.doc_number}; adopt or void instead`);
      if (r.action === "close_not_posted" && ours.length) throw new ConflictError(`our bill ${ours.map((b) => b.Id).join(", ")} exists with DocNumber ${job.doc_number}; adopt it instead`);
      evidence = { absentQueryAt: new Date().toISOString(), docNumber: job.doc_number };
      await locked(async (tx, cur) => {
        if (!cur.job || cur.job.status !== "dead") throw new ConflictError(`the posting job is ${cur.job?.status ?? "gone"}, not parked; nothing to ${r.action}`);
        if (await postedElsewhere(tx)) throw new ConflictError("invoice is already posted");
        if (r.action === "retry") {
          // Fresh uncertainty budget: attempts before this point no longer count towards the recovery threshold.
          await tx.query("update outbox set status = 'pending', available_at = now(), lease_owner = null, lease_until = null, budget_from_attempt = coalesce((select max(id) from post_attempts where outbox_id = $1), 0), updated_at = now() where id = $1", [job.id]);
          await this.toStatus(tx, item.invoice_id!, "POSTING", actor, "recovery_retry", evidence);
        } else {
          await tx.query("update approvals set voided_at = now(), void_reason = $2 where id = $1 and voided_at is null", [job.approval_id, `closed: ${r.reason}`]);
          await tx.query("update po_line_reservations set active = false where approval_id = $1", [job.approval_id]);
          await this.toStatus(tx, item.invoice_id!, "REJECTED", actor, "recovery_close", { ...evidence, reason: r.reason });
        }
        await this.close(tx, item.id, r.action, actor, evidence);
      });
      return;
    }

    if (r.action === "accept_ledger") {
      if (item.kind !== "reconcile_mismatch" || !item.bill_id || !item.invoice_id) throw new ConflictError("accept_ledger applies to reconcile mismatches");
      const bill = await this.qbo.getBill(item.bill_id);
      if (!bill) throw new ConflictError("bill no longer exists; use acknowledge_deleted");
      evidence = { bill: summarize(bill) };
      await locked(async (tx) => {
        // System of record wins: local posting takes the ledger's values, and the accepted content becomes the new
        // reference, so a later change to lines, accounts or dates is a new mismatch (not silently accepted).
        await tx.query("update postings set total_minor = $2, doc_number = $3, vendor_ref = $4, accepted_snapshot = $5 where bill_id = $1 and voided_at is null", [bill.Id, toMinor(bill.TotalAmt, bill.CurrencyRef?.value ?? "USD"), bill.DocNumber ?? "", bill.VendorRef.value, JSON.stringify(acceptedSnapshot(bill))]);
        await this.toStatus(tx, item.invoice_id!, "RECONCILED", actor, "recovery_accept_ledger", evidence);
        await this.close(tx, item.id, r.action, actor, evidence);
      });
      return;
    }

    if (r.action === "acknowledge_deleted") {
      if (!item.bill_id || !item.invoice_id) throw new ConflictError("acknowledge_deleted needs a bill");
      if (await this.qbo.getBill(item.bill_id)) throw new ConflictError("bill still exists in the ledger");
      evidence = { readAt: new Date().toISOString(), billId: item.bill_id, reason: r.reason };
      await locked(async (tx) => {
        await tx.query("update postings set voided_at = now(), void_reason = $2 where bill_id = $1", [item.bill_id, r.reason]);
        await this.toStatus(tx, item.invoice_id!, "REJECTED", actor, "recovery_ack_deleted", evidence);
        await this.close(tx, item.id, r.action, actor, evidence);
      });
      return;
    }

    if (r.action === "confirm_auth_restored") {
      if (item.kind !== "auth_failure") throw new ConflictError("confirm_auth_restored applies to auth failures");
      await this.qbo.listBills(1, 1); // throws if the connection is still not authorized
      evidence = { readAt: new Date().toISOString(), check: "ledger read succeeded" };
      await locked((tx) => this.close(tx, item.id, r.action, actor, evidence));
      return;
    }

    // confirm_duplicate_voided: a person voided the extra Bill in QBO; verify it is gone. Only an extra copy may be
    // voided: the item's Bill must not be the invoice's recorded posting, and the invoice must have another live one.
    if (item.kind !== "orphan_remote_bill" || !item.bill_id) throw new ConflictError("confirm_duplicate_voided applies to orphan bills");
    if (item.invoice_id) {
      const live = (await this.db.query("select bill_id from postings where invoice_id = $1 and voided_at is null", [item.invoice_id])).rows.map((x) => x.bill_id as string);
      if (live.includes(item.bill_id)) throw new ConflictError(`bill ${item.bill_id} is this invoice's recorded posting, not a duplicate; restore it in QBO`);
      if (!live.length) throw new ConflictError(`invoice ${item.invoice_id} has no other posting: bill ${item.bill_id} was its only copy; restore it in QBO and adopt it`);
    }
    if (await this.qbo.getBill(item.bill_id)) throw new ConflictError("duplicate bill still exists in the ledger; void it in QBO first");
    evidence = { readAt: new Date().toISOString(), billId: item.bill_id };
    await locked((tx) => this.close(tx, item.id, r.action, actor, evidence));
  }

  private async toStatus(tx: Parameters<typeof setStatus>[0], invoiceId: number, to: "POSTED" | "POSTING" | "REJECTED" | "RECONCILED", actor: string, action: string, detail: Record<string, unknown>) {
    const st = (await tx.query("select status from invoices where id = $1 for update", [invoiceId])).rows[0].status as string;
    if (st !== to) await setStatus(tx, invoiceId, to, actor, action, detail);
    else await audit(tx, { invoiceId, actor, action, detail });
  }

  private async close(tx: Tx, id: number, resolution: string, actor: string, evidence: Record<string, unknown>) {
    const r = await tx.query("update recovery_queue set resolved_at = now(), resolution = $2, resolved_by = $3, evidence = $4 where id = $1 and resolved_at is null", [id, resolution, actor, JSON.stringify(evidence)]);
    if (r.rowCount !== 1) throw new ConflictError("already resolved");
  }
}

/** The gate's view of a resolution (null: confirm_duplicate_voided, whose precondition is the Bill being gone). */
function asProposal(r: Resolution): Proposal | null {
  const reason = "reason" in r ? r.reason : `${r.action} requested`;
  switch (r.action) {
    case "adopt": return { action: "adopt", billId: r.billId, reason: r.override?.reason ?? "adopt requested", evidence: [] };
    case "confirm_duplicate_voided": return null;
    default: return { action: r.action, billId: null, reason: reason.length >= 3 ? reason : `${reason} (no reason)`, evidence: [] };
  }
}

interface OutboxRow {
  id: number;
  status: string;
  approval_id: number;
}

/** The parts of a Bill reconciliation compares, in the same shape as an outbox payload (see sameContent). */
export function acceptedSnapshot(b: Bill): Record<string, unknown> {
  return {
    VendorRef: b.VendorRef, DocNumber: b.DocNumber, ...(b.TxnDate ? { TxnDate: b.TxnDate } : {}), ...(b.DueDate ? { DueDate: b.DueDate } : {}),
    ...(b.CurrencyRef ? { CurrencyRef: b.CurrencyRef } : {}), Line: b.Line.map((l) => ({ Amount: l.Amount, AccountBasedExpenseLineDetail: l.AccountBasedExpenseLineDetail })),
  };
}

function summarize(b: Bill) {
  return { id: b.Id, docNumber: b.DocNumber ?? null, vendor: b.VendorRef.value, totalAmt: b.TotalAmt, privateNote: b.PrivateNote ?? null };
}
