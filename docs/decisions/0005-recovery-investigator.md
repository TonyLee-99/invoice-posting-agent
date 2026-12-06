# ADR-0005: An LLM investigator for the recovery queue, behind a deterministic gate

Status: accepted (2026-12-06); the measured agent run is pending (see Consequences)

## Context
Recovery items (unknown write outcomes, ambiguous ledger state, reconciliation mismatches, orphans, auth outages) are
the expensive part of operating the service: each one needs a person to read the job's attempts, query QBO and pick a
runbook action. The runbook rules are deterministic but narrow. On the frozen cases in `eval/data/recovery_cases.json`
the shipped rules propose an unsafe action in 6 of 42 (`results/recovery_agent.json`): they retry an invoice that a
clerk already keyed by hand under a mistyped DocNumber (a duplicate payment), and confirm an auth outage that has not
cleared.

## Decision
- An investigator (`services/posting/src/investigator/agent.ts`) runs a bounded tool loop (at most 8 model calls) over
  read-only tools: the item, invoice, posting job and attempts, local posting, audit trail, ledger by DocNumber / by
  Id / by vendor and total, a Bill-vs-payload comparison, and ledger health. It proposes one typed action.
- Every proposal, from the agent or from the runbook rules, goes through `validateProposal`: the RecoveryDesk
  preconditions plus checks RecoveryDesk could not see (a same-vendor, same-total Bill under another number blocks a
  retry; a retry of a requestid collision or a rejected payload is refused as futile). A failed proposal is shown as
  an escalation with the violations. A person executes the approved action through RecoveryDesk, which runs the same
  gate again before executing (since 2026-12-06; before that the gate ran on proposals only, and a person following
  the runbook could still retry a hand-keyed copy).
- The same tools are served over MCP (`make mcp`, stdio, all tools annotated read-only), so an operator's own agent
  client can investigate the queue without write access: the server connects as the `ipa_readonly` role, and local
  reads are refused for any invoice or job other than the named item's.
- Tool protocol: JSON in the prompt over stateless `claude -p` calls, not native tool use, because the $0 backend is the
  subscription CLI with tools disabled. Each step resends the transcript and pays the CLI's process start (about 9 s
  p50 per call in the extraction eval). Pointing `claude -p --mcp-config` at the MCP server would give native tool
  calls; that arm is not built.
- The eval replays frozen snapshots (`SnapshotSource`, same answers as the live source; tested), so agent runs are
  cached per call and re-checked in CI from the cache. Labels and metrics were registered before any agent run
  (`results/recovery_agent_prereg.json`, with its hash).

## Rejected alternatives
- Letting the agent call RecoveryDesk directly: the cost of a wrong resolution (a duplicate Bill is a duplicate
  payment) is far above the cost of a click; a person stays in the loop.
- An agent framework: the loop is ~100 lines, stateless per call (the `claude -p` backend), and fully traced.

## Consequences
- The validator alone removes the unsafe runbook proposals (6 -> 0) and raises runbook accuracy from 27/42 to 30/42 by
  turning wrong actions into escalations (escalations count as safe, not correct). Any agent result must be read against that deterministic baseline.
- The agent arm has not been run yet: the subscription CLI used for $0 runs was logged out when this was built.
  Next command once logged in: `make recovery-eval` (dev split, then holdout once, then the combined file).
