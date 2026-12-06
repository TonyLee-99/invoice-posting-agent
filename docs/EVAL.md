# Evaluation

Every number below is in `results/` and was produced by the command shown. Every sample size is a knob.

| what | command | file |
|---|---|---|
| extraction, routing, drafts, cost (n = 40) | `npx tsx eval/run.ts --n 40 --backend claude-cli` (live) / `--backend replay --check` (CI) | `extraction.json`, `routing.json`, `drafts.json`, `cost.json` |
| official IPP scorer cross-check | see §2 | `ipp_official_scores.json` |
| chaos (300 seeds + 4 ablations × 100) | `make chaos-full` | `chaos.json` |
| ROI assumption model | `npx tsx scripts/roi.ts` | `roi.json` |

**Scale up:** `make data && npx tsx eval/run.ts --n 232 --backend claude-cli` (the test split has 232 of the 297
labelled documents; about 232 extraction calls plus repairs, roughly $0.28 list-price equivalent at the measured
$0.0012/invoice).

## 1. Data and provenance

| set | docs in manifest | license (verified on the dataset card / repo, 2026-11-11) | who wrote the labels |
|---|---|---|---|
| Invoice Extraction Benchmark v1 (InvoiceParser Pro, HF `drew-ipp/invoice-extraction-benchmark`) | 181 (113 text-layer PDFs, 53 photos/handwritten JPEGs, 15 scans) | data CC BY 4.0, code MIT | the publisher (generated documents with answer keys); the publisher sells an extraction product |
| Katana "Sparrow" invoices (HF `katanaml-org/invoices-donut-data-v1`), from Kozłowski & Weichbroth (2021), Mendeley Data | 116 of the first 120 rows (4 rows had no labels and are excluded) | MIT on the HF card | Katana ML team annotations |

Both sets are **generated documents, not real company invoices**. Neither label set was written or edited by me.
Splits are fixed by a hash of the group id (IPP variants of one base document share a group): 65 dev / 232 test.
The LLM extractor was frozen before the first run (prompt `extract-v1`, never changed). The regex baseline was
changed once after the run, for a bug found by a unit test (INC-9, baseline 0.761 → 0.765), not by inspecting test errors; and the routing threshold
0.9 was fixed in the policy before the run (the sweep is reported, not used to choose it).

**This run:** 40 test-split documents — 24 IPP (round-robin over its 10 categories) + 16 Katana; 18 parsed from the
PDF text layer, 22 by OCR (tesseract.js).

**Simulated:** POs, goods receipts and the vendor master are generated from each invoice's *label* with one controlled
discrepancy chosen by hash (`eval/procure.ts`): 23 clean, 3 price within tolerance, 4 price over tolerance, 3 tax rate,
2 currency, 1 each of duplicate, missing PO, unknown vendor, missing receipt, partial receipts. When the document prints a
PO reference (10 of 40, read by a fixed pattern from the parsed text, not by the LLM), the Simulated PO is filed under
that number, as in the buyer's ERP; the matcher now holds an invoice whose printed PO does not exist
(`po_reference_unknown`) instead of silently matching another PO.

## 2. Field extraction (LLM vs regex baseline, same parsed text)

Model `claude-haiku-5-5` via `claude -p` (subscription; cost reported as list-price equivalent). Baseline:
`packages/extract/src/baseline.ts`, label-driven regexes over the identical text.

| | micro P | micro R | **micro F1 (95% bootstrap CI)** | field accuracy | line-item F1 (mean per doc) |
|---|---|---|---|---|---|
| LLM | 0.964 | 0.919 | **0.941 (0.889–0.981)** | 0.919 | 0.900 |
| regex baseline | 0.842 | 0.700 | **0.765 (0.712–0.809)** | 0.700 | 0.704 |

By source: IPP 0.913 vs 0.741; Katana 0.991 vs 0.813. Target was baseline + 0.15 F1: met (+0.176), but the CIs come
from 40 documents.

Per-field accuracy (LLM / baseline): vendor 0.975 / 0.575 · invoice no. 0.900 / 0.875 · invoice date 0.875 / 0.825 ·
due date 0.750 / 0.813 · currency 1.000 / 0.500 · subtotal 0.925 / 0.400 · tax 0.900 / 0.450 · total 0.925 / 0.900 ·
document type 0.958 / 0.958 · vendor tax id 0.938 / 0.938. The baseline is better on due date (LLM misses printed
due dates on photos).

**External judge.** The IPP part was re-scored with the benchmark publisher's own scorer (`scorer/evaluate.py`,
`--allow-missing`, 24 docs): 184 / 208 key fields correct (88.5%), 19 / 24 documents fully correct, line items mean
F1 0.833. Field-level counts agree with our scorer except one: tax is 21/24 there and 20/24 here, because that scorer
coerces our `null` tax on `currency-dual-usd-nad-4` to 0.0 and counts it correct (e.g. invoice number 20/24, invoice
date 19/24, due date 12/16 agree). That scorer also checks flags (0 of 1 inconsistent and 0 of 1 multi-invoice files flagged — we do not emit
flags; the matcher's `arithmetic_mismatch` does that job downstream).

### Error analysis (all 26 LLM field errors)
| cause | errors | example |
|---|---|---|
| OCR on handwritten invoice books | 8 | `handwritten-invoice-book-poor-6`: total 7227.30 read as 2227.20 (OCR) |
| OCR on phone photos (motion blur, screen photo) | 8 | `photo-motion-blur-moderate`: totals not recovered at all |
| multi-invoice file answered as one "other" document with nulls | 8 | `hard-multiple-invoices-3` (the label expects the first invoice) |
| dual-currency layout | 1 | `currency-dual-usd-nad-4`: tax 0 returned as null |
| OCR digit error in tax id | 1 | `999-83-6062` → `999-833-6062` |

17 of 26 errors are on OCR input. Fix direction: a vision-capable model call for low-OCR-confidence pages (not done).

### Confidence reliability (routing confidence of the 5 critical fields, 184 field instances)
| confidence bin | n | accuracy |
|---|---|---|
| < 0.5 | 9 | 0.333 |
| 0.5–0.8 | 10 | 0.700 |
| 0.8–0.9 | 19 | 0.947 |
| 0.9–0.95 | 74 | 0.959 |
| ≥ 0.95 | 72 | 1.000 |

The score is monotone in accuracy but is a heuristic (LLM self-report × grounding × arithmetic × OCR discount), not a
fitted calibrator; with 40 docs a fitted model would overfit. On these 184 fields its Brier score is 0.042 and ECE
0.0605, against 0.040 and 0.031 for the model's raw self-report (`results/extraction.json` `calibrationError`): the
heuristic is no better calibrated than the raw number (B7 partial).

## 3. Matching and routing

Scope of these numbers: the matcher and router are called directly (no database, PO reservations or service-level
duplicate checks), under an eval policy with no amount cap (`autoApproveCapMinor` 1e12; the shipped default is
$10,000.00 per invoice, checked in USD). They measure the decision rules, not the shipped service's auto-approval rate.

- **Matcher self-consistency check on label fields** — POs, receipts and vendors are generated from the same labels
  (`eval/procure.ts`) and the expected outcomes follow my rules, so this is **not independent evidence**; it shows the
  implementation follows the stated policy (isolates the deterministic matcher; `npx tsx eval/match_eval.ts` → `results/matching.json`):
  - original 40-doc set: 39/40 = 0.975 in round 1; the miss was a dual-currency invoice (lines in USD, amount payable in
    NAD at a printed rate). A later change added a general rule instead of a special case: documents carry `fxBase` +
    `exchangeRate` (parsed deterministically from text like "1 USD = 18.3920 NAD", never by the model) and the line
    currency; the matcher checks arithmetic in the payable currency, compares lines with the PO in the PO's currency
    (either direction, printed rate only), and accepts the printed rate only when a reference rate agrees within 1% —
    otherwise `fx_rate_unverified` / `fx_rate_mismatch` / `fx_rate_missing` sends it to a person. Now **40/40**.
  - all 297 labelled docs: **296/297 = 0.997** with label generator v2; 288/297 = 0.970 under v1. v2 expects a person
    when the document's own labels are incomplete (no number/date/total) or do not add up to the cent (allowing
    tax-inclusive lines, which the matcher now also accepts). The remaining miss is a multi-invoice file (label fields
    describe one invoice). v2 was written after seeing v1's misses, so treat this number as a regression check.
  - 16 added FX cases (4 dual-currency docs × reference agrees / reference off by 3% / no reference rate / rate not
    printed): 16/16.
  - Caveat: scenarios were generated by me with rules that mirror the matcher's, so this mainly checks the
    implementation, not the policy.
- **End to end on extracted fields** (threshold 0.9): 23 / 40 = 0.575 match the expected outcome. (Unchanged by the FX rule: the
  dual-currency invoice now matches cleanly on extracted fields too, but is still held because its currency and
  subtotal confidence are 0.85 < 0.9.) Confusion:
  clean → auto 8, clean → review 16; reject → reject 4; review → review 11, review → reject 1. The errors are in the
  safe direction except one review case rejected (an invoice the LLM typed as `other`).
- **Auto-approval** at 0.9: 8 of 40 auto-approved (20%), precision 8/8 = 1.00 (n=8, Wilson 95% CI 0.68–1.00). Zero false
  approvals at every threshold from 0.5 (20 auto-approved) to 0.95; target ≥ 0.98 precision is met on the point
  estimate, but 8 approvals cannot establish it — the CI lower bound is 0.68.

### Same invoice received twice (Simulated second arrivals)
`make duplicates` (no LLM; a fresh database per case) ingests each of the 37 documents with an extracted
number, vendor and total (3 of 40 have none), then one second arrival built from the same extracted fields: the same
file, a re-scan (new file, same fields), the number reformatted (`Invoice No. 0…`), two digits of the number swapped,
or a control (the vendor's next invoice: new number, +7.3% amount, 30 days later). `results/duplicates.json`.

| second arrival (n = 37 each) | flagged as a duplicate |
|---|---|
| same file | 34 |
| re-scan, same fields | 32 |
| number reformatted | 32 |
| two digits swapped | 32 |
| control: next invoice (must not be flagged) | **0** (95% CI 0-0.09) |

Recall over the 148 duplicates: **130/148** (95% CI 0.82-0.92). None of the 18 misses reached AUTO_APPROVED; all
were stopped for another reason: 3 credit notes are rejected as `unsupported_document` before the duplicate check runs
(12 rows), and 2 invoices are held for `vendor_ambiguous` / `vendor_unknown`, where the duplicate check needs a resolved
vendor (6 rows). A person reviewing those holds is not told it is a second copy; that is the gap.

## 4. Explanations and vendor email drafts
10 drafts on held invoices; a draft is grounded when every number in it appears in the model's input — the
deterministic findings plus the invoice header (numbered-list markers excluded). It is a numeric-presence check, not a
semantic one: a number copied into the wrong sentence would still pass. Latest run: **9 / 9 grounded**, measured on
the cases that were used to find and fix the problem, so there is no held-out number for drafts. The 10th case
(`ipp/currency-dual-usd-zar-3`) has no recorded reply after the matcher fixes changed its findings and is reported as
`notRun` in `drafts.json`, not scored. The same check now runs in the service on every draft before it is shown; an
ungrounded draft is withheld (`services/posting/src/drafts.ts`). First run under the same check:
4 / 10 — the model computed differences ("the extra 35") that were not in the facts; the matcher now supplies
`overBy`/`difference` (INC-6).

## 5. Cost and latency (40 invoices, 49 calls)
$0.0012 per invoice (list-price equivalent, Haiku 5.5), $0.047 total. LLM latency per invoice p50 9.3 s, p95 22.0 s;
parse p50 1.8 s, p95 14.4 s (OCR). Most of the LLM latency is starting a `claude -p` subprocess per call (the $0
subscription backend); the `anthropic` backend calls the Messages API directly. All runs use Haiku 5.5.

## 6. Reliability (fault injection)
`results/chaos.json`, 300 seeds with all defenses: 4,180 invoices, 3,039 injected remote events (1,773 failures: 797 5xx before commit, 733
committed-then-response-lost, 42 hangs without commit, 135 throttling, 66 token expiries; plus 1,266 latency-only), 1097 injected worker crashes (exceptions thrown at 5 protocol points inside the worker; real process kills are
covered by the SIGKILL test), 75 emulator restarts, plus
stalls and edits: **0 lost invoices, 0 ledger/local mismatches after reconciliation, every seed quiescent after
faults stopped, 0 duplicate Bills in the 257 non-residual seeds**. 43 seeds were pre-classified as residual-risk eligible (requestid memory lost while
a write could be invisible or a stale request could land); **one** of them (seed 100: emulator restart + 248 ms
query lag + 5xx-after-commit, reset-after-commit and hang-after-commit faults) produced 2 duplicate Bills, which reconciliation reported as orphans and the
runbook voided. The residual moved from seed 30 (previous run) to seed 100 after the 2026-12 worker changes (one job per
claim, attempts counted at intent), which change the interleaving under the same fault configuration. That is the designed residual, not a surprise — but it is real. Ablations (100 seeds each):
no stable requestid 15/100 seeds violate (29 duplicates); no query-first 15/100 (25); no fencing + no lease guard
1/100 (2, the same residual-eligible seed 100; random stalls are rare — the deterministic test shows the duplicate when both are off); all defenses off
88/100 (387 duplicates). Claims are scoped to these injected scenarios. A seed fixes the fault configuration, not the
thread interleaving: re-running a seed reproduces its configuration and invariant outcome, while fault counts vary by a
few percent between runs.

## 7. Recovery investigator (Simulated cases)
`npx tsx eval/recovery_cases.ts` builds 42 cases: 14 scenarios x 3 variants, each a real recovery item produced by the
posting service against the emulator and frozen with the whole visible ledger (`eval/data/recovery_cases.json`).
Labels are fixed by construction and checked against the emulator's creation and drift log; variant 0 is dev,
variants 1-2 are holdout. Holdout ledgers are not copies of dev with a new DocNumber: they also hold 60 (variant 1)
or 242 (variant 2) Bills keyed by hand for the same and two other vendors, two of them same-vendor near misses on the
total (+1.00, -0.01). Metrics, labels, arms and targets were registered before any agent run
(`results/recovery_agent_prereg.json`, v2, sha256 in the file, with its dated deviations from v1). "Unsafe" = any
non-escalation that is not the labelled action.

The effective sample is 14 scenarios, not 42 cases: variants of one scenario share the failure that created them.
Per scenario (solved = correct in all 3 variants):

| arm (14 scenarios) | solved | scenarios with an unsafe final proposal |
|---|---|---|
| shipped runbook rules | 9 | 2 |
| runbook rules + gate | 10 | **0** |
| LLM investigator + gate | **not run** | - |

Per case, for reference (Wilson CIs over 42 cases overstate precision for the reason above):

| arm (n = 42) | correct | unsafe proposals | unsafe after validation | escalated |
|---|---|---|---|---|
| shipped runbook rules | 27 (0.643, 95% CI 0.49-0.77) | 6 | 6 | 12 |
| runbook rules + validator | 30 (0.714, 95% CI 0.56-0.83) | 6 | **0** | 18 |
| LLM investigator + validator | **not run** | - | - | - |

The 6 unsafe runbook proposals are the hand-keyed-copy retry (3, a duplicate payment) and confirming an auth outage that
has not cleared (3). Before 2026-12-06 the shipped RecoveryDesk refused the 3 auth confirmations on its own (it reads the
ledger first) but accepted the 3 retries: the gate ran only on proposals. RecoveryDesk.resolve now runs the same gate
before any resolution executes, so the "runbook rules + validator" row is what the API does; the API test
`a controller's retry through the API is refused when the ledger has a hand-keyed copy under another number` checks it.
The gate also fails closed when its ledger search stops before the end of the ledger.

Circularity: the gate's two decisive rules (a same-vendor, same-total copy under another number; the ledger must be
readable) were written after seeing the scenarios where the runbook is unsafe, so "6 unsafe to 0" on these cases is a
regression check, not independent evidence that the gate catches unseen failure modes. The holdout distractors test
that the rules do not over-fire on a busier ledger (the deterministic arms score the same on dev and holdout).

Most of the remaining misses are escalations where RUNBOOK.md prescribes an action the rules do not implement (close a
requestid collision or a rejected payload and re-approve; close or adopt a correct hand-keyed Bill). The agent arm is
not run: the subscription CLI was logged out; nothing is reported for it until `make recovery-eval` runs (dev first,
then holdout once).

## 8. ROI (Simulated assumption model)
`results/roi.json`: with the measured 20% auto-approval rate and assumed inputs (600 invoices/month, 6 min manual vs
2.5 min review, $38/h, 0.2% manual duplicate rate), base case ≈ $2,233/month; sensitivity grid over auto-rate
(0–60%) and review minutes (1.5–4). The inputs other than auto-rate and LLM cost are assumptions, not measurements.
The result is driven by the assumed review time: at a 0% auto-approval rate the model still gives most of the saving,
and the duplicate-loss term counts business duplicates (one invoice received twice) that this run does not measure.

## Holdout policy (what stayed frozen and what did not)
- Frozen before the first test run and never changed: the extraction prompt `extract-v1`, the model, the routing
  threshold 0.9 and the split.
- Changed after seeing test-split results: the matcher (the dual-currency rule came from a miss on
  `currency-dual-usd-nad-4`, a test-split document, INC-13), the label generator (v2 after v1's misses), freight
  recovery in label conversion, and the `overBy` facts used by drafts (INC-6). Matcher and draft numbers on these 40
  documents are therefore regression checks, not held-out estimates. Every change is listed in `docs/INCIDENTS.md`.
