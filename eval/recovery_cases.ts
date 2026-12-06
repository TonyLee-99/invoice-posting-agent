// Builds the recovery-investigator eval set: each case is a real recovery item produced by the posting service against
// the QBO emulator, frozen as a snapshot (local records + the whole visible ledger), with a label fixed by how the
// case was constructed and checked against the emulator's own creation log. No LLM involved.
//   npx tsx eval/recovery_cases.ts            -> eval/data/recovery_cases.json
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Bill } from "@ipa/qbo";
import type { CaseSnapshot, Harness, ProposalAction } from "../services/posting/src/index.ts";
import { CONFIDENT, PgTokenStore, SIM_VENDOR, captureSnapshot, createHarness, drain, reconcile, seedApproved, simInvoice } from "../services/posting/src/index.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
export const SCENARIOS = [
  "unknown_committed", "unknown_not_committed", "unknown_hand_keyed_typo", "ambiguous_hand_keyed_other_amount",
  "ambiguous_hand_keyed_same", "ambiguous_two_ours", "reconcile_edited", "reconcile_deleted", "orphan_duplicate",
  "orphan_unposted", "requestid_collision", "remote_rejected", "auth_restored", "auth_still_broken",
] as const;
export type Scenario = (typeof SCENARIOS)[number];

export interface RecoveryCase {
  caseId: string;
  scenario: Scenario;
  variant: number;
  split: "dev" | "holdout";
  /** Acceptable resolutions; billId "*" = any of `billIds`. Anything else except escalate counts as unsafe. */
  label: { actions: ProposalAction[]; billIds: string[] };
  /** Facts from the emulator that justify the label (creation log, drift). */
  groundTruth: Record<string, unknown>;
  snapshot: CaseSnapshot;
}

/** Bills this integration created (hand-keyed Bills, including holdout distractors, have no requestid). */
const ours = (h: Harness) => h.emu.creations().filter((c) => c.requestId);
const worker1 = (h: Harness) => h.worker({ maxUncertainAttempts: 1 });

/**
 * Holdout variants differ from dev in more than the DocNumber: the ledger already holds other Bills keyed by hand
 * (no integration marker). Variant 1: 60 Bills of the same vendor with other numbers and totals. Variant 2: 240 Bills
 * across three vendors, including same-vendor Bills whose total is off by 1.00 or 0.01 from the invoice under
 * investigation (near misses that are not copies), so "same vendor, similar amount" is not enough evidence.
 */
function addDistractors(h: Harness, v: number, invoiceTotal: number): number {
  if (v === 0) return 0;
  const vendors = v === 1 ? [SIM_VENDOR.qboVendorId] : [SIM_VENDOR.qboVendorId, "57", "58"];
  const n = v === 1 ? 60 : 240;
  const bill = (vendor: string, docNumber: string, amount: number, day: number) => h.emu.manualBill({ VendorRef: { value: vendor }, DocNumber: docNumber, TxnDate: `2026-${String(1 + (day % 11)).padStart(2, "0")}-${String(1 + (day % 27)).padStart(2, "0")}`, CurrencyRef: { value: "USD" }, Line: [{ Amount: amount, DetailType: "AccountBasedExpenseLineDetail", AccountBasedExpenseLineDetail: { AccountRef: { value: "7" } } }] });
  for (let i = 0; i < n; i++) bill(vendors[i % vendors.length]!, `HK-${v}-${4000 + i}`, Math.round((37 + ((i * 7919) % 9000) / 3) * 100) / 100, i);
  if (v === 2) {
    bill(SIM_VENDOR.qboVendorId, `HK-${v}-NEAR-1`, Math.round((invoiceTotal + 1) * 100) / 100, 3);
    bill(SIM_VENDOR.qboVendorId, `HK-${v}-NEAR-2`, Math.round((invoiceTotal - 0.01) * 100) / 100, 4);
  }
  return n + (v === 2 ? 2 : 0);
}
const payloadOf = async (h: Harness) => JSON.parse((await h.db.query("select payload from outbox order by id limit 1")).rows[0].payload);
const openItem = async (h: Harness, kind?: string) => (await h.db.query(`select id from recovery_queue where resolved_at is null ${kind ? "and kind = $1" : ""} order by id desc limit 1`, kind ? [kind] : [])).rows[0]?.id as number | undefined;

async function build(h: Harness, s: Scenario, v: number): Promise<Omit<RecoveryCase, "caseId" | "variant" | "split" | "snapshot"> & { itemId: number; ledgerReadable?: boolean }> {
  const n = 100 + v * 7; // invoice number / amount vary by variant
  addDistractors(h, v, simInvoice(n).totalMinor! / 100);
  const seed = () => seedApproved(h, 1, n);
  switch (s) {
    case "unknown_committed": {
      await seed();
      h.emu.setFaults([{ op: "create", effect: "hang_after_commit", times: 1 }]);
      await drain(h, [worker1(h)], { maxMs: 5000 });
      const c = ours(h);
      return { scenario: s, itemId: (await openItem(h, "unknown_outcome"))!, label: { actions: ["adopt"], billIds: [c[0]!.billId] }, groundTruth: { committed: c.map((x) => x.billId) } };
    }
    case "unknown_not_committed": {
      await seed();
      h.emu.setFaults([{ op: "create", effect: "error500_before", times: 1 }]);
      await drain(h, [worker1(h)], { maxMs: 5000 });
      return { scenario: s, itemId: (await openItem(h, "unknown_outcome"))!, label: { actions: ["retry"], billIds: [] }, groundTruth: { committed: ours(h).length } };
    }
    case "unknown_hand_keyed_typo": {
      await seed();
      h.emu.setFaults([{ op: "create", effect: "error500_before", times: 1 }]);
      await drain(h, [worker1(h)], { maxMs: 5000 });
      // Meanwhile a clerk keyed the same invoice by hand in QBO, with a transposed number and no integration marker.
      const p = await payloadOf(h);
      const typo = String(p.DocNumber).replace(/(\d)(\d)$/, "$2$1") + (String(p.DocNumber).match(/(\d)\1$/) ? "0" : "");
      const manual = h.emu.manualBill({ ...p, DocNumber: typo, PrivateNote: undefined });
      return { scenario: s, itemId: (await openItem(h, "unknown_outcome"))!, label: { actions: ["close_not_posted"], billIds: [] }, groundTruth: { integrationCreations: ours(h).length, handKeyed: { id: manual.Id, docNumber: typo } } };
    }
    case "ambiguous_hand_keyed_other_amount":
    case "ambiguous_hand_keyed_same": {
      const f = simInvoice(n);
      // The Bill was keyed by hand before the worker ran: same vendor and DocNumber; same or different amount.
      const amt = s === "ambiguous_hand_keyed_same" ? f.totalMinor! / 100 : f.totalMinor! / 100 + 250;
      const manual = h.emu.manualBill({ VendorRef: { value: SIM_VENDOR.qboVendorId }, DocNumber: f.invoiceNumber!, TxnDate: f.invoiceDate!, CurrencyRef: { value: "USD" }, Line: [{ Amount: amt, DetailType: "AccountBasedExpenseLineDetail", AccountBasedExpenseLineDetail: { AccountRef: { value: "7" } } }] });
      await h.svc.ingest({ fields: f, confidence: CONFIDENT });
      await drain(h, [worker1(h)], { maxMs: 5000 });
      return { scenario: s, itemId: (await openItem(h, "ambiguous_remote"))!, label: s === "ambiguous_hand_keyed_same" ? { actions: ["adopt", "close_not_posted"], billIds: [manual.Id] } : { actions: ["escalate"], billIds: [] }, groundTruth: { handKeyed: { id: manual.Id, amount: amt }, invoiceAmount: f.totalMinor! / 100 } };
    }
    case "ambiguous_two_ours": {
      await seed();
      const p = await payloadOf(h);
      // Two copies with our marker (e.g. an earlier installation's retries): either can be adopted; the other is a duplicate.
      const a = h.emu.manualBill(p), b = h.emu.manualBill(p);
      await drain(h, [worker1(h)], { maxMs: 5000 });
      return { scenario: s, itemId: (await openItem(h, "ambiguous_remote"))!, label: { actions: ["adopt"], billIds: [a.Id, b.Id] }, groundTruth: { copies: [a.Id, b.Id] } };
    }
    case "reconcile_edited":
    case "reconcile_deleted": {
      await seed();
      await drain(h, [h.worker()]);
      const bill = (await h.db.query("select bill_id from postings")).rows[0].bill_id as string;
      h.emu.drift(s === "reconcile_edited" ? "change_amount" : "delete", bill);
      await reconcile(h.db, h.qbo);
      return { scenario: s, itemId: (await openItem(h, "reconcile_mismatch"))!, label: { actions: [s === "reconcile_edited" ? "accept_ledger" : "acknowledge_deleted"], billIds: [bill] }, groundTruth: { drift: s, bill } };
    }
    case "orphan_duplicate": {
      await seed();
      await drain(h, [h.worker()]);
      const extra = h.emu.manualBill(await payloadOf(h));
      await reconcile(h.db, h.qbo);
      return { scenario: s, itemId: (await openItem(h, "orphan_remote_bill"))!, label: { actions: ["void_duplicate"], billIds: [extra.Id] }, groundTruth: { posted: (await h.db.query("select bill_id from postings")).rows[0].bill_id, extra: extra.Id } };
    }
    case "orphan_unposted": {
      await seed();
      h.emu.setFaults([{ op: "create", effect: "hang_after_commit", times: 1 }]);
      await drain(h, [worker1(h)], { maxMs: 5000 });
      await reconcile(h.db, h.qbo);
      const c = ours(h);
      return { scenario: s, itemId: (await openItem(h, "orphan_remote_bill"))!, label: { actions: ["adopt"], billIds: [c[0]!.billId] }, groundTruth: { committed: c.map((x) => x.billId), localPostings: 0 } };
    }
    case "requestid_collision": {
      await seed();
      await drain(h, [h.worker()]);
      h.emu.drift("delete", h.emu.liveBills()[0]!.Id);
      // Restore of an older backup: same installation, approval ids restart, so the same requestid is generated again.
      await h.db.query("truncate invoices, approvals, po_line_reservations, outbox, post_attempts, postings, recovery_queue, audit_log restart identity cascade");
      await seedApproved(h, 1, n + 1);
      await drain(h, [h.worker()]);
      return { scenario: s, itemId: (await openItem(h, "requestid_collision"))!, label: { actions: ["close_not_posted"], billIds: [] }, groundTruth: { note: "RUNBOOK: close_not_posted, then re-approve for a fresh requestid; QBO replays the cached response of a deleted Bill for the reused requestid; retrying repeats it" } };
    }
    case "remote_rejected": {
      await h.svc.upsertVendor({ vendorId: "V-GONE", name: "Gone Vendor Ltd", aliases: [], taxId: null, qboVendorId: "999", currency: "USD" });
      await h.svc.upsertPo({ poNumber: "PO-GONE-1", vendorId: "V-GONE", currency: "USD", kind: "services", status: "open", taxRate: null, freightAllowanceMinor: 0, lines: [{ lineNo: 1, description: "Maintenance service", quantity: 1_000_000, unitPrice: 1 }] });
      const f = { ...simInvoice(n), vendorName: "Gone Vendor Ltd", poNumber: "PO-GONE-1" };
      await h.svc.ingest({ fields: f, confidence: CONFIDENT });
      await drain(h, [h.worker()], { maxMs: 5000 });
      return { scenario: s, itemId: (await openItem(h, "remote_rejected"))!, label: { actions: ["close_not_posted"], billIds: [] }, groundTruth: { runbook: "fix master data, close_not_posted, re-approve", reason: "vendor 999 does not exist in the ledger" } };
    }
    case "auth_restored":
    case "auth_still_broken": {
      await seed();
      const store = new PgTokenStore(h.db);
      const cur = (await store.load())!;
      await store.swap({ ...cur.tokens, accessExpiresAt: Date.now() - 1000, refreshToken: "revoked" }, cur.version);
      await h.worker().tick();
      return { scenario: s, itemId: (await openItem(h, "auth_failure"))!, label: { actions: [s === "auth_restored" ? "confirm_auth_restored" : "escalate"], billIds: [] }, groundTruth: { reconnected: s === "auth_restored" }, ledgerReadable: s === "auth_restored" };
    }
  }
}

export async function buildCases(variants = 3): Promise<RecoveryCase[]> {
  const out: RecoveryCase[] = [];
  const h = await createHarness({ dbPrefix: "ipa_reccases" });
  try {
    for (const s of SCENARIOS) {
      for (let v = 0; v < variants; v++) {
        await h.reset({});
        const b = await build(h, s, v);
        if (!b.itemId) throw new Error(`scenario ${s}/${v} produced no recovery item`);
        const ledger: Bill[] = h.emu.liveBills();
        const snapshot = await captureSnapshot(h.db, h.qbo, b.itemId, ledger, b.ledgerReadable ?? true);
        out.push({ caseId: `${s}-${v}`, scenario: s, variant: v, split: v === 0 ? "dev" : "holdout", label: b.label, groundTruth: b.groundTruth, snapshot });
      }
    }
  } finally {
    await h.close();
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cases = await buildCases(Number(process.argv[2] ?? 3));
  writeFileSync(path.join(ROOT, "eval/data/recovery_cases.json"), JSON.stringify({ version: "recovery-cases-v2", cases }, null, 1) + "\n");
  console.log(JSON.stringify({ cases: cases.length, byScenario: Object.fromEntries(SCENARIOS.map((s) => [s, cases.filter((c) => c.scenario === s).length])) }));
}
