# Runbook

## Run
- Local demo: `make demo` (emulator, seeded data, fixed demo keys). Container stack: `docker compose up --build`
  (Postgres, migrate, emulator, API, worker, reconciler; demo keys; Simulated ledger).
- Processes (`services/posting/src/bin/`): `api.ts` (config validated at boot by `src/settings_env.ts`; refuses to
  start without `IPA_API_KEYS=user:role:key,...` unless `IPA_DEMO_MODE=1`; `/api/health`, `/api/ready`), `worker.ts`
  (stateless, run 2+), `reconcile.ts` (every `RECONCILE_INTERVAL_MS`, or `RECONCILE_ONCE=1` from cron), `mcp.ts`
  (read-only MCP server over the recovery queue), `emulator.ts`. QBO settings: `src/config.ts`.
- Roles: clerk (read, upload, edit), approver (approve/reject; not an invoice they uploaded or edited at any point), controller
  (recovery, reconciliation, switches). The database login used by API and worker should be a member of `ipa_app`
  (migration 004): the audit log is append-only for it.
- Tracing: `IPA_TRACE_FILE=<path>` in the API, worker and reconciler writes OpenTelemetry spans (GenAI conventions for
  model and tool calls) as JSONL. The approval's traceparent is stored on the outbox row; the worker's `post_bill` span
  links to it, so an upload can be followed to its Bill across processes. `make trace-demo` produces
  `results/traces/trace_demo.jsonl`.
- MCP: `bin/mcp.ts` sets every session to the `ipa_readonly` role (migration 005) and refuses to start if that session
  can still write invoices; the connecting login must be a member of `ipa_readonly`.
- Intake: the API re-runs extraction for uploads left RECEIVED at start and every `IPA_INTAKE_SWEEP_MS` (default 30 s).
- Migrations: `bin/migrate.ts` as the schema owner (the API also migrates on start unless `IPA_MIGRATE_ON_START=0`).
- Rollback: stop workers (outbox rows wait), deploy the previous version, start workers. Never delete outbox rows.

## Alerts
Computed from the database by `services/posting/src/alerts.ts`, so a stopped worker or reconciler is seen even while
the API is healthy. `GET /api/alerts` (open, counts and ages only) returns `{ firing, alerts, metrics }` for a poller;
the API process also checks every minute (`IPA_ALERT_CHECK_MS`) and logs one `alert firing` warn line when an alert
starts and one `alert cleared` line when it stops, for a log-based pager. Tested in `services/posting/test/alerts.test.ts`.

| alert code | fires when | meaning | action |
|---|---|---|---|
| `outbox_stale` | a ready posting job (pending and due, or in_flight with an expired lease) is older than 1 h | workers down or QBO throttling | check workers, 429 rate |
| `worker_silent` | a ready job has waited > 10 min and no posting attempt started in 10 min (not while the auth circuit is open) | no worker is running | start or restart `bin/worker.ts` |
| `intake_stale` | an upload is still RECEIVED after 15 min | intake sweep not running or failing | check API logs for `intake sweep failed` |
| `recovery_open_old` | a recovery item is open > 24 h | an invoice is parked with an uncertain or conflicting outcome | §3 |
| `auth_circuit_open` | an `auth_failure` recovery item is open | token refresh failed (revoked app, expired refresh token, token endpoint down) | re-run OAuth connect, then `confirm_auth_restored`; jobs stay pending |
| `reconciliation_stale` | no complete reconciliation finished in 26 h (or none ever) | the nightly run is not running | run `bin/reconcile.ts`, check its schedule |
| `reconciliation_failed` | the latest run is `failed` or `partial` | QBO unavailable during the run | rerun; nothing was concluded from missing pages |
| `extraction_failures` | more than 10 uploads routed as `extraction_failed` in the last hour | parser or LLM outage | check the LLM backend; the uploads are kept |

A reconciliation finding of `orphan_remote_bill` (a Bill with our marker no posting claims) opens a recovery item; see §4.

Intake limits (API): uploads over 10 MB get 413, other types 415, and while 50 uploads wait as RECEIVED new uploads
get 429 with `Retry-After: 30` (nothing is stored). PDFs over 20 pages go to a person as `extraction_failed`. At most
2 intakes run at once per API process; a per-invoice advisory claim stops two processes extracting the same upload.

## 3. Recovery queue procedures (scripted in `services/posting/src/recovery.ts`; the chaos runner uses the same code)
- **unknown_outcome** (timeouts/5xx exhausted the retry budget): wait the quiet period (no attempt younger than the
  lease) → query QBO by DocNumber + vendor. One Bill with our marker and equal content → `adopt`. None → `retry`
  (same requestid). Anything else → treat as ambiguous.
- **ambiguous_remote** (a same-DocNumber Bill exists without our marker, or several): open QBO. If a clerk keyed it
  by hand and it is the same invoice → `adopt` with `override.reason`. If it is a different invoice reusing the
  number → fix the invoice number (vendor query) and `close_not_posted`, then re-submit.
- **requestid_collision** (QBO answered "created" with a Bill that is not ours: a requestid reused across databases,
  e.g. after a restore): nothing was created for this invoice. `close_not_posted`, then edit and re-approve — the new
  approval gets a fresh requestid. Check that the installation row was not copied between environments.
- **remote_rejected** (QBO validation fault): fix master data (vendor, account, currency) → `close_not_posted` → edit
  and re-approve. Never retry the same payload.
- **hand-keyed copy under another number**: an `unknown_outcome` or `ambiguous_remote` whose invoice a clerk already
  keyed by hand, possibly with a mistyped DocNumber. A DocNumber query does not find it; search the vendor for the same
  total (`ledger_search` in the investigator tools). If found → `close_not_posted`; never `retry` (duplicate payment).
- **auth_failure**: reconnect (OAuth), then `confirm_auth_restored`; it is refused while ledger reads still fail.
- Investigator: `POST /api/recovery/:id/investigate` (approver) shows what the runbook rules propose, and what the LLM
  investigator proposes when `IPA_INVESTIGATOR_MODEL` is set, each with the gate's verdict; `make mcp` serves the same
  read-only tools to an MCP client (ADR-0005). A controller executes the resolution here; nothing is automatic.
- Every resolution passes the same gate (`validateProposal`) inside RecoveryDesk before it executes: a retry is refused
  while a same-vendor, same-total Bill exists under another number, or when the ledger search could not reach the end.
- Every resolution re-queries the ledger and stores the evidence on the item.

## 4. Reconciliation differences (ledger is the system of record)
- **ledger_differs**: someone edited the Bill in QBO. Confirm with AP → `accept_ledger` (local record takes the ledger
  values). If the edit was wrong, fix it in QBO and rerun reconciliation.
- **missing_in_ledger**: the Bill was deleted in QBO. Confirm intent → `acknowledge_deleted` (posting voided, invoice
  closed). To re-post, re-submit the invoice (new approval).
- **orphan_remote_bill**: first run `POST /api/recovery/:id/investigate` and void only if the gate accepts
  `void_duplicate` (the invoice has another recorded posting and this Bill is not it). Then void the extra Bill in QBO
  (this service never deletes ledger data) → `confirm_duplicate_voided`, which is refused if the Bill was the invoice's
  only copy. If the invoice has no posting, the Bill is its only copy: `adopt` it instead. Reconciliation closes an
  orphan item on its own (`claimed_by_posting`) once the Bill becomes the invoice's recorded posting, and skips marked
  Bills whose job is still pending or in flight.

## On-call notes
- A duplicate is still possible in one documented case: requestid memory lost **and** the first write invisible to
  the query (DESIGN §5). Reconciliation detects it: it happened in 1 of 43 such chaos seeds (seed 100, 2 duplicate Bills) and was caught
  as an `orphan_remote_bill`. Void the extra Bill in QBO (§4).
- Do not "fix" a stuck POSTING invoice by editing status in SQL; the transition trigger rejects it on purpose.

## Run against the QuickBooks sandbox (live)
Run live against a sandbox company on 2026-11-11 (see INCIDENTS INC-14..16); the same scripts are rehearsed against
the emulator in CI
(`services/posting/test/live_rehearsal.test.ts`).

One-time setup:
1. developer.intuit.com → create an app (QuickBooks Online and Payments) → **Development / sandbox keys**; scope
   **Accounting** (`com.intuit.quickbooks.accounting`). A sandbox company is created with the developer account.
2. Redirect URI in the app's Development settings, exactly: `http://localhost:8777/callback`.
3. Store the keys in the login keychain (prompts for the value; nothing on the command line or in history):
   `security add-generic-password -s qbo-client-id -a "$USER" -w` and
   `security add-generic-password -s qbo-client-secret -a "$USER" -w`.
4. `make qbo-auth` — starts a server on 127.0.0.1:8777, opens Intuit's consent page, receives `code` + `realmId`,
   checks `state`, exchanges the code, and writes `private/qbo_tokens.json` + `private/qbo_realm.json` (mode 0600,
   gitignored, never printed). If port 8777 is busy the script says so and exits.

Runs:
- `make qbo-contract` → `results/qbo_live_contract.json`: repeat requestid, same requestid with a different body,
  concurrent same requestid, DocNumber query freshness, duplicate DocNumber with a new requestid, token refresh
  rotation. Creates `IPA-CT-…` Bills marked `ipa-contract` and deletes them afterwards. Update rows 5, 6, 8, 9 of
  `docs/QBO_SEMANTICS.md` from the result.
- `make qbo-live-demo` → `results/qbo_live_demo.json`: 10 Simulated invoices mapped onto the sandbox's own vendors
  and first Expense account, posted through ingest → match → route → outbox → worker; one worker **process** is
  SIGKILLed after its first remote write and a second worker recovers after the lease expires; then reconciliation
  and an independent per-DocNumber check in the sandbox (expect 10 Bills, 0 duplicates, ledger totals equal). Add
  `--cleanup` (`npx tsx scripts/qbo/live_demo.ts --n 10 --cleanup`) to delete the demo Bills afterwards.
- Run `make qbo-cleanup` before a fresh live demo: it deletes this project's earlier Bills (marker `ipa-ref:` /
  `ipa-contract`) so reconciliation does not report them as orphans of the new database.
- All three print `SKIP: …` and exit 0 when keychain items or tokens are missing.
- Tokens: access token ~1 h, refreshed automatically under a file lock (refresh tokens rotate; the newest is kept).
  To disconnect, revoke the app in the sandbox company and delete `private/qbo_tokens.json`.
