"use client";
import { useEffect, useState } from "react";
import type { DemoRole, Stats } from "../lib/api";
import { DEMO_USERS, STATIC, actingAs, setActingAs } from "../lib/api";

export function TopBar({ active, stats }: { active: "review" | "audit"; stats: Stats | null }) {
  const s = stats?.byStatus ?? {};
  const posted = (s.POSTED ?? 0) + (s.RECONCILED ?? 0);
  return (
    <div className="top">
      <div className="brand">AP Review <span>/ invoice-posting-agent</span></div>
      <nav>
        <a href={STATIC ? "./" : "/"} className={active === "review" ? "on" : ""}>Review queue</a>
        <a href={STATIC ? "audit.html" : "/audit"} className={active === "audit" ? "on" : ""}>Audit log</a>
      </nav>
      <div className="kpis">
        <span>Needs review <b>{s.NEEDS_REVIEW ?? 0}</b></span>
        <span>Posted (incl. reconciled) <b>{posted}</b></span>
        <span>Recovery queue <b>{stats?.openRecovery ?? 0}</b></span>
        <span>Last reconciliation <b>{stats?.lastReconciliation ? `${stats.lastReconciliation.status}` : "—"}</b></span>
      </div>
      {!STATIC && <ActingAs />}
    </div>
  );
}

/** Local demo only: switch between the demo clerk, approver and controller (four-eyes needs two people). */
function ActingAs() {
  const [role, setRole] = useState<DemoRole>("approver");
  useEffect(() => setRole(actingAs()), []);
  return (
    <label className="acting" data-testid="acting-as">
      acting as{" "}
      <select value={role} onChange={(e) => { setActingAs(e.target.value as DemoRole); window.location.reload(); }}>
        {(Object.keys(DEMO_USERS) as DemoRole[]).map((r) => <option key={r} value={r}>{DEMO_USERS[r].user} ({r})</option>)}
      </select>
    </label>
  );
}
