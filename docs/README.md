# Documentation Index

This index groups the repo's active documentation into a few practical entry
points so the team can answer three different questions quickly:

1. What is the canonical blueprint?
2. What is the current code-backed system reality?
3. Which historical planning / review / closeout artifacts explain how we got here?

## Start Here

- [ChatGPT current progress verification and actual voice-call evidence — 2026-12-20](04-uat/project-progress-verification-20261220.md)
  Reconciles merged fixes, current product gaps, real call failures and missing
  post-fix acceptance; distinguishes product work from evidence-only candidates.
- [Supervisor continuation instructions and all 43 prior-work mappings — 2026-12-20](03-runbooks/project-supervisor-continuation-20261220.md)
  Retains C01–C16, original tasks and M0–M5; provides concrete changes, shared-file
  ownership, positive/negative acceptance and adoption readback.
  [Machine-readable supplement](03-runbooks/project-supervisor-continuation-20261220.json)
  is a specification, not another task board or automatic import payload.
- [Developer feedback and Supervisor adoption receipt template — 2026-12-20](04-uat/project-progress-feedback-20261220.md)
  Explicitly unfilled; no developer agreement, runtime dispatch or pass is fabricated.
- [Historical ChatGPT verification — 2026-12-16](04-uat/project-progress-verification-20261216.md)
  Retained for provenance; its old candidate failures are superseded by the
  explicit corrections in the current report.
- [Remediation work items V01–V18 (43 items) — 2026-12-15](03-runbooks/project-remediation-work-items-20261215.md)
  Detailed scopes, positive/negative acceptance and evidence for the 43 items the
  continuation documents above map from, including V15–V18 added by a later
  re-check. [Machine-readable supplement](03-runbooks/project-remediation-task-supplement-20261215.json)
  is a specification, not a second runtime task board.
- [Remediation verification and old-test mapping — 2026-12-15](04-uat/project-remediation-verification-20261215.md)
  Historical audit. The factory deletions it describes were merged through #4075
  and #4229; [old-test mapping](04-uat/voice-factory-cleanup-verification-20261215.md)
  records where each removed case is covered and which behaviors stay unfinished.
- [ChatGPT whole-project progress review — 2026-12-13](04-uat/project-progress-review-20261213.md)
  Historical source/PR/Actions snapshot with thirteen findings. The 2026-12-15
  verification above updates merged fixes and remaining work without rewriting
  this earlier evidence.
- [Team written feedback & task-board alignment — 2026-12-13](04-uat/project-progress-feedback-20261213.md)
  PRG-01–PRG-13 responses mapped to live board task IDs, current PRs/SHAs,
  GCP Vertex AI readiness notes, and R03 natural-recording-consent follow-up.
- [Project convergence and parallel execution plan — 2026-12-13](03-runbooks/project-convergence-plan-20261213.md)
  Earlier convergence plan, extended by the detailed 2026-12-15 work items;
  reuses existing tasks and product paths and prioritizes formal-caller fixes,
  a complete SIP/WAV booking journey, and version-aligned delivery evidence.
- [SIP/WAV simulation design, corrected 2026-12-13](02-architecture/voice-e2e-audio-simulation-harness-20261212.md)
  Extends canonical D0–D4 with an explicit audio/SIP profile; PSTN is not a
  prerequisite for the controlled technical booking loop.
- `docs/00-context/current-system-blueprint-alignment-audit-20260421.md`
  Code-first audit of current implementation vs. the full Phase 1 blueprint.
- `docs/03-runbooks/local-development.md`
  Active environment model for this repo: dedicated project `VM dev` plus
  protected shared `stage`.
  Machine-specific VM notes belong in the ignored `local-development.local.md`
  beside that runbook (generated locally, absent from a clean checkout).
  and broader local scratch belongs in `.local/`, both initialized by
  `./tools/local-development/init-local-workspace.sh`.
- `docs/03-runbooks/master-system-closeout-checklist.md`
  Current closeout definition for the whole system.
- `docs/02-architecture/stage1-dev-functional-completeness-gap-20260808.md`
  Current code/live-backed Stage 1 operation gap and minimum completion gates.
- `docs/03-runbooks/stage1-dev-functional-completion-execution-tasks-20260808.md`
  Supervisor-ready functional completion DAG with design and readback acceptance.
- `docs/03-runbooks/gap-p2s3-001-cloud-iap-checklist.md`
  Closeout runbook for the protected control-plane auth migration and its
  staged fallback policy.
- `docs/02-architecture/stage1-5-identity-access-account-security-hardening-plan-20260801.md`
  Code-backed production hardening authority for login, account lifecycle,
  RBAC, MFA, sessions, credentials, security events, incident response and UAT.
- `docs/03-runbooks/stage1-5-identity-access-account-security-execution-tasks-20260801.md`
  Supervisor-ready 36-task IAM/security dependency graph and release gates.

## Canonical Blueprint

These are the highest-value sources for intended product scope and delivery
order. They live at repo root, not under `docs/`.

- `phase1_prd_detailed_v1.md`
- `phase1_system_analysis_v1.md`
- `docs/02-architecture/phase1-operational-sa-gap-supplement-20260429.md`
- `docs/02-architecture/phase1-role-scenario-and-negative-flow-matrix-20260430.md`
- `docs/02-architecture/phase1-operational-complete-remediation-plan-20260430.md`
- `docs/02-architecture/phase1-operational-system-design-blueprint-20260429.md`
- `docs/02-architecture/stage1-dev-functional-completeness-gap-20260808.md`
- `docs/02-architecture/stage1-5-identity-access-account-security-hardening-plan-20260801.md`
- `phase1_service_contracts_v1.md`
- `phase1_migration_plan_v1.md`
- `phase1_llm_dev_pack_extracted/phase1_llm_dev_pack/`
- `phase1_db_migration_extracted/`

Supporting repo-local orientation:

- `docs/01-product/scope-phase1.md`
- `TARGET_ARCHITECTURE.md`
- `ROADMAP.md`
- `DEVELOPMENT_WORKBREAKDOWN.md`
- `CANONICAL_DOCUMENT_MAP.md`

## Continuous LLM Voice Customer Service — 2026-12-07

The user has confirmed the direction: one native voice LLM continuously understands
conversation and selects tools, including an explicit human handoff tool. Complete
the target design before inventorying existing code, reuse working capabilities,
and converge on one production path without permanent legacy compatibility routes.
These documents describe the target and code-backed gaps, not deployed capability.

- [Decision and scoped supersession](01-decisions/SD-DP-20261207-001-llm-voice-customer-service.md)
- [Target architecture, service scope and requirements](02-architecture/target-voice-customer-service-architecture.md)
- [Dialogue, tools, natural confirmation and human handoff](02-architecture/target-voice-dialogue-and-tool-contracts.md)
- [Mixed Mandarin/Taiwanese and conversational location resolution](02-architecture/target-voice-multilingual-and-conversational-geo.md)
- [Target acceptance and required evidence](04-uat/target-voice-customer-service-acceptance.md)
- [ChatGPT verification report, implementation completeness and CI evidence — 2026-12-08](04-uat/voice-llm-redesign-completion-audit-20261208.md)
- [Developer fixes, written disagreements and ChatGPT re-verification for F01–F14](04-uat/voice-llm-redesign-verification-feedback-20261208.md)
- [Existing architecture inventory and selective refactoring](03-runbooks/voice-architecture-inventory-and-selective-refactoring.md)
- [33 agent tasks, dependency graph, file ownership and parallel execution](03-runbooks/target-voice-customer-service-execution-tasks.md)
- [Machine-readable task definitions and complete ownership mappings](03-runbooks/target-voice-customer-service-task-manifest.json)

The execution packet is a committed task definition, not a live task-board snapshot.
It reuses the existing supervisor lifecycle and includes a bootstrap registration
task; this documentation update has not registered or dispatched implementation.

The earlier voice packets below remain historical engineering evidence. Conflicting
scope, classifier routing, numeric menus and single-task assumptions are superseded
within the scope of the new decision. Preserve applicable telephony, transaction,
authorization and audit foundations.

## Earlier Unattended Voice Booking Design

The user authorized supervisor-managed execution of the audited v0.2 design:
AI completes normal owned phone bookings and humans handle exceptions.
The scoped execution decision separates the engineering baseline from live
provider, procurement, operating thresholds and rollout acceptance gates.

- [Unattended Voice Booking SA](02-architecture/phase1-unattended-voice-booking-sa-20260906.md)
  Product flows, 32 requirements, language and service boundaries, human fallback,
  metrics, vendor comparison and 48 acceptance scenarios.
- [Unattended Voice Booking SD](02-architecture/phase1-unattended-voice-booking-sd-20260906.md)
  Telephony and speech architecture, confirmation evidence, durable transactions,
  APIs/data, recovery, operations, implementation packages and rollout validation.

- [Two-pass feasibility audit](02-architecture/phase1-unattended-voice-booking-two-pass-audit-20260906.md)
  Source-backed findings, corrections, scenario rechecks and remaining live gates.

- [Execution packet and task manifest](03-runbooks/unattended-voice-booking-execution-tasks-20260906.md)
  Runnable dependencies, agy/Claude implementation, Codex review, FR/AC traceability and live gates.
- [Scoped execution authority](01-decisions/SD-DP-20260906-013-unattended-voice-execution.md)
  User authorization and the boundary between engineering delivery and live opening.

## Accepted System Design Decisions

Use these when a scoped human-accepted decision temporarily supersedes older
L1 wording without rewriting the canonical PRD / SA in the same execution wave.

- `docs/01-decisions/SD-DP-20260422-001-phase1-entry-and-receipt-topology.md`
- `docs/01-decisions/SD-DP-20260422-002-identity-cutover-topology.md`
- `docs/01-decisions/SD-DP-20260422-003-design-truth-supersession-rule.md`
- `docs/01-decisions/SD-DP-20260429-001-plane-separation-auth-matrix.md`
- `docs/01-decisions/SD-DP-20260725-008-control-plane-proxy-scope-parity.md`

## Current System Truth

Use these when the question is about what is actually implemented and what
remains open now.

- `ai-status.json`
  Machine-readable task and closeout truth.
- `current-work.md`
  Generated human-readable mirror of `ai-status.json`.
- `docs/00-context/project-overview.md`
  Short repo posture summary.
- `docs/00-context/current-system-blueprint-alignment-audit-20260421.md`
  Code-verified alignment and residual gaps.
- `docs/02-architecture/authority/rgx-010-tenant-commute-hub-authority-annex-audit-20260422.md`
  Cross-repo code-backed annex audit capturing the historical workspace-vs-clean-clone split state, plus later addenda for the merged remote-baseline closeout.
- `docs/02-architecture/stage1-dev-functional-completeness-gap-20260808.md`
  Current Dev surface-by-surface functional status, confirmed gaps and completion gates.

## Runbooks, Rollout, and Evidence

- `docs/03-runbooks/local-development.md`
- `docs/03-runbooks/master-system-closeout-checklist.md`
- `docs/03-runbooks/cross-repo-gap-matrix-20260424.md`
- `docs/03-runbooks/execution-next-wave-task-board.md`
- `docs/03-runbooks/execution-mode-candidate-backlog.md`
- `docs/03-runbooks/phase1-operational-blueprint-execution-packet-20260429.md`
- `docs/03-runbooks/phase1-operational-remediation-execution-packet-20260430.md`
- `docs/03-runbooks/gap-p2s3-001-cloud-iap-checklist.md`
- `docs/03-runbooks/stage1-dev-functional-completion-execution-tasks-20260808.md`
- `docs/03-runbooks/stage1-5-identity-access-account-security-execution-tasks-20260801.md`
- `docs/03-runbooks/auth-plane-separation-matrix.md`
- `docs/03-runbooks/phase1-rollout.md`
- `docs/04-uat/phase1-uat-checklist.md`
- `docs/04-uat/phase1-uat-scenarios.md`
- `docs/04-uat/fbp-014a-e2e-matrix.md`

## Architecture, Authority, and Cross-Repo Topology

- `docs/02-architecture/repo-structure.md`
- `docs/02-architecture/tenant-commute-hub-boundary.md`
- `docs/02-architecture/authority/rgp-002-authority-map.md`
- `docs/02-architecture/authority/rgx-010-tenant-commute-hub-authority-annex-audit-20260422.md`
- `docs/02-architecture/authority/fbp-005-tenant-bff-parity-matrix.md`
- `docs/02-architecture/authority/fbp-006-tenant-commute-hub-cutover-spec.md`
- `docs/02-architecture/authority/fbp-007-tenant-portal-web-sunset.md`
- `docs/02-architecture/roadmap/fbp-015-deferred-scope-packet.md`

## Planning and Consensus Archives

These directories are historical decision trails. They are useful for context,
but they are not the current execution truth unless a later closeout/runbook
explicitly references them.

- `docs/02-architecture/consensus/phase1/`
- `docs/02-architecture/consensus/phase1-status-audit/`
- `docs/02-architecture/consensus/phase1-next-wave/`
- `docs/02-architecture/consensus/phase2-gap-reassessment-20260415/`
- `docs/02-architecture/consensus/phase2-full-blueprint-planning-20260415/`
- `docs/02-architecture/consensus/impl-gap-fix-planning-20260417/`
- `docs/02-architecture/consensus/gap-phase2-planning-20260417/`

## Development Feedback and Sidecars

Execution feedback and acceptance packets mostly live outside `docs/`.

- `support/sidecars/`
- `ai-activity-log.jsonl`

Use these when you need to understand reviewer findings, acceptance evidence,
handoff context, or why a task was reopened or classified a certain way.

## Decision-To-Backlog Sync Path

Use this path when a newly accepted supplement or decision needs to become
execution truth and later be checked back against code:

1. Source truth and accepted design:
   - `phase1_system_analysis_v1.md`
   - `docs/02-architecture/phase1-operational-sa-gap-supplement-20260429.md`
   - `docs/02-architecture/phase1-role-scenario-and-negative-flow-matrix-20260430.md`
   - `docs/02-architecture/phase1-operational-complete-remediation-plan-20260430.md`
   - `docs/02-architecture/phase1-operational-system-design-blueprint-20260429.md`
   - `docs/02-architecture/stage1-dev-functional-completeness-gap-20260808.md`
   - `docs/02-architecture/stage1-5-identity-access-account-security-hardening-plan-20260801.md`
   - `docs/01-decisions/`
2. Backlog materialization:
   - `docs/03-runbooks/phase1-operational-blueprint-execution-packet-20260429.md`
   - `docs/03-runbooks/stage1-dev-functional-completion-execution-tasks-20260808.md`
   - `docs/03-runbooks/stage1-5-identity-access-account-security-execution-tasks-20260801.md`
3. Live task truth:
   - `ai-status.json`
   - `current-work.md`
   - `docs/03-runbooks/execution-next-wave-task-board.md`
4. Code-backed drift confirmation:
   - `docs/00-context/current-system-blueprint-alignment-audit-20260421.md`
   - `docs/02-architecture/authority/rgx-010-tenant-commute-hub-authority-annex-audit-20260422.md`
5. Single-entry orientation:
   - `CANONICAL_DOCUMENT_MAP.md`

## Reading Order by Question

- "What should exist?"  
  Read the root `phase1_*` blueprint files first.
- "What exists in code today?"  
  Read `docs/00-context/current-system-blueprint-alignment-audit-20260421.md`,
  then confirm against `apps/*` and `apps/api/src/modules/*`.
- "What is still blocking closeout?"  
  Read `ai-status.json`, `current-work.md`, and
  `docs/02-architecture/stage1-dev-functional-completeness-gap-20260808.md`.
- "Why was a planning or topology decision made?"  
  Read the relevant directory under `docs/02-architecture/consensus/`.
