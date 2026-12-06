-- Fixes from the 2026-12 review: amount reservations for services POs, durable intake, operable switches,
-- recovery budgets, accepted-ledger snapshots, failed reconciliation runs.

-- Services PO lines commit an amount, not a quantity: reservations record the billed amount too (PO currency, minor units).
alter table po_line_reservations add column amount_minor bigint not null default 0;

-- Uploaded documents are stored before parsing or extraction, so a failed LLM/OCR call never loses an invoice.
create table documents (
  sha256 text primary key,
  bytes bytea not null,
  mime text not null,
  original_name text,
  received_at timestamptz not null default now()
);
-- A received invoice can go straight to a person (extraction failed) or be rejected as a re-upload of the same file.
insert into invoice_transitions values ('RECEIVED', 'NEEDS_REVIEW'), ('RECEIVED', 'REJECTED') on conflict do nothing;
create index invoices_source_sha on invoices (source_sha256) where status <> 'REJECTED';

-- Operator switches read on every decision (no restart): auto-approval kill switch and a global posting pause.
create table settings (
  key text primary key,
  value jsonb not null,
  updated_by text not null,
  updated_at timestamptz not null default now()
);
insert into settings (key, value, updated_by) values ('auto_approve_enabled', 'true', 'migration'), ('posting_paused', 'false', 'migration');

-- A recovery "retry" gives the job a fresh uncertainty budget: count uncertain attempts after this attempt id only.
alter table outbox add column budget_from_attempt bigint not null default 0;

-- accept_ledger stores the Bill content a person accepted; later reconciliations compare against it, not "anything goes".
alter table postings add column accepted_snapshot jsonb;

alter table reconciliation_runs drop constraint reconciliation_runs_status_check;
alter table reconciliation_runs add constraint reconciliation_runs_status_check check (status in ('running', 'complete', 'partial', 'failed'));
alter table reconciliation_runs add column error text;
