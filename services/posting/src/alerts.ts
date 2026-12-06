import type { Db } from "./db.ts";

/**
 * Operational detection from the database alone, so it sees a stopped worker or reconciler even when the API itself is
 * healthy. Each alert is one row of docs/RUNBOOK.md "Alerts"; thresholds are the runbook's.
 */
export interface AlertThresholds {
  /** Oldest ready posting job (pending and due, or in_flight with an expired lease). */
  outboxStaleMs: number;
  /** A ready job has waited this long and no posting attempt started in that time: no worker is running. */
  workerSilentMs: number;
  /** Upload still RECEIVED (intake not finished) for this long. */
  intakeStaleMs: number;
  /** Recovery item open for this long. */
  recoveryOpenMs: number;
  /** No complete reconciliation run finished in this window. */
  reconciliationStaleMs: number;
  /** extraction_failed routings in the last hour. */
  extractionFailuresPerHour: number;
}

export const DEFAULT_ALERT_THRESHOLDS: AlertThresholds = {
  outboxStaleMs: 3_600_000,
  workerSilentMs: 600_000,
  intakeStaleMs: 900_000,
  recoveryOpenMs: 86_400_000,
  reconciliationStaleMs: 26 * 3_600_000,
  extractionFailuresPerHour: 10,
};

export type AlertCode = "outbox_stale" | "worker_silent" | "intake_stale" | "recovery_open_old" | "auth_circuit_open" | "reconciliation_stale" | "reconciliation_failed" | "extraction_failures";

export interface Alert {
  code: AlertCode;
  value: number;
  threshold: number;
  message: string;
}

export interface OpsMetrics {
  outboxReady: number;
  outboxOldestReadyMs: number | null;
  lastAttemptAgeMs: number | null;
  intakeReceived: number;
  intakeOldestMs: number | null;
  recoveryOpen: number;
  recoveryOldestMs: number | null;
  authCircuitOpen: boolean;
  lastCompleteReconciliationAgeMs: number | null;
  lastReconciliationStatus: string | null;
  extractionFailuresLastHour: number;
}

const ms = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v)));

export async function opsMetrics(db: Db): Promise<OpsMetrics> {
  const r = (await db.query(`
    select
      (select count(*) from outbox where (status = 'pending' and available_at <= now()) or (status = 'in_flight' and lease_until < now())) as outbox_ready,
      (select extract(epoch from now() - min(case when status = 'pending' then available_at else lease_until end)) * 1000 from outbox
        where (status = 'pending' and available_at <= now()) or (status = 'in_flight' and lease_until < now())) as outbox_oldest_ms,
      (select extract(epoch from now() - max(started_at)) * 1000 from post_attempts) as last_attempt_ms,
      (select count(*) from invoices where status = 'RECEIVED') as intake_received,
      (select extract(epoch from now() - min(created_at)) * 1000 from invoices where status = 'RECEIVED') as intake_oldest_ms,
      (select count(*) from recovery_queue where resolved_at is null) as recovery_open,
      (select extract(epoch from now() - min(opened_at)) * 1000 from recovery_queue where resolved_at is null) as recovery_oldest_ms,
      exists (select 1 from recovery_queue where resolved_at is null and kind = 'auth_failure') as auth_open,
      (select extract(epoch from now() - max(finished_at)) * 1000 from reconciliation_runs where status = 'complete') as recon_ms,
      (select status from reconciliation_runs order by id desc limit 1) as recon_status,
      (select count(*) from audit_log where action = 'extraction_failed' and at > now() - interval '1 hour') as extraction_failures`)).rows[0];
  return {
    outboxReady: Number(r.outbox_ready),
    outboxOldestReadyMs: ms(r.outbox_oldest_ms),
    lastAttemptAgeMs: ms(r.last_attempt_ms),
    intakeReceived: Number(r.intake_received),
    intakeOldestMs: ms(r.intake_oldest_ms),
    recoveryOpen: Number(r.recovery_open),
    recoveryOldestMs: ms(r.recovery_oldest_ms),
    authCircuitOpen: Boolean(r.auth_open),
    lastCompleteReconciliationAgeMs: ms(r.recon_ms),
    lastReconciliationStatus: r.recon_status ?? null,
    extractionFailuresLastHour: Number(r.extraction_failures),
  };
}

export function evaluateAlerts(m: OpsMetrics, t: AlertThresholds = DEFAULT_ALERT_THRESHOLDS): Alert[] {
  const a: Alert[] = [];
  const fire = (code: AlertCode, value: number, threshold: number, message: string) => a.push({ code, value, threshold, message });
  if (m.outboxOldestReadyMs !== null && m.outboxOldestReadyMs > t.outboxStaleMs) fire("outbox_stale", m.outboxOldestReadyMs, t.outboxStaleMs, `${m.outboxReady} posting job(s) ready, oldest waiting ${Math.round(m.outboxOldestReadyMs / 60_000)} min`);
  // A job has waited longer than the window and no attempt started within it (so a fresh queue does not fire).
  if (m.outboxOldestReadyMs !== null && m.outboxOldestReadyMs > t.workerSilentMs && !m.authCircuitOpen && (m.lastAttemptAgeMs === null || m.lastAttemptAgeMs > t.workerSilentMs)) {
    fire("worker_silent", m.lastAttemptAgeMs ?? -1, t.workerSilentMs, `${m.outboxReady} posting job(s) ready and no posting attempt ${m.lastAttemptAgeMs === null ? "ever" : `for ${Math.round(m.lastAttemptAgeMs / 60_000)} min`}: is a worker running?`);
  }
  if (m.intakeOldestMs !== null && m.intakeOldestMs > t.intakeStaleMs) fire("intake_stale", m.intakeOldestMs, t.intakeStaleMs, `${m.intakeReceived} upload(s) not yet extracted, oldest ${Math.round(m.intakeOldestMs / 60_000)} min`);
  if (m.recoveryOldestMs !== null && m.recoveryOldestMs > t.recoveryOpenMs) fire("recovery_open_old", m.recoveryOldestMs, t.recoveryOpenMs, `${m.recoveryOpen} recovery item(s) open, oldest ${Math.round(m.recoveryOldestMs / 3_600_000)} h`);
  if (m.authCircuitOpen) fire("auth_circuit_open", 1, 0, "QBO authorization failed; posting is paused until someone reconnects and confirms");
  if (m.lastCompleteReconciliationAgeMs === null || m.lastCompleteReconciliationAgeMs > t.reconciliationStaleMs) {
    fire("reconciliation_stale", m.lastCompleteReconciliationAgeMs ?? -1, t.reconciliationStaleMs, m.lastCompleteReconciliationAgeMs === null ? "no complete reconciliation run yet" : `last complete reconciliation ${Math.round(m.lastCompleteReconciliationAgeMs / 3_600_000)} h ago`);
  }
  if (m.lastReconciliationStatus === "failed" || m.lastReconciliationStatus === "partial") fire("reconciliation_failed", 1, 0, `last reconciliation run is ${m.lastReconciliationStatus}`);
  if (m.extractionFailuresLastHour > t.extractionFailuresPerHour) fire("extraction_failures", m.extractionFailuresLastHour, t.extractionFailuresPerHour, `${m.extractionFailuresLastHour} uploads routed to a person as extraction_failed in the last hour`);
  return a;
}

export async function checkAlerts(db: Db, t: AlertThresholds = DEFAULT_ALERT_THRESHOLDS): Promise<{ metrics: OpsMetrics; alerts: Alert[] }> {
  const metrics = await opsMetrics(db);
  return { metrics, alerts: evaluateAlerts(metrics, t) };
}
