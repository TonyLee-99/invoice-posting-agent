// Operational detection: a stopped worker, broken authorization, a stuck intake and an interrupted reconciliation
// each become an alert from the database alone, while /api/health stays green.
import { afterEach, describe, expect, it } from "vitest";
import type { Harness } from "../src/index.ts";
import { DEFAULT_ALERT_THRESHOLDS, buildApi, checkAlerts, createHarness, demoKeys, drain, reconcile, seedApproved } from "../src/index.ts";

let h: Harness;
afterEach(async () => {
  await h?.close();
  h = undefined as unknown as Harness;
});

const codes = async () => (await checkAlerts(h.db)).alerts.map((a) => a.code).sort();

describe("observability stops short of operational detection", () => {
  it("workers stopped: posting jobs age past the threshold and the API reports outbox_stale and worker_silent while health is 200", async () => {
    h = await createHarness();
    await reconcile(h.db, h.qbo); // a fresh complete run, so only the posting alerts are in play
    await seedApproved(h, 2); // approved, queued, and no worker running
    expect(await codes()).toEqual([]);
    await h.db.query("update outbox set available_at = now() - interval '2 hours'");
    const app = buildApi({ db: h.db, svc: h.svc, qbo: h.qbo, pipeline: null, resolveDocument: () => null, keys: demoKeys(), corsOrigins: [] });
    await app.ready();
    expect((await app.inject({ url: "/api/health" })).statusCode).toBe(200);
    const res = (await app.inject({ url: "/api/alerts" })).json();
    expect(res.firing).toBe(2);
    expect(res.alerts.map((a: { code: string }) => a.code).sort()).toEqual(["outbox_stale", "worker_silent"]);
    expect(res.metrics).toMatchObject({ outboxReady: 2, lastAttemptAgeMs: null });
    await app.close();
    await drain(h, [h.worker()], { maxMs: 5000 }); // a worker comes back: both clear
    expect(await codes()).toEqual([]);
  });

  it("a worker whose lease expired mid-post counts as a ready job (stuck in_flight)", async () => {
    h = await createHarness();
    await reconcile(h.db, h.qbo);
    await seedApproved(h, 1);
    const [job] = await h.worker().claim(); // claimed, then the process "dies"
    await h.db.query("update outbox set lease_until = now() - interval '2 hours' where id = $1", [job!.id]);
    await h.db.query("update post_attempts set started_at = now() - interval '2 hours'");
    expect(await codes()).toEqual(["outbox_stale", "worker_silent"]);
  });

  it("authorization broken: auth_circuit_open fires and worker_silent stays quiet (posting is paused on purpose)", async () => {
    h = await createHarness();
    await reconcile(h.db, h.qbo);
    await seedApproved(h, 1);
    h.emu.setFaults([{ op: "create", effect: "expire_token" }, { op: "token", effect: "error500_before" }]);
    await drain(h, [h.worker()], { maxMs: 1500 }).catch(() => undefined);
    await h.db.query("update post_attempts set started_at = now() - interval '2 hours'");
    const c = await codes();
    expect(c).toContain("auth_circuit_open");
    expect(c).not.toContain("worker_silent");
  });

  it("reconciliation interrupted or never run, intake stuck, recovery item old: each fires its own alert", async () => {
    h = await createHarness();
    expect(await codes()).toEqual(["reconciliation_stale"]); // never ran
    await reconcile(h.db, h.qbo);
    expect(await codes()).toEqual([]);
    await h.db.query("insert into reconciliation_runs (status, error) values ('failed', 'qbo unavailable')");
    expect(await codes()).toEqual(["reconciliation_failed"]);
    await h.db.query("update reconciliation_runs set finished_at = now() - interval '30 hours' where status = 'complete'");
    expect(await codes()).toEqual(["reconciliation_failed", "reconciliation_stale"]);
    await reconcile(h.db, h.qbo);
    expect(await codes()).toEqual([]);
    const { id } = await h.svc.receive({ bytes: Buffer.from("stuck"), mime: "application/pdf", name: "s.pdf" });
    await h.db.query("update invoices set created_at = now() - interval '1 hour' where id = $1", [id]);
    await h.db.query("insert into recovery_queue (kind, bill_id, opened_at) values ('reconcile_mismatch', 'B9', now() - interval '25 hours')");
    expect(await codes()).toEqual(["intake_stale", "recovery_open_old"]);
    expect(DEFAULT_ALERT_THRESHOLDS.recoveryOpenMs).toBe(86_400_000); // the runbook's "open > 24 h"
  });
});
