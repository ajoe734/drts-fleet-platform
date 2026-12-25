# Branch Strategy — nightly publish + hourly promote (v4)

**Status:** Adopted 2026-05-17  
**Owner:** Release engineering  
**Terminology:** "dev VM" below means the shared GCP Cloud Run dev
deployment target that `deploy-dev.yml` rolls — see the workflow table's
entry for `deploy-dev.yml` ("deploy to dev GCP — this is what makes dev VM
roll"). It is not the local/orchestrator working machine agents operate on;
that machine has its own, stricter VM restriction (no product dev servers,
no Docker Compose infra, no browser/E2E runners — see `AGENTS.md`) that this
document does not override.
**Supersedes:** v3 (per-merge prod-\* tags). v3 tagged every dev merge → tag pollution + dev VM thrashing. v4 cuts an **immutable nightly publish snapshot** that dev VM deploys to, then **hourly auto-promotes** to master with a `prod/v<date>` tag.

---

## 1. Why v4

In v3, every dev merge auto-published to main and produced a `prod-*` tag. Two problems:

- **Tag pollution.** 30 AI merges/hour × 24h = 720 tags/day. Git tag list becomes a SHA wall.
- **dev VM instability.** dev VM = dev branch HEAD meant the environment shifted under testers mid-test.

v4 decouples three rhythms:

- AI cadence (continuous, per-PR merge to `dev`)
- dev VM cadence (1 / day, at nightly publish cut)
- prod-candidate cadence (≤ 1 / hour, hourly promote of latest stable publish)

You get a stable dev VM, a small list of meaningful tags, and a clear "which version is in which environment".

---

## 2. The model

```
  AI agents + humans → feat/codex/claude/gemini → PR to dev (3 CI gates, 0 reviewers)
                                                       │ auto-merge
                                                       ▼
                                                      dev
                                                 (continuous,
                                                  ci-integ on push)
                                                       │
                                                       │ 03:00 UTC nightly-publish.yml
                                                       │  ─ take newest dev commit with green ci-integ
                                                       │  ─ require content delta vs last publish
                                                       │  ─ cut snapshot
                                                       ▼
                                            publish/v2026.05.18.0   (immutable branch)
                                             + tag release/v2026.05.18.0
                                                       │
                                              push event → Deploy — Dev
                                                       ▼
                                              dev GCP env now on v2026.05.18.0
                                              (stable for ~24h)
                                                       │
                                                       │ hourly-promote.yml (right after a green dev deploy
                                                       │   of the latest publish; ~15 past every hour as fallback)
                                                       │  ─ pick latest publish/v*
                                                       │  ─ require ≥30 min soak time
                                                       │  ─ require no open issue labeled regression:v<date>
                                                       │  ─ require main does not already contain it
                                                       ▼
                                            auto-PR  publish/v<date> → main  (auto-merge, 3 gates)
                                                       │ on merge
                                                       ▼
                                                     main
                                                       │ tag-on-merge job
                                                       ▼
                                              tag prod/v2026.05.18.0
                                                       │
                                                       ▼
                                  Operator dispatches the staging rehearsal (Gate 3.5):
                                    gh workflow run deploy-staging.yml --ref dev -f tag=prod/v<date>
                                    (staging environment: required reviewer approves)
                                                       │ green rail + signed-off stg acceptance issue
                                                       ▼
                                  Production deployment of the SAME prod/v tag
                                    (select workflow branch and product tag in Gate 4)

  hotfix/<id> ──► PR direct to main (3 gates + admin bypass if needed) ──► merges + tagged
              └─► cherry-pick into dev
```

---

## 3. Branches and tags

| Name pattern                                     | Type   | How created                       | Mutability                      | Lifetime             |
| ------------------------------------------------ | ------ | --------------------------------- | ------------------------------- | -------------------- |
| `feat/*` `fix/*` `codex/*` `claude/*` `gemini/*` | branch | human / agent                     | mutable                         | short                |
| `dev`                                            | branch | bootstrap                         | mutable (only via PR + 3 gates) | permanent            |
| `main`                                           | branch | bootstrap                         | mutable (only via PR + 3 gates) | permanent            |
| `publish/v<YYYY.MM.DD>.<N>`                      | branch | `nightly-publish.yml` cron        | **immutable**                   | permanent (snapshot) |
| `release/v<YYYY.MM.DD>.<N>`                      | tag    | `nightly-publish.yml` cron        | immutable                       | permanent            |
| `prod/v<YYYY.MM.DD>.<N>`                         | tag    | `hourly-promote.yml` tag-on-merge | immutable                       | permanent            |
| `hotfix/*`                                       | branch | human / agent                     | mutable                         | short                |

`<N>` is the daily sequence (0-indexed). Nightly cron always cuts `.0`; if you manually re-cut the same day you get `.1`, `.2`, ...

The `release/v<date>` tag and the `publish/v<date>` branch always point at **the same SHA**. The branch lets you check out + run workflows; the tag is the immutable identifier you reference in docs / commit messages / issue titles.

The `prod/v<date>` tag is created when `hourly-promote.yml` successfully merges a publish into main. Its SHA is the squash-merge commit on main, **not** the publish branch's SHA — but the tree (file contents) matches.

---

## 4. Workflows

| Workflow                                | Trigger                                                   | What it does                                                                                                  |
| --------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `ci.yml` (3 named gates)                | PR to main / dev; push main                               | Commit trailers + Runtime mirror guard + scoped Smoke acceptance                                              |
| `ci-integ.yml`                          | PR to dev; push dev; workflow_dispatch                    | scope-aware PR checks; full integration on dev push — prerequisite for `nightly-publish`                       |
| `nightly-publish.yml`                   | cron `0 3 * * *`; workflow_dispatch                       | cut `publish/v<date>` + tag `release/v<date>` from the newest dev commit with green `ci-integ`                |
| `deploy-dev.yml`                        | push to `publish/v*`; workflow_dispatch                   | deploy to dev GCP (this is what makes dev VM roll)                                                            |
| `hourly-promote.yml` (promote job)      | cron `15 * * * *`; green dev deploy; workflow_dispatch    | open auto-PR `publish/v<date> → main`, auto-merge                                                             |
| `hourly-promote.yml` (tag-on-merge job) | push to main                                              | tag `prod/v<date>` if main's tree matches a publish snapshot                                                  |
| `deploy-staging.yml`                    | workflow_dispatch only, required `prod/v<date>` tag input | same release rail as prod with `RAIL_TIER=staging` → staging rehearsal (required reviewer)                    |
| `deploy-prod.yml`                       | workflow_dispatch only, required `prod/v<date>` tag input | operator picks a prod tag → production deploy + protected health verification                                 |

---

## 5. Promotion gates

### Gate 1: feat → dev (every PR)

- 4 named CI checks: `Commit trailers`, `Runtime mirror guard`, `Smoke acceptance`, `ci-integ`
- a draft PR reports `ci-integ (draft checkpoint)` instead, so a draft run never satisfies the `ci-integ` requirement
- on a PR the four `ui-*-e2e` jobs wait for review approval (§11.6), so `ci-integ` stays pending until they have run and passed
- internal-tool-only PRs run orchestrator tests without product build/E2E; product and mixed PRs run product gates
- a product PR skips the five E2E jobs, and nothing else, when those jobs read none of its changed files. The skippable paths are `E2E_INERT_PREFIXES` in `tools/ci/classify_change_scope.py`: root unit and integration tests, API tests, manual acceptance workflows, and the voice, native device, PSP sandbox and shared-dev runner directories. `ci.yml`, `ci-integ.yml`, the classifier, Playwright configs and any path not listed keep the E2E jobs
- `tools/ci/test_classify_change_scope.py` follows what the E2E jobs read and fails when a skippable path becomes one of their inputs; add the path it names to `E2E_CONSUMED_PREFIXES`. To make another directory skippable, add it to `E2E_INERT_PREFIXES` and let the same test check it
- 0 reviewers required
- `auto-merge` enabled per PR

### Gate 2: dev → publish snapshot (once a day, nightly cron)

- the snapshot is the newest dev commit (first-parent from HEAD, newer than the latest publish) whose `ci-integ` concluded `success`; skip publish if there is none. ci-integ runs 80-110 minutes and each push cancels the previous run, so HEAD itself is rarely green when the nightly looks (changed 2026-12-15)
- content delta vs latest publish required (skip if no real changes)

### Gate 3: publish → main (hourly cron)

- ≥30 min soak time since publish was cut (configurable)
- no open issue with label `regression:v<date>` (humans/testers can block by opening such an issue)
- main does not already contain this publish's content (idempotency)
- auto-PR opens, `hourly-promote.yml` ensures the static branch-strategy labels exist, and 3 named CI checks must pass

### Gate 3.5: staging rehearsal (manual, required reviewer)

- only a `prod/v<date>` tag can be deployed to staging; `deploy-staging.yml` resolves it to one SHA and runs the production release rail with `RAIL_TIER=staging` (strict `NODE_ENV=production`, `DRTS_ENV=staging`)
- the `staging` GitHub environment requires reviewer approval and only accepts workflow refs from `dev` or `main`
- the tag may go to production only after a green `deploy-staging` run of that same tag and a signed-off `stg 驗收 prod/v<date>` issue; a `regression:v<date>` issue blocks it
- runbook, sign-off checklist and rollback: [`docs/03-runbooks/staging-release-rehearsal-20261130.md`](../03-runbooks/staging-release-rehearsal-20261130.md)

### Gate 4: prod deploy (manual)

- the operator selects the reviewed `release/*` workflow branch and immutable `prod/v*` tag using the [production runbook](../03-runbooks/prod-deploy-rollback-runbook-20260519.md#select-the-production-workflow-branch), then dispatches with the command in §8
- tag shape validation: `^prod/v[0-9]{4}\.[0-9]{2}\.[0-9]{2}\.[0-9]+$`
- tag-existence validation against origin
- precondition: the same tag passed Gate 3.5 (green `deploy-staging` run + signed-off stg acceptance issue)
- production environment can be configured with required-reviewer for double gate

### Hotfix path

- branch off main, PR to main, 3 gates (or admin bypass)
- **after merge, cherry-pick the commit into `dev` in the same change** (see the reconciliation rule below — this is mandatory, not optional)
- if the hotfix needs to ship immediately to prod: cut a manual publish (`gh workflow run nightly-publish.yml`), trigger hourly-promote manually, then dispatch the new product tag using Gate 4

### Reconciliation rule — `main` must never out-diverge `dev`

Every `publish/v*` snapshot is cut from `dev`, so promotion (`publish → main`)
only stays conflict-free while **`main`'s content is an ancestor-state of
`dev`**. Therefore:

- **Any** commit that lands directly on `main` — a `hotfix/*`, an admin-bypass
  fix, _or_ a promote-rescue commit — **must be cherry-picked back into `dev`**
  as part of the same change. A direct-to-main commit that is not back-ported
  makes the next `publish → main` PR `CONFLICTING`, which silently deadlocks the
  whole promote rail (the required `pull_request` gates can never register on an
  unbuildable merge ref).
- Audit for drift at any time with `git cherry -v origin/dev origin/main`. A
  non-empty `+` list (commits on `main` not in `dev`) is early warning that the
  next promote will conflict — reconcile before it does.
- If the rail is already deadlocked, follow
  [`docs/03-runbooks/promote-rail-rescue-runbook.md`](../03-runbooks/promote-rail-rescue-runbook.md).

This was learned the hard way twice: #265 `PROMOTE-RESCUE-254` (2026-05-24) and
#574 `PROMOTE-RESCUE-20260608` (2026-06-08), where direct-to-main commits left
`main` frozen — and prod with it — for ~2 weeks.

---

## 6. Branch protection

`main` and `dev` deliberately have different gates:

| Setting                       | `main`                                                        | `dev`                                                                     |
| ----------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Required reviewers            | 0                                                             | 0                                                                         |
| Required status checks        | `Commit trailers`, `Runtime mirror guard`, `Smoke acceptance` | the same three checks plus `ci-integ`                                      |
| Strict (up-to-date with base) | yes                                                           | no                                                                        |
| Linear history                | yes                                                           | yes                                                                       |
| Force-push                    | no                                                            | no                                                                        |
| Delete                        | no                                                            | no                                                                        |
| Enforce admins                | no                                                            | no                                                                        |

The `dev` protection rule requires only the two policy checks and the two
aggregates. Product implementation jobs such as `build`, `typecheck`, and
`unit` remain mandatory through `ci-integ` when the shared scope classifier
identifies a product or mixed diff; they are not duplicated as branch-level
required contexts. `main` never uses the tool-only fast path.

`publish/v*` branches are **not** protected by branch protection. They are protected by convention (immutable) and by the fact that nothing in the workflows writes to them after the initial nightly cut.

Applied via `tools/local-development/apply-branch-protection.sh --apply`.

Static GitHub labels used by the branch-strategy workflows are managed via
`tools/local-development/ensure-github-labels.sh --apply`. `hourly-promote.yml`
also runs that script immediately before applying the `automated` and
`auto-publish` labels to a promote PR, so missing repo metadata does not
silently break the `Commit trailers` bypass path in `ci.yml`.

---

## 7. Production deploy rail

`deploy-prod.yml` is now the production-ready manual rail.

It requires a `prod/v<date>` tag, validates the tag against origin, validates the
required `PROD_*` GitHub variables and secrets, confirms required Secret Manager
entries exist in the production GCP project, then runs the same core graph as
staging:

- `validate-config`
- `build-push`
- `migrate` unless `skip_migration=true`
- `deploy`
- `health-check`

The production rail is wired around:

1. Workload Identity Federation via `PROD_WIF_PROVIDER` + `PROD_WIF_SERVICE_ACCOUNT`
2. Cloud SQL attachment via `PROD_GCP_CLOUDSQL_INSTANCE`
3. Secret Manager mounts under `PROD_SECRET_PREFIX` (default `drts-prod`)
4. IAP-protected health verification via `PROD_CONTROL_PLANE_API_ORIGIN` and `PROD_IAP_CLIENT_ID`

Required repository variables:

- `PROD_GCP_PROJECT_ID`
- `PROD_GCP_REGION`
- `PROD_GCP_CLOUDSQL_INSTANCE`
- `PROD_GCP_RUNTIME_SERVICE_ACCOUNT`
- `PROD_PLATFORM_ADMIN_ORIGIN`
- `PROD_OPS_CONSOLE_ORIGIN`
- `PROD_CONTROL_PLANE_API_ORIGIN`
- `PROD_IAP_CLIENT_ID`

Required repository secrets:

- `PROD_WIF_PROVIDER`
- `PROD_WIF_SERVICE_ACCOUNT`

The `production` GitHub environment remains the human approval gate. Add or keep
required reviewers there if prod dispatch must pause for explicit operator sign-off.

Rollback is an operator re-dispatch of the previous known-good `prod/v<date>` tag,
normally with `skip_migration=true`. The detailed operator spec lives in
`docs/03-runbooks/production-deploy-rail-spec-20260519.md`, and the executable
drill procedure lives in
`docs/03-runbooks/production-rollback-drill-20260519.md`.

---

## 8. How to do common things

```bash
# What's the latest publish snapshot?
git ls-remote --heads origin 'refs/heads/publish/v*' | awk '{print $2}' | sort -V | tail -1

# What prod-tagged versions exist?
git ls-remote --tags origin 'refs/tags/prod/v*' | awk '{print $2}' | sort -V

# Manually cut a publish snapshot now (skips waiting for 03:00)
gh workflow run nightly-publish.yml

# Manually trigger hourly-promote (after publish is cut + soak)
gh workflow run hourly-promote.yml

# Deploy the approved product tag with the workflow branch selected in Gate 4
gh workflow run deploy-prod.yml --ref "${PROD_WORKFLOW_REF:?}" -f tag="${PROD_TAG:?}"

# Rehearse a production candidate on staging (Gate 3.5; needs reviewer approval)
gh workflow run deploy-staging.yml --ref dev -f tag="${PROD_TAG:?}"

# Block promotion of a bad publish (humans / testers do this from the dev VM)
gh issue create --title "regression in v2026.05.18.0: bookings page blank" --label "regression:v2026.05.18.0"

# Roll back to the previous known-good tag with its reviewed workflow branch
gh workflow run deploy-prod.yml --ref "${PROD_WORKFLOW_REF:?}" -f tag="${ROLLBACK_TAG:?}" -f skip_migration=true
```

---

## 9. Migration v3 → v4 (2026-05-17)

| v3                                                 | v4                                                                        |
| -------------------------------------------------- | ------------------------------------------------------------------------- |
| `backend-dev`, `frontend-dev` (two trunks)         | `dev` (single trunk)                                                      |
| every dev merge → main via `publish-to-master.yml` | nightly cut `publish/v<date>`; hourly promote to main                     |
| `prod-YYYYMMDD-<sha8>` tag per main push           | `release/v<date>` per nightly cut + `prod/v<date>` per successful promote |
| deploy-dev triggered by ci-integ workflow_run      | deploy-dev triggered by push to `publish/v*`                              |

v3 long-lived branches stay reachable in git history; they're deleted from origin after v4 is verified.

---

## 10. Branch hygiene

- Short-lived branches (`feat/*`, `codex/*`, …) auto-delete on merge (GitHub setting)
- `publish/v*` branches are kept permanently — they're cheap (ref pointers) and they're the deployment audit trail
- `release/v*` and `prod/v*` tags are kept permanently
- Old `prod-*` tags from v3 will linger until manually cleaned; new ones from v4 use `prod/v*` format so they don't collide

---

## 11. Anchor commit protocol (worker hygiene)

In a multi-worker repo, the working tree is a fragile asset. Supervisor reassignments, agent crashes, and parallel edits on the same file (e.g. `supervisor.py` routing) routinely cause in-session diffs to be lost or to require manual reconciliation. The protocol below treats branch + commit, not the working tree, as the unit of progress. In v4 every worker PRs against the single `dev` trunk, so the protocol is uniform across backend / frontend / docs.

### 11.1 When to anchor commit

Anchor commit at the first describable middle state — do not wait for completion — when **any** of the following hold:

- The change touches a **fragile surface**: `tools/development-orchestrator/control_plane/runtime/supervisor_runtime.py` (esp. routing/dispatch), `tools/development-orchestrator/skills/*.md`, `tools/development-orchestrator/templates/*`, `.orchestrator/config*.json`, `.orchestrator/branch_routing.py`, `docs/ops/branch-strategy.md`, `docs/**`, `.github/workflows/**`, `.husky/*`.
- The change spans **more than one file** with shared design intent.
- The change is expected to take **more than one supervisor cycle** to land.
- The worker is **about to yield** to another task (planned reassignment, blocker, end-of-shift).

If any answer is yes and there is no branch yet, **stop editing and create the branch first**:

```bash
git switch -c <lane>/<task-id-kebab> origin/dev
```

Then commit the first describable state:

```bash
git add <task-owned files only>
git commit -m "wip(<TASK-ID>): anchor <scope>" \
  -m "LLM-Agent: <lane>" -m "Task-ID: <TASK-ID>" -m "Reviewer: <reviewer>"
```

The anchor commit is **not the candidate**; it is a recoverability checkpoint that says "this lane has a claim on this surface." The owner locks the final pushed head with `CANDIDATE_SHA` at handoff; review, CI, and merge evidence are valid only for that exact SHA.

### 11.2 Do not stash design-intent diffs

`git stash` is acceptable **only** for tiny, throwaway, no-design-intent edits (e.g. a `console.log` you forgot to remove). Any diff touching the fragile surfaces in §11.1 must become a commit, never a stash. Reason: stash entries are anonymous, unreviewable, and almost always require manual rework once mainline advances.

If the supervisor reassigns a worker that has design-intent diffs in flight, the worker must anchor-commit **before** yielding. The supervisor's `worker_tree_guard` config (added by OPS-GIT-WORKFLOW-006) will block dispatch if a fragile-surface diff is uncommitted, and its chatbox sibling (`worker_tree_guard.chatbox_enabled`, added by OPS-GIT-WORKFLOW-007) refuses chatbox-driven `Edit`/`Write`/`MultiEdit`/`NotebookEdit` calls in the same condition.

### 11.3 Same-file parallel designers — declare the layer in the commit body

When two lanes touch the same file at different layers (e.g. one lane edits `supervisor.py` routing, another lane edits `supervisor.py` chair-review), the anchor commit body must declare which slice is claimed. Template:

```
wip(<TASK-ID>): anchor <scope>

Touches <file>: <slice>.
Does not change <other slices>.
Intended to compose with <PR# or task-id> on <other-slice>.

LLM-Agent: <lane>
Task-ID: <TASK-ID>
Reviewer: <reviewer>
```

The body lets the other lane (and future reviewers) tell at a glance whether the two patches are compatible.

### 11.4 Preserve published history when `dev` advances

When `dev` has advanced while a lane was paused, fetch first and inspect the
remote task branch, existing PR and candidate/CI state:

```bash
git fetch origin
```

- A candidate under review or CI stays at its exact SHA while awaiting results.
  Trunk movement alone does not require synchronization or restarting CI.
- Published commits, including pushed anchors, must not be rebased, amended or
  force-pushed. If synchronization is necessary before candidate handoff, merge
  `origin/dev` in the owner task worktree, resolve conflicts, validate and push
  normally. The resulting SHA requires new review and CI.
- Only a branch confirmed never published, with no PR or candidate, may use
  `git rebase origin/dev`.
- If the local task branch is missing but its remote branch exists, recreate it
  from that remote head, preserving published work rather than starting at trunk.
- If local history has already diverged from the published head, preserve both
  refs and report their SHAs and diff for history recovery. Do not reset,
  force-push or rebase again to make the push succeed.

Do **not** rely on `git stash pop` to recover paused work; the stash blob has no patch identity and almost always requires manual fixups against the moved trunk.

### 11.5 doc / skill / config — always branch + PR, never park in session

The three surface classes most often overwritten by parallel lanes are:

| Surface class                              | Examples                                                   | Why fragile                                      |
| ------------------------------------------ | ---------------------------------------------------------- | ------------------------------------------------ |
| `docs/**`                                  | `docs/ops/branch-strategy.md`, `docs/03-runbooks/**`       | chair-review and supervisor lanes both edit them |
| `tools/development-orchestrator/skills/**` | `candidate-lifecycle.md`, `chairman-operational-review.md` | supervisor/chair changes touch these             |
| `.orchestrator/config*.json`, schema files | `config.example.json`, provider/capability schema          | enabled-flag toggles by many lanes               |

For these, **never** keep edits in the working tree across more than one supervisor cycle. The required flow:

```bash
git switch -c <lane>/<topic> origin/dev
# edit
git add <files>
git commit -m "<TASK-ID>: <summary>" \
  -m "LLM-Agent: <lane>" -m "Task-ID: <TASK-ID>" -m "Reviewer: <reviewer>"
git push -u origin <lane>/<topic>
gh pr create --draft --base dev --title "<TASK-ID>: <summary>" ...
```

Open worker PRs as drafts. The GitHub bus marks the PR ready after `handoff`, and
only then does `ci-integ` run the full suite. A PR with no orchestrator task has no
handoff, so whoever opened it runs `gh pr ready` when it is final.

### 11.6 Candidate lifecycle is the development closeout

The task state machine has one completion path:

`backlog/todo -> in_progress -> review -> integrating -> acceptance -> done`

The owner may push anchor commits while working. After a reviewer `reopen`, the
PR is already ready and every push starts the full CI, so the owner keeps that
round's anchors local and pushes once, when all findings are fixed and the
related local tests pass. The exceptions are in
`tools/development-orchestrator/skills/worker-anchor-commit.md`, step 6.

Once implementation verification is complete, the owner records the pushed `CANDIDATE_SHA` and
`CANDIDATE_BRANCH` with `ai-status.sh handoff`. The reviewer checks that exact
SHA and records the same value as `REVIEWED_SHA`; reviewers never modify the
candidate branch.

The GitHub bus is the sole adapter that records PR head, CI, and merge evidence.
It accepts CI or merge only when the PR head equals `CANDIDATE_SHA`. A later push
invalidates prior review and CI evidence and returns the task to `in_progress`.
After same-SHA CI and merge, a task with `required_acceptance` enters
`acceptance`; it becomes `done` only when all named evidence keys are recorded.

On a PR the four `ui-*-e2e` jobs wait on the GitHub environment
`ui-e2e-after-approval`. They hold no runner while waiting. The bus approves the
environment once the task is `integrating` with `REVIEWED_SHA` equal to
`CANDIDATE_SHA`, and the same run continues on the same SHA. It also does so for a
candidate on a CI recovery route, because that route needs the complete run first.
Every other `ci-integ` job still runs at handoff. Pushes to `dev` and dispatches
do not wait.

A PR with no orchestrator task has no approval for the bus to follow. When it is
final, whoever opened it selects "Review deployments" on the `ci-integ` run page
and approves the environment.

The wait exists only while the environment has a required reviewer, which must be
the account the bus uses, with "Prevent self-review" off. Without that rule the
jobs start immediately. Deploy the bus version that releases them before adding
the rule; removing the rule turns the wait off.

This keeps code completion, integration, and external acceptance explicit
without a second owner-closeout transition or git-log inference.

### 11.7 Trigger checklist (before each significant save)

Worker prompts (wakeup + candidate lifecycle skill) carry this checklist; it is reproduced here for human reference:

1. Am I touching a fragile surface from §11.1?
2. Will this take more than one supervisor cycle?
3. Am I about to yield (reassignment, blocker, planned pause)?
4. Is this a doc / skill / config change per §11.5?

If **any** answer is yes and the current branch is not `<lane>/<task-id-kebab>`, stop editing and:

```bash
git switch -c <lane>/<task-id-kebab> origin/dev
```

### 11.8 Related artifacts

- [`tools/development-orchestrator/skills/worker-anchor-commit.md`](../../tools/development-orchestrator/skills/worker-anchor-commit.md) — owner-only operational skill for recoverable checkpoints
- [`tools/development-orchestrator/skills/candidate-lifecycle.md`](../../tools/development-orchestrator/skills/candidate-lifecycle.md) — locked SHA review, CI, merge, and acceptance protocol
- [`tools/development-orchestrator/templates/wakeup.txt`](../../tools/development-orchestrator/templates/wakeup.txt) — supervisor wakeup template that injects branch context (target of OPS-GIT-WORKFLOW-005)
- [`.orchestrator/worker_tree_guard.py`](../../.orchestrator/worker_tree_guard.py) — shared tree-guard primitives (extracted by OPS-GIT-WORKFLOW-007). Backs both surfaces:
  - `check_worker_tree_guard` — supervisor dispatch guard, gated by `branch_strategy.worker_tree_guard.enabled` (OPS-GIT-WORKFLOW-006, opt-in)
  - `check_chatbox_tree_guard` — Claude-Code PreToolUse hook (via `tools/development-orchestrator/permission_broker.py`) for chatbox-driven `Edit`/`Write`/`MultiEdit`/`NotebookEdit`, gated by `branch_strategy.worker_tree_guard.chatbox_enabled` (OPS-GIT-WORKFLOW-007, opt-in)

---

## 12. References

- `.github/workflows/ci.yml` — the 3 PR gates
- `.github/workflows/ci-integ.yml` — heavier CI on push to `dev`
- `.github/workflows/nightly-publish.yml` — 03:00 UTC cut publish snapshot
- `.github/workflows/hourly-promote.yml` — :15 hourly promote + tag-on-merge
- `.github/workflows/deploy-dev.yml` — push-to-publish auto deploy
- `.github/workflows/deploy-staging.yml` — operator manual, requires `prod/v<date>` tag; production rail with `RAIL_TIER=staging`
- `.github/workflows/deploy-prod.yml` — operator manual, requires `prod/v<date>` tag
- `tools/ci/git/check_commit_trailers.py` + `check_staged_generated_files.py` — shared by husky + CI
- `tools/local-development/bootstrap-branches.sh` + `apply-branch-protection.sh` + `triage-branches.sh`
- `.orchestrator/branch_routing.py` — single track now; both backend + frontend → `dev`
- `.husky/pre-commit` + `commit-msg` — local gates mirroring CI
- `docs/03-runbooks/promote-rail-rescue-runbook.md` — how to unblock a stuck `publish → main` promote
