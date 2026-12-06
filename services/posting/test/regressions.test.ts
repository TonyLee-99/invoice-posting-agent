// Regression tests for bugs found in the 2026-12 review, named after the bug. Each failed before its fix.
import { afterEach, describe, expect, it } from "vitest";
import type { InvoiceFields } from "@ipa/domain";
import type { Harness } from "../src/index.ts";
import { CONFIDENT, ConflictError, PgTokenStore, RecoveryDesk, SIM_VENDOR, createHarness, drain, reconcile, seedApproved, simInvoice } from "../src/index.ts";

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const retainer = (n: string, date: string): InvoiceFields => ({
  vendorName: SIM_VENDOR.name, vendorTaxId: null, invoiceNumber: n, poNumber: "PO-RET-1", invoiceDate: date, dueDate: null,
  currency: "USD", documentType: "invoice", subtotalMinor: 500_000, taxMinor: 0, freightMinor: null, totalMinor: 500_000,
  lines: [{ description: "Monthly retainer", quantity: 1, unitPrice: 5000, amountMinor: 500_000 }],
});

describe("services PO overbilling", () => {
  it("a services PO line cannot be billed twice in full by invoices with different numbers", async () => {
    h = await createHarness();
    await h.svc.upsertPo({ poNumber: "PO-RET-1", vendorId: SIM_VENDOR.vendorId, currency: "USD", kind: "services", status: "open", taxRate: null, freightAllowanceMinor: 0, lines: [{ lineNo: 1, description: "Monthly retainer", quantity: 1, unitPrice: 5000 }] });
    const a = await h.svc.ingest({ fields: retainer("INV-1", "2026-10-01"), confidence: CONFIDENT });
    expect(a.status).toBe("AUTO_APPROVED");
    const b = await h.svc.ingest({ fields: retainer("INV-2", "2026-11-01"), confidence: CONFIDENT });
    expect(b.status).toBe("NEEDS_REVIEW");
    const inv = await h.svc.get(b.id);
    expect(inv.match!.route!.reasons.map((r) => r.code)).toContain("amount_over_po");
    // And a reviewer cannot approve it while the amount is reserved.
    await expect(h.svc.approve(b.id, "alice", inv.content_hash)).rejects.toThrow(/already reserved/);
  });
  it("concurrent full-amount invoices against one services line: exactly one auto-approves", async () => {
    h = await createHarness();
    await h.svc.upsertPo({ poNumber: "PO-RET-1", vendorId: SIM_VENDOR.vendorId, currency: "USD", kind: "services", status: "open", taxRate: null, freightAllowanceMinor: 0, lines: [{ lineNo: 1, description: "Monthly retainer", quantity: 1, unitPrice: 5000 }] });
    const rs = await Promise.all(["A", "B", "C"].map((n, i) => h.svc.ingest({ fields: retainer(`INV-${n}`, `2026-0${i + 1}-15`), confidence: CONFIDENT })));
    expect(rs.filter((r) => r.status === "AUTO_APPROVED")).toHaveLength(1);
  });
});

describe("same invoice received twice", () => {
  it("a re-keyed number with the same vendor, total and date is held as a possible duplicate", async () => {
    h = await createHarness();
    const first = await h.svc.ingest({ fields: simInvoice(1), confidence: CONFIDENT });
    expect(first.status).toBe("AUTO_APPROVED");
    const again = await h.svc.ingest({ fields: { ...simInvoice(1), invoiceNumber: "SlM-1" }, confidence: CONFIDENT });
    expect(again.status).toBe("NEEDS_REVIEW");
    expect((await h.svc.get(again.id)).match!.route!.reasons.map((r) => r.code)).toEqual(["possible_duplicate"]);
  });
  it("the identical file uploaded again is rejected as a duplicate even if extraction read a different number", async () => {
    h = await createHarness();
    await h.svc.ingest({ fields: simInvoice(1), confidence: CONFIDENT, sourceSha256: "abc" });
    const again = await h.svc.ingest({ fields: { ...simInvoice(2) }, confidence: CONFIDENT, sourceSha256: "abc" });
    expect(again.status).toBe("REJECTED");
  });
  it("editing a same-file duplicate does not revive it as a live invoice", async () => {
    h = await createHarness();
    await h.svc.ingest({ fields: simInvoice(1), confidence: CONFIDENT, sourceSha256: "abc" });
    const again = await h.svc.ingest({ fields: { ...simInvoice(2) }, confidence: CONFIDENT, sourceSha256: "abc" });
    await expect(h.svc.edit(again.id, "ana.clerk", { invoiceNumber: "SIM-777" })).rejects.toThrow(/duplicate of invoice/);
    expect((await h.svc.get(again.id)).status).toBe("REJECTED");
  });
  it("normalization no longer merges different numbers (VA-12 vs NOVA-12)", async () => {
    h = await createHarness();
    const a = await h.svc.ingest({ fields: { ...simInvoice(1), invoiceNumber: "VA-12" }, confidence: CONFIDENT });
    const b = await h.svc.ingest({ fields: { ...simInvoice(2), invoiceNumber: "NOVA-12" }, confidence: CONFIDENT });
    expect([a.status, b.status]).toEqual(["AUTO_APPROVED", "AUTO_APPROVED"]);
  });
});

describe("operator switches are read per decision", () => {
  it("kill switch: flipping auto_approve_enabled in the database sends the next invoice to review without a restart", async () => {
    h = await createHarness();
    expect((await h.svc.ingest({ fields: simInvoice(1), confidence: CONFIDENT })).status).toBe("AUTO_APPROVED");
    await h.svc.setSetting("auto_approve_enabled", false, "controller-1");
    expect((await h.svc.ingest({ fields: simInvoice(2), confidence: CONFIDENT })).status).toBe("NEEDS_REVIEW");
    const a = (await h.db.query("select actor, detail from audit_log where action = 'setting_changed'")).rows;
    expect(a).toEqual([{ actor: "controller-1", detail: { key: "auto_approve_enabled", value: false } }]);
  });
  it("posting pause: workers claim nothing while paused and resume when unpaused", async () => {
    h = await createHarness();
    await h.svc.ingest({ fields: simInvoice(1), confidence: CONFIDENT });
    await h.svc.setSetting("posting_paused", true, "controller-1");
    expect(await h.worker().claim()).toEqual([]);
    await h.svc.setSetting("posting_paused", false, "controller-1");
    await drain(h, [h.worker()]);
    expect((await h.db.query("select count(*)::int as n from postings")).rows[0].n).toBe(1);
  });
});

describe("recovery resolution is atomic", () => {
  it("two concurrent resolutions of one item: exactly one succeeds, the other is a conflict", async () => {
    h = await createHarness();
    const { ids } = await seedApproved(h, 1);
    h.emu.setFaults([{ op: "query", effect: "error500_before", times: 2 }]);
    await drain(h, [h.worker({ maxUncertainAttempts: 2 })], { maxMs: 10_000 });
    const item = (await h.db.query("select id from recovery_queue where invoice_id = $1", [ids[0]])).rows[0];
    const desk = new RecoveryDesk(h.db, h.qbo, { quietPeriodMs: 0 });
    const rs = await Promise.allSettled([1, 2, 3].map(() => desk.resolve(item.id, { action: "retry" }, "lee")));
    expect(rs.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of rs.filter((r) => r.status === "rejected")) expect(String((r as PromiseRejectedResult).reason)).toMatch(/already resolved/);
    expect((await h.db.query("select count(*)::int as n from audit_log where action = 'recovery_retry'")).rows[0].n).toBe(1);
  });
});

describe("manual retry gets a full uncertainty budget", () => {
  it("after a person's retry, one more unknown outcome does not send the job straight back to recovery", async () => {
    h = await createHarness();
    const { ids } = await seedApproved(h, 1);
    h.emu.setFaults([{ op: "query", effect: "error500_before", times: 3 }]);
    await drain(h, [h.worker({ maxUncertainAttempts: 3 })], { maxMs: 10_000 });
    expect((await h.svc.get(ids[0]!)).status).toBe("RECOVERY");
    const item = (await h.db.query("select id from recovery_queue where invoice_id = $1", [ids[0]])).rows[0];
    await new RecoveryDesk(h.db, h.qbo, { quietPeriodMs: 0 }).resolve(item.id, { action: "retry" }, "lee");
    // One more failure, then success: before the fix the first failure after the retry re-parked the job.
    h.emu.setFaults([{ op: "query", effect: "error500_before", times: 1 }]);
    const w = h.worker({ maxUncertainAttempts: 3 });
    expect((await w.tick())[0]!.result).toBe("retry");
    expect((await h.db.query("select status from outbox")).rows[0].status).toBe("pending");
    await drain(h, [w], { maxMs: 10_000 });
    expect((await h.svc.get(ids[0]!)).status).toBe("POSTED");
  });
});

describe("accept_ledger does not weaken later reconciliation", () => {
  it("after accepting an edited amount, a later change of expense account is still flagged", async () => {
    h = await createHarness();
    await seedApproved(h, 1);
    await drain(h, [h.worker()]);
    const bill = (await h.db.query("select bill_id from postings")).rows[0].bill_id;
    h.emu.drift("change_amount", bill);
    await reconcile(h.db, h.qbo);
    const item = (await h.db.query("select id from recovery_queue where resolved_at is null")).rows[0];
    await new RecoveryDesk(h.db, h.qbo).resolve(item.id, { action: "accept_ledger" }, "lee");
    expect(await reconcile(h.db, h.qbo)).toMatchObject({ changed: 0, reconciled: 1 });
    h.emu.drift("change_account", bill);
    expect(await reconcile(h.db, h.qbo)).toMatchObject({ changed: 1 });
  });
});

describe("reconciliation paging and failure", () => {
  it("pages in Id order: every orphan is found when the ledger's unordered result changes between pages", async () => {
    h = await createHarness();
    await seedApproved(h, 1);
    await drain(h, [h.worker()]);
    const job = (await h.db.query("select payload from outbox")).rows[0];
    // Seven extra Bills with our marker: duplicates a person must void.
    for (let i = 0; i < 7; i++) h.emu.manualBill({ ...JSON.parse(job.payload) });
    expect(await reconcile(h.db, h.qbo, { pageSize: 2 })).toMatchObject({ orphans: 7, scannedBills: 8 });
  });
  it("a run that hits an unexpected error is recorded as failed, not left running", async () => {
    h = await createHarness();
    await seedApproved(h, 1);
    await drain(h, [h.worker()]);
    const broken = Object.create(h.qbo) as typeof h.qbo;
    broken.getBill = async () => {
      throw new TypeError("boom");
    };
    await expect(reconcile(h.db, broken)).rejects.toThrow(/boom/);
    expect((await h.db.query("select status, error, finished_at is not null as finished from reconciliation_runs")).rows).toEqual([{ status: "failed", error: "boom", finished: true }]);
  });
});

describe("token refresh failure before a write", () => {
  it("an expired access token whose refresh is refused (invalid_grant) is an auth failure, not an unknown outcome", async () => {
    h = await createHarness();
    await seedApproved(h, 1);
    const store = new PgTokenStore(h.db);
    const cur = (await store.load())!;
    await store.swap({ ...cur.tokens, accessExpiresAt: Date.now() - 1000, refreshToken: "revoked" }, cur.version);
    const w = h.worker({ maxUncertainAttempts: 2 });
    expect((await w.tick())[0]!.result).toBe("retry");
    expect((await h.db.query("select outcome from post_attempts")).rows.map((r) => r.outcome)).toEqual(["auth_failed"]);
    expect(w.authCircuitOpenUntil).toBeGreaterThan(Date.now());
    expect((await h.db.query("select kind from recovery_queue")).rows).toEqual([{ kind: "auth_failure" }]);
    // createBill on the same path reports auth_failed (it used to say "unknown", which costs an uncertainty attempt).
    expect((await h.newClient().createBill(JSON.parse((await h.db.query("select payload from outbox")).rows[0].payload), "x-1")).kind).toBe("auth_failed");
  });
  it("confirm_auth_restored closes the auth item only once the ledger answers", async () => {
    h = await createHarness();
    await seedApproved(h, 1);
    const store = new PgTokenStore(h.db);
    const cur = (await store.load())!;
    await store.swap({ ...cur.tokens, accessExpiresAt: Date.now() - 1000, refreshToken: "revoked" }, cur.version);
    await h.worker().tick();
    const item = (await h.db.query("select id from recovery_queue where kind = 'auth_failure'")).rows[0];
    const desk = new RecoveryDesk(h.db, h.newClient());
    await expect(desk.resolve(item.id, { action: "confirm_auth_restored" }, "lee")).rejects.toThrow();
    const t = h.emu.issueTokens();
    const now = (await store.load())!;
    await store.swap({ ...now.tokens, accessToken: t.accessToken, refreshToken: t.refreshToken, accessExpiresAt: Date.now() + 3_600_000 }, now.version);
    await desk.resolve(item.id, { action: "confirm_auth_restored" }, "lee");
    expect((await h.db.query("select resolution, resolved_by from recovery_queue where id = $1", [item.id])).rows[0]).toEqual({ resolution: "confirm_auth_restored", resolved_by: "lee" });
  });
});

describe("attempts and leases", () => {
  it("a claim released for a short lease does not count as an attempt", async () => {
    h = await createHarness();
    await seedApproved(h, 1);
    // Lease barely above the 3x floor, so the guard (2x timeout + margin) releases at intent time... after a stall.
    const w = h.worker({ leaseMs: h.requestTimeoutMs * 3, hooks: { at: async (p) => { if (p === "after_claim") await new Promise((r) => setTimeout(r, h.requestTimeoutMs * 1.5)); } } });
    expect((await w.tick())[0]!.result).toBe("released");
    expect((await h.db.query("select attempts from outbox")).rows[0].attempts).toBe(0);
  });
  it("one job per claim by default: a slow ledger does not erode the leases of jobs queued behind it", async () => {
    h = await createHarness();
    await seedApproved(h, 5);
    const w = h.worker();
    expect(await w.claim()).toHaveLength(1);
    expect((await h.db.query("select count(*)::int as n from outbox where status = 'pending'")).rows[0].n).toBe(4);
  });
});

describe("least-privilege application role", () => {
  it("ipa_app can write invoices and append audit rows but cannot rewrite or delete the audit trail", async () => {
    h = await createHarness();
    await seedApproved(h, 1);
    const c = await h.db.connect();
    try {
      await c.query("set role ipa_app");
      await c.query("insert into audit_log (actor, action) values ('t', 'probe')");
      await expect(c.query("update audit_log set actor = 'x'")).rejects.toThrow(/permission denied/);
      await expect(c.query("delete from audit_log")).rejects.toThrow(/permission denied/);
      await expect(c.query("delete from schema_migrations")).rejects.toThrow(/permission denied/);
      await c.query("update settings set value = 'false'::jsonb, updated_by = 't' where key = 'posting_paused'");
    } finally {
      await c.query("reset role");
      c.release();
    }
  });
});

describe("reconciliation during an in-flight post (review 2026-12, r3)", () => {
  it("a reconcile run between the remote write and the local commit opens no orphan item", async () => {
    h = await createHarness();
    await seedApproved(h, 1);
    let during: Awaited<ReturnType<typeof reconcile>> | null = null;
    // The reconciler runs while the worker's Bill exists in QBO but is not yet recorded locally.
    const w = h.worker({ hooks: { at: async (point) => { if (point === "after_remote_write" && !during) during = await reconcile(h.db, h.qbo); } } });
    await drain(h, [w]);
    expect(during!.orphans).toBe(0);
    expect(during!.inFlight).toBe(1);
    expect((await h.db.query("select count(*)::int as n from recovery_queue where resolved_at is null")).rows[0].n).toBe(0);
    expect((await h.db.query("select status from invoices")).rows[0].status).toBe("POSTED");
  });

  it("an orphan item opened before the worker recorded its Bill is closed by the next reconcile, and confirm_duplicate_voided refuses the recorded Bill", async () => {
    h = await createHarness();
    await seedApproved(h, 1);
    await drain(h, [h.worker()]);
    const { bill_id: bill, invoice_id: inv } = (await h.db.query("select bill_id, invoice_id from postings")).rows[0];
    // State an older reconciler (or one that raced) could leave behind: an open orphan item for the recorded Bill.
    await h.db.query("insert into recovery_queue (invoice_id, bill_id, kind, detail) values ($1, $2, 'orphan_remote_bill', '{}')", [inv, bill]);
    const item = (await h.db.query("select id from recovery_queue where resolved_at is null")).rows[0].id as number;
    const err = await new RecoveryDesk(h.db, h.qbo).resolve(item, { action: "confirm_duplicate_voided" }, "lee").catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(String(err.message)).toMatch(/recorded posting, not a duplicate|still exists/);
    await reconcile(h.db, h.qbo);
    expect((await h.db.query("select resolution from recovery_queue where id = $1", [item])).rows[0].resolution).toBe("claimed_by_posting");
  });

  it("confirm_duplicate_voided is refused when the voided Bill was the invoice's only copy", async () => {
    h = await createHarness();
    await seedApproved(h, 1);
    h.emu.setFaults([{ op: "create", effect: "hang_after_commit", times: 1 }]);
    await drain(h, [h.worker({ maxUncertainAttempts: 1 })], { maxMs: 5000 });
    await reconcile(h.db, h.qbo);
    const o = (await h.db.query("select id, bill_id from recovery_queue where kind = 'orphan_remote_bill' and resolved_at is null")).rows[0];
    h.emu.drift("delete", o.bill_id); // a person voided it in QBO, following the old runbook
    await expect(new RecoveryDesk(h.db, h.qbo).resolve(Number(o.id), { action: "confirm_duplicate_voided" }, "lee")).rejects.toThrow(/only copy/);
  });
});

describe("approval of an invoice missing a required field (review 2026-12, r3)", () => {
  it("approving a held invoice with no invoice number is a 409 naming the field, not a 500", async () => {
    h = await createHarness();
    const r = await h.svc.ingest({ fields: { ...simInvoice(1), invoiceNumber: null }, confidence: CONFIDENT });
    expect(r.status).toBe("NEEDS_REVIEW");
    const err = await h.svc.approve(r.id, "maria.ap", (await h.svc.get(r.id)).content_hash).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(String(err.message)).toMatch(/invoice number/);
    expect((await h.svc.get(r.id)).status).toBe("NEEDS_REVIEW");
  });
});
