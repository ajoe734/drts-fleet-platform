# Canonical Document Map

This file defines how collaboration state, Phase 1 product truth, execution rules, and provisional design artifacts fit together in this repo.

## 1. Current Mode

- Active mode: `supervisor_managed_execution`
- Meaning: accepted planning has already been converted into execution / closeout truth
- Constraint: current execution truth should be read from `ai-status.json` and `current-work.md`; historical planning workspaces are context, not the live task board
- Supported modes overall: `discussion_planning` and `supervisor_managed_execution`

## 2. Canonical Layers

### L0 Collaboration

- `AI_COLLABORATION_GUIDE.md`
- `ai-status.json`
- `current-work.md`

### L1 Product Truth

- `phase1_system_analysis_v1.md`
- `docs/02-architecture/phase1-operational-sa-gap-supplement-20260429.md`
- `docs/02-architecture/phase1-role-scenario-and-negative-flow-matrix-20260430.md`
- `docs/02-architecture/phase1-operational-complete-remediation-plan-20260430.md`
- `docs/02-architecture/stage1-dev-functional-completeness-gap-20260808.md`
- `docs/02-architecture/stage1-5-identity-access-account-security-hardening-plan-20260801.md`
- `phase1_prd_detailed_v1.md`
- `phase1_service_contracts_v1.md`
- `phase1_migration_plan_v1.md`

### L1.5 Accepted System Design Decisions

These are scoped superseding records used during execution when a human-accepted
decision temporarily overrides older conflicting L1 wording without rewriting
the canonical PRD / SA files in the same wave.

- `docs/01-decisions/SD-DP-20260422-001-phase1-entry-and-receipt-topology.md`
- `docs/01-decisions/SD-DP-20260422-002-identity-cutover-topology.md`
- `docs/01-decisions/SD-DP-20260422-003-design-truth-supersession-rule.md`
- `docs/01-decisions/SD-DP-20260429-001-plane-separation-auth-matrix.md`
- `docs/01-decisions/SD-DP-20260817-009-domain-event-contract-and-write-authority.md`
- `docs/01-decisions/SD-DP-20260817-010-state-models-conformance-resolution.md`
- `docs/01-decisions/SD-DP-20260819-011-canonical-single-source-rule.md`
- `docs/01-decisions/SD-DP-20260820-012-phase1-regulatory-output-scope.md`

A packet enters this layer only once a human has accepted it, which `SD-DP-20260422-003` makes the
precondition for superseding L1 wording. A packet still marked `proposed` or
`pending-human-acceptance` supersedes nothing, however well argued.

Optional future addition beyond the accepted packets above:

- if a dedicated system design file is introduced, add it explicitly here and update precedence notes in the same change

Dedicated system design supplement introduced for operational closeout:

- `docs/02-architecture/phase1-operational-system-design-blueprint-20260429.md`

### Continuous LLM Voice Customer Service Direction — 2026-12-07

- [User-confirmed direction and scoped supersession](docs/01-decisions/SD-DP-20261207-001-llm-voice-customer-service.md)
- [Complete target design and reading order](docs/02-architecture/target-voice-customer-service-architecture.md)
- [Code-backed inventory and selective refactoring](docs/03-runbooks/voice-architecture-inventory-and-selective-refactoring.md)
- [Acceptance design and evidence boundaries](docs/04-uat/target-voice-customer-service-acceptance.md)
- [Agent tasks, parallel dependencies and single-writer scopes](docs/03-runbooks/target-voice-customer-service-execution-tasks.md)
- [Task definitions, 19 tool owners, 53 inventory mappings and 86 acceptance owners](docs/03-runbooks/target-voice-customer-service-task-manifest.json)

The explicit user direction supersedes conflicting earlier voice scope and routing:
continuous native LLM tool use, broad customer service, semantic/autonomous human
handoff, mixed language, conversational geography, target-first design and selective
reuse with one production path. Detailed contracts in this packet are implementation
designs for review; their presence does not mean runtime implementation or deployment.
Old voice design/test records retain their historical scope, not authority to restore
a classifier, numeric menu or permanent compatibility engine.

The task packet defines 33 planned tasks using the existing supervisor lifecycle.
It does not create a second task board, change scheduling rules, or establish that
implementation has been registered, dispatched, accepted or deployed.

### Accepted Unattended Voice Booking Execution Supplement

- [Execution authority and scoped decisions](docs/01-decisions/SD-DP-20260906-013-unattended-voice-execution.md)
- [SA: requirements and business acceptance](docs/02-architecture/phase1-unattended-voice-booking-sa-20260906.md)
- [SD: technical states, interfaces and transaction rules](docs/02-architecture/phase1-unattended-voice-booking-sd-20260906.md)
- [Two-pass feasibility audit](docs/02-architecture/phase1-unattended-voice-booking-two-pass-audit-20260906.md)
- [Supervisor execution packet](docs/03-runbooks/unattended-voice-booking-execution-tasks-20260906.md)

The user authorized materialization and execution after the two-pass review.
The scoped decision establishes the v0.2 engineering baseline; live provider,
procurement, numeric operating thresholds and rollout evidence remain gated.
The versioned task manifest owns task definitions and traceability. The live
`ai-status.json` owns scheduling and completion; generated summaries mirror it.
AI handles normal bookings and humans handle exceptions. Accepted design does
not claim implemented or deployed capability.

### L2 Execution Rules

- `phase1_llm_dev_pack_extracted/phase1_llm_dev_pack/README.md`
- `phase1_llm_dev_pack_extracted/phase1_llm_dev_pack/00_source_of_truth_and_glossary.md`
- `phase1_llm_dev_pack_extracted/phase1_llm_dev_pack/01_decision_tables.md`
- `phase1_llm_dev_pack_extracted/phase1_llm_dev_pack/02_acceptance_scenarios_gherkin.md`
- `phase1_llm_dev_pack_extracted/phase1_llm_dev_pack/03_api_examples_and_error_contracts.md`
- `phase1_llm_dev_pack_extracted/phase1_llm_dev_pack/05_engineering_conventions_and_ai_dev_playbook.md`
- `phase1_db_migration_extracted/README.md`

## 3. Provisional Design Inputs

These files are intentionally editable and reviewable. They are inputs to consensus, not consensus itself.

- `TARGET_ARCHITECTURE.md`
- `ROADMAP.md`
- `DEVELOPMENT_WORKBREAKDOWN.md`
- `PHASE1_DECISION_LEDGER.md`
- `PHASE1_OPEN_QUESTIONS.md`
- `MULTI_LLM_CONSENSUS_WORKFLOW.md`
- `PHASE1_DISCUSSION_ASSIGNMENTS.md`
- `docs/02-architecture/consensus/phase1/*`

## 4. Precedence By Scope

### Collaboration and process state

1. latest explicit user instruction
2. `AI_COLLABORATION_GUIDE.md`
3. `ai-status.json`
4. `current-work.md`
5. `ai-activity-log.jsonl`

### Product semantics and business truth

1. latest explicit user instruction
2. accepted decision packets within their explicit scoped conflict area
3. `phase1_prd_detailed_v1.md`
4. `phase1_system_analysis_v1.md`
5. `phase1_service_contracts_v1.md`
6. `phase1_migration_plan_v1.md`
7. L2 execution-rule documents
8. OpenAPI examples, UI skeletons, generated artifacts, and local placeholders

### Design proposals before consensus

1. latest explicit user instruction
2. accepted consensus packet once it exists
3. current seed design docs

Important:

- a fact belongs in one canonical document; where two would carry it, one links to the
  other, and it is kept where it changes (`SD-DP-20260819-011`)
- provisional design docs must not override product truth
- accepted decision packets may temporarily supersede older L1 wording, but
  only within the scope they name explicitly
- extracted zip docs are now stable repo-local references and should be cited by path
- if a future system design file is added, it must be inserted explicitly rather than assumed

## 5. Stable Reference Locations

- Documentation index:
  - `docs/README.md`
- Current code-backed audit:
  - `docs/00-context/current-system-blueprint-alignment-audit-20260421.md`
- Cross-repo code-backed annex audit:
  - `docs/02-architecture/authority/rgx-010-tenant-commute-hub-authority-annex-audit-20260422.md`
- Core specs:
  - `phase1_system_analysis_v1.md`
  - `phase1_prd_detailed_v1.md`
  - `phase1_service_contracts_v1.md`
  - `phase1_migration_plan_v1.md`
- Accepted system-design decisions:
  - `docs/01-decisions/`
- Extracted execution pack:
  - `phase1_llm_dev_pack_extracted/phase1_llm_dev_pack/`
- Extracted DB bundle:
  - `phase1_db_migration_extracted/`
- Discussion workspace:
  - `docs/02-architecture/consensus/phase1/`

## 6. Controlled Sync Path

Use this chain whenever accepted supplements or design decisions need to turn
into backlog and later be reflected back into durable docs:

1. Product / design truth:
   - `phase1_system_analysis_v1.md`
   - `docs/02-architecture/phase1-operational-sa-gap-supplement-20260429.md`
   - `docs/02-architecture/phase1-role-scenario-and-negative-flow-matrix-20260430.md`
   - `docs/02-architecture/phase1-operational-complete-remediation-plan-20260430.md`
   - `docs/02-architecture/phase1-operational-system-design-blueprint-20260429.md`
   - `docs/02-architecture/stage1-dev-functional-completeness-gap-20260808.md`
   - `docs/02-architecture/stage1-5-identity-access-account-security-hardening-plan-20260801.md`
   - `docs/01-decisions/*`
2. Backlog materialization packet:
   - `docs/03-runbooks/phase1-operational-blueprint-execution-packet-20260429.md`
   - `docs/03-runbooks/stage1-dev-functional-completion-execution-tasks-20260808.md`
   - `docs/03-runbooks/stage1-5-identity-access-account-security-execution-tasks-20260801.md`
3. Live machine truth and human mirror:
   - `ai-status.json`
   - `current-work.md`
   - `docs/03-runbooks/execution-next-wave-task-board.md`
4. Code-backed confirmation and drift review:
   - `docs/00-context/current-system-blueprint-alignment-audit-20260421.md`
   - `docs/02-architecture/authority/rgx-010-tenant-commute-hub-authority-annex-audit-20260422.md`

Working rule:

- accepted decision or supplement changes should name the owning backlog family
- execution packets materialize that change into concrete task IDs and acceptance
- `ai-status.json` is the machine truth once tasks are opened
- code-backed audits are where implementation reality is written back for drift checks
- **execution tasks must not edit the L1 files in section 2.** `SD-DP-20260422-003` reserves L1
  rewrites for a controlled revision a human has accepted, so execution packets must not list an L1
  file under a task's owned artifacts. A wave that measures the distance between specification and
  implementation must not be able to close it by moving the specification

## 7. Working Rule

When two documents conflict:

1. pick the higher-precedence source for the relevant scope
2. cite the exact file and section
3. if an accepted decision packet already covers the conflict, follow it within scope and defer L1 edits to controlled design sync
4. otherwise record the conflict in the review round or open questions
5. do not convert the interpretation into implementation work until the consensus packet or the human resolves it
