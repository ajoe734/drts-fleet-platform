# SR-LIVE-OPS-001 — restore drill evidence

## CI declaration repair (2026-10-05, current)

Owner **Codex**, reviewer **Claude2**. PR #2322 candidate
`6d39b9b294338b87d695ae5ac30544bdd07ccc34` failed both hosted typecheck and
product smoke on the same missing declaration. The fetched `origin/dev` baseline
remains `a7b406dcacff1588fb41119605e61a71837587a6`. This follow-up adds only
`infra/gcp/dev/ops-drill/db_credentials.d.mts` and this evidence section;
runtime parser, tests, workflow and shared TypeScript configuration are unchanged.

| Finding / trigger                                    | Source / change                                                                                                                                             | Old → corrected result                                                                          | Command / evidence                                                                                                                                                                                                                                                                | Remaining                                                                                                       |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| H5: strict root typecheck rejects the new ESM import | `restore-drill.test.ts:5` imports `db_credentials.mjs:credentials`; adjacent `.d.mts` declares the string argument and user/password/database string result | Old candidate: TS7016, exit 2; scoped strict compilation after declaration: exit 0; Vitest: 2/2 | [typecheck job 111806185685](https://github.com/ajoe734/drts-fleet-platform/actions/runs/37322701240/job/111806185685), [product smoke job 111805830533](https://github.com/ajoe734/drts-fleet-platform/actions/runs/37322701041/job/111805830533); local before/after logs below | Full local root check still has 13 unrelated worktree-resolution errors; same-new-SHA hosted CI/review required |

Machine evidence: `.local/sr-live-ops-001/ci-repair-20261005/`.
Both hosted logs were retrieved with `gh api --allow-escape-sequences
repos/ajoe734/drts-fleet-platform/actions/jobs/<job-id>/logs` (exit 0).
The local `typecheck-scoped.json` extends the unchanged root configuration,
selects the real `restore-drill.test.ts`, disables incremental caching and points
`typeRoots` at this worktree's `node_modules/@types`. It changes no compiler
strictness or production configuration. Command:
`pnpm exec tsc -p .local/sr-live-ops-001/ci-repair-20261005/typecheck-scoped.json --noEmit`.
`typecheck-scoped-before.log` records TS7016/exit 2;
`typecheck-scoped-after.log` records exit 0. The first scratch-config attempt
could not resolve Node types (TS2688/exit 2); it is not the defect reproduction.

`pnpm run typecheck:root` on the old candidate also reproduced TS7016, plus 13
TS2345 errors in unrelated fleet-list tests: shared dependency symlinks resolve
`ApiClient` through both the canonical checkout and this isolated worktree.
Those extra errors do not appear in either hosted failure log. This environment
limitation is tracked separately and must not be represented as a full local
typecheck pass.

Final checks on the declaration committed in `8f9005afb` (TypeScript 5.9.3,
Vitest 4.1.4); subsequent changes affect this document only:

- Scoped strict `tsc` above: **exit 0**, `typecheck-scoped-after.log`.
- `pnpm exec vitest run tests/unit/system-remediation/sr-live-ops-001/restore-drill.test.ts`:
  **exit 0, 2/2**, 30.64s, `vitest-after.log`. This executes the same Python
  orchestration regression and real pg-driver credential comparison documented
  below, without cloud, database or browser connections.
- `pnpm run typecheck:root`: **exit 2**, `typecheck-root-after.log`. A comparison
  of actual diagnostic lines confirms that TS7016 was removed and the remaining
  13 TS2345 diagnostics are identical before/after; comparison **exit 0**,
  `typecheck-comparison.txt`. Full repository typecheck is not claimed passed.
- `pnpm exec prettier --check infra/gcp/dev/ops-drill/db_credentials.d.mts
docs/04-uat/system-remediation-20260906/SR-LIVE-OPS-001.md`,
  `git diff --check`, and commit-trailer validation: **exit 0**.
- `git fetch origin && git merge origin/dev`: **exit 0**, already up to date
  with the baseline above. Published commits are preserved.

Old candidate CI: main CI run `37322701041` completed **failure**; integration
run `37322701240` has the confirmed typecheck failure, with unit, build,
integration, IAM and cross-surface jobs successful. Its UI-route job was still
pending when evidence was collected and is not claimed passed. New-candidate
hosted CI is tracked independently through the existing PR/GitHub bus.

H1–H4 and the five required acceptance keys in the next section remain in force.
This declaration repair supplies no new live evidence; operator readiness at
the newly promoted main SHA and Supervisor dispatch remain prerequisites for
the real restore. No cloud resources, deployments or workflow dispatches are
performed by this worker.

## Hosted failure repair (2026-10-05)

Owner **Codex**, reviewer **Claude2**. This section supersedes the historical
readiness, query-window and operator instructions below. Dispatch baseline:
`origin/dev` **a7b406dcacff1588fb41119605e61a71837587a6**, fetched before changes
and merged without conflict as `7a416db213e41c36b6d7e8a4ec1833d9ce2f19c1`.
The original published history was retained. The two defective Python modules
are byte-identical at this baseline and previous reviewed candidate
`0437249456822a7c8c3b1c8861c87e77d2a03a19` (merged through PR #2286).
Final implementation checkpoint: `2c372b8fbc8ccc88769da19c1e7980d7e3c0146d`.
The evidence-only closeout SHA is recorded in canonical handoff and the new PR;
it must receive its own review/CI, not inherit PR #2286's approval.

Supervisor's 2026-10-05T14:00Z integration notes and the retrieved
[first hosted drill](https://github.com/ajoe734/drts-fleet-platform/actions/runs/37320255336)
are the repair source. It ran main candidate
`bc85c54cf080a5906721912e4c009f4bf5c11239`, base/main parent
`a8f511aa28d356620c8d88599029b1d3e561f090`, attempt 1. Readiness succeeded;
restore failed with `invalid_db_secret` before cloning (`cleanup=not_created`).
Sweep failed with `child_unavailable_or_timeout`; its inventory found no drill
instances. This is failed live evidence, not a completed restore.

Retrieved with `gh run view 37320255336 --json headSha,conclusion,url,createdAt,updatedAt`
and `gh run download 37320255336 --dir .local/sr-live-ops-001/rework-20261005/hosted`
(both exit 0). Artifact name:
`sr-live-ops-bc85c54cf080a5906721912e4c009f4bf5c11239-37320255336-1`.
SHA256 of `restore.json`:
`4545d3c23555b386d20ec70346caded03cd8b3548a3fc51f89162b2293d74846`;
`sweep.json`: `a281973f87433856aa119ef510b79c243a136bb302aca13074704229c64b9c05`;
`readiness.json`: `118129143aa4325092af07973ce8b46857ec4ba9a8c98bda6ebaf63b136bb3b7`.

| Finding / trigger                         | Source / change                                                                                                        | Old → corrected result                                                                                                                                                       | Command / evidence                                                                                                                                                                                        | Remaining                                                                                                          |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| H1: JSON resource treated as DB URL       | `restore_drill.Readback.__init__`; `fake_cli.py` now returns base64 `payload.data` for `--format=json`                 | Existing successful-readback test fails with the realistic boundary → passes when secret access uses raw output without `gc()`'s JSON format                                 | `regression-before.txt` / `regression-after.txt`; real Python orchestration with external CLI fakes                                                                                                       | Real secret read under drill SA on hosted runner                                                                   |
| H2: socket URL / special password parsing | `provision-dev-project.sh:db_url`; API `DatabaseService` passes URL to `pg.Pool`; new `db_credentials.mjs:credentials` | Old `Readback` with raw synthetic `[]` password throws `ValueError` in `urlsplit` → socket/TCP, encoded delimiters, raw brackets, query credentials and pgpass escaping pass | `parser-before.txt`; unit `test_readback_uses_raw_secret_and_pg_credentials_for_socket_and_tcp_urls`; Vitest compares eight inputs against actual API `pg.Client.connectionParameters` without connecting | Only credential interpretation is reused; connection host/options are deliberately fixed to the local hosted proxy |
| H3: 400-day audit query times out         | `sweep_drill.sweep`                                                                                                    | Old window/bounded-timeout tests fail → window starts at restore `started_at` minus 15m, ends at sweep start; invalid/future/over-95m run start fails closed                 | Five new sweep tests, including transient/persistent `subprocess.TimeoutExpired`; no live logging call in tests                                                                                           | Hosted latency and audit availability remain unverified                                                            |
| H4: promotion has no dev ancestry         | Workflow `base_sha` input description; existing ancestry checks retained                                               | Historical instruction to use dev SHA replaced by main ancestor/main parent; no guard bypass                                                                                 | Workflow/YAML content check; real run's base above                                                                                                                                                        | Operator must refresh readiness for new promoted main SHA                                                          |
| Prior cleanup, IAM and evidence findings  | Existing production orchestration, provisioner and artifact validator unchanged except secret/sweep boundaries         | All prior 32 tests retained and passing alongside seven added cases (39 total)                                                                                               | Final unit + Vitest results below                                                                                                                                                                         | Offline results never establish live acceptance                                                                    |

The secret command now follows Google's documented
[raw UTF-8 access behavior](https://docs.cloud.google.com/sdk/gcloud/reference/secrets/versions/access).
Credentials pass through captured private pipes to a Node helper, never command
arguments, logs or artifacts. It uses the same WHATWG URL normalization,
empty-host fallback, query credential precedence and decoding rules used by the
API's installed `pg-connection-string@2.12.0`
([upstream implementation](https://github.com/brianc/node-postgres/blob/master/packages/pg-connection-string/index.js)).
It extracts only user/password/database; URL host, SSL files and connection
options cannot override the hosted proxy/read-only settings. Invalid credentials
fail with a sanitized code before clone. `pgpass` is created mode 0600 before
writing, inherited `PG*` variables are removed, and credentials remain inside
the temporary directory/private process pipes. The workflow explicitly supplies
Node 22 before offline checks and readback. No npm installation is added.

Sweep still inventories **all** remaining drill instances and rejects unknown,
foreign, missing-own-operation or truncated audit evidence. Only the audit time
range changes: restore start minus 15 minutes to sweep start. If restore never
wrote evidence, it uses sweep start minus 15 minutes. Up to four 25-second logging
reads plus three 20-second waits and the 90-second inventory fit within the
existing five-minute step. A timeout is recorded in `audit_read_attempts`; repeated
timeouts produce `audit_read_timeout`, never a clean sweep. Earlier historical
create activity outside this run window is no longer asserted to have been scanned.

Completed local checks at `2c372b8fbc8ccc88769da19c1e7980d7e3c0146d`, Python 3.12.3,
Node v22.23.2, Vitest 4.1.4. Machine-specific evidence directory:
`.local/sr-live-ops-001/rework-20261005/`.

- `python3 -m unittest tests/unit/system-remediation/sr-live-ops-001/test_drill.py -v`:
  **exit 0, 39/39**, 32.921s, `unit-esm.txt`.
- `pnpm exec vitest run tests/unit/system-remediation/sr-live-ops-001/restore-drill.test.ts`:
  **exit 0, 2/2**, 31.89s, `vitest-esm.txt`; includes the Python suite and actual
  pg driver comparison. No database/proxy/browser connection is made.
- `pnpm exec eslint tests/unit/system-remediation/sr-live-ops-001/restore-drill.test.ts infra/gcp/dev/ops-drill/db_credentials.mjs --max-warnings=0`:
  **exit 0**, `lint-esm.txt`. The initial CommonJS helper failed lint; the final
  ESM change and reruns supersede that result.
- `python3 tools/ci/check_test_coverage.py`: **exit 0**, all 83 tracked Python test files
  covered. No new change to `.github/workflows/ci-integ.yml` was needed.
- Python compilation, `node --check infra/gcp/dev/ops-drill/db_credentials.mjs`,
  both shell entrypoints' `bash -n`, YAML dispatch-only assertion and `bash -n`
  for all seven workflow shell bodies: **exit 0**, `syntax-final.txt`.
- `pnpm exec prettier --check` on the changed workflow, helper, TS test and this
  document, `git diff --check`, and `python3 tools/ci/git/check_commit_trailers.py
--base origin/dev --head HEAD`: **exit 0**. Before handoff, a fresh fetch/merge
  found the dev baseline unchanged; the final evidence commits leave tested code
  byte-identical to the implementation checkpoint above.
- Before/after narrow probes: seven tests against unchanged old Python modules
  with the corrected external fake **exit 1** (seven failures/seven subtest
  errors); the repaired implementation plus invalid-secret rejection **exit 0,
  8/8**. Logs: `regression-before.txt`, `regression-after.txt`. No active tree was reset.

| Required acceptance              | Evidence available now                                                                                                                                                                                                 | Outstanding / responsible party                                                                                                                |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `authorized_isolated_ops_target` | User approval + Supervisor-confirmed SA/conditioned roles/single-secret access; previous main's readiness artifact retrieved. Live `DEV_GCP_*` reread still targets `drts-dev-devcc-20260825:us-central1:drts-dev-db`. | Operator refreshes `--check-ready` at the new promoted main SHA; old receipt is not valid for this candidate.                                  |
| `backup_restore_readback`        | Hosted failure before clone, new 39-test offline regression.                                                                                                                                                           | Supervisor dispatches repaired workflow after merge/publish/promotion; real source/clone readback + deletion/sweep artifacts required.         |
| `rpo_rto_capacity_baseline`      | No successful live RPO/RTO yet; capacity remains explicitly unevaluated.                                                                                                                                               | Supervisor/operator provide approved representative workload/SLO and live measurements; this repair does not authorize load testing.           |
| `scheduled_job_restart_proof`    | Historical Scheduler/revision observations retained below, including unresolved HTTP 500.                                                                                                                              | Supervisor/reviewer collect and bind current read-only Scheduler/Cloud Run evidence; no controlled restart or multi-instance proof is claimed. |
| `live_candidate_sha`             | Old main run's candidate/base verified; new candidate locked only at handoff.                                                                                                                                          | Map new reviewed dev candidate → publish → promoted main drill SHA and deployed API revision; merge SHA is not the candidate.                  |

Execution sequence after review/CI: merge to dev, publish and promote; operator
runs `--check-ready` from a clean checkout at the **new main SHA**; Supervisor
dispatches with that full main SHA and a full **main ancestor** (normally its main
parent). The dev baseline above is traceability, not the workflow's `base_sha`
when promotion creates a tree commit. No worker ran live IAM apply/readiness,
read the actual secret, created/deleted a cloud instance, dispatched a workflow,
started a product/PG/proxy server, ran Playwright or performed load testing.
All five gates remain pending for this candidate; do not mark the task done.

## Historical delivery context (2026-10-03)

Owner: Codex. Reviewer: Claude2. Base: `cccd9b1118e2008adccabc117fef94bcebdccfe0`
(original branch base, origin/dev fetched 2026-10-03). The preceding dispatch fetched
`origin/dev` at `a1b84bd336b3e3179abd01a3f753a299275cc423`. This CI-registration
follow-up fetched and merged `5bf63636aa1a0a7bf70cda6c692002ba88e942e6`;
published history is preserved without rebasing. The operator/sweep delivery below
supersedes the IAM-blocked checkpoint. No live acceptance is claimed.

Supervisor rejected `e7e7d4ba7b038f2b075e51e48b6c39b873771a0e` on 2026-10-03:
the runner only printed success, referenced the wrong source, proposed an overwrite,
used nonexistent workflow variables, introduced an unapproved recurring schedule,
and omitted the dedicated IAM provisioning script. That branch is not a base or evidence.

The approved cost scope is one temporary same-tier PITR clone of `drts-dev-db`,
named `drts-dev-db-drill-<run>`, deleted after the run. Operator performs IAM setup;
Supervisor dispatches only after the workflow reaches main. Workers do neither.
No product runtime, database, proxy or browser server may run on this VM.

Read-only live inspection on 2026-10-03: GitHub `DEV_GCP_*` variables resolve to
`drts-dev-devcc-20260825`, `us-central1`, `drts-dev-db`. `gcloud sql instances describe`
returned RUNNABLE, POSTGRES_15, db-custom-1-3840, ZONAL, 10 GB, PITR enabled,
daily backup 18:00 UTC, seven retained backups and seven days of transaction logs.
These observations do not demonstrate restore success.

## CI registration follow-up (2026-10-03)

Previous candidate: `d93d87d820b481ecfffbf34805cd342e07c19253`, PR #2286.
Supervisor's 05:40Z scope approval permits exactly one unittest command in
`.github/workflows/ci-integ.yml`; the 05:45Z correction requires merging current
`origin/dev` before handoff and preserving both this task and
`AUDIT-DEPENDENCY-GATES-20261002` additions. No independent Claude2 review was
present on the PR at dispatch; the actionable finding is the failed CI gate.

The new command is the final line of `changes` / `Verify scope classifier
contract`, immediately before the existing live-mail unittest step. The workflow
diff against the merged dev base is exactly one added line. Neither the checker
nor the drill implementation/tests were changed. Checkpoint
`fe64094cba7de0a1b360c0ba46533224ab5bdddc` was normally pushed; merge commit
`144459467728a5fb77f5b9fcb55b4edbd972be2e` integrates the base above without
conflicts. The final evidence-only commit's full SHA is recorded by canonical
handoff after checking local, remote and PR heads agree.

| Finding / acceptance                                        | Source / change                                                                            | Previous → current result                                                                                                            | Commands / evidence                                                                                                                                                                                                 | Remaining                                           |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| CI Python suite not registered                              | `ci-integ.yml` direct unittest line; `check_test_coverage.covered_targets/collected_files` | Previous candidate exits 1 for `test_drill.py` alone → merged implementation exits 0, all 80 tracked Python test files collect tests | `python3 tools/ci/check_test_coverage.py`; local `coverage-before.txt` / `coverage-merged.txt`; [previous hosted failure](https://github.com/ajoe734/drts-fleet-platform/actions/runs/37090506760/job/111109685129) | New candidate hosted CI and Claude2 review required |
| Earlier F1–F6, credential, cleanup and evidence regressions | Existing `test_drill.py` invokes production orchestration with fake CLI boundaries         | 32/32 pass after registration; merged-version result below                                                                           | Exact registered unittest command below                                                                                                                                                                             | These are offline tests, not live acceptance        |

Machine-specific output is under this assigned worktree's
`.local/sr-live-ops-001/ci-registration-20261003/`. Completed checks:

- `python3 -m unittest tests/unit/system-remediation/sr-live-ops-001/test_drill.py -v`:
  **exit 0, 32/32** at the registration checkpoint, 26.893 seconds
  (`unit-after.txt`). At merge `144459467728a5fb77f5b9fcb55b4edbd972be2e`,
  **exit 0, 32/32**, 26.638 seconds (`unit-merged.txt`).
- `python3 tools/ci/check_test_coverage.py`: **exit 1** on the previous candidate
  (`coverage-before.txt`), **exit 0** after registration and after merging dev
  (`coverage-after.txt`, `coverage-merged.txt`), all 80 files covered.
- `python3 -m unittest tools/ci/test_check_test_coverage.py tools/ci/test_workflow_timeouts.py -v`:
  **exit 0, 11/11** (`ci-contracts.txt`); merged rerun **exit 0, 11/11**, 1.461
  seconds (`ci-contracts-merged.txt`).
- Python `yaml.safe_load` of `ci-integ.yml` and `bash -n` over its **35** shell
  run bodies: **exit 0**, syntax only, no workflow commands executed.
- `pnpm exec prettier --check .github/workflows/ci-integ.yml`: **exit 1 before
  loading Prettier**, shared dependency target missing. Explicit tool-cache
  fallback `pnpm dlx prettier@3.6.2 --check .github/workflows/ci-integ.yml`:
  **exit 0**; final check also includes this evidence document. No dependency,
  lockfile or shared symlink was changed.
- `git diff --check`: **exit 0**. The scoped source diff confirms the drill,
  provisioner, artifact validator and their tests are unchanged from the prior
  candidate; this follow-up repairs CI registration and records its evidence.

All five live acceptance rows in the ledger below remain pending. Operator owns
IAM apply/readiness; Supervisor owns hosted dispatch after main and collection
of live restore, workload/SLO, scheduler/revision and deployed-source evidence.
This worker did not apply IAM, publish readiness, create a clone, dispatch a
workflow, run a product server or run Playwright. New candidate CI results belong
to its own SHA; no previous candidate's green result is reused.

Hosted checkpoint verification was read to completion before this evidence update:
at `fe64094cba7de0a1b360c0ba46533224ab5bdddc`,
[CI run 37100160333](https://github.com/ajoe734/drts-fleet-platform/actions/runs/37100160333)
and [integration run 37100160345](https://github.com/ajoe734/drts-fleet-platform/actions/runs/37100160345)
both concluded **success**. The
[changes job](https://github.com/ajoe734/drts-fleet-platform/actions/runs/37100160345/job/111137968835)
log shows the registered command running **32 tests in 20.935 seconds**, followed
by the coverage check reporting **all 80 test files**. Retrieved logs/results are
`anchor-hosted-coverage.txt`, `anchor-ci-result.json` and
`anchor-ci-integ-result.json` in the local evidence directory above. These are
checkpoint results; the final candidate still requires its own CI and review.

## Supervisor decision and retained implementation (2026-10-03T02:20Z)

The canonical task's `integration_notes` accepts the inability to enforce the
clone destination through IAM. Supervisor explicitly directs an operator apply
script and post-run compensating controls, with **no mediated service**. This
resolves the design blocker at checkpoint `54b56c63617b7fbe23d935f20e4e7728b54633b4`;
it does not constitute provisioning or a live restore. Implementation anchors:
`a6a0ad69a7c1b4c622306e3664a603aca65388a7` and `10323e14f`.
The final full candidate SHA, branch and PR #2286 are recorded by the canonical
handoff command, after normal push. This document is part of that candidate.

`provision-drill-sa.sh` now defaults to a read-only plan; `--apply` inventories
IAM before prompting for `APPLY <SA> <full-candidate-SHA>`. It creates missing
resources/bindings additively, verifies readback, and does not publish readiness.
A rerun leaves exact existing resources untouched. Permission/condition drift,
extra direct SA grants, inherited grants, ambiguous public/group grants and
failed ancestor reads stop the operation; the script neither broadens access
nor deletes unknown grants. It also checks resource policies on other secrets
and service accounts for credential/impersonation paths. Operators need read
access to these policies across project/ancestors; absence is a blocker, not an
empty policy. The audit is conservative for group membership and does not claim
IAM Policy Troubleshooter or a live permission probe has been performed.

| Custom role               | Permissions                                          | Binding / purpose                                                                         |
| ------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `drtsOpsDrillSourceClone` | `cloudsql.instances.clone` only                      | Exact source name + SQL service; never automatically falls back to unconditional          |
| `drtsOpsDrillTemporary`   | `cloudsql.instances.get`, `.connect`, `.delete`      | SQL service and `drts-dev-db-drill-` resource prefix; get also supports operation polling |
| `drtsOpsDrillSourceRead`  | `cloudsql.instances.get`, `.connect`                 | Exact source name + SQL service for profile, recovery-window and readback                 |
| `drtsOpsDrillInventory`   | `cloudsql.instances.list`, `logging.logEntries.list` | Project read-only inventory and Admin Activity sweep                                      |

`roles/secretmanager.secretAccessor` is bound on `drts-dev-db-url` only.
`roles/iam.workloadIdentityUser` is bound on the dedicated SA only, to the existing
repository principalSet after verifying issuer, mapping, condition and enabled
state. This WIF trust is repository-wide, not restricted to this workflow.

Authority: Google's [Cloud SQL permissions table](https://docs.cloud.google.com/sql/docs/postgres/iam-permissions)
maps clone to `cloudsql.instances.clone`, operation polling to instance get, and
listing to instance list (the table has duplicate list entries). Its
[IAM Conditions example](https://docs.cloud.google.com/sql/docs/postgres/iam-conditions)
uses the SQL service and instance resource name. The source-only clone condition
is retained conservatively; actual clone/recovery-window/operation authorization
under this SA is still a hosted validation item. If source conditioning is
rejected, stop and provide the exact denial to Supervisor/operator; this candidate
does not exercise the authorized fallback automatically.
The [audit reference](https://docs.cloud.google.com/sql/docs/postgres/audit-logging)
identifies clone/create Admin Activity methods and the Cloud SQL service name.

**Residual risk accepted by Supervisor:** a misused token can create an extra
clone, costing money and copying dev data within the project. Cloud SQL Admin API
update/restore/import/export/user changes and deletion of non-drill instances are
not granted. The existing DB secret retains its SQL-level privileges; read-only
transactions are runner controls, not a newly restricted database credential.
These controls must not be described as preventing all SQL writes by a stolen
credential or as an IAM-enforced destination prefix.

`--check-ready` requires a separate interactive `READY <SA> <SHA>` confirmation
and a second complete policy audit. It is the **operator**, not the worker, who
creates/updates the new repository variable `DEV_OPS_DRILL_READY`. Its JSON binds
the candidate, provider, SA, check time and policy digest. It expires after 24 hours.
The workflow validates it before authentication and uploads a sanitized receipt
without the provider field. The digest is an audit fingerprint, not a signature
or live permission proof. Changed IAM requires renewed operator audit; a receipt
is not continuous enforcement against subsequent policy changes.

The workflow remains dispatch-only/main-only. `always()` retries exact-target
cleanup and runs `sweep_drill.py` independently, even if cleanup fails. The sweep
lists all remaining drill instances and examines up to 999 retained Admin Activity
clone/create records for this SA in a stated 400-day query window. Full pages,
missing destinations, uncorrelated LRO completion records, missing own-clone audit,
query failures, residual drill instances or non-prefix destinations fail the run.
It prints exact leftover names and uploads allowlisted IDs/timestamps; it never
bulk-deletes foreign resources. Audit ingestion has three 20-second retries.
Retention, log latency or an unexpected response shape can therefore require
operator investigation. A lost runner/token still cannot guarantee cleanup.

The hosted-only `restore-artifact.spec.ts` retrieves the completed successful
workflow run and candidate/run/attempt-named artifact from GitHub. It invokes
`validate_live_evidence.py`, which recomputes readback comparisons and RPO and
requires readiness, cleanup and sweep evidence. Missing evidence fails rather
than skipping. This verifies restore evidence only; capacity/restart acceptance
remain pending. No Playwright command was run on this VM.

### Operator handoff (not executed by the worker)

After Claude2 review and same-candidate integration, in a clean checkout at the
reviewed full SHA, using the operator's GCP IAM and GitHub variables permissions:

```bash
bash infra/gcp/dev/ops-drill/provision-drill-sa.sh
bash infra/gcp/dev/ops-drill/provision-drill-sa.sh --apply
bash infra/gcp/dev/ops-drill/provision-drill-sa.sh --check-ready
```

Read the displayed plan, then type the exact candidate-bearing phrase at each
prompt. A noninteractive pipe or GitHub Actions runner is refused. No `--yes`
bypass exists. If the audit reports an unexpected grant, operator investigates
the original policy; the script does not silently remove it. After the workflow
is reachable from main, Supervisor dispatches with this full candidate SHA and
the original base SHA above. Workers do not dispatch or apply IAM. On an
authorized hosted acceptance runner, with `OPS_DRILL_RUN_ID` and `CANDIDATE_SHA`:

```bash
pnpm exec playwright test -c playwright.system-remediation.config.ts sr-live-ops-001
```

### Current finding / validation ledger

| Finding / acceptance                   | Source / change                                                             | Previous → current result                                                                                                                         | Commands / evidence                                                                                | Remaining                                                                              |
| -------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| F6: no operator apply                  | `provision_drill_sa.main/apply/inventory/confirm`                           | `54b56c63 --apply` exits 2 without CLI access → fake-boundary apply makes 11 intended mutations; rerun makes zero; partial failure safely resumes | `.local/sr-live-ops-001/old-apply-reproduction.txt`; unit + Vitest commands below                  | Actual operator apply/readiness not run                                                |
| Accepted destination risk              | Exact clone source; conditioned temporary-role delete; `sweep_drill.sweep`  | Previous unconditional readiness blocker removed after explicit Supervisor decision; non-prefix creation and leftovers now fail sweep             | Unit scenarios cover leftovers, unknown/empty/denied/truncated audit and correlated LRO completion | Real conditioned clone/poll/recovery permissions and audit shape unverified            |
| F1–F5 + credential/cleanup regressions | Existing real `restore_drill.run` preserved                                 | All earlier name/profile/PITR/readback/cleanup/signal/secret cases retained                                                                       | Real shell/Python orchestration, fake external CLI only                                            | No live clone or PG acceptance                                                         |
| `authorized_isolated_ops_target`       | Approved project/profile; dedicated IAM/operator receipt implementation     | Real variables/provider re-read; plan only exits 0                                                                                                | `.local/sr-live-ops-001/iam-plan-current.json`                                                     | Operator provisioning and hosted readiness evidence                                    |
| `backup_restore_readback`              | Runner + GitHub artifact retrieval + shared readback validator              | Offline orchestration/comparison checks pass                                                                                                      | Unit results below                                                                                 | Supervisor hosted drill after main; real artifact                                      |
| `rpo_rto_capacity_baseline`            | Existing observed timings; validator explicitly leaves capacity unevaluated | No fabricated capacity/SLO result                                                                                                                 | Offline tests only                                                                                 | Approved representative workload/SLO; actual measurements                              |
| `scheduled_job_restart_proof`          | Historical read-only Scheduler/revision observations below                  | HTTP 500 remains unresolved; no controlled restart inferred                                                                                       | Existing query/resource/insert IDs below                                                           | Independent assessment and candidate/deployment mapping                                |
| `live_candidate_sha`                   | Full SHA checkout guards; receipt and artifact validator                    | Wrong candidate/provider/stale receipt rejected                                                                                                   | Unit regression; canonical candidate handoff                                                       | Hosted run + deployed API revision/source mapping                                      |
| CI Python coverage registration        | `tools/ci/check_test_coverage.py` reads only `ci.yml`/`ci-integ.yml`        | Previous #2286 Change scope failed; now repaired by the approved single-line registration above                                                   | Previous runs `37086894984` / `37090506760`; before/after checker evidence above                   | New candidate hosted CI and review; scope approval is recorded in canonical task notes |

Previous local checks at implementation anchor `2686475b78060cb0131c87bafaff375fa56c349e`
(the final follow-up changes this evidence document only):

- `python3 -m unittest tests/unit/system-remediation/sr-live-ops-001/test_drill.py -v`:
  **exit 0, 32/32**, 25.888 seconds; `.local/sr-live-ops-001/unit-final.txt`.
  It includes partial-apply retry, inherited/resource-level grants, operator
  confirmation/readiness, audit LRO correlation, real runner cleanup/readback,
  and artifact comparison checks.
- `pnpm exec vitest run tests/unit/system-remediation/sr-live-ops-001/restore-drill.test.ts`:
  **exit 0** at the preceding 31-test version, Vitest 4.1.4, one wrapper passed
  in 23.14 seconds (`vitest-current.txt`). Final 32-test rerun **exit 1 before
  loading tests** (`vitest-final.txt`): the shared `node_modules/vitest` link into
  `gemini-audit-dependency-gates-20261002` became unavailable again. Final native
  Python results above are independent of that dependency failure.
- `pnpm exec eslint tests/unit/system-remediation/sr-live-ops-001/restore-drill.test.ts tests/e2e/system-remediation/sr-live-ops-001/restore-artifact.spec.ts --max-warnings=0`:
  initial **exit 0**; final rerun **exit 1 before loading ESLint**, same shared
  dependency tree disappeared. Only formatting changed in the TS spec between
  those runs; no dependency, symlink or lockfile was modified by this task.
- `python3 -m py_compile infra/gcp/dev/ops-drill/*.py`, `bash -n` on both shell
  entrypoints, YAML dispatch-only check and `bash -n` on all **seven** workflow
  run bodies: **exit 0**. Parsing/syntax checks do not execute a hosted workflow.
- `pnpm dlx prettier@3.6.2 --check` for the workflow, this document and both TS
  files: **exit 0**. `git diff --check`: **exit 0**.
- `python3 tools/ci/check_test_coverage.py`: **exit 1**, exclusively the missing
  shared-CI registration described above (`ci-test-coverage.txt`). A canonical
  progress request asks Supervisor to extend scope/dependencies for
  `.github/workflows/ci-integ.yml`; no shared file was edited without that scope.
  Existing PR checks also show this failure; the green aggregation alone does
  not prove CI acceptance.
- Baseline reproduction extracted `54b56c63:infra/gcp/dev/ops-drill/provision_drill_sa.py`
  into `.local/sr-live-ops-001/old-provisioner.py`, ran `--apply` with an empty CLI
  search path and the Python executable explicitly selected: **exit 2** with
  `clone_destination_iam_enforcement_unverified`, no external command possible.
  Evidence: `old-apply-reproduction.txt`. This did not run the new live apply path.
- The default read-only provisioner plan rereads live `DEV_GCP_*` and the provider;
  initial and final **exit 0**, `iam-plan-current.json` / `iam-plan-final.json`.
  The latter records implementation anchor `2686475b7`; script hashes are in
  `.local/sr-live-ops-001/source-hashes-final.txt`. No worker has run live `--apply`,
  live `--check-ready`, dispatch, database/proxy runtime, load or Playwright/E2E.

All tests above fake external CLI boundaries; none substitute for real IAM, PG,
restore, capacity or scheduler acceptance. Prior evidence sections are retained
for traceability and are explicitly historical where superseded.

## Historical IAM-blocked checkpoint (54b56c63; superseded by decision above)

[Google's permission table](https://docs.cloud.google.com/sql/docs/postgres/iam-permissions)
documents `cloudsql.instances.clone` for `instances.clone`, without requiring
`cloudsql.instances.create`. The [REST contract](https://docs.cloud.google.com/sql/docs/postgres/admin-api/rest/v1/instances/clone)
addresses the source in the URL and places `destinationInstanceName` in the body.
[IAM Conditions](https://docs.cloud.google.com/sql/docs/postgres/iam-conditions)
supports instance name conditions, but does not document checking the clone destination
against that condition. A source-only clone grant plus a prefix-scoped delete grant
does **not establish** prefix-restricted clone creation. Do not add a broad admin role,
or claim a shell name check supplies an IAM guarantee. Provisioning must fail closed
until Supervisor resolves this boundary with documented enforcement or a reviewed
mediated execution design. No IAM mutation has been attempted.

## Required acceptance ledger (checkpoint)

| Key                            | Evidence now                                                                      | Remaining / responsible party                                                               |
| ------------------------------ | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| authorized_isolated_ops_target | User cost approval in canonical integration_notes; real target verified read-only | IAM destination boundary: Supervisor; provisioning: operator                                |
| backup_restore_readback        | Real runner implemented; offline regressions only                                 | Hosted PITR clone and readback: Supervisor after IAM and merge                              |
| rpo_rto_capacity_baseline      | Source tier observed only                                                         | Measured RTO/RPO; separately approved representative capacity/SLO workload still required   |
| scheduled_job_restart_proof    | New Scheduler/request logs across revisions, including failures                   | Independent assessment, unresolved HTTP 500, candidate binding; no controlled restart proof |
| live_candidate_sha             | Base recorded above                                                               | Immutable runner candidate, hosted run, deployed API revision/image mapping                 |

Unit fakes test orchestration and rejection/cleanup paths only, never stand in
for Cloud SQL, PG behavior, capacity or live acceptance.

## Implementation and remaining boundary

`run-restore-drill.sh` executes `restore_drill.py`: hosted/main/immutable-SHA guards,
current-variable and approved source-profile checks, recovery-window selection,
real asynchronous PITR clone, operation polling, RUNNABLE/readable checks,
source/clone readback, RTO/RPO observations, sanitized evidence and cleanup.
The workflow is dispatch-only. Its readiness step currently refuses execution
before authentication or cost; this checkpoint must not be dispatched as ready.

`readback.sql` uses a bounded read-only transaction on four authoritative tables:

| Table                                     | Migration                       | Production caller                                       |
| ----------------------------------------- | ------------------------------- | ------------------------------------------------------- |
| `ops.phase1_owned_orders`                 | V0011 runtime snapshots         | `owned-mobility/owned-mobility.repository.ts`           |
| `core.phase1_tenant_passengers`           | V0013 source-of-truth snapshots | `tenant-partner/tenant-partner.repository.ts`           |
| `reg.phase1_registry_contracts`           | V0013                           | `regulatory-registry/regulatory-registry.repository.ts` |
| `ops.phase1_notification_mail_deliveries` | V0103 notification mail outbox  | `notification-delivery/postgres-mail-outbox.ts`         |

Migration paths are under `infra/migrations/`; callers under `apps/api/src/modules/`.
No parallel schema or business write is introduced. Source is observed before
and after cloning; its count/latest write at-or-before the PITR cutoff is compared
to the clone. Concurrent source changes can make this conservative comparison
fail. It does not reconstruct old source row versions or prove row-content integrity.
All-empty observations, missing tables/timestamps, mismatches and writes after the
point fail closed. A quiet, nonempty source window may be needed; the worker does
not pause source writes. RPO is the observed point-to-last-present-write interval,
including idle time, **not a proven data-loss bound**. Database bytes and one query
duration are observations, not representative capacity/SLO acceptance.

The existing `drts-dev-db-url` secret stays in private memory and mode-0600 pgpass;
it is never put in argv, printed (even as a mask directive), or uploaded. Child
stderr is withheld because it can contain credentials. `psql -X` uses the source
and clone Auth Proxy connections only on the hosted runner. The proxy binary is
version/SHA256 pinned to [Google's v2.18.2 release](https://github.com/GoogleCloudPlatform/cloud-sql-proxy/releases/tag/v2.18.2).

Cleanup intent is persisted before clone. `finally` handles exceptions and
SIGTERM/SIGINT, including an uncertain clone API result. Delete must be accepted
and absence confirmed. The workflow `always()` step retries uncertain cleanup
only for matching run/candidate/target evidence. A lost runner, SIGKILL or lost
credentials still requires operator inspection/deletion of the **exact** target;
the task does not claim those events can guarantee automatic cleanup.

**Provisioning is incomplete.** `provision-drill-sa.sh` produces a read-only plan
after re-reading the live project and provider issuer/mapping/condition.
`--apply` and `--check-ready` exit **2 before any mutation**. The plan separates
source clone, source/clone connect, prefix-only delete, one-secret access and
SA-level WIF. General create/update/restore/restart/admin permissions are omitted.
It does not pretend an idempotent provisioner is finished. Recovery-window and
operation-polling permission behavior also needs verification under the final SA.
The task's `internal-key-exceptions.md §11.1` reference is stale at this base;
the equivalent provider-trust check is in **§14.1**. The provider is repository-wide,
not workflow-specific. Supervisor must resolve destination enforcement with
documented Cloud SQL behavior or a reviewed mediated execution design and any
required scope expansion, before the operator application path can be completed.

## Finding and validation ledger

Rejected source: `e7e7d4ba7b038f2b075e51e48b6c39b873771a0e`.
Preservation checkpoints: `c11d64a6f` (boundary/ledger), `bf0f4b5dd`
(runner/workflow/tests). No review candidate is locked while provisioning is
incomplete. The final pushed checkpoint is recorded by the canonical status
command; it is not a live candidate or CI/merge/acceptance completion.

| Finding / trigger                       | Implementation / authority                                         | Old → new result                                                                                                             | Command / evidence                                                                                                                                                                                       | Remaining                                            |
| --------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| F1: placeholder prints success          | `restore_drill.run`, real gcloud/psql calls                        | Rejected script exits 0 with only `AUTHORIZED_ISOLATED_OPS_TARGET=1`; new missing-operation/readback paths fail and clean up | Old extracted using `git show <rejected-SHA>:infra/gcp/dev/ops-drill/run-restore-drill.sh`, run with bash: exit 0; `.local/sr-live-ops-001/rejected-runner-output.txt`. New 21-test Python suite: exit 0 | No live restore                                      |
| F2/F3: wrong source / overwrite         | `context`, `validate_target`, `run`, `cleanup`                     | Only `drts-dev-db` → new run-specific clone; source/preexisting/foreign targets never deleted; no backups-restore command    | Name, preexisting-target, uncertain clone failure, signal and cleanup-denial cases pass                                                                                                                  | IAM destination boundary unresolved                  |
| F4: wrong variables/identity            | Workflow `DEV_GCP_*`, `secrets.DEV_WIF_PROVIDER`, dedicated SA     | Variables verified live; read-only provider plan passes                                                                      | `bash infra/gcp/dev/ops-drill/provision-drill-sa.sh --output .local/sr-live-ops-001/iam-plan.json`: exit 0, plan only                                                                                    | SA/roles not provisioned                             |
| F5: unapproved recurring cost           | Workflow triggers, main/SHA checks                                 | Dispatch-only, no schedule                                                                                                   | YAML parsed; every workflow run body passed `bash -n`, exit 0                                                                                                                                            | No dispatch                                          |
| F6: missing least-privilege provisioner | `provision_drill_sa.plan/main`, Google permission references above | Read-only plan only; apply deliberately exits 2 before IAM writes                                                            | Provider-trust rejection and no-write tests pass; actual `--apply`: exit 2                                                                                                                               | **Unresolved**; operator application path incomplete |
| Credential-bearing CLI errors           | `command`, `Readback`, allowlisted evidence                        | Fake CLI emits password/URL; actual shell entrypoint exits 1 and does not expose either                                      | Shell stdout/stderr, argv and evidence regression in 21-test suite                                                                                                                                       | No real secret read by worker                        |

Checks completed on 2026-10-03:

- `python3 tests/unit/system-remediation/sr-live-ops-001/test_drill.py -v`: exit 0,
  **21/21**, `.local/sr-live-ops-001/unit-results.txt`.
- `python3 -m py_compile infra/gcp/dev/ops-drill/restore_drill.py infra/gcp/dev/ops-drill/provision_drill_sa.py`:
  exit 0. `bash -n` for both entrypoints and extracted workflow run bodies: exit 0.
- `pnpm exec vitest run tests/unit/system-remediation/sr-live-ops-001/restore-drill.test.ts`:
  initial exit 0 (wrapper ran the then-19-test suite). Later rerun exited 1 **before
  loading tests**: shared `node_modules/vitest` points into another worker's unavailable
  dependency tree. The latest 21-test Python pass is independent of this issue;
  do not label the final Vitest rerun passed.
- `pnpm exec eslint tests/unit/system-remediation/sr-live-ops-001/restore-drill.test.ts --max-warnings=0`:
  exit 0. Initial Prettier check failed on this document; formatting corrected using
  `pnpm dlx prettier@3.6.2 --write` (tool cache only, no dependency/lockfile change).
- Final `pnpm dlx prettier@3.6.2 --check` on the workflow, this document and the
  Vitest wrapper: exit 0. `git diff --check`: exit 0.
- Playwright/E2E, PG runtime, capacity workload, cloud mutation and hosted acceptance
  were **not run**. Hosted artifact/E2E acceptance remains to be completed after IAM resolution.

Latest runner SHA256: `2b04a06cf1e8bd2d2fb908c138850649fa1cd7f2b6f1aceadc60faee38a76f7d`.
Provisioning-plan SHA256: `f45396fe7887e8de616d10d79b1a5d19bf191eb22c52523c0bc53034204eea8f`.

## Read-only Scheduler / revision observations

Retrieved on 2026-10-03 in this isolated worker's `.local/sr-live-ops-001/`:

- `scheduler-attempts.json`: 1,793 AttemptFinished records, observed range
  `2026-10-02T00:37:09Z`–`2026-10-03T01:31:07Z`. Mail: 1,407 HTTP 201,
  86 HTTP 401, **one HTTP 500**. Reminder: 282 HTTP 201, 17 HTTP 401.
  SHA256 `9e4558ac4a4f23062a0c2754c4846c2a8917f59fd26f7688e39938ff0fa7f38b`.
- `run-requests.json`: 1,796 POST records over a slightly different query interval,
  `2026-10-02T00:36:00Z`–`2026-10-03T01:34:00Z`. Revisions `00038-dlc`,
  `00039-jgs`, `00040-k7z`, `00041-lgc`, `00042-trm`, `00043-cq8` have respectively
  244, 264, 326, 177, 16, 647 HTTP 201s. Earlier `00036-hd4`/`00037-qx9` contain
  401s. This supports observed request continuity across revisions, not a controlled
  crash/multi-instance test. SHA256 `3f92013eea01e0083cb3fdc465e8bc2f8d2e1ff4308ca4e0a43b5fa8921040aa`.
- Retrievable success examples: `drts-dev-api-00038-dlc`, mail insertId
  `6abf149400093f2ef1aaeafe`, `2026-10-02T02:19:00.239235Z`;
  `drts-dev-api-00043-cq8`, mail `6abfdd35000232ef8d9a492b`,
  `2026-10-02T16:35:00.928917Z`; reminder `6abfdd36000b554fb9b88230`,
  `2026-10-02T16:35:02.703881Z`.
- `scheduler-failure.json`: mail insertId `1un2xt6e5p9vr`,
  `2026-10-02T18:36:03.446154129Z`, HTTP 500 / INTERNAL,
  `URL_UNREACHABLE-UNREACHABLE_5xx`. Cloud Run HTTP-500 lookup for
  18:35:50–18:36:15 returned `[]` (`run-failure.json`). Cause is **unresolved**,
  not attributed to application code or declared repaired. A blanket 100%-success
  claim does not hold for this window.
- `api-revision.json`: `drts-dev-api-00043-cq8`, image digest
  `us-central1-docker.pkg.dev/drts-dev-devcc-20260825/drts/api@sha256:a41fb04b1911a4e84f52a31c47a672398ef4b790a0a48f4f991ea695fcb5cb25`.
  Labels do not provide the deployed source SHA; the worker SHA is not a substitute.

Exact queries (all exit 0; no jobs triggered or restarted):

```bash
gcloud logging read 'resource.type="cloud_scheduler_job" resource.labels.location="us-central1" (resource.labels.job_id="drts-dev-mail-outbox-drain" OR resource.labels.job_id="drts-dev-approval-timeout-reminders-run") jsonPayload."@type"="type.googleapis.com/google.cloud.scheduler.logging.AttemptFinished"' --project=drts-dev-devcc-20260825 --freshness=24h --limit=2500 --order=asc --format='json(timestamp,insertId,resource.labels,jsonPayload.status,httpRequest.status)'
gcloud logging read 'resource.type="cloud_run_revision" resource.labels.service_name="drts-dev-api" resource.labels.location="us-central1" httpRequest.requestMethod="POST" (httpRequest.requestUrl:"/internal/scheduled-tasks/mail-outbox/drain" OR httpRequest.requestUrl:"/internal/scheduled-tasks/approval-timeout-reminders/run")' --project=drts-dev-devcc-20260825 --freshness=24h --limit=2500 --order=asc --format='json(timestamp,insertId,resource.labels,httpRequest.status,httpRequest.requestUrl)'
gcloud logging read 'insertId="1un2xt6e5p9vr" resource.type="cloud_scheduler_job"' --project=drts-dev-devcc-20260825 --limit=2 --format='json(timestamp,insertId,jsonPayload.debugInfo,jsonPayload.status,httpRequest.status)'
gcloud logging read 'resource.type="cloud_run_revision" resource.labels.service_name="drts-dev-api" timestamp>="2026-10-02T18:35:50Z" timestamp<="2026-10-02T18:36:15Z" httpRequest.status=500' --project=drts-dev-devcc-20260825 --limit=20 --format='json(timestamp,insertId,trace,resource.labels,httpRequest.status,httpRequest.requestUrl)'
gcloud run revisions describe drts-dev-api-00043-cq8 --project=drts-dev-devcc-20260825 --region=us-central1 --format='json(metadata.name,metadata.labels,status.imageDigest)'
```

## Offline Scheduler restart assessment tool (SR-LIVE-OPS-001-DEV-2)

Owner **Gemini2**, reviewer **Claude2**, parent task **SR-LIVE-OPS-001**.
Branch `gemini2/sr-live-ops-001-dev-2`, `origin/dev` base SHA
`badc2f48f8487a73940225b2aa4cb8be4edbbe89`. Prior delivery `SR-LIVE-OPS-001-DEV`
(merge `f12a8eeb5145f63aaeb405e3b38edc14b44957c8`, PR #4159) only updated
`sweep_drill.py`, `validate_live_evidence.py`, and `test_drill.py` to reject
cross-base and empty restore/sweep receipts; no scheduler restart assessment tool
existed on `origin/dev`.

Scoped files: `infra/gcp/dev/ops-drill/assess_scheduler_restart.py`,
`tests/unit/system-remediation/sr-live-ops-001/test_drill.py`, and this appended
section. Historical lines above are unchanged. Untouched files:
`validate_live_evidence.py` (stays `scheduled_restart=not_evaluated`),
`.github/workflows/ci-integ.yml`,
`infra/gcp/dev/scheduler/confirm-job-attempt.sh`, and
`infra/gcp/dev/scheduler/provision-dev-scheduler.sh`.

### CLI usage

```bash
python3 infra/gcp/dev/ops-drill/assess_scheduler_restart.py \
  --scheduler-export scheduler-attempts.json \
  --run-export run-requests.json \
  --schedules schedules.json \
  --revision-map revision-map.json \
  --window-start 2026-10-02T18:30:00Z \
  --window-end 2026-10-02T18:41:00Z \
  --scheduler-limit 2500 \
  --run-limit 2500 \
  --restart-receipt restart-receipt.json \
  --output scheduler-restart-assessment.json
```

Optional flags: `--restart-receipt`, `--run-limit` (defaults to
`--scheduler-limit`), `--project` (default `drts-dev-devcc-20260825`),
`--region` (default `us-central1`), `--service` (default `drts-dev-api`), and
`--output`.

### Input formats

- `--scheduler-export` and `--run-export`: JSON arrays exported directly by the
  read-only `gcloud logging read` commands in
  `Read-only Scheduler / revision observations` above.
- `--schedules`: JSON object mapping `job_id` to a uniform 5-field UTC cron
  string matching `infra/gcp/dev/scheduler/provision-dev-scheduler.sh` (for
  example `"* * * * *"`, `"*/5 * * * *"`, `"*/15 * * * *"`, `"15 * * * *"`,
  `"0 */2 * * *"`) or `{"schedule": "...", "grace_seconds": 30}`. Explicit
  `grace_seconds` must be finite and satisfy `0 <= grace_seconds <= interval // 2`
  (default: `min(60, interval // 2)` — 30s for 1-minute jobs, 60s for 5-minute+
  jobs).
- `--revision-map`: JSON object mapping Cloud Run `revision_name` to
  `{"image_digest": "...@sha256:...", "candidate_sha": "<40-hex>"}` (also
  accepts the `gcloud run revisions describe` `status.imageDigest` shape).
- `--restart-receipt` (optional): JSON object with `receipt_id`, `restart_type`
  (`controlled_restart`, `controlled_revision_restart`, or
  `controlled_instance_restart`), `project`, `region`, `service`, `restarted_at`
  (strictly inside `(window_start, window_end)`), plus optional
  `before_revision`, `after_revision`, and `jobs`.

Identifier fields are validated with strict character allowlists:
`project`, `region`, `service`, and `revision_name` (including receipt
`before_revision`/`after_revision` and `revision-map` keys) must match
`^[a-z0-9][a-z0-9-]{0,62}$`; `job_id`, `insertId`, and `receipt_id` must match
`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`.

### Assessment boundaries and verdict rules

- **Offline only:** reads local JSON files; never invokes `gcloud`, `git`, the
  network, or any job trigger or restart.
- **AttemptFinished authority:** attempt outcome is decided solely from
  Scheduler `AttemptFinished` records, matching `confirm-job-attempt.sh` (known
  non-OK `google.rpc.Code` fails even when `httpRequest.status` is 2xx; `"OK"`
  succeeds; empty/absent/unrecognized status falls back to same-record HTTP 2xx;
  otherwise `unconfirmed`). Raw `rpc_status` is preserved in conflict
  fingerprints and classification, while unrecognized status strings are masked
  to `"UNRECOGNIZED_STATUS"` in output. Cloud Run `POST` logs corroborate
  revision traffic only (`corroboration_only_not_attempt_outcome`) and never
  decide attempt success.
- **Deterministic deduplication:** deduplicates by `insertId` and sorts by UTC
  timestamp (including fractional digits beyond microseconds) so reordered or
  duplicated exports produce identical output. Conflicting content for the same
  `insertId` fails closed.
- **Per-job cron-tick alignment and item listing:** computes every scheduled UTC
  tick within `[window_start, window_end]` from the cron expression (interval
  and minute phase), maps each attempt to its originating scheduled tick so
  normal completion lag (for example 52.1s on a 5-minute reminder job) does not
  create false gaps, excludes window-tail ticks whose completion grace exceeds
  `window_end` (`pending_window_end_ticks`), and lists every missed expected
  tick (`missed_ticks`), failed attempt, and unconfirmed attempt individually
  rather than collapsing to a success rate. Observed adjacent attempt intervals
  (`min_interval_seconds` / `max_interval_seconds`) remain reported for context.
- **Receipt revision corroboration:** when a restart receipt specifies
  `before_revision` and/or `after_revision`, checks Cloud Run `POST` traffic
  around `restarted_at`: `before_revision` must be observed strictly before
  `restarted_at`, and `after_revision` must be observed strictly after
  `restarted_at`. Brief overlap (draining `before_revision` after `restarted_at`
  or warming `after_revision` before `restarted_at`) is allowed. Results are
  reported in `cloud_run.revision_corroboration`; any contradiction prevents
  `restart_continuity_observed` and yields `restart_not_established`.
- **Verdicts:**
  - `restart_not_established`: no explicit restart receipt is provided
    (including revision-change-only rollouts), receipt `before_revision` /
    `after_revision` contradicts observed Cloud Run traffic, or a targeted job
    lacks pre-restart or post-restart success.
  - `restart_degraded`: an explicit corroborated receipt is present and targeted
    jobs have pre/post-restart successes, but the first post-restart attempt did
    not succeed (for example HTTP 500) or any failed attempt, unconfirmed
    attempt, or missed scheduled tick exists in the window.
  - `restart_continuity_observed`: an explicit corroborated receipt is present
    and every targeted job has clean pre-restart and post-restart successes with
    no failures, unconfirmed attempts, or missed scheduled ticks.
- **Candidate binding:** marks `candidate_binding` as `candidate_unbound` when
  any observed or receipt revision lacks `image_digest` or `candidate_sha`;
  never substitutes local `git HEAD`.
- **Fail-closed exit and stale output cleanup:** exits `1` when raw export
  count reaches the query limit (checked before deduplication), the time window
  is invalid/incomplete or a record/restart falls outside it,
  project/region/service/job mismatches, an identifier violates its allowlist,
  `grace_seconds` exceeds `interval // 2`, a sample is empty, or JSON/schema is
  malformed. When `--output` is set and the run fails, any pre-existing file or
  symlink at that path is removed so stale results are not reused.
- **Sanitized output:** allowlisted fields only (job names, revision names,
  `insertId`s, timestamps, canonical statuses or `UNRECOGNIZED_STATUS`, counts,
  intervals, expected/covered/pending/missed ticks, canonical `sha256:` digests,
  and `candidate_sha`). Omits URLs, registry hostnames, headers, credentials,
  raw unrecognized `rpc_status`, and raw `debugInfo`, and emits
  `live_acceptance_status: "not_live_acceptance"`.

### Rework verification ledger (Claude2 review of `f2c1c174f`)

Parent candidate `f2c1c174fbb4a689ba52311142ebfef88f91266e` (PR #4362) was
reopened by Claude2 with findings `R1`–`R4` and three non-blocking
improvements. Machine evidence (compact deltas only; large exports are not
copied): `.local/sr-live-ops-001-dev-2/old-f2c1c174f-repro.txt` and
`.local/sr-live-ops-001-dev-2/new-repro-check.txt`. Referenced read-only real
exports (not copied or committed):

- `/home/lupin/workspace/drts-fleet-platform/.local/full-system-completion-20261008/ops-preflight/scheduler-attempts.json`
  (`293357` bytes, sha256
  `7dc4e80c65d32148bb3b5dac92614e882f21838a22b9f8d7eb8463018cdc4b14`, `300`
  records)
- `/home/lupin/workspace/drts-fleet-platform/.local/full-system-completion-20261008/ops-preflight/api-scheduler-requests.json`
  (`691285` bytes, sha256
  `4aafe598af118c5584154f7ec663aa5af58c9446f54137dd581f13db7b089e99`, `500`
  records; `300` in window `2026-10-07T22:28:30Z`–`2026-10-08T02:39:00Z`)

| Finding / acceptance item                                         | Source / change                                                                                                                                                                                  | Old `f2c1c174f` → new candidate result                                                                                                                                                                                                                                                                       | Command / evidence                                                                                                                 | Remaining / external gate                            |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| R1(a): false gap from completion lag on cron ticks (Acceptance 4) | `assess_scheduler_restart.py`: `parse_cron_schedule`, `generate_window_ticks`, `_utc_epoch_seconds`, per-job `missed_ticks` / `pending_window_end_ticks`; default grace `min(60, interval // 2)` | Real export + synthetic receipt (`00:30:30Z`): old reported `rem_gap_count=1` (`00:55:11`→`01:00:52`, `340.93s`) and `restart_degraded` → new reports `rem=50/50`, `mail=250/250`, `missed=0`, `pending=['2026-10-08T02:39:00Z']`, `restart_continuity_observed`                                             | `old-f2c1c174f-repro.txt` vs `new-repro-check.txt`; `test_r1a_synthetic_completion_lag_and_pending_window_end_tick` (exit `0`)     | Live export collection stays on `SR-LIVE-OPS-001`    |
| R1(b): missed boundary ticks undetected (Acceptance 4)            | Same cron-tick matching loop (`expected_ticks` vs `attempts_by_tick`)                                                                                                                            | Baseline with `mail-30` and `rem-30` removed (`window_start=18:30:00Z`): old `gaps=[]`, `restart_continuity_observed` → new lists `2026-10-02T18:30:00Z` (`window_start_missed`) for both jobs, `restart_degraded`                                                                                           | `old-f2c1c174f-repro.txt` vs `new-repro-check.txt`; `test_r1b_missing_boundary_and_consecutive_middle_ticks_listed` (exit `0`)     | Live export collection stays on `SR-LIVE-OPS-001`    |
| R2: raw identifier / status echo leaks (Acceptance 8)             | `GCP_NAME_RE`, `IDENTIFIER_RE`, `sanitize_rpc_status` (`UNRECOGNIZED_STATUS`); raw status retained in conflict fingerprint & classification                                                      | Old echoed `https://user:TOPSECRET@h.invalid/x` across `receipt_id`, `before_revision`, `after_revision`, failed `sched insertId`, `run revision_name`, `rpc_status`, and `Bearer TOPSECRET` → new rejects all identifier fields (`DrillError`) and masks unrecognized `rpc_status` to `UNRECOGNIZED_STATUS` | `old-f2c1c174f-repro.txt` vs `new-repro-check.txt`; `test_r2_identifier_allowlists_and_unrecognized_rpc_status_masking` (exit `0`) | Live export sanitization verified against live shape |
| R3: receipt vs Cloud Run revision contradiction (purpose)         | `cloud_run.revision_corroboration` and verdict precedence in `assess()`                                                                                                                          | Receipt `A->B` with only `A`, reversed `B->A`, or unobserved `drts-dev-api-99999-zzz`: old returned `restart_continuity_observed`, `reasons=[]` → new returns `restart_not_established` with explicit mismatch reasons; brief overlap still corroborated                                                     | `old-f2c1c174f-repro.txt` vs `new-repro-check.txt`; `test_r3_receipt_revision_corroboration_and_overlap` (exit `0`)                | Real controlled-restart receipt stays external       |
| R4: missing pre/post-restart success negative coverage (Acc. 9)   | `test_r4_missing_pre_or_post_restart_success_is_not_established` (all-failed and zero-attempt pre/post cases)                                                                                    | Old mutation (`if not before_succeeded:` or `if not after_succeeded:` → `if False:`): `10/10` passed (`wasSuccessful=True`) → new suite fails both mutations (`run=16`, `failures=1`, `errors=0`, `wasSuccessful=False`)                                                                                     | `old-f2c1c174f-repro.txt` vs `new-repro-check.txt`; temp mutation copy deleted after check                                         | Full `test_drill.py` + hosted CI on new SHA          |
| Non-blocking: stale `--output`, grace cap, region mismatch        | `main()` unlinks existing `--output` file/symlink on error; `parse_schedules` caps finite `grace_seconds <= interval // 2`; region tests                                                         | Verified stale file deleted on exit `1`; `grace_seconds` in `{59, 31, -1, nan, inf}` for 1m and `151` for 5m rejected; `scheduler_region_mismatch`, `run_region_mismatch`, and `restart_receipt_scope_mismatch` rejected                                                                                     | `test_stale_output_removed_on_cli_failure_and_grace_and_region_guards` (exit `0`)                                                  | None                                                 |

### Handoff back to SR-LIVE-OPS-001

Once an authorized live environment and candidate exist, the `SR-LIVE-OPS-001`
evidence collector runs `assess_scheduler_restart.py` against the actual
exported Scheduler logs, Cloud Run `POST` logs, schedule definitions, revision
map, and controlled-restart receipt. All five external acceptance gates
(`authorized_isolated_ops_target`, `backup_restore_readback`,
`rpo_rto_capacity_baseline`, `scheduled_job_restart_proof`,
`live_candidate_sha`) remain on `SR-LIVE-OPS-001`; merging this tool card does
not satisfy any of them.

### Local verification (synthetic data only)

No `gcloud`, deployment, workflow dispatch, database, or browser was run.

| Command                                                                                                                | Exit code | Result                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `python3 -m py_compile infra/gcp/dev/ops-drill/assess_scheduler_restart.py`                                            | `0`       | Syntax compilation passed                                                                                                                                          |
| `python3 -m unittest tests/unit/system-remediation/sr-live-ops-001/test_drill.py -k SchedulerRestartAssessmentTest -v` | `0`       | `16/16` passed in `0.497s` (prior 10 updated + 6 rework regressions covering R1(a)/(b), R2, R3, R4, stale `--output`, grace cap, and region mismatches)            |
| `python3 -m unittest tests/unit/system-remediation/sr-live-ops-001/test_drill.py -v`                                   | `0`       | `72/72` passed in `73.006s` (56 existing `RestoreDrillTest` + 16 `SchedulerRestartAssessmentTest`)                                                                 |
| `python3 tools/ci/check_test_coverage.py`                                                                              | `0`       | `all 130 test files yield tests CI runs.`                                                                                                                          |
| R1–R4 old vs new probe + temp mutation check                                                                           | `0`       | `.local/sr-live-ops-001-dev-2/old-f2c1c174f-repro.txt` vs `new-repro-check.txt`; both `before_succeeded`/`after_succeeded` mutations fail (`run=16`, `failures=1`) |
| `pnpm exec prettier --check docs/04-uat/system-remediation-20260906/SR-LIVE-OPS-001.md`                                | `0`       | Formatting verified before commit                                                                                                                                  |
| `git diff --check`                                                                                                     | `0`       | No whitespace errors                                                                                                                                               |
| `python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD`                                          | `0`       | Verified after task commit before push                                                                                                                             |

## Read-only Scheduler restart export workflow (SR-LIVE-OPS-001-DEV-3)

Owner **Gemini2**, reviewer **Claude2**, parent task **SR-LIVE-OPS-001**.
Branch `gemini2/sr-live-ops-001-dev-3`, `origin/dev` base SHA
`70d08b13d84db03a95fff1b8ed2be704e88c6e91`. Checked repository history and PRs
before starting: PR #4362 (`SR-LIVE-OPS-001-DEV-2`) delivered the offline
assessor `assess_scheduler_restart.py` only; no Scheduler restart exporter or
manual export workflow existed on `origin/dev`.

Scoped files: `infra/gcp/dev/ops-drill/export_scheduler_restart.py`,
`tests/unit/system-remediation/sr-live-ops-001/test_drill.py`,
`.github/workflows/ci-integ.yml`, and this appended section. Historical lines
above and `assess_scheduler_restart.py`, `validate_live_evidence.py`,
`confirm-job-attempt.sh`, and `provision-dev-scheduler.sh` are unchanged.

### Scope and read-only boundary

- `export_scheduler_restart.py` enforces an internal read-only command allowlist:
  - `gcloud scheduler jobs list` (`cloudscheduler.jobs.list`)
  - `gcloud run revisions list` (`run.revisions.list`)
  - `gcloud run revisions describe` (`run.revisions.get`, only when list output omits `imageDigest` or `DRTS_CANDIDATE_SHA`, or for an observed revision absent from the list)
  - `gcloud logging read` (`logging.logEntries.list`)
  - `gh run view` (`actions:read`)
- No Cloud Scheduler job is triggered, no Cloud Run service is restarted or
  deployed, no IAM policy or GitHub variable is modified, no restore drill is
  executed, and this card performed **no live cloud read**.
- Schedule definitions come strictly from actual `gcloud scheduler jobs list`
  output. If reading fails or is denied, the script exits `1`, removes stale
  output files, writes a sanitized `export-manifest.json` naming the denied
  command and required/reported permission names (excluding service account
  domains, emails, tokens, and raw stderr), and never substitutes hardcoded
  defaults from `provision-dev-scheduler.sh`.
- Any Scheduler job targeting `/api/internal/scheduled-tasks/*` or
  `/internal/scheduled-tasks/*` whose state is not `ENABLED` (`PAUSED`,
  `DISABLED`, `UPDATE_FAILED`, etc.) or whose `httpMethod` is not `POST` fails
  closed (`exit 1`, removes stale data files, and emits `failure_code`
  `scheduler_job_not_enabled` or `scheduler_job_not_post` with the sanitized
  `job_id`, `state`, and `http_method` in `export-manifest.json` and stderr).
  Unrelated paths continue to be ignored.
- Cloud Run logs are queried with `httpRequest.requestMethod="POST"` and
  `httpRequest.userAgent="Google-Cloud-Scheduler"` matching the discovered route
  paths, re-filtered in memory on exact route path, `POST`, and `userAgent`,
  and stripped of `requestUrl`, `userAgent`, headers, tokens, `remoteIp`,
  `textPayload`, `debugInfo`, registry hostnames, account emails, and PII before
  writing. **Security caveat:** `User-Agent` is caller-controlled and serves
  only as a log noise filter (for example excluding manual `curl` POST probes),
  **not** as authentication or caller-identity proof.
- Empty results, query failures, permission denials, and query-limit truncation
  (checked on raw record count **before** deduplication or route filtering) all
  exit `1` with concrete `failure_code` values and remove stale data files.

### Observation target and controlled-restart basis for Claude2 review

- Initial target deployment run: **`50708287957`** (`Deploy — Dev`,
  `headSha` **`06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d`**,
  `Deploy services` job `156512787875`: `2026-12-21T03:54:14Z`–`2026-12-21T03:58:14Z`,
  step `Deploy — api` started `2026-12-21T03:55:01Z`, followed by API
  reconcile steps within the same deploy job).
- In `deploy-dev.yml`, `drts-dev-api` is deployed with `--min-instances 1
--max-instances 1`.
- The exporter builds `restart-receipt.json` **only** from the actual completed
  deployment run record and actual preceding/new Ready Cloud Run revisions
  matching the deploy window and `DRTS_CANDIDATE_SHA`. Deploy job `steps` must
  be present and non-empty with a successful `Deploy — api` step (no fallback to
  job start time). `before_revision` must be a Ready revision created strictly
  before `Deploy — api` `startedAt` (excluding interim secret-release
  revisions from the same deploy). For retired revisions
  (`Ready.reason == "Retired"`), `restarted_at` is read from
  `ContainerHealthy.lastTransitionTime` instead of the overwritten retirement
  timestamp on `Ready`; otherwise it is read from `Ready.lastTransitionTime`.
  `restarted_at` must exist (no fallback to `creationTimestamp`) and fall within
  `[after_revision.creationTimestamp, deploy_window_end]`; `export-manifest.json`
  records `restarted_at_source` (`Ready` or `ContainerHealthy`). Missing deploy
  record/steps, failed deploy run/job/step, SHA mismatch, missing before/after
  revision, missing ready timestamp, or out-of-window ready timestamp exits `1`
  without generating `restart-receipt.json`.
- Receipt fields: `restart_type: "controlled_revision_restart"`,
  `receipt_id: "deploy-run-<deploy_run_id>"` (for example
  `deploy-run-50708287957`).
- **Review basis:** whether deploy run `50708287957` qualifies as a
  controlled revision restart (and whether any multi-revision reconcile sequence
  inside `Deploy services` satisfies the restart continuity requirement) is
  determined by **Claude2 independent review** after the live read-only export
  artifact is collected.

### `ci-integ.yml` workflow change and input-limit check

- GitHub Actions `workflow_dispatch.inputs` allows up to **25** inputs.
- Existing inputs: **16**. Added inputs: **2** (`readonly_scheduler_restart_export`
  boolean default `false`, and `scheduler_deploy_run_id` string default `""`),
  reusing existing `ref` and `expected_runtime_sha`. Total: **18 / 25**.
- Added one manual-only job: `readonly-scheduler-restart-export`
  (`if: github.event_name == 'workflow_dispatch' && inputs.readonly_scheduler_restart_export == true`,
  `timeout-minutes: 10`, permissions `contents: read`, `actions: read`,
  `id-token: write`).
- It validates full immutable definition SHA (`inputs.ref == GITHUB_SHA`), full
  expected deploy SHA, numeric deploy run ID, and dev project/region **before**
  authenticating via `google-github-actions/auth@v2` using the existing
  deploy WIF identity, then runs `export_scheduler_restart.py`, runs
  `assess_scheduler_restart.py`, and uploads the sanitized
  `.artifacts/dev-scheduler-restart-export/` directory (retention 30 days,
  including sanitized failure manifests when export fails).
- Never runs on `push` or `pull_request`; no existing job name, required check
  (`ci-integ`), or static/E2E gate was altered.

### Non-acceptance notice

> **Offline fake-`gcloud` tests and a successful
> `readonly-scheduler-restart-export` workflow run do NOT equal
> `scheduled_job_restart_proof` passing** (or any of the five external
> acceptance gates on `SR-LIVE-OPS-001`). Both the exporter manifest and the
> assessor output emit `live_acceptance_status: "not_live_acceptance"`.

### Handoff back to SR-LIVE-OPS-001

After Claude2 review, CI, and merge to `dev`, record the merged full `dev` SHA
and let `SR-LIVE-OPS-001` dispatch one live read-only run:

```bash
gh workflow run ci-integ.yml \
  --ref dev \
  -f ref=<MERGED_DEV_FULL_SHA> \
  -f readonly_scheduler_restart_export=true \
  -f expected_runtime_sha=06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d \
  -f scheduler_deploy_run_id=50708287957
```

Then retrieve artifact `dev-scheduler-restart-export-50708287957-<run_id>` and
submit it to **Claude2** for independent review of `scheduled_job_restart_proof`.
If Cloud Logging uses the default 30-day retention period, logs from
`2026-12-20`–`2026-12-21` expire around **`2027-01-19`**, so the live readback
should be scheduled promptly after merge.

### Verification ledger (AI_COLLABORATION_GUIDE.md §0.7)

Offline synthetic data and fake external CLIs only; no live `gcloud`,
workflow dispatch, job trigger, restart, deployment, database, or browser was
executed.

| Finding / acceptance item                                                                | Source / change                                                                                        | Old → new result                                                                                                                                                                                                                  | Command, exit code, and evidence                                                                                                     | Remaining / external gate                          |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| Exporter output feeds unchanged `assess_scheduler_restart.py`                            | `export_scheduler_restart.py`: `export_scheduler_restart`, `main`                                      | No exporter existed → all 5 exported JSON files feed `assess_files` directly (`restart_continuity_observed`, `candidate_bound`)                                                                                                   | `test_normal_export_feeds_assessor_read_only_and_covers_all_jobs_around_switch` (exit `0`); `describe` fallback test (exit `0`)      | Live read-only export on `SR-LIVE-OPS-001`         |
| Receipt built only from actual deploy run + before/after revisions                       | `_read_deploy_run`, `_select_deploy_revisions`                                                         | Missing run/404, failed run/job/step, SHA mismatch, or missing before/after rev → exit `1`, no `restart-receipt.json` fabricated                                                                                                  | `test_missing_deploy_record_or_revisions_never_fabricate_receipt` (7 subtests, exit `0`)                                             | Claude2 review of live deploy run `50708287957`    |
| Query failures, permission denial, empty results, and limit truncation fail closed       | `_run_readonly_gcloud`, `_run_readonly_gh`, `_read_schedules`, `_read_and_sanitize_*`                  | All negative paths exit `1` with concrete `failure_code`, denied command/permission names, and stale output cleanup                                                                                                               | `test_empty_results_*`, `test_permission_denied_*`, `test_query_limit_reached_*`, `test_command_failure_malformed_json_*` (exit `0`) | Verify real deploy SA IAM permissions on live run  |
| Missed ticks and failed attempts preserved (never masked)                                | `_read_and_sanitize_scheduler_logs`                                                                    | Missed 5m reminder tick and `INTERNAL`/500 mail attempt export cleanly (`exit 0`) → assessor verdict `restart_degraded`                                                                                                           | `test_missed_tick_and_failed_attempt_preserve_evidence_for_degraded_verdict` (exit `0`)                                              | Live Scheduler logs around `2026-12-21T03:55Z`     |
| Sanitized output omits URLs, headers, tokens, accounts, and PII                          | Allowlist projection + `sanitize_rpc_status` + `_extract_gcp_permissions` domain exclusion             | Fixed `iam.gserviceaccount.com` false-positive regex match found by test → zero forbidden strings in outputs/stdout/stderr                                                                                                        | `test_sanitized_outputs_strip_urls_headers_tokens_accounts_and_pii` & `test_permission_denied_*` (exit `0`)                          | Re-verify sanitized artifact after live run        |
| `ci-integ.yml` adds one manual read-only job + 2 inputs (18/25), unchanged required jobs | `.github/workflows/ci-integ.yml`: `readonly-scheduler-restart-export`                                  | 16 inputs → 18 inputs (<= 25); manual-only `workflow_dispatch`; `push`/`PR` untouched; existing job & required check names intact                                                                                                 | `test_ci_integ_workflow_adds_only_manual_readonly_scheduler_export_job` (exit `0`); YAML + 4x `bash -n` + Prettier (exit `0`)        | Hosted CI + live dispatch after merge to `dev`     |
| New tests in `test_drill.py`; existing 72 pass                                           | `tests/unit/system-remediation/sr-live-ops-001/test_drill.py`: `SchedulerRestartExportTest` (10 tests) | 72 → 82 tests passing (initial `68.404s`, final rerun `87.033s` under VM load)                                                                                                                                                    | `python3 -m unittest tests/unit/system-remediation/sr-live-ops-001/test_drill.py -v` (exit `0`, `82/82` in `87.033s`)                | Hosted CI on candidate SHA                         |
| CI contract checks & coverage                                                            | Unchanged `tools/ci/` contracts                                                                        | All 130 tracked Python test files covered; 207 CI contract tests green                                                                                                                                                            | `python3 tools/ci/check_test_coverage.py` (exit `0`); `tools/ci/test_*.py` batch (exit `0`, `207/207`); `py_compile` (exit `0`)      | Full PR CI after handoff                           |
| Local Vitest wrapper (`restore-drill.test.ts`, untouched, out of scope)                  | `restore-drill.test.ts` runs `test_drill.py` with a 90s `execFileSync` timeout                         | `1/2` passed (`pg` credentials); `1/2` hit `ETIMEDOUT` (`90.03s`) on shared VM load avg `12.97` (`RestoreDrillTest`=`96.62s`, `SchedulerRestartAssessmentTest`=`0.97s`, `SchedulerRestartExportTest`=`5.38s` load / `2.97s` idle) | `pnpm exec vitest run tests/unit/system-remediation/sr-live-ops-001/restore-drill.test.ts` (exit `1`, NOT claimed passed locally)    | Verify on hosted CI runner after handoff           |
| Documentation states offline tests / workflow green != `scheduled_job_restart_proof`     | This section (`Non-acceptance notice`)                                                                 | Explicitly stated here and in `live_acceptance_status: "not_live_acceptance"`                                                                                                                                                     | Document review + `prettier --check` + `git diff --check`                                                                            | `scheduled_job_restart_proof` stays on parent card |

### R1 rework verification ledger (Claude2 review of `a5446c353`)

PR #4553 candidate `a5446c35319d56d828191718e0dd8197aed59a35` was reopened by
Claude2 with findings `F1`–`F6`
(`.local/sr-live-ops-001-dev-3-review-20261224/REVIEW-R1.md`). Compact local
evidence logs (no large exports copied) are stored under
`.local/sr-live-ops-001-dev-3/r1-rework-*.txt`. No live cloud read, workflow
dispatch, job trigger, restart, deployment, or IAM/variable change was run.

| Finding                                                                     | Source / change                                                                                                                                                                                                                     | Old `a5446c353` → fixed result                                                                                                                                                                                                                                                                                                                                          | Command, exit code, and evidence                                                                                                                        | Remaining / external gate                                       |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| F1 (blocking): retired `Ready.lastTransitionTime` gives retirement time     | `export_scheduler_restart.py`: `_parse_revision_object` (`ContainerHealthy` when `Ready.reason == "Retired"`), `_select_deploy_revisions` (`created_utc <= restarted_utc <= deploy_window_end_utc`), `manifest.restarted_at_source` | Retired real/synthetic target returned `exit 0` with retirement time (`10:22:55Z` / `02:20:07Z`) and `receipt_after_revision_missing_post_restart_traffic` → returns `01:09:25.190858Z` (`ContainerHealthy`) / `01:09:25.236904Z` (`Ready`), `corroborated`, `restart_continuity_observed`; out-of-window ready time exits `1` (`revision_ready_outside_deploy_window`) | `real.py` (exit `0`, both serving & retired cases); `test_f1_f3_retired_and_active_ready_timestamps_and_window_bounds` (exit `0`); `r1-rework-real.txt` | Live read-only export of run `50708287957` on `SR-LIVE-OPS-001` |
| F2 (blocking): API logs did not filter `Google-Cloud-Scheduler`             | `export_scheduler_restart.py`: `SCHEDULER_USER_AGENT`, query & in-memory filter in `_read_and_sanitize_run_logs`; `userAgent` omitted from output                                                                                   | Single manual `curl/8.5.0` 401 POST on new revision produced `corroborated` / `restart_continuity_observed` → excluded in query & memory, `receipt_after_revision_not_observed`, `restart_not_established`; all-curl/missing-UA logs exit `1` (`empty_run_export`); caveat documented above                                                                             | `probe.py` P1 (exit `0`); `test_f2_manual_curl_post_excluded_from_run_corroboration` (exit `0`); `r1-rework-probe.txt`                                  | `User-Agent` is caller-controlled filter, not auth proof        |
| F3 (blocking): fallback values for missing `steps` / `lastTransitionTime`   | `export_scheduler_restart.py`: `_read_deploy_run` (`missing_deploy_job_steps`), `_select_deploy_revisions` (`missing_revision_ready_timestamp`)                                                                                     | Empty/missing `steps` and missing `Ready.lastTransitionTime` exited `0` with synthesized timestamps → both exit `1` with named codes and no `restart-receipt.json`                                                                                                                                                                                                      | `probe.py` P2/P2b (exit `0`); `test_f1_f3_retired_and_active_ready_timestamps_and_window_bounds` (exit `0`)                                             | None                                                            |
| F4 (blocking): non-ENABLED / non-POST scheduled-tasks jobs silently skipped | `export_scheduler_restart.py`: `_read_schedules` checks `route_path` before `state`/`httpMethod`; `ExportFailure.ineligible_scheduler_jobs`, manifest & stderr                                                                      | `PAUSED` / `DISABLED` / `UPDATE_FAILED` regulatory job exited `0` as `restart_continuity_observed` with no mention → exits `1` (`scheduler_job_not_enabled` / `scheduler_job_not_post`), reports sanitized `job_id`, `state`, `http_method`, removes stale files; unrelated paths ignored                                                                               | `probe.py` P4/P4b (exit `0`); `test_f4_ineligible_scheduled_task_jobs_fail_closed_with_job_and_state` (exit `0`)                                        | Verify live Scheduler job states during readback                |
| F5 (should fix): interim old-SHA revision selected as `before_revision`     | `export_scheduler_restart.py`: `_select_deploy_revisions` requires `rev["created_utc"] < deploy_info["deploy_window_start_utc"]`                                                                                                    | Interim revision created at `03:55:08Z` (after `Deploy — api` `03:55:01Z`) was chosen as `before_revision` → skipped, `00210-aaa` selected (`corroborated`, `restart_continuity_observed`); absent pre-deploy revision exits `1`                                                                                                                                        | `probe.py` P5 (exit `0`); `test_f5_interim_old_sha_revision_during_deploy_not_selected_as_before_revision` (exit `0`)                                   | None                                                            |
| F6 (should fix): missing negative tests for rejection guards                | `test_drill.py`: `test_f6_deploy_revision_timezone_and_gh_permission_rejection_guards`, in-process checks in `test_f2_*`, non-Ready skip cases                                                                                      | 9 mutations survived on `a5446c353` → all 22/22 `mut.py` mutations and all 9/9 new F1–F5 guard mutations `CAUGHT` (`0` survived)                                                                                                                                                                                                                                        | `mut.py` + `r1-rework-mut.txt` + `r1-rework-mut-recheck.txt` + `r1-rework-new-mut.txt` (exit `0`)                                                       | Hosted CI + Claude2 R2 review on new candidate SHA              |

Unchanged from R1 review pass: `.github/workflows/ci-integ.yml` (still +2
inputs, 18/25, single manual-only `readonly-scheduler-restart-export` job) and
`assess_scheduler_restart.py` (zero modifications). Full offline suite expanded
from `82` to `87` tests (`72` existing + `15` `SchedulerRestartExportTest`).

## First live read-only Scheduler restart export (SR-LIVE-OPS-001-DEV-4)

Owner **Gemini2**, reviewer **Claude2**, parent task **SR-LIVE-OPS-001**.
Branch `gemini2/sr-live-ops-001-dev-4`, `origin/dev` base SHA
`b90c9cad6a487ee05959a01d69b4ed8999927281`. Verified ancestors of `origin/dev`:

- `4cb6f2b8d4c3f8a970f196211b91a52bc89f8aeb` (`SR-LIVE-OPS-001-DEV-3`, PR #4553,
  read-only exporter and manual workflow job)
- `57871ed825a615ae15d224b821d473e1b5a2812a` (`SR-LIVE-OPS-001-DEV-2`, PR #4362,
  offline assessor)

This card performs the first read-only live export from shared dev via the
existing `ci-integ.yml` `readonly-scheduler-restart-export` job and records the
resulting offline assessment. It does not deploy, restart services, trigger
Cloud Scheduler jobs, create clones, run restore drills/load tests/`--check-ready`,
modify IAM or GitHub variables, touch production, or register
`scheduled_job_restart_proof` on `SR-LIVE-OPS-001`.

### Pre-committed target deployment and observation window (locked before export)

Verified read-only via GitHub API (`gh run view 51560880604`) before dispatching
any export, with no active or queued `Deploy — Dev` run:

- **Target workflow**: `Deploy — Dev`
- **Target run ID / attempt**: `51560880604` / attempt `1`
- **Event / source ref**: `push` / `publish/v2026.12.24.0`
- **Deployed full SHA**: `1e57a54869ea6a17f5418d46a9ce986a2087b65e`
- **Run status / conclusion**: `completed` / `success` (`22/22` jobs `success`)
- **Run created / updated (UTC)**: `2026-12-24T09:59:41Z` / `2026-12-24T11:14:53Z`
- **Deploy job**: `Deploy services`, job ID `159363921018` (`success`,
  `2026-12-24T10:14:36Z`–`2026-12-24T10:21:57Z`)
- **API deploy step**: step 11 `Deploy — api` (`success`,
  `2026-12-24T10:15:39Z`–`2026-12-24T10:17:22Z`), followed by API reconcile steps
  12, 34, and 37 ending `2026-12-24T10:21:34Z`
- **Observation target (`project` / `region` / `service`)**:
  `drts-dev-devcc-20260825` / `us-central1` / `drts-dev-api`

Observation window rule (locked directly to `export_scheduler_restart.py`
defaults: `min_intervals_each_side = 2`, `scheduler_limit = 2500`,
`run_limit = 2500`):

- `deploy_window_start = 2026-12-24T10:15:39Z` (step 11 `Deploy — api`
  `startedAt`)
- `deploy_window_end = 2026-12-24T10:21:57Z` (`Deploy services` job
  `completedAt`)
- `max_interval_seconds`: derived strictly from live `gcloud scheduler jobs list`
  output (no hardcoded fallback)
- `max_grace_seconds = min(60, max_interval_seconds // 2)`
- `span_seconds = max(2 * max_interval_seconds + max_grace_seconds, 1800)`
- `pre_anchor = floor_sec(min(deploy_window_start, restarted_at))`
  (`2026-12-24T10:15:39Z` when `restarted_at >= deploy_window_start`)
- `window_start = pre_anchor - span_seconds`
- `window_end = floor_sec(restarted_at) + span_seconds`

Under the provisioned 15-minute maximum schedule (`*/15 * * * *`,
`max_interval_seconds = 900`, `max_grace_seconds = 60`), `span_seconds = 1860s`
(31 minutes), giving `window_start = 2026-12-24T09:44:39Z` and `window_end`
within `[2026-12-24T10:46:39Z, 2026-12-24T10:52:57Z]`. That ends more than 16
hours before the scheduled `2026-12-25T03:00:00Z` shared-dev rollout, so no
records from the next release can enter this window.

This target deployment and observation window rule are committed before reading
any live Scheduler or Cloud Run export results and will not be changed or
re-selected afterward.

Dispatch plan: trigger `ci-integ.yml` `readonly-scheduler-restart-export` once
from branch `gemini2/sr-live-ops-001-dev-4` with `ref` pinned to this anchor
commit's full SHA, `readonly_scheduler_restart_export=true`,
`expected_runtime_sha=1e57a54869ea6a17f5418d46a9ce986a2087b65e`, and
`scheduler_deploy_run_id=51560880604`. Running from this task branch avoids
sharing the `dev` concurrency group (`ci-integ-refs/heads/dev`). No push will
be made to `gemini2/sr-live-ops-001-dev-4` while the export run is active.

### Live read-only export result (failed closed on `permission_denied`)

Executed once as planned from `gemini2/sr-live-ops-001-dev-4` (with no push to
the branch while the export job ran). No retry, IAM modification, identity
switch, window change, job trigger, restart, or deployment was performed.

#### Receipt and artifact binding

| Field                               | Value                                                                                   |
| ----------------------------------- | --------------------------------------------------------------------------------------- |
| Export workflow                     | `CI (integration trunk)` (`ci-integ.yml`, `workflow_dispatch`)                          |
| Export workflow run ID / attempt    | `51696966607` / attempt `1` (created `2026-12-25T00:50:26Z`)                            |
| Export job name / ID                | `readonly-scheduler-restart-export` / `159808927476`                                    |
| Export job window (UTC) / result    | `2026-12-25T00:51:49Z`–`2026-12-25T00:52:14Z` / `failure`                               |
| Definition ref / full SHA           | `gemini2/sr-live-ops-001-dev-4` / `5d0324e5f76a5488d5530ab2b8bc06d0cc671be7`            |
| Target deploy workflow / run / att. | `Deploy — Dev` / `51560880604` / attempt `1` (`Deploy services` `159363921018`)         |
| Target deploy source / full SHA     | `publish/v2026.12.24.0` / `1e57a54869ea6a17f5418d46a9ce986a2087b65e`                    |
| GitHub artifact ID / name           | `17812504659` / `dev-scheduler-restart-export-51560880604-51696966607`                  |
| Artifact zip size / digest          | `577` bytes / `sha256:fe087aafb90340cdb7579cdbdfb622aa498ed4bf1219c5db929b8590eae539ed` |
| Artifact expires (UTC)              | `2027-01-24T00:52:10Z`                                                                  |
| Local download path (untracked)     | `.local/sr-live-ops-001-dev-4/run-51696966607/export-manifest.json`                     |
| `export-manifest.json` size / hash  | `795` bytes / `sha256:b025f77f70a4faea9ba20211f4e11d9ed9bb8dabb4b0d7aa12ef3740cb5a7b8f` |

Note on sibling CI jobs in run `51696966607`: when queried once at
`2026-12-25T00:53:08Z`, `readonly-scheduler-restart-export` (`159808927476`) had
already completed (`failure` in step 7, artifact upload succeeded in step 9),
while the unrelated `workflow_dispatch` CI trunk jobs (`changes`, etc.) were
still `in_progress`.

#### Concrete failure output (verbatim manifest and sanitized log line)

Step outcomes in job `159808927476`:

- Steps 1–6 (target validation, checkout verification, `google-github-actions/auth@v2`, `setup-gcloud@v2`): `success`
- Step 7 (`Export read-only Scheduler and Cloud Run records`, `2026-12-25T00:52:08Z`–`2026-12-25T00:52:09Z`): `failure` (exit code `1`)
- Step 8 (`Assess exported Scheduler restart evidence offline`): `skipped`
- Step 9 (`Upload sanitized Scheduler restart export and assessment`): `success`

Sanitized stderr line from job `159808927476` log (`2026-12-25T00:52:09.8879263Z`):

```text
Scheduler restart export failed (permission_denied); command=gcloud scheduler jobs list --location=us-central1 --project=drts-dev-devcc-20260825 --quiet --format=json; permissions=cloudscheduler.jobs.list; no live acceptance.
```

Verbatim `export-manifest.json` fields:

- `schema_version`: `1`
- `status`: `"failed"`
- `project`: `"drts-dev-devcc-20260825"`
- `region`: `"us-central1"`
- `service`: `"drts-dev-api"`
- `deploy_run_id`: `"51560880604"`
- `failure_code`: `"permission_denied"`
- `denied_command`: `"gcloud scheduler jobs list --location=us-central1 --project=drts-dev-devcc-20260825 --quiet --format=json"`
- `gcp_error_codes`: `["PERMISSION_DENIED"]`
- `denied_permissions`: `["cloudscheduler.jobs.list"]`
- `required_permission`: `"cloudscheduler.jobs.list"`
- `ineligible_scheduler_jobs`: `[]`
- `read_only_commands_only`: `true`
- `live_acceptance_status`: `"not_live_acceptance"`
- `live_acceptance_notice`: `"Offline recomputation from local JSON exports only; does not establish live acceptance or satisfy SR-LIVE-OPS-001 external gates."`

Static repository context (not a live IAM dump):
`infra/gcp/dev/provision-dev-project.sh` lines 111–118 grant the deployer
identity `roles/run.admin`, `roles/artifactregistry.writer`,
`roles/cloudsql.viewer`, `roles/secretmanager.viewer`,
`roles/secretmanager.secretAccessor`, and `roles/serviceusage.serviceUsageConsumer`;
it does not grant a Cloud Scheduler viewer role or `logging.viewer`. Because
the exporter stopped at its first read-only command
(`gcloud scheduler jobs list`), downstream permissions (`run.revisions.list`,
`run.revisions.get`, `logging.logEntries.list`) were **not** exercised in this
run and are not claimed granted or denied.

#### Per-job counts and offline assessment status

- **Per-job expected / succeeded / failed / unconfirmed / missed counts**:
  **not collected**. Export failed closed at `gcloud scheduler jobs list`
  (`permission_denied`); no `schedules.json`, `scheduler-attempts.json`,
  `run-requests.json`, `revision-map.json`, `restart-receipt.json`, or
  `assessment.json` was produced. No hardcoded schedule list or counts are
  substituted.
- **Assessment verdict**: **not run** (step 8 `skipped`). Offline
  `assess_scheduler_restart.py` was not invoked locally because no export data
  files exist.
- **Tool changes**: **none**. `export_scheduler_restart.py` and `test_drill.py`
  were not modified because this failure is an IAM permission denial, not a
  real-format parser defect.

#### Deployment rollout vs controlled restart separation

`Deploy — Dev` run `51560880604` is a shared-dev deployment rollout
(`drts-dev-api` deployed with `--min-instances 1 --max-instances 1`), **not** a
multi-instance proof and **not** a controlled-restart proof. Even if a future
export succeeds, `restart-receipt.json` carries
`restart_type: "controlled_revision_restart"` as structured input to
`assess_scheduler_restart.py` only; **Claude2** independently determines
whether the deployment rollout qualifies for `scheduled_job_restart_proof`.

#### Sanitization check

Regex scan of downloaded `.local/sr-live-ops-001-dev-4/run-51696966607/export-manifest.json`
and added lines in this document confirmed zero raw HTTP/HTTPS URLs, bearer
tokens, passwords, service account emails, email addresses, or IPv4 addresses
(excluding the branch/tag literal `publish/v2026.12.24.0`).

#### Parent acceptance status and handoff back to `SR-LIVE-OPS-001`

All five external acceptance gates on `SR-LIVE-OPS-001` remain pending (`待驗`):

- `authorized_isolated_ops_target`: pending (`待驗`, unchanged)
- `backup_restore_readback`: pending (`待驗`, unchanged)
- `rpo_rto_capacity_baseline`: pending (`待驗`, unchanged)
- `scheduled_job_restart_proof`: pending (`待驗`, blocked on read-only
  `cloudscheduler.jobs.list` access for the export identity; also downstream
  `run.revisions.*` / `logging.logEntries.list` remain untested until the first
  command succeeds)
- `live_candidate_sha`: pending (`待驗`, unchanged)

After independent review, CI, and merge to `dev`, hand back to
`SR-LIVE-OPS-001` with: the merged full `dev` SHA, export run `51696966607` /
job `159808927476` / attempt `1`, artifact ID `17812504659` (zip digest
`sha256:fe087aafb90340cdb7579cdbdfb622aa498ed4bf1219c5db929b8590eae539ed`,
`export-manifest.json`
`sha256:b025f77f70a4faea9ba20211f4e11d9ed9bb8dabb4b0d7aa12ef3740cb5a7b8f`),
and the `permission_denied` result on `cloudscheduler.jobs.list`. This card
does not modify IAM, switch identities, or call `record-acceptance`.

### Verification ledger (AI_COLLABORATION_GUIDE.md §0.7)

| Acceptance item / check                                                  | Source / evidence location                                           | Result                                                                                                                                     | Command, exit code, and version                                                                           | Remaining / external gate                              |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Base SHA includes DEV-2 and DEV-3 ancestors                              | `origin/dev` `b90c9cad6a487ee05959a01d69b4ed8999927281`              | `4cb6f2b8d4c3f8a970f196211b91a52bc89f8aeb` and `57871ed825a615ae15d224b821d473e1b5a2812a` verified ancestors                               | `git merge-base --is-ancestor` (exit `0` for both)                                                        | None                                                   |
| Pre-committed target and window before export                            | Anchor commit `5d0324e5f76a5488d5530ab2b8bc06d0cc671be7`             | `Deploy — Dev` `51560880604` (`22/22` success) and window rule committed and pushed before dispatch; unchanged afterward                   | `gh run view 51560880604` (exit `0`); `git push` (exit `0`)                                               | Window unchanged; export did not reach log readback    |
| Receipt binds run/job/attempt, def SHA, deploy SHA, artifact ID & sha256 | This section (`Receipt and artifact binding`)                        | Run `51696966607`, job `159808927476`, attempt `1`, def `5d0324e5f...`, deploy `1e57a5486...`, artifact `17812504659`, zip & file sha256   | `gh workflow run` + `gh run view 51696966607` + `gh api .../artifacts` + `gh run download` + `sha256sum`  | Operator IAM review before a future retry              |
| Concrete failure recorded; no counts/verdict fabricated                  | `.local/sr-live-ops-001-dev-4/run-51696966607/export-manifest.json`  | `status: "failed"`, `failure_code: "permission_denied"`, `gcp_error_codes: ["PERMISSION_DENIED"]`, `cloudscheduler.jobs.list`; step 8 skip | Job `159808927476` step 7 exit `1`; artifact downloaded exit `0`                                          | `scheduled_job_restart_proof` remains pending (`待驗`) |
| Deploy rollout separated from controlled restart                         | This section (`Deployment rollout vs controlled restart separation`) | Explicitly separated; neither multi-instance nor controlled-restart proof claimed                                                          | Document review                                                                                           | Claude2 judgement once live export succeeds            |
| Exporter untouched; existing `test_drill.py` and coverage pass           | `export_scheduler_restart.py`, `test_drill.py`                       | Zero exporter changes; `87/87` tests passed in `152.259s`; `131` tracked Python test files covered                                         | `py_compile` (exit `0`), `check_test_coverage.py` (exit `0`), `timeout 300 python3 -m unittest ...` (`0`) | None                                                   |
| Sanitization & parent acceptance unchanged                               | `export-manifest.json` and `SR-LIVE-OPS-001.md` diff                 | Zero forbidden URL/token/password/email/IPv4 matches; all 5 parent acceptance gates remain pending (`待驗`)                                | Python regex scan (exit `0`), `prettier --check` (exit `0`), `git diff --check` (exit `0`)                | All 5 gates stay on `SR-LIVE-OPS-001`                  |
| Same-SHA review & CI before merge to `dev`                               | Branch `gemini2/sr-live-ops-001-dev-4`, draft PR                     | Pending independent review by **Claude2** and hosted PR CI                                                                                 | Draft PR created after final push                                                                         | Claude2 review + CI + merge to `dev`                   |

## Local read-only Scheduler restart export and assessment (SR-LIVE-OPS-001-DEV-5)

Owner **Claude**, reviewer **Claude2**, parent task **SR-LIVE-OPS-001**.
Branch `claude/sr-live-ops-001-dev-5`, `origin/dev` base SHA
`eeafdcdff5af3cc5097370389a8fbc3f94bb9c87`.

**Result:** the export succeeded and the offline assessment returned
`restart_not_established`. Three of the four scheduled jobs ran every expected
time and succeeded every time across the rollout. The fourth,
`drts-dev-regulatory-expiry-run`, failed all 5 attempts with HTTP 401, 3 before
the recorded restart time and 2 after it. No job missed a scheduled run.

This was one deployment rollout. It is not a multi-instance proof. Whether it
qualifies for `scheduled_job_restart_proof` is a separate decision for
**Claude2**; this section does not make it.

### Tools and earlier exports

| File (at the base SHA)                                        | sha256                                                             |
| ------------------------------------------------------------- | ------------------------------------------------------------------ |
| `infra/gcp/dev/ops-drill/export_scheduler_restart.py`         | `2ef7f41f757667e26c00c28e6772d02fa66fc74783ce00b7fcb6ccecdcd814cf` |
| `infra/gcp/dev/ops-drill/assess_scheduler_restart.py`         | `e5e8494eee0e24a1a33a89b700d3b92bacd373f741ef4a584a96b6d7730e478a` |
| `infra/gcp/dev/ops-drill/restore_drill.py` (shared helpers)   | `b6e9058f53184853a642437d924ce4a137231f5d8c86e0117f35bb79f5543970` |
| `tests/unit/system-remediation/sr-live-ops-001/test_drill.py` | `880084e8071e15dc63cbca97900e54c87da5f297ccda608ee3c0ef2ce082e2ac` |

No earlier successful export of this deployment was found. The checks covered
the `.local` evidence directories on this VM and the `ci-integ.yml` manual runs
created since 2026-12-24. The only earlier attempt is the DEV-4 run
`51696966607`, which was denied.

### Execution

Both commands ran once, from a clean worktree at the base SHA, on the
development VM. The export used the already active local `gcloud` configuration
(`default`, project `drts-dev-devcc-20260825`, SDK 596.0.2) and only the
exporter's read-only commands. There was no login, account switch, credential
file read, IAM change or variable change.

**This receipt comes from a local run. There is no GitHub run, job or artifact
to bind it to.**

| Step   | Start / end (UTC)                               | Exit code |
| ------ | ----------------------------------------------- | --------- |
| Export | `2026-12-25T06:04:10Z` / `2026-12-25T06:04:53Z` | `0`       |
| Assess | `2026-12-25T06:05:03Z` / `2026-12-25T06:05:03Z` | `0`       |

The assessor exits `0` whenever it completes, so its exit code says nothing
about the verdict.

```bash
python3 infra/gcp/dev/ops-drill/export_scheduler_restart.py \
  --deploy-run-id 51560880604 \
  --expected-deploy-sha 1e57a54869ea6a17f5418d46a9ce986a2087b65e \
  --output-dir .local/sr-live-ops-001-dev-5/export

E=.local/sr-live-ops-001-dev-5/export
python3 infra/gcp/dev/ops-drill/assess_scheduler_restart.py \
  --scheduler-export $E/scheduler-attempts.json \
  --run-export $E/run-requests.json \
  --schedules $E/schedules.json \
  --revision-map $E/revision-map.json \
  --restart-receipt $E/restart-receipt.json \
  --window-start 2026-12-24T09:44:39Z \
  --window-end 2026-12-24T10:52:31Z \
  --scheduler-limit 2500 \
  --run-limit 2500 \
  --output $E/assessment.json
```

Output files, kept untracked on the VM in the main checkout under
`.local/sr-live-ops-001-dev-5/export/`:

| File                      | Bytes | sha256                                                             | Reviewer compares |
| ------------------------- | ----- | ------------------------------------------------------------------ | ----------------- |
| `scheduler-attempts.json` | 74772 | `f62fc7c7ac3977af7586bd4cb058476c919555cd3e7b63644c86db28ef484659` | yes               |
| `run-requests.json`       | 68203 | `15acd3aaf8a788d743b4fec04b61b5e53134fad0e9662dd2d2674a969756c2c2` | yes               |
| `schedules.json`          | 225   | `cddf253c09c0b55f4125c2966e947c289a3ad83a9525e269d714b1b6a961998d` | yes               |
| `revision-map.json`       | 779   | `2066661f3087730319f1372d2c3c4f7ae6909594c47499cdd3bb9b622ed52fcb` | yes               |
| `restart-receipt.json`    | 521   | `9cb0454f6e39bc73defa84ac11a5c9c4423287a0ffe66a7d1dd06bbeedb20f34` | yes               |
| `export-manifest.json`    | 1691  | `9ce379271438a7b94de0d184b87a61c5a113d3b40fab829715dc8e772c7ad93f` | no                |
| `assessment.json`         | 10731 | `28d74d4a489791a75514406d5a9ffe3282e08d898d2a11f509fe31a7e858d8e1` | no                |

### Target and window

- **Target:** `Deploy — Dev` run `51560880604`, version
  `1e57a54869ea6a17f5418d46a9ce986a2087b65e`, service `drts-dev-api`. The
  exporter confirmed the run succeeded and that its SHA matches.
- **Window:** `2026-12-24T09:44:39Z` to `2026-12-24T10:52:31Z`, produced by the
  rule DEV-4 locked before any export. The longest live schedule is 15 minutes,
  so the span is 1860 seconds. It was not changed after seeing results.
- **Recorded restart time:** `2026-12-24T10:21:31.446446Z`, when the last of the
  deployment's three API revisions became ready.
- **Truncation:** 155 Scheduler records and 155 Cloud Run records, both far
  below the 2500 limit.

### Counts per job

| Job                                              | Schedule (UTC) | Expected | Succeeded | Failed | Unconfirmed | Missed | Attempts before / after restart | Job status                    |
| ------------------------------------------------ | -------------- | -------- | --------- | ------ | ----------- | ------ | ------------------------------- | ----------------------------- |
| `drts-dev-mail-outbox-drain`                     | `* * * * *`    | 68       | 68        | 0      | 0           | 0      | 37 / 31                         | `restart_continuity_observed` |
| `drts-dev-driver-onboarding-notifications-drain` | `* * * * *`    | 68       | 68        | 0      | 0           | 0      | 37 / 31                         | `restart_continuity_observed` |
| `drts-dev-approval-timeout-reminders-run`        | `*/5 * * * *`  | 14       | 14        | 0      | 0           | 0      | 8 / 6                           | `restart_continuity_observed` |
| `drts-dev-regulatory-expiry-run`                 | `*/15 * * * *` | 5        | 0         | 5      | 0           | 0      | 3 / 2                           | `restart_not_established`     |
| Total                                            |                | 155      | 150       | 5      | 0           | 0      | 85 / 70                         |                               |

A separate recount from the exported records, not using the assessor, gave the
same numbers: every scheduled time has exactly one attempt.

Overall verdict: `restart_not_established`, reason
`insufficient_before_or_after_success`. The failing job has no success on either
side of the restart (`missing_pre_restart_success`,
`missing_post_restart_success`).

**Missed runs:** none.

**Failed attempts**, all of `drts-dev-regulatory-expiry-run`. The export omits
request paths, so each Cloud Run request is matched by time and status; these
are the only five non-201 requests in the window.

| Scheduler attempt finished (UTC) | Insert ID        | RPC status / HTTP       | Cloud Run request (UTC)       | Revision                 |
| -------------------------------- | ---------------- | ----------------------- | ----------------------------- | ------------------------ |
| `2026-12-24T09:45:07.512806111Z` | `zal1pgf2naatk`  | `UNAUTHENTICATED` / 401 | `2026-12-24T09:45:01.010578Z` | `drts-dev-api-00391-mhx` |
| `2026-12-24T10:00:09.906576928Z` | `8msvtieescbw`   | `UNAUTHENTICATED` / 401 | `2026-12-24T10:00:00.901948Z` | `drts-dev-api-00391-mhx` |
| `2026-12-24T10:15:07.757269422Z` | `a9qejif590e29`  | `UNAUTHENTICATED` / 401 | `2026-12-24T10:15:00.759179Z` | `drts-dev-api-00391-mhx` |
| `2026-12-24T10:30:09.181728664Z` | `1s3o2tlf5etvpp` | `UNAUTHENTICATED` / 401 | `2026-12-24T10:30:00.481224Z` | `drts-dev-api-00394-jhf` |
| `2026-12-24T10:45:01.637982568Z` | `16s6n9if2b1m19` | `UNAUTHENTICATED` / 401 | `2026-12-24T10:45:00.418319Z` | `drts-dev-api-00394-jhf` |

### What the 401 failures show

- The job was already failing on the previous version before this rollout, and
  kept failing on the new one.
- The cause is **not determined**. In
  `apps/api/src/common/auth/bootstrap-auth.guard.ts`,
  `tryGoogleWorkloadIdentityFallback` turns every rejected scheduler identity
  into the same 401, including a wrong audience, an unregistered principal and
  a missing route grant.
- The API logs the specific reason code. Section 4 of
  `docs/03-runbooks/dev-scheduled-tasks-20261001.md` has the read-only query;
  use the route `/api/internal/scheduled-tasks/regulatory-expiry/run`. It was not
  run here because this card allows only the exporter's own commands.
- While this job fails, no assessment covering all four jobs can return
  `restart_continuity_observed`, whichever deployment is chosen.

### Revisions during the rollout

| Revision                 | Version                                    | Requests | First / last scheduled request (UTC)                          |
| ------------------------ | ------------------------------------------ | -------- | ------------------------------------------------------------- |
| `drts-dev-api-00391-mhx` | `bc170a1471af90278e127ab177b41f68952c4ab1` | 76       | `2026-12-24T09:45:00.267213Z` / `2026-12-24T10:17:03.236622Z` |
| `drts-dev-api-00392-dvx` | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | 2        | `2026-12-24T10:18:00.229528Z` / `2026-12-24T10:18:03.213399Z` |
| `drts-dev-api-00393-vph` | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | 7        | `2026-12-24T10:19:00.260172Z` / `2026-12-24T10:21:03.226177Z` |
| `drts-dev-api-00394-jhf` | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | 70       | `2026-12-24T10:22:00.215897Z` / `2026-12-24T10:52:03.269287Z` |

All four revisions are bound to an image digest and a version
(`candidate_bound`), and the assessor reports the before and after revisions as
`corroborated`. Points for Claude2's decision:

- The deployment switched revisions three times. The recorded restart time is
  the last switch, so 9 of the 85 "before" attempts were already served by the
  new version.
- `restart-receipt.json` says `controlled_revision_restart` because the exporter
  always writes that value. It does not show that this was a controlled restart.
- The job list is the live configuration at export time, not at the time of the
  rollout. A job deleted since then would not appear.

### Reviewer re-run

Claude2 repeats the export with the same parameters and compares the five files
marked above. Two later changes can alter hashes without an error in this run:
a new `drts-dev-api` deployment can change where the exporter reads the ready
time (`restarted_at_source` was `Ready` here), and an edited Scheduler job
changes `schedules.json`. If the logs use the default 30-day retention, this
window expires around 2027-01-23.

### Still pending

- All five external gates on `SR-LIVE-OPS-001` stay pending (`待驗`):
  `authorized_isolated_ops_target`, `backup_restore_readback`,
  `rpo_rto_capacity_baseline`, `scheduled_job_restart_proof` and
  `live_candidate_sha`. This card registers none of them.
- The cause and repair of the `drts-dev-regulatory-expiry-run` 401 need their own
  task.
- The GitHub workflow export is still blocked. The only permission the deploy
  identity is known to lack is `cloudscheduler.jobs.list`; its log reads
  succeeded in run `51699797975` (section 7.5 of
  `docs/04-uat/evidence/shared-dev-release-workflow-repair-20261123.md`).
  Granting it is operator work.

**Handoff back to `SR-LIVE-OPS-001`:** after review, CI and merge, return the full
merge SHA, the verdict `restart_not_established` with the counts above, and the
seven file hashes.

### Verification ledger (AI_COLLABORATION_GUIDE.md §0.7)

| Acceptance item                               | Evidence                                                | Result                                                                                        | Remaining                                  |
| --------------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Base SHA, tool hashes, earlier exports        | `Tools and earlier exports`                             | Recorded; no earlier success found                                                            | None                                       |
| Fixed target and pre-locked window            | `Target and window`; `export-manifest.json`             | Run, SHA and window match the DEV-4 rule                                                      | None                                       |
| Existing local `gcloud`, read-only only       | `Execution`; exporter command allowlist                 | One export; no identity or permission change                                                  | None                                       |
| Command, times, exit codes, output hashes     | `Execution`; `export.meta.txt`, `assess.meta.txt`       | Recorded for both steps                                                                       | No GitHub run to bind                      |
| Counts per job; failures and misses listed    | `Counts per job`                                        | 155 expected, 150 succeeded, 5 failed, 0 unconfirmed, 0 missed                                | 401 cause                                  |
| Stop on denial or login prompt                | `export.stderr.txt` (empty)                             | Not applicable; the export was not denied                                                     | None                                       |
| Exporter changed only for a real parser error | `git diff` against the base SHA                         | No tool or test change; `test_drill.py` 87 passed, 0 skipped, exit `0`, 177.505s, at the base | None                                       |
| One rollout, not a multi-instance proof       | Opening of this section; `Revisions during the rollout` | Stated                                                                                        | Claude2 decides the gate                   |
| No URLs, tokens, accounts, emails or IPs      | Pattern scan of the export files and this section       | 0 matches                                                                                     | None                                       |
| Same-SHA review and CI before merge           | Candidate lifecycle                                     | Pending                                                                                       | Claude2 review, hash comparison, hosted CI |

## Registry instructions, rollout label and how to collect evidence again (SR-LIVE-OPS-001-DEV-6)

Owner **Claude**, reviewer **Claude2**, parent task **SR-LIVE-OPS-001**.
Branch `claude/sr-live-ops-001-dev-6`, `origin/dev` base SHA
`0bc0507f2b1c7b2ba304b60aed3d76ab5db7846e`. The base contains
`dece84b1be6177665010a54a33674343a990c2d4` (DEV-5) and
`70824dbda88fce730f54798212899bf73da0dbfd` (the 401 diagnosis). No commit on it
and no open pull request already made these changes.

**Result:** operators are no longer told to paste a whole registry over the live
one, and an export built from a deployment run now says it is a rollout. The
verdict rules did not change. Nothing in the cloud was read or changed, and no
export was run.

The DEV-5 export files and verdict stay as recorded. `restart_not_established`
is still the current result.

### New label

`export_scheduler_restart.py` only ever builds a receipt from a `Deploy — Dev`
run, so it now writes `restart_type: "deployment_rollout"` instead of
`controlled_revision_restart`. `assess_scheduler_restart.py` accepts the new type
and repeats it in its output. The three controlled types are still accepted for a
receipt of a real controlled restart, and unknown types are still rejected.

- The label never affects the verdict. Whether a rollout satisfies
  `scheduled_job_restart_proof` remains Claude2's decision.
- The DEV-2, DEV-3 and DEV-4 sections above describe the old value. They are
  history and were not edited.
- Exporting the DEV-5 deployment again would give a different
  `restart-receipt.json` hash, because of the label alone.

Checked offline on the DEV-5 files: the changed assessor reproduces
`assessment.json` byte for byte (`28d74d4a...d8e1`). With the new label in a
temporary copy of the receipt, `restart_type` is the only line that differs.

### Cause of the 401 failures

DEV-5 recorded the cause as not determined. It is now known: the live registry
does not allow the scheduler account to call the regulatory expiry route, so the
API refuses every attempt with `WORKLOAD_ROUTE_SCOPE_DENIED`. This is a cloud
setting, not a code defect. Details are in
`docs/04-uat/evidence/regulatory-expiry-scheduler-401-20261225.md`.

### Order for collecting the evidence again

1. **Fix the registry.** An authorized operator follows section 2 of
   `docs/03-runbooks/dev-scheduled-tasks-20261001.md`. It adds the missing route,
   and the `regulatory:write` scope if that is missing too, to the live value.
   Read its note about queued notification mail first.
2. **Deploy once** so the API loads the new secret version.
3. **Confirm `drts-dev-regulatory-expiry-run` keeps succeeding.** It runs every 15
   minutes. The export window starts 31 minutes before the next deployment's
   `Deploy — api` step, so the last 401 must be older than that. In practice, wait
   for at least three successes in a row before step 4.
4. **Export from the next deployment**, not the one in step 2. Wait until 31
   minutes after its last API revision became ready, so the window is complete.
   Run the assessor on the result.
5. **Claude2 decides** `scheduled_job_restart_proof` from that new export.

**The deployment in step 2 cannot be used.** Its attempts before the switch are
still the 401 failures, so the verdict would be `restart_not_established` with
`missing_pre_restart_success`, however well the job runs afterwards. A new test
covers this case.

The 31 minutes is the exporter's 1860-second span for a longest schedule of 15
minutes. A different schedule changes it.

### Passages that told operators to write a whole registry

All in `docs/02-architecture/internal-key-exceptions.md`. No JSON or other code
block in the file changed.

| Section             | Before                                                       | Now                                                                                                                                                                  |
| ------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| §7.2 item 1         | "Ops populates" the registry                                 | Marked as the first population, already done; points to §7.9.1                                                                                                       |
| §7.6                | The registry "should carry at most two entries"              | Says the live value has more entries and must not be cut back                                                                                                        |
| §7.9.1              | "Pasteable" two-entry JSON with a "To apply" line            | New project or test reference only; points to runbook section 2                                                                                                      |
| §8.2                | "The complete value for ops to paste"                        | New project or test reference only; points to runbook section 2                                                                                                      |
| §10.3               | "The full registry (replacing §8.2's three-entry JSON)"      | Add one route to the live `dev-ci-deployer` entry and keep the rest; says the runbook's commands do not add it; the JSON is for a new project or test reference only |
| §10.7               | "The exact registry JSON ops must apply"                     | "The exact registry change ops must make"                                                                                                                            |
| §13.2 step 3, §13.3 | Store the template as the staging or production secret value | Only if the secret does not exist yet; otherwise add to the live value                                                                                               |

Other mentions need no change: §7.3.1, §7.8, §7.9.2, §9.4 and §10.8 record plans or
history without telling anyone to replace the value, and §14.1 already adds to the
live value.

### Prettier on the registry document

`internal-key-exceptions.md` already failed `prettier --check` before this card. A
full reformat would change recorded identifiers and regexes (`EXCP_002` becomes
`EXCP*002`) and rewrite two of the JSON blocks this card must leave alone.
Formatting is therefore turned off inside that file, with a comment saying why.
Its exit code `0` only shows that the markers work. The new paragraphs were
formatted separately, and Prettier asked for no change beyond the indentation of
one list line cut out of its list.

### Verification ledger (AI_COLLABORATION_GUIDE.md §0.7)

All checks ran on the development VM against this branch, with a fake `gcloud`
and fake `gh`. Logs are in `.local/sr-live-ops-001-dev-6/` in the main checkout.

| Acceptance item                                        | Source / change                                        | Before → after                                                                                                                          | Command, exit code                                                                                            | Remaining                     |
| ------------------------------------------------------ | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| Base SHA; no earlier fix                               | Opening of this section                                | Not applicable                                                                                                                          | `git merge-base --is-ancestor` for both commits, `0`; `gh pr list`                                            | None                          |
| Script output and header point to runbook section 2    | `provision-dev-scheduler.sh` header and closing step 1 | Output told operators to update the secret "with the three-entry JSON" of §8.2; 3 new cases failed → pass                               | `red-vitest.log`, `1`; `provision-output-before.txt` holds the old output                                     | None                          |
| Whole-registry passages listed and corrected           | Table above                                            | New case failed on §7.9.1 → passes for all three sections that hold a whole registry                                                    | `red-vitest.log`, `1`                                                                                         | None                          |
| JSON blocks unchanged                                  | `internal-key-exceptions.md`                           | All 16 code blocks, 6 of them JSON, byte-identical to the base                                                                          | Script comparing the blocks of both versions, `0`                                                             | None                          |
| Script still leaves the secret alone; no new IAM grant | `provision-dev-scheduler.sh`                           | Existing permission and rerun tests kept; the new test also sees no `secrets` call and one role grant                                   | Same test file, `0`                                                                                           | None                          |
| Receipt label                                          | `export_scheduler_restart.py`                          | `controlled_revision_restart` → `deployment_rollout`                                                                                    | `red-drill.log`, `1`; `test_normal_export_...`                                                                | Real export, by operator      |
| Assessor accepts and repeats the type                  | `ALLOWED_RESTART_TYPES`                                | `invalid_restart_type` → accepted; the three controlled types kept; five unknown values still rejected                                  | `test_restart_type_is_echoed_and_never_changes_the_verdict`                                                   | None                          |
| Verdict rules unchanged                                | No rule edited                                         | Same result for all four types, apart from the label; each of 3 jobs failing before or after the switch gives `restart_not_established` | `test_rollout_with_any_job_lacking_success_on_either_side_is_not_established`                                 | None                          |
| DEV-5 files and verdict not rewritten                  | `.local/sr-live-ops-001-dev-5/export/`                 | All 7 hashes still match the DEV-5 table                                                                                                | `sha256sum`                                                                                                   | None                          |
| `test_drill.py`                                        | 87 existing tests kept, 2 added                        | 87 → 89 passed, 0 skipped                                                                                                               | `python3 -B -m unittest .../test_drill.py`, `0`, 90.7s; `test_drill.log`                                      | None                          |
| Scheduler, `bureau-r14` and registry-document tests    | 7 root test files that read the script or the document | 155 passed, 0 skipped                                                                                                                   | `pnpm exec vitest run <7 files>`, `0`; `green-vitest.log`                                                     | None                          |
| `google-workload-identity.adapter` test                | Reads the §7.9.1 and §10.3 JSON                        | 21 passed, 0 skipped                                                                                                                    | `pnpm exec vitest run` from `apps/api`, `0`; `green-adapter.log`                                              | None                          |
| Audit script, shell syntax, Prettier, lint, types      | Changed files                                          | Registry document and test file: Prettier `1` → `0`                                                                                     | `verify-internal-key-exceptions.py`, `bash -n`, `prettier --check`, `eslint`, `tsc` on the test file: all `0` | Whole-project types run in CI |
| No cloud access; no sensitive values or new emails     | Added lines in every changed file                      | Not applicable                                                                                                                          | Pattern scan of the added lines: 0 emails, tokens or IP addresses                                             | None                          |
| Same-SHA review, CI and merge                          | Candidate lifecycle                                    | Pending                                                                                                                                 | Claude2 review and hosted CI                                                                                  | Pending                       |

### Handoff back to SR-LIVE-OPS-001

After merge, return the full merge SHA to `SR-LIVE-OPS-001`. This card does not
register `scheduled_job_restart_proof`; it stays pending until Claude2 judges a
new export. The registry update and both deployments are operator work.

## Scheduler export for a deployment of a chosen commit (SR-LIVE-OPS-001-DEV-8)

Owner **Claude**, reviewer **Gemini2**, parent task **SR-LIVE-OPS-001**, finish-list
items F13 and F17. Branch `claude/sr-live-ops-001-dev-8`, `origin/dev` base SHA
`c79c9d109b29ac7b75a3e6edaaf0b336b4ba12ad`. No open pull request had already
changed the exporter for this.

**Result:** `export_scheduler_restart.py` now works for a deployment that was
given an older commit. It checks the commit that is actually running, not the
commit the deployment workflow was started from. Checked offline only: no export
was sent, nothing in the cloud was read or changed, and
`scheduled_job_restart_proof` is still open.

### Cause

`deploy-dev.yml` accepts a full commit SHA as `source_ref` and builds that commit.
GitHub still records the commit the workflow was started from as the run's
`headSha`. The exporter treated `headSha` as the deployed commit, so for such a run
no value of `--expected-deploy-sha` could work:

| Value given                  | Old result                          |
| ---------------------------- | ----------------------------------- |
| The commit that was deployed | `deploy_sha_mismatch`               |
| The workflow's `headSha`     | `missing_after_revision_for_deploy` |

Deployment run `52916115292` is this case, as recorded in the task: `headSha`
starts with `c79c9d109b` and `source_ref` with `4958a54c57`.

### The three inputs of the hosted export

`ci-integ.yml` itself did not change. Its three inputs mean three different things:

| Input                     | What to enter                                                                                                                                  |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `ref`                     | Version of the export tool: the full SHA at the tip of the branch the workflow is started from. It must contain this change.                   |
| `expected_runtime_sha`    | Version that was deployed: the full SHA the deployment built, which the API revision carries as `DRTS_CANDIDATE_SHA`. Not the run's `headSha`. |
| `scheduler_deploy_run_id` | Number of the `Deploy — Dev` run that made the deployment.                                                                                     |

```bash
gh workflow run ci-integ.yml \
  --ref dev \
  -f ref=<TOOL_FULL_SHA> \
  -f readonly_scheduler_restart_export=true \
  -f expected_runtime_sha=<DEPLOYED_FULL_SHA> \
  -f scheduler_deploy_run_id=<DEPLOY_RUN_ID>
```

### What the exporter checks now

- `--expected-deploy-sha` is required. Without it the command stops with exit code
  `2`. An empty, short or otherwise malformed value gives
  `invalid_expected_deploy_sha` before any command is run.
- A Ready API revision created in the deployment's time window must carry exactly
  that SHA. If the SHA differs or is missing, or the revision is outside the window
  or not Ready, the export stops with `missing_after_revision_for_deploy`, removes
  old data files and writes no receipt.
- When the revision list leaves out the image digest, the exporter reads that
  revision again. The second answer must now carry the expected SHA too. The old
  version did not check this and still produced a receipt.
- `headSha` must still be a full SHA, but it is only recorded.
- The checks on the run, the deploy job, the `Deploy — api` step, the time window,
  the Ready time and the previous revision are unchanged. So are the read-only
  commands and the cloud permissions.

### Changed names

| Old                                      | New                                                                |
| ---------------------------------------- | ------------------------------------------------------------------ |
| `deploy_head_sha` in the export manifest | `deploy_definition_sha`: commit the workflow was started from      |
| Not recorded                             | `deployed_candidate_sha`: SHA read from the new revision           |
| Failure code `missing_deploy_head_sha`   | `missing_deploy_definition_sha`                                    |
| Failure code `deploy_sha_mismatch`       | Removed; a wrong version gives `missing_after_revision_for_deploy` |

Nothing else in the repository reads the old names. Manifests exported earlier keep
them.

### Verification ledger (AI_COLLABORATION_GUIDE.md §0.7)

All checks ran on the development VM with a fake `gcloud` and a fake `gh`. Logs and
the scripts that produced them are in `.local/sr-live-ops-001-dev-8/` in the main
checkout.

| Acceptance item                             | Before → after                                                                                                                                                                             | Check, exit code                                                                          | Remaining                         |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- | --------------------------------- |
| Different `headSha` and deployed SHA        | `deploy_sha_mismatch` → all five files exported                                                                                                                                            | `red-probe-old.log`, `probe-new.log`; `test_deploy_by_source_ref_...`                     | Real export, by DEV-12            |
| Definition SHA and deployed SHA kept apart  | One field → two fields. With the same or a different `headSha`, the five files, the assessment and the commands are identical                                                              | Same test                                                                                 | None                              |
| Wrong version still refused                 | 10 cases, each with the same and a different `headSha`: other, missing or short SHA, wrong expected SHA, outside the window, not Ready, wrong SHA on the second read. No data file is left | `test_wrong_deployed_sha_...`; `sha_mismatch`, `rev_sha_mismatch` and the other old cases | None                              |
| Existing cases unchanged; whole file passes | 91 → 94 tests passed, 0 skipped                                                                                                                                                            | Base: one run, `0`. This change: four parallel parts of 24, 24, 23 and 23 tests, all `0`  | Hosted CI runs the file in one go |
| New tests fail on the old exporter          | 15 failures and 3 errors                                                                                                                                                                   | `red-new-tests-old-exporter.log`, `1`                                                     | None                              |
| Tests notice a weakened check               | 13 of 13 weakened versions of the exporter fail; the unweakened one passes                                                                                                                 | `mutants.py`, `0`; `mutants.log`                                                          | None                              |
| Same-SHA review, CI and merge               | Pending                                                                                                                                                                                    | Gemini2 review and hosted CI                                                              | Pending                           |

### Handoff back to SR-LIVE-OPS-001

After merge, return the full merge SHA. The Supervisor then tells
`SHARED-DEV-RELEASE-WORKFLOW-REPAIR-20261123-DEV-12` to send one read-only export for
deployment `52916115292` with the new tool, and `SR-LIVE-OPS-001` judges the result.
