import type { Bill, QboClient } from "@ipa/qbo";
import { QboAuthError } from "@ipa/qbo";
import type { Db } from "../db.ts";
import { MARKER_PREFIX } from "../payload.ts";
import { sameContent } from "../worker.ts";

/**
 * Everything the recovery investigator may read, and nothing it may write. Two implementations with the same
 * semantics: LiveSource (Postgres + QBO, used by RecoveryDesk, the API's investigate route and the MCP server) and SnapshotSource (a frozen
 * case, used by the eval so agent runs replay deterministically).
 */
export interface InvestigationSource {
  item(): Promise<ItemView>;
  invoice(id: number): Promise<InvoiceView | null>;
  job(outboxId: number): Promise<JobView | null>;
  posting(invoiceId: number): Promise<PostingView | null>;
  audit(invoiceId: number, limit: number): Promise<AuditView[]>;
  ledgerByDocNumber(docNumber: string): Promise<BillView[]>;
  ledgerBill(id: string): Promise<BillView | null>;
  /**
   * Bills of one vendor with the same total (to the cent), any DocNumber: finds hand-keyed copies with a typo'd number.
   * `complete` is false when the scan stopped before the end of the ledger; absence is then not established.
   */
  ledgerSearch(vendorRef: string, totalAmt: number): Promise<LedgerSearchResult>;
  /** Whether an authorized ledger read succeeds right now. */
  ledgerReadable(): Promise<boolean>;
  /** Milliseconds since the newest posting attempt of a job (null if none). */
  lastAttemptAgeMs(outboxId: number): Promise<number | null>;
}

export interface LedgerSearchResult { bills: BillView[]; complete: boolean; scanned: number }
export interface ItemView { id: number; kind: string; invoiceId: number | null; outboxId: number | null; billId: string | null; detail: Record<string, unknown>; openedAt: string }
export interface InvoiceView { id: number; status: string; vendor: string | null; invoiceNumber: string | null; invoiceDate: string | null; totalMinor: number | null; currency: string | null }
export interface JobView {
  id: number; status: string; docNumber: string; vendorRef: string; requestId: string;
  payload: { totalAmt: number; txnDate: string | null; currency: string; lines: { amount: number; account: string }[] };
  attempts: { no: number; outcome: string | null; httpStatus: number | null; error: string | null; remoteBillId: string | null }[];
}
export interface PostingView { billId: string; docNumber: string; totalMinor: number; adopted: boolean }
export interface AuditView { at: string; actor: string; action: string; from: string | null; to: string | null }
export interface BillView {
  id: string; docNumber: string | null; vendorRef: string; txnDate: string | null; totalAmt: number; currency: string;
  lines: { amount: number; account: string }[];
  /** Request id from this integration's marker in PrivateNote; null for Bills keyed by hand. */
  markerRequestId: string | null;
}

export function billView(b: Bill): BillView {
  const note = b.PrivateNote ?? "";
  return {
    id: b.Id, docNumber: b.DocNumber ?? null, vendorRef: b.VendorRef.value, txnDate: b.TxnDate ?? null, totalAmt: b.TotalAmt, currency: b.CurrencyRef?.value ?? "USD",
    lines: b.Line.map((l) => ({ amount: l.Amount, account: l.AccountBasedExpenseLineDetail?.AccountRef?.value ?? "" })),
    markerRequestId: note.startsWith(MARKER_PREFIX) ? note.slice(MARKER_PREFIX.length).split(" ")[0]! : null,
  };
}

function payloadView(payload: string): JobView["payload"] {
  const p = JSON.parse(payload) as Bill;
  return { totalAmt: Math.round(p.Line.reduce((s, l) => s + l.Amount, 0) * 100) / 100, txnDate: p.TxnDate ?? null, currency: p.CurrencyRef?.value ?? "USD", lines: p.Line.map((l) => ({ amount: l.Amount, account: l.AccountBasedExpenseLineDetail?.AccountRef?.value ?? "" })) };
}

/** Same comparison the worker and RecoveryDesk use, on view objects. */
export function sameAsJob(b: BillView, job: { docNumber: string; vendorRef: string; payload: JobView["payload"] }): boolean {
  const asBill = (v: { docNumber: string | null; vendorRef: string; txnDate: string | null; currency: string; lines: { amount: number; account: string }[]; totalAmt: number }) =>
    ({ Id: "", DocNumber: v.docNumber ?? undefined, VendorRef: { value: v.vendorRef }, TxnDate: v.txnDate ?? undefined, CurrencyRef: { value: v.currency }, TotalAmt: v.totalAmt, Line: v.lines.map((l) => ({ Amount: l.amount, DetailType: "AccountBasedExpenseLineDetail", AccountBasedExpenseLineDetail: { AccountRef: { value: l.account } } })) }) as unknown as Bill;
  return sameContent(asBill(b), JSON.stringify(asBill({ ...job.payload, docNumber: job.docNumber, vendorRef: job.vendorRef })));
}

export class LiveSource implements InvestigationSource {
  constructor(private readonly db: Db, private readonly qbo: QboClient, private readonly itemId: number, private readonly opts: { maxLedgerPages?: number } = {}) {}

  async item(): Promise<ItemView> {
    const r = (await this.db.query("select * from recovery_queue where id = $1", [this.itemId])).rows[0];
    if (!r) throw new Error(`recovery item ${this.itemId} not found`);
    return { id: Number(r.id), kind: r.kind, invoiceId: r.invoice_id === null ? null : Number(r.invoice_id), outboxId: r.outbox_id === null ? null : Number(r.outbox_id), billId: r.bill_id, detail: r.detail, openedAt: new Date(r.opened_at).toISOString() };
  }
  async invoice(id: number): Promise<InvoiceView | null> {
    const r = (await this.db.query("select id, status, fields from invoices where id = $1", [id])).rows[0];
    if (!r) return null;
    const f = r.fields ?? {};
    return { id: Number(r.id), status: r.status, vendor: f.vendorName ?? null, invoiceNumber: f.invoiceNumber ?? null, invoiceDate: f.invoiceDate ?? null, totalMinor: f.totalMinor ?? null, currency: f.currency ?? null };
  }
  async job(outboxId: number): Promise<JobView | null> {
    const j = (await this.db.query("select * from outbox where id = $1", [outboxId])).rows[0];
    if (!j) return null;
    const a = (await this.db.query("select attempt_no, outcome, http_status, error, remote_bill_id from post_attempts where outbox_id = $1 order by id", [outboxId])).rows;
    return {
      id: Number(j.id), status: j.status, docNumber: j.doc_number, vendorRef: j.vendor_ref, requestId: j.request_id, payload: payloadView(j.payload),
      attempts: a.map((x) => ({ no: x.attempt_no, outcome: x.outcome, httpStatus: x.http_status, error: x.error, remoteBillId: x.remote_bill_id })),
    };
  }
  async posting(invoiceId: number): Promise<PostingView | null> {
    const p = (await this.db.query("select bill_id, doc_number, total_minor, adopted from postings where invoice_id = $1 and voided_at is null", [invoiceId])).rows[0];
    return p ? { billId: p.bill_id, docNumber: p.doc_number, totalMinor: Number(p.total_minor), adopted: p.adopted } : null;
  }
  async audit(invoiceId: number, limit: number): Promise<AuditView[]> {
    const r = (await this.db.query("select at, actor, action, from_status, to_status from audit_log where invoice_id = $1 order by id desc limit $2", [invoiceId, Math.min(Math.max(limit, 1), 50)])).rows;
    return r.reverse().map((x) => ({ at: new Date(x.at).toISOString(), actor: x.actor, action: x.action, from: x.from_status, to: x.to_status }));
  }
  async ledgerByDocNumber(docNumber: string): Promise<BillView[]> {
    return (await this.qbo.queryBillsByDocNumber(docNumber)).map(billView);
  }
  async ledgerBill(id: string): Promise<BillView | null> {
    const b = await this.qbo.getBill(id);
    return b ? billView(b) : null;
  }
  async ledgerSearch(vendorRef: string, totalAmt: number): Promise<LedgerSearchResult> {
    // QBO's query language has no vendor+amount index we can rely on; page the ledger in Id order (bounded). Hitting
    // the bound is reported, never returned as "nothing found": the gate treats an incomplete search as unsafe.
    const out: BillView[] = [];
    const maxPages = this.opts.maxLedgerPages ?? 100;
    let scanned = 0;
    for (let start = 1, page = 0; page < maxPages; start += 100, page++) {
      const bills = await this.qbo.listBills(start, 100);
      scanned += bills.length;
      for (const b of bills) if (b.VendorRef.value === vendorRef && Math.abs(b.TotalAmt - totalAmt) < 0.005) out.push(billView(b));
      if (bills.length < 100) return { bills: out, complete: true, scanned };
    }
    return { bills: out, complete: false, scanned };
  }
  async ledgerReadable(): Promise<boolean> {
    try {
      await this.qbo.listBills(1, 1);
      return true;
    } catch (e) {
      if (e instanceof QboAuthError) return false;
      throw e;
    }
  }
  async lastAttemptAgeMs(outboxId: number): Promise<number | null> {
    const r = (await this.db.query("select extract(epoch from (now() - max(started_at))) * 1000 as ms from post_attempts where outbox_id = $1", [outboxId])).rows[0];
    return r.ms === null ? null : Number(r.ms);
  }
}

/** A frozen case: the DB views for one item plus the whole visible ledger at capture time. */
export interface CaseSnapshot {
  item: ItemView;
  invoices: InvoiceView[];
  jobs: JobView[];
  postings: (PostingView & { invoiceId: number })[];
  audit: (AuditView & { invoiceId: number })[];
  ledger: BillView[];
  ledgerReadable: boolean;
  lastAttemptAgeMs: Record<string, number | null>;
}

export async function captureSnapshot(db: Db, qbo: QboClient, itemId: number, ledger: Bill[], ledgerReadable = true): Promise<CaseSnapshot> {
  const live = new LiveSource(db, qbo, itemId);
  const item = await live.item();
  const inv = item.invoiceId ? await live.invoice(item.invoiceId) : null;
  const job = item.outboxId ? await live.job(item.outboxId) : null;
  const posting = item.invoiceId ? await live.posting(item.invoiceId) : null;
  const audit = item.invoiceId ? await live.audit(item.invoiceId, 50) : [];
  return {
    item, invoices: inv ? [inv] : [], jobs: job ? [job] : [], postings: posting && item.invoiceId ? [{ ...posting, invoiceId: item.invoiceId }] : [],
    audit: audit.map((a) => ({ ...a, invoiceId: item.invoiceId! })), ledger: ledger.map(billView), ledgerReadable,
    // Eval snapshots are captured after the quiet period; the age is recorded as a large constant, not wall time.
    lastAttemptAgeMs: job ? { [String(job.id)]: (await live.lastAttemptAgeMs(job.id)) === null ? null : 600_000 } : {},
  };
}

export class SnapshotSource implements InvestigationSource {
  constructor(private readonly s: CaseSnapshot) {}
  async item() { return this.s.item; }
  async invoice(id: number) { return this.s.invoices.find((x) => x.id === id) ?? null; }
  async job(id: number) { return this.s.jobs.find((x) => x.id === id) ?? null; }
  async posting(invoiceId: number) {
    const p = this.s.postings.find((x) => x.invoiceId === invoiceId);
    if (!p) return null;
    const { invoiceId: _i, ...rest } = p;
    return rest;
  }
  async audit(invoiceId: number, limit: number) { return this.s.audit.filter((a) => a.invoiceId === invoiceId).slice(-Math.min(Math.max(limit, 1), 50)).map(({ invoiceId: _i, ...a }) => a); }
  async ledgerByDocNumber(docNumber: string) { this.auth(); return this.s.ledger.filter((b) => b.docNumber === docNumber); }
  async ledgerBill(id: string) { this.auth(); return this.s.ledger.find((b) => b.id === id) ?? null; }
  async ledgerSearch(vendorRef: string, totalAmt: number) { this.auth(); return { bills: this.s.ledger.filter((b) => b.vendorRef === vendorRef && Math.abs(b.totalAmt - totalAmt) < 0.005), complete: true, scanned: this.s.ledger.length }; }
  async ledgerReadable() { return this.s.ledgerReadable; }
  async lastAttemptAgeMs(outboxId: number) { return this.s.lastAttemptAgeMs[String(outboxId)] ?? null; }
  private auth() {
    if (!this.s.ledgerReadable) throw new QboAuthError("ledger read refused: not authorized");
  }
}
