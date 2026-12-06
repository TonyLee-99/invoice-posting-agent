# invoice-posting-agent

**Posts vendor invoices to QuickBooks Online without entering a Bill twice: 4,180 invoices under injected faults, 0 lost, 2
duplicate Bills on one known residual path (caught by reconciliation); 10/10 on the real QBO sandbox with a worker
killed mid-post.**

The core path is deterministic by design: the LLM extracts fields and drafts explanations, and code decides, posts and
gates every recovery action. The recovery investigator agent (bounded tool loop, read-only tools, also over MCP) is
built and tested with scripted replies, but its LLM arm has **not been run yet (0/42 cases)**; once the CLI is logged
in, `make recovery-eval` runs it against the pre-registered cases (dev split first, then holdout once).

[![ci](https://github.com/TonyLee-99/invoice-posting-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/TonyLee-99/invoice-posting-agent/actions/workflows/ci.yml)
![license](https://img.shields.io/badge/license-MIT-blue)
![typescript](https://img.shields.io/badge/TypeScript-strict-3178c6)

![Review UI: queue with reason chips, the document, extracted fields with per-field confidence, and the deterministic reason the invoice was held](docs/img/static-demo.png)

| business problem | what I built | measured results |
|---|---|---|
| AP teams key invoices into QuickBooks by hand; the costly failures are on the **write**: a Bill entered twice is paid twice, a lost one becomes a late fee. | Upload (stored before extraction) → parse/OCR → LLM extraction (zod-validated, per-field confidence) → **deterministic** 2/3-way match with PO reservations → routing → review UI with role-based API keys, four-eyes approval bound to a content hash → transactional outbox → worker posts with a stable `requestid` after querying first → scheduled reconciliation → recovery queue: runbook rules propose, a deterministic gate inside RecoveryDesk checks every resolution (an LLM investigator agent with read-only tools is built, not yet measured). | Chaos (emulator, 300 seeds, injected faults): **0** lost, **0** duplicates in the 257 non-residual seeds, **2** in the 43 residual-risk seeds (one seed); all defenses off: **88 of 100** seeds produce duplicates. Extraction F1 **0.941** (95% CI 0.889–0.981) vs **0.765** regex baseline on 40 synthetic public benchmark invoices. Auto-approval **8/8** correct (n=8, Wilson 95% CI 0.68–1.00). **$0.0012** LLM cost per invoice. |

### What ran live (QuickBooks Online sandbox, 2026-11-11)
| run | result | source |
|---|---|---|
| Contract checks | repeat requestid → same Bill; same requestid + different body → original response; concurrent twin → **HTTP 425**, 1 Bill; DocNumber query saw the new Bill after **350 ms**; duplicate DocNumber with a new requestid is **accepted**; token refresh works (refresh token did not rotate) | `results/qbo_live_contract.json` |
| Demo: 10 **Simulated** invoices through the posting path only (fields injected; no parsing or LLM extraction), one worker process SIGKILLed after its remote write; 4th live run (runs 1–2 failed, see postmortem) | **10/10** posted, **1** adopted after the kill, **0** duplicates, **0** missing, reconciliation 10/10, recovery queue empty | `results/qbo_live_demo.json` |

The first live runs found three gaps the emulator had hidden — QBO filling `DueDate`, HTTP 425 for in-flight
requestids, cached requestid responses replayed to a fresh database. All three are fixed and now reproduced offline
([postmortem](docs/INCIDENTS.md)). Demo Bills were deleted from the sandbox afterwards.

**More:** [architecture](#architecture) · [run it](#run-it-offline-3-commands) · [results](#results) ·
[real vs simulated](#what-is-real-and-what-is-simulated) · [limitations](#limitations) · [project documents](docs/README.md)
(PRD, design, acceptance, eval, runbook, rollout, ADRs, incidents) · [static demo](https://tonylee-99.github.io/invoice-posting-agent/demo/)

## Architecture

```mermaid
flowchart LR
  U[Upload PDF/image] --> P[Parse: PDF text layer / tesseract OCR]
  P --> X[LLM extraction<br/>claude -p, zod schema,<br/>per-field confidence]
  X --> M[Deterministic 2/3-way match<br/>tolerances, receipts, tax, freight,<br/>duplicate guard, PO reservations]
  M --> R{Routing policy<br/>versioned, kill switch}
  R -- auto --> A[Approval bound to content hash]
  R -- review --> H[Review UI: edit voids approval,<br/>re-approve, LLM explanation + email draft]
  H --> A
  R -- reject --> J[Rejected]
  A -->|same tx| O[(Outbox row:<br/>exact payload + requestid)]
  O --> W[Workers: SKIP LOCKED claim,<br/>lease + fencing]
  W -->|1 query by DocNumber| Q[(QuickBooks Online<br/>emulator / real adapter)]
  W -->|2 create Bill ?requestid=| Q
  W -->|uncertain| RQ[Recovery queue]
  RQ --> IA[Investigator: rules, or LLM agent with<br/>read-only tools; API route + MCP] --> P[Controller resolves<br/>via RecoveryDesk] --> G{Deterministic gate<br/>re-checked before executing}
  N[Scheduled reconciliation<br/>ledger wins] --> Q
  N --> RQ
```

The LLM never decides: matching, routing, approval and posting are plain code (ADR-0002). The write path combines
four defenses because no single one is enough (`docs/DESIGN.md` §5): a stable `requestid` (QBO returns the original
response for a repeat), **query-before-every-write** by DocNumber with an integration marker in `PrivateNote`,
**claim-generation fencing** for stale workers, and a **lease guard** that refuses to send with too little lease left.

## Run it (offline, 3 commands)

```bash
make init                         # npm ci + Playwright browser; needs Node 24 and Postgres 16 on localhost
make check                        # lint, types, unit/fault/API tests, 50-seed chaos, replay eval diffs — zero LLM calls
make demo & npm run dev -w @ipa/review   # API + worker + QBO emulator on :4000, review UI on :3000
```

`make reproduce` runs the live path (parsing/OCR + `claude -p --model claude-haiku-5-5`, at most 2 concurrent) and
re-records `results/`. `docker compose up --build` runs Postgres, migrations, the emulator, API, worker and
reconciler (demo keys; the app connects with a least-privilege role). `make trace-demo` writes an OpenTelemetry trace
(GenAI conventions) to `results/traces/`. `make mcp` serves the recovery investigator's read-only tools over MCP. `make chaos-full` re-runs the 300-seed chaos + ablations. Sizes are knobs:
`npx tsx eval/run.ts --n 232` (the whole test split), `make chaos SEEDS=500`.

### Run against the real QuickBooks sandbox
After the one-time setup in `docs/RUNBOOK.md` (Intuit app with
redirect URI `http://localhost:8777/callback`, keys in the keychain as `qbo-client-id` / `qbo-client-secret`):

```bash
make qbo-auth        # OAuth connect -> private/qbo_tokens.json (0600, gitignored)
make qbo-contract    # sandbox contract checks for the documented-vs-unknown QBO behaviors -> results/qbo_live_contract.json
make qbo-live-demo   # 10 Simulated invoices through the posting path + worker SIGKILL + reconciliation -> results/qbo_live_demo.json
```

Without credentials each target prints `SKIP` and exits 0; the same scripts are rehearsed against the emulator in CI.

## Results

| measure | result | baseline / control | source |
|---|---|---|---|
| Chaos, 300 seeds on the emulator: 4,180 invoices, 1097 worker crashes, 75 emulator restarts, stalls, edits, and 3,039 injected remote events — **1,773 failures** (797 5xx before commit, 733 committed-then-response-lost: 5xx after commit / connection reset / hang, 42 hangs without commit, 135 throttling, 66 token expiries) plus **1,266 latency-only** | duplicates: **0** in 257 non-residual seeds, **2** in 43 residual-risk seeds, both in seed 100 (detected by reconciliation, voided by the runbook); lost: **0**; ledger≠local after reconciliation: **0** | all defenses off: 387 duplicates, 88/100 seeds | `results/chaos.json` |
| Deterministic fault scenarios A1–A18 incl. real SIGKILL of a worker process | all pass | requestid or query-first ablated alone → duplicate; fencing and lease guard are redundant layers (duplicate only with both off) | `services/posting/test/*.test.ts` |
| Field extraction micro F1 (40 docs, test split) | **0.941** (0.889–0.981) | regex baseline **0.765** (0.712–0.809) | `results/extraction.json` |
| IPP benchmark's own scorer, key fields | **184 / 208** (88.5%) | — | `results/ipp_official_scores.json` |
| Matcher self-consistency check (label fields vs **Simulated** POs/receipts/vendors generated from the same labels — not independent evidence) | **1.000** (40/40) on the eval set; **0.997** (296/297) on all labelled docs; 16/16 added FX cases | 0.975 (39/40) before the dual-currency rule | `results/matching.json` |
| Auto-approval at threshold 0.9 | **20%** auto-approved; **8/8** correct (n=8, Wilson 95% CI 0.68–1.00) | — | `results/routing.json` |
| Drafted vendor emails with only grounded numbers | **9 / 9** (1 not re-run; first run 4/10, fixed: INC-6); ungrounded drafts are withheld at runtime | — | `results/drafts.json` |
| End to end on extracted fields (threshold 0.9) | **23/40** match the expected outcome; clean invoices auto-approved **8/24** (16 held for a person) | — | `results/routing.json` |
| LLM cost / latency per invoice | **$0.0012**, p50 9.3 s (mostly `claude -p` process start) | — | `results/cost.json` |
| Same invoice received twice (148 **Simulated** second arrivals: same file, re-scan, reformatted or mistyped number) | **130/148** flagged; **0** auto-approved; next-invoice controls held as duplicates **0/37** | the 18 misses were held or rejected for another reason (credit note, unknown vendor) | `results/duplicates.json` |
| Recovery decisions on 42 frozen **Simulated** recovery items (14 scenarios; labels and metrics pre-registered) | runbook rules + deterministic gate: **30/42** correct, **0** unsafe (10 of 14 scenarios solved); the gate also runs inside RecoveryDesk, so the API refuses the same unsafe resolutions (scored on proposals, not executed case by case); LLM investigator: **not run yet** | shipped runbook rules alone: 27/42, **6 unsafe** (retry of a hand-keyed copy, confirming an uncleared outage) | `results/recovery_agent.json` |

Error analysis, calibration table and provenance: `docs/EVAL.md`. Real bugs found by the suite: `docs/INCIDENTS.md`.

## What is real and what is simulated

| real | **Simulated** / not live |
|---|---|
| Labels of two public benchmarks (IPP CC BY 4.0, 181 docs; Katana MIT, 116 docs), written by their publishers | Invoice **documents** are synthetic (generated by the benchmark publishers), not real company invoices; POs, goods receipts, vendor master, discrepancies (generated from labels, `eval/procure.ts`) |
| Every LLM call (cached in `cache/replay/`), every fault-injection result, the reconciliation runs | QuickBooks: chaos and fault suites run against the local **emulator**; the real adapter ran against a QBO **sandbox** company (contract checks + a 10-invoice demo), not a production company |
| The review UI and API running the full pipeline | Stakeholder discovery and ROI inputs (`docs/DISCOVERY.md`, `results/roi.json`) |

Emulator differences and every QBO assumption with its source: `docs/QBO_SEMANTICS.md`.

## Limitations
- 40-document extraction sample; CIs are wide. OCR on phone photos and handwriting causes 17 of 26 field errors.
- The matcher numbers are a self-consistency check: POs, receipts and vendors are generated from the same invoice labels
  the matcher reads (`eval/procure.ts`), and the expected outcomes follow rules I wrote. They show the implementation
  does what the policy says, not that the policy is right for a real AP team.
- Auto-approval precision rests on 8 approvals (Wilson lower bound 0.68); it is not evidence of 98% precision.
- One residual duplicate path is not prevented, only detected: requestid memory lost **and** the first write invisible
  to the query. It happened in 1 of 43 residual-eligible chaos seeds (seed 100, 2 duplicate Bills) and reconciliation caught both.
- Chaos and fault numbers come from the emulator; the live sandbox runs are one contract check and one 10-invoice demo.
- Requestid retention is unpublished by Intuit and not measured; concurrency semantics were observed live (425).
- Confidence is a heuristic score (monotone with accuracy in the table), not a fitted calibrator; on the 40 documents
  its Brier score (0.042) is no better than the model's raw self-report (0.040).
- The recovery investigator's LLM arm has not been measured: the subscription CLI used for $0 runs was logged out when
  it was built. Only the deterministic arms have numbers. One of the 10 eval drafts and most demo drafts have no
  recorded reply after the matcher fixes changed their inputs; they show as "no draft", not as text.
- The container stack is validated with `docker compose config` and the same processes were run natively; the images
  were not built here (no Docker daemon). With the default replay backend the image extracts only the cached demo
  documents; a new upload is stored and goes to review as `extraction_failed` until a live backend is configured.
- The MCP server is stdio-only with no authentication of its own; it connects as the `ipa_readonly` database role and
  limits local reads to the named recovery item, but ledger reads are realm-wide.
- The lease end is the deadline for the whole authenticated write: an Accounting API request (first try or retry after
  401) is sent only if its full timeout ends before the lease does, otherwise the job is released untouched. What is
  left: a request that has started cannot be recalled, so if QBO commits it after the client timed out, a takeover
  can find that Bill only by query-first and the stable requestid; and the bound uses the database clock at the
  guard plus the app clock after it, so it assumes the app clock does not jump between the guard and the send.
- Prompt injection is tested only with a scripted model that obeys it (services/posting/test/injection.test.ts); no
  live model was run against it. A document whose own printed numbers are fraudulent, consistently, is not detected
  by injection checks; the PO match and the amount cap are the defense there.
- Not done: an independent end-to-end eval through the real service, a container smoke test, and real PDF viewing and
  line correction in the review UI.
- Credit notes, payments and tax codes are out of scope. The duplicate check needs a resolved vendor, so a second
  copy held for an unknown vendor is not marked as a duplicate (6 of 148 constructed re-sends).

## From demo to production
1. Production Intuit keys (sandbox contract checks are done: `results/qbo_live_contract.json`); then shadow mode (ROLLOUT §0).
2. Secrets in a manager; per-realm token rows; alert on refresh failure (auth circuit breaker already pauses workers).
3. Partition the outbox by realm at ~100x volume; reconciliation by CDC instead of full inventory scans.
4. A vision-model pass for low-OCR-confidence pages; a fitted calibrator once there are a few hundred labelled reviews.
5. Tolerances and caps editable by the AP manager with policy versions (already stamped on every decision).

## Repo map
`packages/domain` schemas & money · `packages/llm` claude-cli / anthropic / replay client · `packages/extract` parse,
OCR, LLM + baseline extraction · `packages/matching` matcher + routing · `packages/qbo` client + emulator ·
`services/posting` state machine, outbox worker, reconciliation, recovery, API, chaos · `apps/review` Next.js UI ·
`eval/` datasets, evals, chaos runner · `docs/` PRD, DESIGN, ACCEPTANCE, EVAL, RUNBOOK, ROLLOUT, ADRs, INCIDENTS.

Data attribution: Invoice Extraction Benchmark v1 © 2026 InvoiceParser Pro, CC BY 4.0
(github.com/DrewKraken/invoice-extraction-benchmark); Katana ML Sparrow invoices (MIT), derived from Kozłowski &
Weichbroth (2021), "Samples of electronic invoices", Mendeley Data, doi:10.17632/tnj49gpmtz.2. Sample documents
appear in `docs/demo/` under those terms.
