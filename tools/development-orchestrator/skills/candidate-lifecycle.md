# Candidate Lifecycle

The status transaction is the only lifecycle authority:

`backlog/todo -> in_progress -> review -> integrating -> acceptance -> done`

The supervisor automatically migrates older task records once before it can
dispatch them. Do not repair legacy lifecycle fields manually.

Owners, reviewers and Supervisor must apply the delivery-quality and repeated
rework rules in [AI Collaboration Guide §0.7](../../../AI_COLLABORATION_GUIDE.md#07-交付品質與退修規範).
Keep finding-level verification evidence in the existing task artifact and
reference it at handoff; use the lifecycle below without extra transitions.

1. The owner works on its task branch and may push checkpoint commits. Checkpoints are recoverability evidence, not review candidates. Open the PR as a draft (`gh pr create --draft --base dev`): a draft runs fast checks only, reported under non-required names (`Commit trailers (draft fast check)`, `Runtime mirror guard (draft fast check)`, `Smoke acceptance (draft fast check)`, and `ci-integ (draft checkpoint)`), which are not candidate evidence.
2. The owner runs scoped verification, pushes the final branch head, then records `CANDIDATE_SHA` and `CANDIDATE_BRANCH` with `ai-status.sh handoff`. Keep the PR as a draft during review; do not run `gh pr ready` yourself, and do not wait for full CI before handoff. For high-risk changes that merit full CI before review, trigger both workflows manually on the pushed `dev` candidate branch with the exact `CANDIDATE_SHA` and `base_ref=dev`:
   `gh workflow run ci.yml --ref <branch> -f base_ref=dev -f expected_sha=<CANDIDATE_SHA>` and `gh workflow run ci-integ.yml --ref <branch> -f ref=<CANDIDATE_SHA>`.
   Manual `workflow_dispatch` runs validate commit trailers, canonical consistency, and runtime mirrors against `origin/dev`, verify `expected_sha`/`ref` matches `github.sha`, and run the applicable full suite including isolated PostGIS `voice-audio-d1` when `tests/e2e/voice-audio/api-db` is present. They never relax commit trailers and never substitute for the post-approval `pull_request` required checks.
3. The reviewer checks that exact SHA without waiting for full CI. Reviewers do not edit, commit, push, amend, rebase, or change the candidate branch. Approval records `REVIEWED_SHA`, which must exactly equal `CANDIDATE_SHA`. Only after this same-SHA approval does the GitHub bus post a SHA-bound approval attestation comment (`<!-- pantheon-full-ci-approval pr=<N> sha=<SHA> -->`) and mark the draft PR ready (`gh pr ready`), starting one full CI run (including the four `ui-*-e2e` jobs with no second environment wait on updated workflows). Both `ci.yml` and `ci-integ.yml` evaluate their approval gate before checkout/tests and verify same-SHA approval on `dev` `ready_for_review` against a shared cutoff (`min(github.event.pull_request.updated_at, current_run.created_at)` on attempt 1, `current_run.run_started_at` on `run_attempt >= 2` when valid or unbounded for late approval with no revocation) — a trusted `APPROVED` review with `submitted_at <= cutoff` on that exact head with no active `CHANGES_REQUESTED` or later dismissal/revocation, the latest trusted matching bus attestation comment with `created_at`/`updated_at <= cutoff` on a same-repo PR, plus sibling authorization when the sibling workflow's gate job (`Change scope` or `candidate`) is `completed/success`, it already has non-skipped full-CI jobs, and same-SHA approval is currently active without revocation. For compatibility with the older installed orchestrator release (which promotes at handoff and calls `release_ui_e2e()` on `ui-e2e-after-approval` after local `ai-status.sh approve`, without posting a GitHub review or attestation comment), `ci-integ.yml` holds unapproved ready same-repo `dev` PR events on a read-only same-run `approval-bridge` job (`environment: ui-e2e-after-approval`, zero PR draft mutation and no `pull-requests: write`). Once released, `verify-bridge` strictly verifies live PR identity (`open`, non-draft, `base=dev`, matching head SHA/branch/same-repo), no `CHANGES_REQUESTED` or revocation marker, non-superseded run, valid `ui-e2e-after-approval` deployment approval, and (when no explicit same-SHA approval exists) exact `Released by the GitHub bus for <TASK_ID>` comment matching the PR's `[ReviewBus]` task ID plus unapproved CI-recovery guards (current and matching PR runs at `run_attempt == 1` with zero failure conclusions at run/job level, and no open `[OpsBus] <TASK_ID>` issue). When `verify-bridge` succeeds, it emits `run_full_ci=true` and `approval_verified=true` so all heavy `ci-integ` jobs and the `ci-integ` aggregate continue inside that exact same run, and `sync-sibling-full-ci` (`needs: [candidate, approval-bridge]`) runs alongside them to coordinate `ci.yml` once (letting an attempt-1 sibling whose gate job has not started yet read the completed bridge, polling an in-progress gate for a bounded ~300s budget within the 10-minute job timeout and failing loud if still unclassified, or cancelling and issuing a single `/rerun` if the sibling ran draft-only — never resending once `run_attempt >= 2`). `ci.yml` `scope` authorizes `bridge_approved` using the same strict live-PR, approval, revocation, supersession, and CI-recovery checks (allowing attempt 2 only if attempt 1 concluded `success`/`cancelled` with zero failed jobs) on both `ready_for_review` and non-`ready_for_review` ready same-repo `dev` PR events so each workflow runs full CI once under exact required check names. A confirmed unapproved `ready_for_review` on a fork PR runs fast checks only under draft-only names. Transient `gh api` query errors in the approval gate fail the gate job explicitly (`exit 1`) rather than emitting draft-only success; static pre-approval PR events (`draft == true`, `dev` PR with `action != 'ready_for_review'` and no `run_full_ci=true`, or `dev` `ready_for_review` where the gate succeeded with `run_full_ci=false` and `approval-bridge` has not output `run_full_ci=true`) report draft-only names and skip on `cancelled()` without burning runners, while gate failure/cancellation, full-CI runs, `main` PR, `push`, `workflow_dispatch`, and bridge-authorized runs remain fail-closed on `cancelled()` and non-cancelled bridge failures still execute `Aggregate` and fail loud (and `_draft_checkpoint_run_ids` never drops a run carrying a non-skipped transition bridge check). In `latest_workflow_checks` (and `github_job_reconciliation`), a newer same-context `pull_request` draft/bridge run supersedes an earlier `completed/cancelled` run that produced zero jobs or only failed due to a cancelled gate cascade, without ever masking an earlier genuine full-CI failure. The bus waits for an in-flight gate-only `run_attempt == 1` failure to settle before recovering it with a single bounded `rerun-failed-jobs` on only the failed workflow run (without re-running the completed sibling workflow). If read-after-write lag causes one workflow to emit draft-only checks on an approved post-trigger ready PR, the bus recovers only the draft-only workflow run once via `/rerun` (cancelling a waiting `approval-bridge` draft run first without approving the bridge or re-running the completed sibling). In `release_ui_e2e`, the updated bus skips any run with a non-skipped `Await local approval (transition bridge)` job (only releasing legacy `ui-*-e2e` waits on older workflows after approval), waits if `changes` has not completed `SUCCESS`, and fails closed on draft/bridge/malformed `/jobs` responses.
4. The GitHub bus records CI and merge only when the PR head is the same candidate SHA, matches the PR, expected target base branch (`baseRefName == "dev"` for `dev` tasks across outbound sync, reconciliation, and final auto-merge readback; a mismatched or unconfirmed base never readies, merges, or records `dev` CI/merge evidence), and expected workflows, and all four required dev checks (`Commit trailers`, `Runtime mirror guard`, `Smoke acceptance`, `ci-integ`) report explicit `COMPLETED`/`SUCCESS` from runs not already observed prior to approval triggering full CI — including on `dev` `MERGED` readbacks, which never infer CI success or record `merge_sha` from the merged state alone. A reviewer `reopen` or a push after approval invalidates prior review/CI evidence, returns the task to `in_progress`, posts a revocation comment when a prior attestation was issued (`<!-- pantheon-full-ci-revoked pr=<N> sha=<SHA> -->`), and converts the PR back to draft (`gh pr ready <num> --undo`) until a fresh handoff and same-SHA approval promote it again. On `dev` PRs, draft PRs and unapproved events without a verified transition bridge run fast checks only under draft-only check names; the updated bus converts unapproved ready PRs back to draft and keeps single-side old-bus rework/reopen/opened flows deadlock-free once approved. If an approved ready `dev` PR still observes only draft PR checks (e.g. approval arrived before fast checks appeared), the bus cycles it draft->ready at most once without cancelling an in-flight genuine full PR run. Non-PR runs (`push` and `workflow_dispatch`) isolate their top-level concurrency group by `github.run_id` so consecutive pushes or manual evidence runs never cancel or replace one another (while shared-dev mutating jobs keep their dedicated `cancel-in-progress: false` groups).
5. A merged task with `required_acceptance` enters `acceptance`; record each required key through `record-acceptance`. Tasks with no outstanding acceptance evidence become `done` automatically after the same-SHA merge.

After a reviewer `reopen`, read every finding, fix them all locally, run the related tests, then push once and hand off. Do not push finding by finding. The exceptions are in [`worker-anchor-commit.md`](worker-anchor-commit.md), step 6.

Never call `done` directly. Never use branch-only, a merged commit message, or a stale CI run as a substitute for candidate evidence.

For a failed source candidate, verify the PR head and the failure before choosing a route.

- For a confirmed upstream fix already tracked by an unfinished implementation task, use
  `ai-status.sh progress <id> "<evidence>" --wait-for-task <upstream-id> [<another-id> ...]`.
  This adds ordinary dependencies and keeps the failed CI evidence. When they finish, the owner
  verifies the candidate again. Do this before calling `start`, which clears the original handoff.
- For a rerun of an unapproved candidate where CI is the only obstacle, use
  `ai-status.sh blocker <id> "<evidence>" <reviewer> --candidate-ci`. Use the assigned reviewer's
  actual agent name. The Chair must verify the same PR, branch, SHA, generation, original handoff
  and successful runs of the candidate's own workflows. Actions must associate the successful
  recovery evidence with that PR. The Chair's reserved review slots use the same CI criterion,
  and apply checks it again against GitHub. During a temporary merge conflict the task stays
  blocked, its reserved slot eligibility is withdrawn, and the bus keeps observing the same
  handoff. Every new open blocker on this route must explicitly identify the same CI candidate.
  The historical single untyped blocker remains eligible for explicit review. Recovery returns
  the candidate for independent review and grants no approval.
- For missing write access or a different blocker, use a normal `blocker` with the exact files
  and evidence. The task stays blocked on that issue after candidate CI recovers. Never infer
  dependencies from status text. Three consecutive progress reports
  with unchanged task state surface the wait for Chair review without granting extra access.

During `acceptance` or after `done`, owner `progress` reports behave as `note`:
they update the message while preserving the candidate, review, CI, merge,
acceptance evidence and outstanding gates. `start` rejects those states so a
stale owner dispatch cannot silently reopen completed implementation. Use
`record-acceptance` to record verified gates; if code changes are required, ask
the reviewer to explicitly `reopen` the candidate before starting implementation.
Only the assigned reviewer may `reopen` from `acceptance` or `done`; an owner
attempt is rejected without changing state or recording a log entry. Other
implementation states retain the existing owner/reviewer reopen permissions.

When acceptance findings need the original reviewer to decide, the owner,
assigned reviewer or Supervisor can request that decision through the normal
status CLI. This records routing metadata only; it does not reopen source,
approve a candidate or grant acceptance credit. Scope is merged canonical
`acceptance` tasks with matching candidate/review/green CI and a merge SHA.

1. Read the single task using `show`. Set `ACCEPTANCE_REVIEW_SNAPSHOT_JSON`
   to a JSON object containing exactly `task_id`, `candidate_sha`,
   `candidate_generation`, `reviewed_sha`, `merge_sha`, and `reviewer` from
   that task. Use the full frozen SHAs and current assigned reviewer.
2. With your actual `AI_NAME`, run
   `request-acceptance-review <task-id> <reason> <evidence-ref>`. A second
   valid pending request is rejected. Stale metadata may be replaced only
   with a new exact current snapshot through this transaction; prior requests
   remain in the append-only log. No task status, roles, dependencies, CI,
   merge or acceptance evidence changes.
3. Normal dispatch routes the same original task through `review_ready_dispatch`
   to its current reviewer in a detached candidate workspace. It waits for any
   active/pending original-task worker, retains eligibility and dependency/
   external gates, and rejects stale queued requests and retries. Reviewers
   remain read-only: do not edit, commit, push or change branches.
4. The reviewer reads the request evidence and keeps the dispatched task/role/
   candidate fence intact. For a decision set the exact snapshot above and
   `ACCEPTANCE_REVIEW_REQUEST_ID` to the pending `request_id` supplied in the
   prompt. Source repair uses existing `reopen <task-id> <findings>`, which
   consumes the request and clears candidate/acceptance evidence under the
   existing contract. A dispatched worker must have the actual reviewer role
   and `AI_NAME` matching its dispatched agent to consume a pending request
   through reopen; owner dispatch cannot claim the reviewer identity. Genuine
   unfenced reviewer decisions and nonacceptance reopen permissions retain
   their existing behavior. If no repair is needed, use
   `decline-acceptance-review <task-id> <request-id> <reason>`; it resolves only
   routing metadata and restores ordinary acceptance-owner routing. Owners and
   Supervisor cannot decline or substitute for the reviewer decision.

Invalid/stale pending requests hold dispatch closed; never change task status,
global `review_statuses`, or another worker's task/fence to route a review.
Requests and decisions are recorded in the existing append-only activity log.
`done` reopen permissions and all review/CI/merge/acceptance gates stay intact.

For an unblock helper, completing the helper does not erase later parent
blockers. If a planning or recovery delivery leaves routing or implementation
work outstanding, record `resolved_parent_status: blocked`,
`resolved_parent_next` and `resolved_parent_waiting_for` through canonical task
metadata before merge. The merge transaction preserves that disposition and
records `resolved_parent_at`; it must not silently replace it with `todo`.

A helper-backed `resume-blocked` must name a completed helper for that parent,
with a resumable disposition and no open parent blocker newer than its
resolution. Legacy helpers without a valid `resolved_parent_at` remain held;
mutable `last_update` is never completion evidence. Updating a note or progress
does not renew resolution evidence. The chair keeps
such held parents visible as `wait_for_parent_resolution`, without repeatedly
dispatching their owners or creating the same helper. After actually resolving
the remaining blocker, Supervisor can explicitly resume the parent with the
new evidence and without claiming the old helper resolved it.
