// API authentication, roles, four-eyes and request validation. Regression tests for the 2026-12 review:
// "no auth, actor taken from the request body, CORS *".
import { afterEach, describe, expect, it } from "vitest";
import type { Harness } from "../src/index.ts";
import { CONFIDENT, DEMO_KEYS, buildApi, createHarness, demoKeys, drain, loadApiEnv, parseApiKeys, seedApproved, simInvoice } from "../src/index.ts";

let h: Harness;
let open = false;
afterEach(async () => {
  if (open) await h.close();
  open = false;
});

const auth = (k: string) => ({ authorization: `Bearer ${k}` });

async function api() {
  h = await createHarness();
  open = true;
  const app = buildApi({ db: h.db, svc: h.svc, qbo: h.qbo, pipeline: null, resolveDocument: () => null, keys: demoKeys(), corsOrigins: ["http://localhost:3000"], recoveryQuietPeriodMs: 0 });
  await app.ready();
  return app;
}

/** An invoice held for review (over the cap), so it can be approved. */
async function held() {
  const r = await h.svc.ingest({ fields: simInvoice(1, 5_000_000_00), confidence: CONFIDENT });
  expect(r.status).toBe("NEEDS_REVIEW");
  return r.id;
}

describe("authentication", () => {
  it("no token is 401 on every data route; health stays open", async () => {
    const app = await api();
    for (const url of ["/api/invoices", "/api/stats", "/api/recovery", "/api/audit", "/api/settings"]) {
      expect((await app.inject({ url })).statusCode, url).toBe(401);
    }
    expect((await app.inject({ url: "/api/invoices", headers: auth("not-a-real-key-000000000000") })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/health" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/ready" })).json()).toMatchObject({ ok: true, db: "ok" });
  });

  it("published demo keys are refused unless demo mode is on", () => {
    expect(() => parseApiKeys(`ana:clerk:${DEMO_KEYS.clerk}`)).toThrow(/demo key/);
    expect(parseApiKeys(`ana:clerk:${DEMO_KEYS.clerk}`, { demoMode: true }).size).toBe(1);
    expect(() => parseApiKeys("ana:clerk:short")).toThrow(/24 characters/);
    expect(() => parseApiKeys("ana:admin:0123456789abcdef0123456789")).toThrow(/unknown role/);
  });
});

describe("roles and four-eyes", () => {
  it("a clerk approving is 403", async () => {
    const app = await api();
    const id = await held();
    const inv = await h.svc.get(id);
    const r = await app.inject({ method: "POST", url: `/api/invoices/${id}/approve`, headers: auth(DEMO_KEYS.clerk), payload: { contentHash: inv.content_hash } });
    expect(r.statusCode).toBe(403);
  });

  it("the person who made the latest edit cannot approve it (409); another approver can", async () => {
    const app = await api();
    const id = await held();
    // maria (approver) edits, then tries to approve her own edit.
    const e = await app.inject({ method: "POST", url: `/api/invoices/${id}/edit`, headers: auth(DEMO_KEYS.approver), payload: { patch: { dueDate: "2026-12-31" } } });
    expect(e.statusCode).toBe(200);
    const hash = (await h.svc.get(id)).content_hash;
    const self = await app.inject({ method: "POST", url: `/api/invoices/${id}/approve`, headers: auth(DEMO_KEYS.approver), payload: { contentHash: hash } });
    expect(self.statusCode).toBe(409);
    const other = await app.inject({ method: "POST", url: `/api/invoices/${id}/approve`, headers: auth(DEMO_KEYS.controller), payload: { contentHash: hash } });
    expect(other.statusCode).toBe(200);
  });

  it("four-eyes bypass: an approver who changed the total cannot approve after someone else's later edit", async () => {
    const app = await api();
    const id = await held();
    const amount = await app.inject({ method: "POST", url: `/api/invoices/${id}/edit`, headers: auth(DEMO_KEYS.approver), payload: { patch: { totalMinor: 99_999_00, subtotalMinor: 99_999_00, taxMinor: 0 } } });
    expect(amount.statusCode).toBe(200);
    const later = await app.inject({ method: "POST", url: `/api/invoices/${id}/edit`, headers: auth(DEMO_KEYS.clerk), payload: { patch: { dueDate: "2026-12-31" } } });
    expect(later.statusCode).toBe(200);
    const hash = (await h.svc.get(id)).content_hash;
    const self = await app.inject({ method: "POST", url: `/api/invoices/${id}/approve`, headers: auth(DEMO_KEYS.approver), payload: { contentHash: hash } });
    expect(self.statusCode).toBe(409);
    expect(self.json().error).toMatch(/you edited this invoice/);
    expect((await h.db.query("select count(*)::int as n from approvals where invoice_id = $1", [id])).rows[0].n).toBe(0);
  });

  it("the audit actor is the authenticated principal even when the body names someone else", async () => {
    const app = await api();
    const id = await held();
    const r = await app.inject({ method: "POST", url: `/api/invoices/${id}/reject`, headers: auth(DEMO_KEYS.approver), payload: { reason: "wrong vendor", actor: "ceo" } });
    expect(r.statusCode).toBe(200);
    const a = (await h.db.query("select actor from audit_log where invoice_id = $1 and to_status = 'REJECTED'", [id])).rows;
    expect(a).toEqual([{ actor: "maria.ap" }]);
  });

  it("recovery resolution and settings need a controller", async () => {
    const app = await api();
    const s = await app.inject({ method: "POST", url: "/api/settings/posting_paused", headers: auth(DEMO_KEYS.approver), payload: { value: true } });
    expect(s.statusCode).toBe(403);
    const ok = await app.inject({ method: "POST", url: "/api/settings/posting_paused", headers: auth(DEMO_KEYS.controller), payload: { value: true } });
    expect(ok.statusCode).toBe(200);
    expect((await h.db.query("select updated_by from settings where key = 'posting_paused'")).rows[0].updated_by).toBe("lee.controller");
  });
});

describe("recovery gate on the execution path", () => {
  it("a controller's retry through the API is refused when the ledger has a hand-keyed copy under another number", async () => {
    const app = await api();
    await seedApproved(h, 1);
    h.emu.setFaults([{ op: "create", effect: "error500_before", times: 1 }]);
    await drain(h, [h.worker({ maxUncertainAttempts: 1 })], { maxMs: 5000 });
    const p = JSON.parse((await h.db.query("select payload from outbox")).rows[0].payload);
    h.emu.manualBill({ ...p, DocNumber: `${p.DocNumber}X`, PrivateNote: undefined });
    const item = (await h.db.query("select id from recovery_queue where kind = 'unknown_outcome'")).rows[0].id as number;
    const before = h.emu.creations().length;
    const look = await app.inject({ method: "POST", url: `/api/recovery/${item}/investigate`, headers: auth(DEMO_KEYS.approver) });
    expect(look.statusCode).toBe(200);
    expect(look.json().rules.proposal.action).toBe("retry");
    expect(look.json().rules.validation.ok).toBe(false);
    const r = await app.inject({ method: "POST", url: `/api/recovery/${item}/resolve`, headers: auth(DEMO_KEYS.controller), payload: { action: "retry" } });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatch(/same total under another number/);
    expect((await h.db.query("select status from outbox")).rows[0].status).toBe("dead");
    await drain(h, [h.worker({})], { maxMs: 2000 });
    expect(h.emu.creations().length).toBe(before);
    // The safe resolution the gate accepts goes through.
    const close = await app.inject({ method: "POST", url: `/api/recovery/${item}/resolve`, headers: auth(DEMO_KEYS.controller), payload: { action: "close_not_posted", reason: "already keyed by hand" } });
    expect(close.statusCode).toBe(200);
  });
});

describe("CORS and validation", () => {
  it("only allow-listed origins get CORS headers", async () => {
    const app = await api();
    const good = await app.inject({ url: "/api/health", headers: { origin: "http://localhost:3000" } });
    expect(good.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
    const bad = await app.inject({ url: "/api/health", headers: { origin: "https://evil.example" } });
    expect(bad.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("malformed input is 400, not 500: bad id, bad limit, bad body", async () => {
    const app = await api();
    const k = auth(DEMO_KEYS.controller);
    expect((await app.inject({ url: "/api/invoices/abc", headers: k })).statusCode).toBe(400);
    expect((await app.inject({ url: "/api/audit?limit=abc", headers: k })).statusCode).toBe(400);
    expect((await app.inject({ url: "/api/audit?limit=100000", headers: k })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/invoices/1/approve", headers: k, payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/recovery/1/resolve", headers: k, payload: { action: "drop_table" } })).statusCode).toBe(400);
  });

  it("5xx bodies do not leak internals", async () => {
    h = await createHarness();
    open = true;
    const app = buildApi({ db: h.db, svc: h.svc, qbo: h.qbo, pipeline: null, resolveDocument: () => null, keys: demoKeys() });
    await h.db.query("alter table invoices rename to invoices_gone");
    const r = await app.inject({ url: "/api/invoices", headers: auth(DEMO_KEYS.clerk) });
    await h.db.query("alter table invoices_gone rename to invoices");
    expect(r.statusCode).toBe(500);
    expect(r.json()).toEqual({ error: "internal error" });
  });
});

describe("API process configuration", () => {
  const base = { DATABASE_URL: "postgres://localhost/x" };
  it("refuses to start without API keys unless demo mode is on", () => {
    expect(() => loadApiEnv(base)).toThrow(/IPA_API_KEYS: required unless IPA_DEMO_MODE=1/);
    expect(loadApiEnv({ ...base, IPA_DEMO_MODE: "1" }).keys.size).toBe(3);
    expect(() => loadApiEnv({ ...base, IPA_API_KEYS: `ana:clerk:${DEMO_KEYS.clerk}` })).toThrow(/demo key/);
    expect(() => loadApiEnv({ ...base, IPA_API_KEYS: "ana:clerk:0123456789abcdef0123456789", IPA_CORS_ORIGINS: "http://ok:3000,not-an-origin" })).toThrow(/not an origin/);
    expect(() => loadApiEnv({ DATABASE_URL: "mysql://x", IPA_DEMO_MODE: "1" })).toThrow(/DATABASE_URL/);
  });
  it("the real entry point exits with status 2 and a message when keys are missing", async () => {
    const { spawnSync } = await import("node:child_process");
    const path = await import("node:path");
    const root = path.resolve(import.meta.dirname, "../../..");
    const r = spawnSync(path.join(root, "node_modules/.bin/tsx"), [path.join(root, "services/posting/src/bin/api.ts")], { env: { PATH: process.env.PATH, DATABASE_URL: "postgres://localhost/none" }, encoding: "utf8", timeout: 60_000 });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("IPA_API_KEYS");
  }, 70_000);
});
