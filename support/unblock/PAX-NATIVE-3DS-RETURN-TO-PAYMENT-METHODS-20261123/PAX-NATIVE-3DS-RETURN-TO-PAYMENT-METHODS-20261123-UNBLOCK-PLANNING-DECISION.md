# PAX native 3DS return-to-payment-methods — planning disposition

Task: `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-UNBLOCK-PLANNING-DECISION`

Parent: `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123`

Owner/reviewer: Claude/Gemini2 (this helper); parent remains Claude/Codex2.

Readback date: 2026-12-09 UTC.

## Decision and boundary

There is no missing payment/contract product choice to invent. The parent has
a merged, CI-green implementation at its final head, and a Codex2 approval
that is bound to the earlier reviewed SHA `2231e2c3b7` rather than the merged
head `886eb4191` (see "Verified implementation and publication identity"
below), plus two outstanding external/procedural prerequisites — none of
which is a product decision this helper can resolve. Disposition:
**explicit follow-up**, not a scope cut. Retain the
existing contract, the existing `required_acceptance` key and the parent's
`blocked` status. No acceptance waiver, scope reduction, new provider, routing
scheme change or product-code change is approved by this helper.

The existing required key remains:
`native_payment_browser_can_return_after_verified_ecpay_order_result_and_read_actual_owner_methods`.
Neither this helper's document, nor any prior CI/review pass, independently
satisfies it.

## Verified implementation and publication identity

| Item | Evidence and interpretation |
| --- | --- |
| Published parent | [PR #3399](https://github.com/ajoe734/drts-fleet-platform/pull/3399), state `MERGED` 2026-11-24T16:04:05Z, head `886eb4191410a4ca6f4688f736402fe6bb9d16e8`, merge commit `06a099d53284f5c22e396bfb96d935bbe6da274e`. `gh pr view 3399` confirms (`.local/pax-native-3ds-payment-methods-planning-20261209/pr-3399-readback.json`). |
| Ancestry | `git merge-base --is-ancestor 06a099d53284f5c22e396bfb96d935bbe6da274e origin/dev` exits 0 against origin/dev tip `2cbc33560966871bcdb1e38f904ef737bb4f55c7` (fetched 2026-12-09). |
| CI on final head | All checks on runs `45416094707` and `45416095783` are `COMPLETED` with conclusion `SUCCESS` or `SKIPPED` only — no `FAILURE` — including i18n-guard, Product fast checks, cross-surface-e2e, integration, e2e, lint, typecheck, build, Unit tests shards 1-4. |
| Stored bus record (stale) | Task slice currently stores `candidate_sha`/`reviewed_sha`/`ci_sha`=`2231e2c3b78798f620d2e9ac5991c52f31682815` and `ci_status: failure`, `ci_run_url` pointing at a run on that earlier SHA. These predate the final merged head and are out of date (the failure was a since-fixed i18n-guard violation on the pre-fix SHA; the fix landed as `97f04db505e04fb5a68256f7db37d77c270d2d00`, an ancestor of the final merged head). |
| Review chain | Codex2 `REOPEN` on `fe365a142a` (F1/F2 Next page-contract violations) → Gemini2 repair → Codex2 `APPROVE` on `2231e2c3b7` (generation `03ebe1bb4dfe45c1817fe4ba9430294c`). That approval is bound to `2231e2c3b7`, not to the final merged head. |

## Why the bus record cannot simply be corrected by this helper

The 2026-12-05 diff readback (`.local/supervisor-monitor-20261202/20261205-pax-3ds-3399-final-merged-head-review-gap.json`) shows the final merged head differs from the Codex2-approved `2231e2c3b7` by more than the narrowly-scoped i18n extraction:

```
"changed_scoped_paths_after_recorded_review": [
  "apps/passenger-app-web/components/payment/payment-methods-screen.tsx",
  "apps/passenger-app-web/lib/payment/translations.ts",
  "apps/passenger-app/app/+native-intent.ts",
  "apps/passenger-app/tests/unit/payment-bootstrap-flow-20261107/native-payment-bootstrap-flow.test.tsx",
  "tests/unit/pax-web-payment-ui-20261009/native-payment-return.test.tsx"
]
```

`payment-methods-screen.tsx` and `+native-intent.ts` are in-scope product
files (native routing / payment-methods screen), not pure translation
extraction. §0.7 of `AI_COLLABORATION_GUIDE.md` requires CI/reviewer
conclusions to correspond to the exact candidate; a worker's own diff read is
not a substitute for the reviewer's independent sign-off on the exact final
head. Therefore this helper does **not** attempt to write `candidate_sha`,
`reviewed_sha` or `ci_status` on the parent itself — that would misrepresent
an un-reviewed head as reviewed. The correct next actor is Codex2, reviewing
the exact final head `886eb4191410a4ca6f4688f736402fe6bb9d16e8`.

## The second open item: required-acceptance device/Stage evidence

Independently of (A), the parent's own acceptance text requires real-device
and ECPay Stage end-to-end evidence, assigned to "the original release
controller" after merge. This VM/worker role cannot produce it: no physical
device, no ECPay Stage access, and per `AGENTS.md` ("Deployment scope and VM
restriction") this VM must not start product development servers, preview or
browser test servers, or Docker Compose infrastructure. This is unchanged
from the prior owner rounds' findings
(`.local/completion-20261129/pax-native-3ds-reconciliation.json`); this
helper does not reopen or re-attempt that investigation, it only confirms
routing.

No waiver of this required-acceptance key is assumed or requested. The
precedent for treating comparable external-authority gaps (device/PSP Stage,
legal issuer qualification) as pre-launch conditions outside a task's
acceptance (`project-e04-issuer-psp-are-prelaunch-conditions`) explicitly
requires a fresh, explicit user confirmation before reuse on a new task; none
has been sought or given here, so the parent's acceptance text is left
unchanged.

## Concrete next step

1. **Codex2** reviews the exact final head `886eb4191410a4ca6f4688f736402fe6bb9d16e8` (not `2231e2c3b7`), focused on the five changed files listed above. The actual post-`2231e2c3b7` product diff (`git diff 2231e2c3b7..886eb4191`) is: in `+native-intent.ts`, the cold-start return route changes from always returning `path` on `initial` to `initial ? "/" : ""` for the native payment-return URI, so a cold-started app opens normally instead of staying on the system path; in `payment-methods-screen.tsx`, the previously synchronous `ecpayReturnStatus` computation (already present in `2231e2c3b7`) becomes `useState` populated by a post-mount `useEffect` (first client render must match the server, which cannot see the query), a new `readReturnStatus()` helper re-reads the status synchronously for the two `identityFence` call sites, and `setEcpayReturnStatus(null)` is called on subsequent bind/delete actions so the prior return notice does not describe the new attempt — this is a return-routing and notice-lifecycle fix, not a "status injection" (that computed value already existed in `2231e2c3b7`). Per `skills/candidate-lifecycle.md:17-18`, Codex2's `approve` only records `REVIEWED_SHA` matching `CANDIDATE_SHA`; it does not itself write `candidate_sha`/`ci_status`/`ci_run_url` on the parent. Reconciling those stale bus fields to the final head and its green CI runs needs Supervisor/GitHub-bus coordination alongside, not instead of, Codex2's independent source review.
2. **Original release controller**, coordinated by Supervisor, continues to hold the real-device + ECPay Stage end-to-end evidence for the `required_acceptance` key; no new work is dispatched to an owner for this.
3. Parent stays `blocked`, `waiting_for: Codex2`, until (1) lands; it stays blocked on acceptance pending (2) even after (1) lands.

No product/dev/preview/browser/E2E/Compose service was started on this VM.
No source code was changed by this helper.

## Guarded parent writes (confirmed denied)

This dispatched helper (`ORCH_DISPATCH_ROLE=owner`, `ORCH_RUN_ID=claude-20261209T233828Z-611e85b5`) cannot write the parent task directly. Two attempts via the release `ai_status.py note` path on the parent task id were denied before execution by the orchestrator approval broker — one as a placeholder-content probe, one with the full real disposition text above — both citing the write as a canonical parent-task mutation outside this dispatch's allow envelope. Full detail: `.local/pax-native-3ds-payment-methods-planning-20261209/guarded-writes.json`. Per `project-unblock-task-self-inflicted-supersession-loop`, this helper does not retry a third time; the exact `resolved_parent_status`/`resolved_parent_waiting_for`/`resolved_parent_next` payload for a genuine Supervisor-privileged session to apply is recorded at `.local/pax-native-3ds-payment-methods-planning-20261209/supervisor-request.json`, matching the pattern already used on the sibling helper `PAX-NATIVE-GOOGLE-REGISTERED-LOGIN-RETURN-20261123-UNBLOCK-PLANNING-DECISION`.

```bash
RELEASE=/home/lupin/workspace/drts-fleet-platform/.artifacts/releases/orchestrator-6504dbd2211f
CLI="$RELEASE/tools/development-orchestrator/bin/ai-status.sh"
REQUEST=/home/lupin/workspace/drts-fleet-platform/.local/pax-native-3ds-payment-methods-planning-20261209/supervisor-request.json
PARENT=PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123
HELPER=PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123-UNBLOCK-PLANNING-DECISION
"$CLI" show "$PARENT"
"$CLI" show "$HELPER"
TASK_METADATA_JSON=$(jq -c '.helper_metadata' "$REQUEST") \
  AI_NAME=Supervisor "$CLI" assign "$HELPER" Claude Gemini2
AI_NAME=Supervisor "$CLI" note "$PARENT" "$(jq -r '.parent_next' "$REQUEST")"
"$CLI" show "$PARENT" | jq '{id,status,next,waiting_for,candidate_sha,reviewed_sha,ci_sha}'
"$CLI" show "$HELPER" | jq '{id,status,resolved_parent_status,resolved_parent_waiting_for,resolved_parent_next}'
```

Re-read both tasks first; if status, evidence or roles have advanced since
2026-12-09, reconcile instead of replaying this snapshot verbatim.

## §0.7 finding and acceptance evidence

| Finding / acceptance | Source and disposition | Before → this round | Verification and evidence | Still pending |
| --- | --- | --- | --- | --- |
| Resolve/route missing product or contract decision; record decision | No competing product decision found; explicit routing of (A) stale bus record and (B) device/Stage evidence | Generic planning label → explicit routing with named next actors | `pr-3399-readback.json`, `20261205-pax-3ds-3399-final-merged-head-review-gap.json`, `pax-native-3ds-reconciliation.json` | None — this is a document-only helper, no behavioral change to reproduce |
| Scope cut or explicit follow-up | Concrete next steps 1–3 above | No scope cut; required_acceptance key and blocked status retained | Cross-checked parent slice, PR #3399, CI rollup, diff-gap readback | Actual Codex2 exact-head review and device/Stage receipts remain external |
| Update parent with concrete next; safe helper disposition | Guarded writes above + Supervisor request | Two denials, no parent/canonical state mutated; this round fixed the `resolved_parent_next` placeholder (F2) | `guarded-writes.json`, `supervisor-request.json` | **Not satisfied:** a genuine Supervisor session must persist both writes and this helper (or its successor) must read them back; per F1 this helper is held via `system-block` rather than re-handed off to review in the interim |
| Task-scoped commit/push/PR evidence | This document and `supervisor-request.json` on the assigned branch/worktree | Anchor/ordinary push this round; no new `handoff` to Gemini2 per F1 | Commit SHA on `claude/pax-native-3ds-return-to-payment-methods-20261123-unblock-planning-decision` | Review/CI/merge intentionally deferred until Supervisor persists `resolved_parent_*` (F1) |
| Parent required acceptance | Parent's existing source, CI and review history | Preserved unchanged; no acceptance credit claimed by this helper | Items above | **Not satisfied:** real device + ECPay Stage evidence remains external |

`.local/pax-native-3ds-payment-methods-planning-20261209/source-inventory.json`
records hashes and sizes of referenced existing parent evidence; none of it is
copied, per the disk-space rule in `AGENTS.md`.

## 2026-12-10 reviewer reopen (Gemini2) — fixes in this round

Gemini2 verified the prior round's core disposition (PR #3399 merged head,
CI-green, 13/13 source-inventory hashes, no scope cut/waiver) but reopened for
three concrete defects, fixed here:

| Finding | What was wrong | Fix applied |
| --- | --- | --- |
| F1 (P0) — pre-merge `resolved_parent_*` metadata missing | Merging this helper without `resolved_parent_status` defaults the parent to `todo` (`ai_status.py:1173-1176,1203-1254`), overwriting `blocked`/`waiting_for=Codex2`; `github_bus.py:578-611` could create/ready a PR and auto-merge before Supervisor persists metadata | No re-`handoff` to review this round. This helper is held `blocked` via `system-block` below until a genuine Supervisor session runs the "Guarded parent writes" commands and this owner reads both tasks back |
| F2 (P1) — literal placeholder in `supervisor-request.json` | `.local/pax-native-3ds-payment-methods-planning-20261209/supervisor-request.json:8` had the literal string `"<same exact parent_next string above>"` for `resolved_parent_next`, which the documented Supervisor command would have persisted verbatim onto the parent's `next` | `helper_metadata.resolved_parent_next` now set to the full `parent_next` string via `jq '.helper_metadata.resolved_parent_next = .parent_next'`; verified `jq -e '.helper_metadata.resolved_parent_next == .parent_next'` → `true` (1,771 chars, within the 4,000-char handoff limit) |
| F3 (P2) — factual inaccuracies | (1) "approved, merged, CI-green implementation" did not flag that Codex2's approval is bound to `2231e2c3b7`, not the merged head; (2) "payment-methods screen status injection" mischaracterized the diff (that computed value already existed in `2231e2c3b7`); (3) said Codex2 "updates `candidate_sha`/`ci_status`/`ci_run_url`" when `approve` only records `REVIEWED_SHA` (`skills/candidate-lifecycle.md:17-18`) | Corrected the "Decision and boundary" section and step 1 of "Concrete next step" above with the actual `git diff 2231e2c3b7..886eb4191` content (cold-start routing in `+native-intent.ts`; `useState`/`useEffect` + `readReturnStatus()` + `setEcpayReturnStatus(null)` on bind/delete in `payment-methods-screen.tsx`) and clarified that bus-field reconciliation needs Supervisor/bus coordination alongside, not instead of, Codex2's review |

No source file was edited; no product/dev/preview/browser/E2E/Compose
service was started on this VM. Diff verification command used:
`git diff 2231e2c3b78798f620d2e9ac5991c52f31682815 886eb4191410a4ca6f4688f736402fe6bb9d16e8 -- apps/passenger-app/app/+native-intent.ts apps/passenger-app-web/components/payment/payment-methods-screen.tsx`.
