# NATIVE-EXISTING-EAS-HOSTED-BUILD-LOOKUP-20261123

Owner: `Codex2` (reassigned from `Gemini2` on 2026-11-23)

Reviewer: `Gemini`  
Source Task: `NATIVE-SIGNED-BUILD-READBACK-20261123` (`SR-LIVE-DRIVER-001`)  
Required Acceptance Key: `existing_driver_eas_hosted_readback_and_signed_artifact_evidence`

**Controlled evidence.** The historical workflow and findings below predate
[PD-01](../../../support/unblock/NATIVE-SIGNED-BUILD-READBACK-20261123/NATIVE-SIGNED-BUILD-READBACK-20261123-UNBLOCK-PLANNING-DECISION.md).
Keep new build IDs, lookup inputs, logs and original receipts private. See
[the offline public index](#5-offline-public-index) for the selected Driver pair,
[the CLI output contract](#7-cli-output-contract) for the limits of log protection
and [the private hosted route](#10-private-hosted-route) to configure and run a lookup.

## 1. Purpose and Scope

`NATIVE-SIGNED-BUILD-READBACK-20261123` reconciled the four 2026-11-22 branded native artifacts (`c0821992b9885e5f6c0ff5970a46cd33ff987b38`) from local FINISHED snapshots, but the local VM session (`wangfuguei`) lacked EAS project `READ` authorization on `ajoe734`'s Driver project (`7f8583f8-a32d-49b8-973d-ddd34ac9b71c`) for the two 2026-11-22 13:34 six-digit Driver builds:

- Android: `cb4b7f81-90bd-481e-970a-fbb1009582c0` (`0e722795dec202e960e504a8fa67526fc567ed0f`, `preview`, `0.1.0` / `1`)
- iOS: `3f4d1b8b-9811-4d03-ab31-e7554de30bff` (`0e722795dec202e960e504a8fa67526fc567ed0f`, `preview`, `0.1.0` / `1`)

Because the canonical GitHub repository `ajoe734/drts-fleet-platform` already configures ` secrets.EXPO_TOKEN` and `vars.DRIVER_APP_EAS_PROJECT_ID` in `.github/workflows/build-driver-ios.yml`, this component adds a reusable, strictly read-only `lookup-existing` mode to `.github/workflows/build-driver-ios.yml` while preserving the default `build` and optional TestFlight `submit` mode unchanged.

## 2. Read-Only Architecture and Guardrails

1. **Workflow Mode Separation (`.github/workflows/build-driver-ios.yml`)**:
   - `mode: build` (default): Executes the unchanged iOS build and optional TestFlight submission steps.
   - `mode: lookup-existing`:
     - Rejects `submit: true` before execution and gates all build, configuration mutation, API health check, and TestFlight submission steps behind `(inputs.mode || 'build') == 'build'`.
     - Executes `node operations/verification/native-existing-builds/lookup.cjs guard` and `node operations/verification/native-existing-builds/lookup.cjs lookup`.
     - Uploads only the encrypted `.artifacts/native-existing-builds/driver-existing-builds-receipt.cms` when the [current lookup step](#9-original-receipt-preservation) confirms a complete write, including a failure receipt. The [private hosted route](#10-private-hosted-route) supplies the build IDs and the recipient.
2. **Controlled EAS CLI `build:view` Lookup (`operations/verification/native-existing-builds/lookup.cjs`)**:
   - Enforces strict UUID validation on `DRIVER_APP_EAS_PROJECT_ID`, `LOOKUP_ANDROID_BUILD_ID`, and `LOOKUP_IOS_BUILD_ID`, and 40-char SHA validation on `LOOKUP_EXPECTED_SOURCE_SHA`. None of them has a default.
   - Prepares an ephemeral, read-only EAS project directory in `os.tmpdir()` with `EAS_NO_VCS=1` and `EAS_PROJECT_ROOT=<projectDir>` so `NoVcsClient.getRootPathAsync()` resolves the project root directly without invoking `git rev-parse --show-toplevel` in `/tmp` or dirtying the checked-out git working tree, and strips any pre-`enableJsonOutput()` stdout warning lines in `parseEasBuildViewJsonStdout()` before `JSON.parse`.
   - Invokes `npx --yes eas-cli@21.4.0 build:view <BUILD_ID> --json` and reconciles:
     - EAS project ID (`7f8583f8-a32d-49b8-973d-ddd34ac9b71c`), slug (`drts-driver-app`), owner (`ajoe734`), and app identifier (`com.cctechsupport.drts.driver`)
     - Source commit (`gitCommitHash`) vs `LOOKUP_EXPECTED_SOURCE_SHA` and git ancestry against checked-out `HEAD`
     - Profile (`buildProfile`), distribution (`distribution`), marketing version (`appVersion`), build version (`appBuildVersion`), and terminal status (`FINISHED` / `ERRORED`)
   - If the existing GitHub `EXPO_TOKEN` identity is denied `READ` access (`Entity Not Authorized` / `UNAUTHORIZED_ERROR` / `AUTHENTICATION_REJECTED`) on either `stderr` or early pre-`enableJsonOutput()` `stdout`, `lookup.cjs` inspects both streams in memory (while retaining `stderrSha256` and emitting zero raw error text), records `status: "blocked_unauthorized_awaiting_operator"`, sets `awaitingOperatorAction: true`, performs **zero retries**, does not call `build:view` on remaining IDs (`skipped_after_authorization_denial`), and uses **no alternate identity**.
3. **Self-Contained Cryptographic & Manifest Inspection (`operations/verification/native-existing-builds/inspect-artifacts.py`)**:
   - Uses only Python 3 stdlib (`zipfile`, `plistlib`, `struct`, `hashlib`) and system `openssl` (requiring zero external `pip install` packages at runtime).
   - **Android (`.apk`)**: Verifies APK Signature Scheme v2 (`0x7109871a`) 1 MiB chunk content digests, `signed_data` signature, and leaf X.509 certificate public-key binding; parses binary `AndroidManifest.xml` (`package`, `versionCode`, `versionName`, `uses-sdk`, permissions, activities, services, deep-link schemes) and embedded `assets/app.config` while omitting `<meta-data>` API keys.
   - **iOS (`.ipa`)**: Verifies `embedded.mobileprovision` CMS signature and main 64-bit Mach-O executable (`LC_CODE_SIGNATURE` SuperBlob `0xfade0cc0`) CMS signature, all `CodeDirectory` (`0xfade0c02`) executable page hashes, special slot 1/3/5/7 hashes (`Info.plist`, `CodeResources`, signed entitlements), and provisioning profile certificate/entitlement consistency while never recording device UDIDs (`device_identifiers_recorded: false`).
4. **Controlled receipt checks (`assertRedactedReceipt`)**:
   - Rejects the supplied token value, HTTP(S) URLs and selected credential markers. The receipt still contains build IDs, downstream bindings and free text. This check cannot rule out every device identifier or secret.

## 3. Acceptance & Verification Matrix (`AI_COLLABORATION_GUIDE.md` §0.7)

| Finding／驗收項                                                                                                            | 原始碼依據與修改位置                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 舊版重現 → 修正版結果                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 命令、退出碼、執行版本與證據位置                                                                                                                                                                                                                                                                                                                                                                                                 | 未驗項與具體限制                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `existing_driver_eas_hosted_readback_and_signed_artifact_evidence` (initial workflow + `TS2532` fix)                       | `.github/workflows/build-driver-ios.yml` (`mode: lookup-existing`, guard & artifact upload steps); `operations/verification/native-existing-builds/lookup.cjs` (`guardConfig`, `lookupExistingBuilds`, `compareBuildViewMetadata`, `downloadAndInspectArtifact`, `assertRedactedReceipt`); `operations/verification/native-existing-builds/inspect-artifacts.py` (`inspect_android`, `inspect_ios`); `tests/unit/native-existing-builds/lookup.test.ts` (line 691 `writeUInt8((tamperedBytes[12] ?? 0) ^ 0xff, 12)` for `noUncheckedIndexedAccess`) | Old base `460265594599b7e1f4e951dcc43a9e6c78a50a96` had only `build`/`submit` in `.github/workflows/build-driver-ios.yml` and no hosted read-only existing build lookup or artifact verifier; prior candidate `7391c257fad6306fe099fbea7a203083031b996b` hit `TS2532` in `ci-integ` `typecheck` at `tests/unit/native-existing-builds/lookup.test.ts(691,5)`. Candidate `796812d49a0f81fa9985aed09aaf96321b8fde94` (merged as `7bf389d3046c2238f626565cd1774911b8438d5e`) fixed `TS2532` and passed full CI.                                                                                                                                                                                                                                                                                                           | `pnpm exec tsc --noEmit --strict --noUncheckedIndexedAccess --target ES2022 --module preserve --moduleResolution bundler --types node tests/unit/native-existing-builds/lookup.test.ts` (exit 0); `pnpm exec vitest run tests/unit/native-existing-builds/lookup.test.ts` (exit 0); `actionlint .github/workflows/build-driver-ios.yml` (exit 0); `python3 -m unittest tools/ci/test_workflow_timeouts.py` (exit 0).             | Re-run hosted `workflow_dispatch` (`mode=lookup-existing`) after merging the `EAS_PROJECT_ROOT` / stdout JSON parse and early CLI stream classification fixes below.                                                                                                                |
| Hosted run `45122921302` finding (`efdd8f3be5a4bdd66e326d402a43b6f0a50be69c5d12addb1024b3ee08a35f91` pre-JSON stdout warn) | `operations/verification/native-existing-builds/lookup.cjs` (`defaultEasBuildViewRunner`, `parseEasBuildViewJsonStdout`); `tests/unit/native-existing-builds/lookup.test.ts`                                                                                                                                                                                                                                                                                                                                                                        | On hosted run `45122921302` (`198162203db8c782c8f456d08f8c323b6712aede`, ancestor merge `7bf389d3046c2238f626565cd1774911b8438d5e`), existing GitHub `EXPO_TOKEN` authenticated and authorized `READ` on `7f8583f8-a32d-49b8-973d-ddd34ac9b71c`, `cb4b7f81-90bd-481e-970a-fbb1009582c0`, and `3f4d1b8b-9811-4d03-ab31-e7554de30bff` (`eas-cli@21.4.0` exited 0), but without `EAS_PROJECT_ROOT=projectDir` in `os.tmpdir()`, `NoVcsClient.getRootPathAsync()` logged `Failed to get Git root path with git rev-parse --show-toplevel` to `stdout` before `enableJsonOutput()`, causing `JSON.parse(stdout)` to throw `SyntaxError("Unexpected token 'F', \"Failed to \"... is not valid JSON")`. Fixed by passing `EAS_PROJECT_ROOT: projectDir` and stripping pre-JSON stdout lines in `parseEasBuildViewJsonStdout`. | Evidence: `.local/system-release-20261123/native-existing-eas-hosted-lookup-run-45122921302-finding.json`, `.local/system-release-20261123/hosted-driver-eas-existing-builds-receipt-45122921302-1/driver-existing-builds-receipt.json`; verified by `pnpm exec vitest run tests/unit/native-existing-builds/lookup.test.ts` (exit 0, 8 passed).                                                                                 | Hosted `workflow_dispatch` (`mode=lookup-existing`) to be re-dispatched from the reviewed/merged revision on `dev` to capture the final `verified_finished_and_signed` (or terminal) receipt for `cb4b7f81-90bd-481e-970a-fbb1009582c0` and `3f4d1b8b-9811-4d03-ab31-e7554de30bff`. |
| Early pre-`enableJsonOutput()` CLI stdout error classification (`eas-lookup-early-cli-diagnostic.json`)                    | `operations/verification/native-existing-builds/lookup.cjs` (`redactAndClassifyCliError`, `lookupExistingBuilds` catch block); `tests/unit/native-existing-builds/lookup.test.ts`                                                                                                                                                                                                                                                                                                                                                                   | In `796812d49a0f81fa9985aed09aaf96321b8fde94`, `lookupExistingBuilds` only passed `err.stderr` to `redactAndClassifyCliError`; if `eas-cli@21.4.0` failed before `enableJsonOutput()` and wrote `Entity Not Authorized` to `stdout` while writing only `Error: build:view command failed.` to `stderr`, both builds were called (`calls: 2`) and classified as `EAS_CLI_VIEW_FAILED`. Fixed by inspecting both `err.stderr` and `err.stdout` in memory while keeping `stderrSha256` and emitting zero raw error text, so early stdout-only auth errors classify as `UNAUTHORIZED_PROJECT_OR_BUILD_READ` and stop after 1 call.                                                                                                                                                                                         | Evidence: `.local/system-release-20261123/eas-lookup-early-cli-diagnostic.json`, `.local/system-release-20261123/check-eas-lookup-early-cli-diagnostic.cjs`; verified by `pnpm exec vitest run tests/unit/native-existing-builds/lookup.test.ts` (exit 0, 8 passed) and `pnpm exec eslint operations/verification/native-existing-builds/lookup.cjs tests/unit/native-existing-builds/lookup.test.ts --max-warnings=0` (exit 0). | None for offline error classification; hosted readback runs after merge. Physical device installation, background/offline/SOS, and live backend binding remain on `SR-LIVE-DRIVER-001`.                                                                                             |

## 4. Codex2 reassignment and fresh verification

The review history above is retained. Gemini reopened candidate
`796812d49a0f81fa9985aed09aaf96321b8fde94` at `2026-11-23T06:51:53Z`
from hosted run `45122921302`. Gemini then reviewed
`00b4244040b416c3cd0dea2b95dd63bcb1cf1a05`; its PR #3401 failed the
**Commit trailers** gate (run `45127706374`, job `137541780273`) because its
subject used `fix(native-existing-builds)` instead of the Task ID. The trailers
were present. This is a different failure from the earlier CLI defects, not a
second review rejection for the same defect.

Codex2 carried that scoped repair forward on the assigned branch in anchor
`5690899e8` without rewriting the published Gemini2 branch. The new candidate
requires fresh review and CI; the earlier review and CI do not grant it credit.
The production repair still only sets the ephemeral absolute `EAS_PROJECT_ROOT`,
parses the JSON after early stdout warnings, and classifies both captured error
streams in memory while preserving the stderr-only digest.

| Finding / acceptance                                               | Production source and regression                                                                                                                                                        | Old result → repair result                                                                                                                                                                                                                    | Reproducible checks and evidence                                                                                                                                                                                                                                                               | Remaining limitation                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pre-JSON stdout warning on run `45122921302`                       | `lookup.cjs`: `defaultEasBuildViewRunner`, `parseEasBuildViewJsonStdout`; `cli-streams.test.ts` invokes the default subprocess runner                                                   | `796812d49a0f81fa9985aed09aaf96321b8fde94`: two `blocked_cli_view_failed`; `00b4244040b416c3cd0dea2b95dd63bcb1cf1a05` and repair: two `observed`, explicit root equals ephemeral cwd                                                          | Offline pinned CLI comparison below, exit 0; `timeout 90s pnpm exec vitest run tests/unit/native-existing-builds/`, exit 0, 15 tests                                                                                                                                                           | Synthetic `IN_QUEUE` data proves parsing only. No real build terminal/signature credit.                                                                                                                                                                                |
| Early stdout-only authorization error; normal stderr failures      | `lookup.cjs`: `lookupExistingBuilds`, `redactAndClassifyCliError`; default subprocess tests cover both streams for authorization, authentication, GraphQL, not-found and generic errors | Old stdout denial: two calls, generic failure; repair: one call, `UNAUTHORIZED_PROJECT_OR_BUILD_READ`, then skip. Stderr denial still stops. Not-found and generic errors retain their categories and permit the second distinct build lookup | Same pinned CLI comparison plus 15 unit tests, exit 0. Assertions preserve stderr digest, omit token/URL/raw diagnostics and verify temporary directory deletion                                                                                                                               | External CLI output is a subprocess fixture in unit tests. Pinned comparison uses real EAS NoVcsClient and Log/JSON redirection; network/build data and Git head resolution are fixtures.                                                                              |
| CI commit subject on PR #3401                                      | `tools/ci/git/check_commit_trailers.py` (unchanged); new task-scoped commits                                                                                                            | Exact old SHA fails the gate with exit 1; new branch commits pass with exit 0                                                                                                                                                                 | `python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head <SHA>`; failed hosted job `137541780273`; local repair evidence below                                                                                                                                                  | New candidate still requires hosted CI. No amend/rebase/force push of old history.                                                                                                                                                                                     |
| Previous TS2532 and signed-fixture regressions                     | `lookup.test.ts` tamper byte uses null fallback; unchanged APK v2 and iOS Mach-O/CMS verification                                                                                       | Original typecheck failure retained above; both current test files pass strict indexed/optional property checks and signed artifact/tamper tests                                                                                              | `timeout 90s pnpm exec tsc --noEmit --strict --noUncheckedIndexedAccess --exactOptionalPropertyTypes --target ES2022 --module preserve --moduleResolution bundler --types node tests/unit/native-existing-builds/lookup.test.ts tests/unit/native-existing-builds/cli-streams.test.ts`, exit 0 | Test signatures are generated fixtures, not the two hosted artifacts.                                                                                                                                                                                                  |
| `existing_driver_eas_hosted_readback_and_signed_artifact_evidence` | Existing `build-driver-ios.yml` lookup mode, receipt bindings to `NATIVE-SIGNED-BUILD-READBACK-20261123` and `SR-LIVE-DRIVER-001`                                                       | Old hosted receipt is incomplete. No new hosted receipt is claimed in this repair                                                                                                                                                             | Existing receipt and original finding remain under `.local/system-release-20261123/`; new local evidence below                                                                                                                                                                                 | **Pending:** fresh same-candidate review, CI and merge, then release-control hosted `lookup-existing` on an immutable reviewed revision. If the existing GitHub identity is denied, stop for the original operator. Physical-device gates remain on the original card. |

Durable machine-specific evidence (canonical root
`/home/lupin/workspace/drts-fleet-platform`):

- `.local/system-release-20261123/check-eas-codex2-repair.cjs`: repeatable comparison of the two previous candidates and current HEAD using cached `eas-cli@21.4.0`; `timeout 90s node <path>` exits 0. Copies only three small source files per revision into one temporary fixture tree and deletes it in `finally`.
- `.local/system-release-20261123/native-eas-codex2-wrapper-regression.json`: per-revision parsing/classification/call-count results for five scenarios; no network or real EAS identity use.
- `.local/system-release-20261123/native-existing-eas-codex2-repair-20261123.json`: command exit codes, versions, artifact hashes and original finding references for this handoff.

Workflow defaults, build/submit gating and artifact inspection code are unchanged
by this repair. Repository checks run with timeouts; no dev/preview/browser server
or Docker infrastructure is started on this VM.

Additional verification on anchor `2f982225391097ad034396dddf392b516a778fe9`:
all 15 scoped unit tests, strict scoped TypeScript, ESLint, Prettier, Node syntax,
three workflow-timeout tests and the commit gate pass. The optional full
`timeout 180s pnpm typecheck:root` first exhausted the default Node heap (exit
134); a bounded retry with `NODE_OPTIONS=--max-old-space-size=6144` completed
with exit 2, reporting missing `argon2`, `otplib`, `nodemailer`, workspace type
resolution and other cross-project diagnostics. This isolated worktree symlinks
the canonical shared `node_modules`; no dependency installation or changes to
other tasks were made. Full root typecheck is **not passed**, and no baseline
comparison is claimed for those diagnostics. Fresh hosted CI with the workflow
dependency setup remains necessary for the candidate. These attempts and their
limits are recorded separately in the repair JSON above.

## 5. Offline public index

`NATIVE-SIGNED-BUILD-READBACK-20261123-DEV` supplies a standalone projection for
[PD-01 step 6](../../../support/unblock/NATIVE-SIGNED-BUILD-READBACK-20261123/NATIVE-SIGNED-BUILD-READBACK-20261123-UNBLOCK-PLANNING-DECISION.md).
It covers only the 2026-12-01 Driver `preview` pair. The historical 11/22 failures
and passenger evidence stay separate.

From the repository root, run [receipt-cli.cjs](receipt-cli.cjs) in an
authorized private shell. Set the following environment variables to file
paths in controlled directories outside the checkout. Use neutral filenames,
disable shell tracing and keep all data out of arguments, logs and shell history.

- `PD01_RECEIPT_FILE` points to the original UTF-8 JSON from
  [`lookup.cjs`](lookup.cjs), including its trailing newline. For a hosted
  lookup, [decrypt the artifact](#decrypt-and-continue) to this path first.
- `PD01_INDEX_FILE` names a **new** file for the index. Its parent must exist.

```sh
node operations/verification/native-existing-builds/receipt-cli.cjs export
```

The command passes the original Buffer directly to
[createPublicReceiptIndex](public-receipt-index.cjs). The hosted lookup runs this
same command and [uploads its index](#10-private-hosted-route). Only `pair_indexed`
allows export. It creates the index exclusively with mode `0600`, refusing
existing files, links and the original itself. Retain the index independently
for [later verification](#6-controlled-pd-01-binding-check). Keep the
original, including any failed lookup, in controlled storage.

Both commands take only the operation name and read regular files directly
without following a final symlink. Success exits 0 with both streams empty.
On missing inputs, blocked results, extra arguments or any error, stop.
Exit 1 leaves stdout empty and writes only `RECEIPT_FAILED` to stderr.
Never use a failed export as a baseline.

The in-memory projection still returns a new object for both complete and
blocked lookups. Only these fields can appear in the public index.

- `schemaVersion` is 1. `expectedSourceSha` is the PD-01 build source, independent
  of the checkout SHA used to run the inspector.
- `controlledReceiptSha256` is computed over the exact input bytes even for
  failures. An authorized reviewer can hash the retained original to locate and
  compare the evidence. Reformatting changes this reference. A digest grants no
  access and cannot establish provenance.
- `builds` always contains `ANDROID` then `IOS`. Each row has only `platform`,
  `status`, `sourceSha`, `sizeBytes` and `sha256`. Unobserved sources and
  unavailable artifact fields are `null`. Only `artifact_indexed` carries size
  and hash. The lookup and inspector values must both match the platform's
  pinned PD-01 bytes and SHA-256. The function also checks the observed source,
  Driver scope, terminal state and inspection result.
- Overall `status` is `pair_indexed` only for two matching rows and a successful
  lookup summary. Otherwise the index is `blocked`. Rows distinguish
  `build_errored`, `build_canceled`, `not_finished`, `blocked_cli_view_failed`,
  `skipped_after_authorization_denial`, `missing_build` and `missing_artifact`.
  The index excludes IDs, URLs, diagnostics, device and certificate data,
  downstream bindings and arbitrary extra fields.

Malformed receipts, duplicate or unknown platforms, wrong sources, scope
mismatches and invalid artifact evidence throw fixed error messages. Keep the
original and record the blocker privately. Never substitute another pair or
publish the input on error. A lookup that throws before writing a receipt
provides no bytes to index.

### Handoff to the original task

After merge, the release operator for `NATIVE-SIGNED-BUILD-READBACK-20261123`
must still verify private input, transport, logs, retention and access controls
before any official exact-ID readback. The [guard output](#7-cli-output-contract)
omits IDs, and [§10](#10-private-hosted-route) keeps them out of the inputs and artifact.
Keep the exact-ID mapping, originals and failures under those controls. Only
the index may be referenced publicly after that review.

The original owner can reference the digest in the next report revision after
checking the controlled evidence. Neither index status grants
`actual_eas_builds_read_back_with_artifact_identity` or `native_build_candidate`.
The official APK v2, IPA CMS/CodeDirectory, manifest and entitlement checks,
physical devices, background/offline/SOS, push, backend and store gates remain
with the original tasks.

### Offline verification (§0.7)

Base `8594f3ffb` contains #3789 and `baff479f6`. The lookup, inspector and
existing tests match `2756d655f`. This is a new interface with no previous
index to rerun. The following results cover the code and tests in
`76b030805` with Node 22.23.2, Vitest 4.1.4 and TypeScript 5.9.3.

| Check                        | Source and result                                                                                                                                                                                                                                                                                         | Remaining evidence                                                                                     |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Allowlist and original bytes | `createPublicReceiptIndex` in [public-receipt-index.cjs](public-receipt-index.cjs) projects the controlled lookup output. [Synthetic regressions](../../../tests/unit/native-existing-builds/public-receipt-index.test.ts) check exact keys, stable order, immutable bytes and a format-sensitive digest. | The authorized operator retains the original.                                                          |
| Both platforms and failures  | `indexBuild` checks PD-01 pins. Mixed outcomes, missing rows or artifacts, denial, wrong sources and bad hashes stay blocked or are rejected.                                                                                                                                                             | Synthetic Git, EAS, download and inspection results exercise the real `lookupExistingBuilds` producer. |
| Disclosure                   | Tests check output and errors with synthetic IDs, URLs, credentials, device data and diagnostics, including malformed input.                                                                                                                                                                              | Private transport and storage remain unverified.                                                       |
| Local checks                 | Commands below exited 0. All 51 tests passed, including 16 index cases.                                                                                                                                                                                                                                   | Scoped checks only. Gemini review, CI and merge follow the candidate SHA in the task handoff.          |
| Original acceptance          | The index omits downstream acceptance bindings. The guard, workflow and inspector are unchanged.                                                                                                                                                                                                          | Official readback and device gates remain open.                                                        |

From the repository root, repeat the scoped checks with the following commands.
The candidate log is under `.local/native-signed-build-readback-20261123-dev/<candidate-sha>.log`
in the canonical workspace.

```sh
dir=operations/verification/native-existing-builds
tests=tests/unit/native-existing-builds
timeout 180s pnpm exec vitest run "$tests/"
timeout 90s pnpm exec tsc --noEmit --strict --noUncheckedIndexedAccess --exactOptionalPropertyTypes --target ES2022 --module preserve --moduleResolution bundler --types node --allowJs --checkJs "$dir/public-receipt-index.cjs" "$tests"/*.test.ts
timeout 60s pnpm exec eslint "$dir/public-receipt-index.cjs" "$tests/public-receipt-index.test.ts" --max-warnings=0
timeout 30s pnpm exec prettier --check "$dir/public-receipt-index.cjs" "$tests/public-receipt-index.test.ts" "$dir/README.md"
timeout 30s git diff --check 8594f3ffb HEAD
```

## 6. Controlled PD-01 binding check

`NATIVE-SIGNED-BUILD-READBACK-20261123-DEV-2` supplied
[verifyControlledReceiptBinding](controlled-receipt-binding.cjs) in #3915.
Use it at PD-01 step 6, inside the authorized evidence review, before
referencing the §5 index. The verifier runs entirely in memory. It performs
no lookup, file access or environment reads.

1. Obtain the two distinct lowercase build UUIDs from the controlled platform
   mapping and the full lowercase checkout SHA from the independently reviewed
   lookup revision containing the inspector fix. Never infer them from the
   receipt. The build source stays pinned to
   `fe90a5812bbf9ee3f2c31f1f0c35b674d5fcf2b2`. Using it as the lookup checkout
   SHA is rejected.
2. In a separate controlled review, set `PD01_RECEIPT_FILE` to the original
   and `PD01_INDEX_FILE` to the **previously retained** §5 index. If that
   baseline is missing, stop. Never re-export it from the receipt under review.
3. Set `PD01_EXPECTATIONS_FILE` to a separate, privately supplied UTF-8 JSON
   file containing exactly three string fields, `androidBuildId`, `iosBuildId`
   and `reviewedHeadSha`, from step 1. Only paths go in the environment.
   Run this command from the repository root.

```sh
node operations/verification/native-existing-builds/receipt-cli.cjs verify
```

The command is read-only. It passes the original bytes, retained index and
independent expectations to `verifyControlledReceiptBinding`. The verifier
computes the projection in memory for comparison with the entire retained
index, including its byte-for-byte SHA-256 reference and both platform
artifact checks. Only `binding_matched` exits 0. The CLI never prints the
verifier result, the inputs or their paths.

`binding_matched` means the indexed pair agrees with those inputs. Each row's
`id` and observed `metadataComparison.id` must match its platform. The receipt's
`checkedOutHeadSha` and each observed `metadataComparison.sourceRevision.checkedOutHeadSha`
must match the execution SHA. Both downstream cards must list Android then iOS, use the producer's exact
acceptance keys and agree with the observed and signed states. The live card
must leave all physical-device gates open. Even a queued build can count as
observed in `lookupExistingBuilds`.

Stop on `blocked` or any exception. In-memory results contain only `status`, a fixed
`reason` (null on match), `controlledReceiptSha256` and the two platform/status
rows. The rows preserve §5 failure categories. Exceptions use the §5 codes,
`INVALID_EXPECTATIONS` or `PUBLIC_INDEX_MISMATCH`. Neither a match nor a digest
authenticates the caller, the retained index or the hosted execution. The
authorized private route, official signed artifact checks and all original
acceptance gates in §5 remain outstanding. No workflow or permission changes
are part of this check.

### Controlled verification evidence (§0.7)

Base `334b8d092` contains #3902. The [synthetic tests](../../../tests/unit/native-existing-builds/controlled-receipt-binding.test.ts)
call the real producer with simulated Git, EAS, download and inspection results.
Code and tests at `5ca4f6ea4` passed all 77 tests (26 new), strict scoped
typechecking and ESLint, each with exit 0. The canonical workspace stores
the local logs under `.local/native-signed-build-readback-20261123-dev-2/`.

| Check                                | Evidence                                                                                                                                                                                                                                                           | Limit                                                                                                    |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Pair, execution and downstream cards | The §5 index alone still returns `pair_indexed` for a coordinated ID swap. `checkRows` and `checkBindings` block it, missing or repeated IDs, checkout drift, false summaries and conflicting keys, targets or gates.                                              | The caller supplies the independent mapping and review evidence.                                         |
| Source, artifacts and failures       | `createPublicReceiptIndex` rejects source, platform and digest changes. Missing rows, denied or skipped lookups, cancellations, errors and pending builds stay blocked.                                                                                            | No official EAS or device results.                                                                       |
| Private errors and exact bytes       | The targeted tests below failed with exit 1 at `8ebd2264e` (caller exception escaped) and `20c237ff1` (Buffer conversion used the old bytes). Fixed errors and a direct byte copy pass both. Changing a private field or dropping a newline also fails comparison. | See `8ebd2264e-input-error-probe.log` and `20c237ff1-buffer-probe.log`. Only synthetic inputs were used. |
| Candidate                            | Repeat the scoped checks below. The handoff identifies the full SHA and its `<candidate-sha>.log`.                                                                                                                                                                 | Gemini review, hosted CI and merge are tracked separately for that SHA.                                  |

From the repository root in Bash, the first two commands after setup isolate
the regressions. The remaining commands cover both modules.

```bash
dir=operations/verification/native-existing-builds
tests=tests/unit/native-existing-builds
modules=("$dir/public-receipt-index.cjs" "$dir/controlled-receipt-binding.cjs")
cases=("$tests/public-receipt-index.test.ts" "$tests/controlled-receipt-binding.test.ts")
timeout 90s pnpm exec vitest run "$tests/controlled-receipt-binding.test.ts" -t "does not forward"
timeout 90s pnpm exec vitest run "$tests/controlled-receipt-binding.test.ts" -t "actual Buffer"
timeout 180s pnpm exec vitest run "$tests/"
timeout 90s pnpm exec tsc --noEmit --strict --noUncheckedIndexedAccess --exactOptionalPropertyTypes --target ES2022 --module preserve --moduleResolution bundler --types node --allowJs --checkJs "${modules[@]}" "$tests"/*.test.ts
timeout 60s pnpm exec eslint "${modules[@]}" "${cases[@]}" --max-warnings=0
timeout 30s pnpm exec prettier --check "${modules[@]}" "${cases[@]}" "$dir/README.md"
timeout 30s git diff --check 334b8d092 HEAD
```

## 7. CLI output contract

The [Driver workflow](../../../.github/workflows/build-driver-ios.yml) runs
`lookup.cjs guard` as a separate step. It checks the exit status and never
parses stdout. On success [main](lookup.cjs) exits 0, leaves stderr empty and
writes exactly one line. The mode is validated by `guardConfig`. The version
is the pinned EAS CLI version. The guard never runs EAS.

```text
{"phase":"guard","result":"pass","mode":"lookup-existing","cliVersion":"21.4.0"}
```

On rejection or an unexpected exception the CLI exits 1 with empty stdout
and one fixed `LOOKUP_FAILED` diagnostic on stderr. The separate `lookup`
step validates the environment again. Both also require a usable recipient
certificate. `lookup` exits 0 only after it exports the public index. Any other
complete lookup writes its sealed receipt, reports only the status and a fixed
message on stderr, then exits 1. The receipt retains both build IDs, project identity, source and
checkout SHAs, and downstream bindings for §§5–6.

### Offline verification and handoff (§0.7)

`NATIVE-SIGNED-BUILD-READBACK-20261123-DEV-3` started from `origin/dev`
`9f7baa950a06f45516ee5b8f0f6927b25d51b702` with #3805, #3902 and #3915.
The [CLI tests](../../../tests/unit/native-existing-builds/lookup.test.ts)
spawn Node with a synthetic environment and the repository's pinned project
constant. An isolated PATH excludes Git and npx so the checkout falls back
to a synthetic SHA and no external lookup can run.

| Check                        | Base → code at `ca6a84c7d`                                                                                                                                                            | Evidence and limits                                                                                                                                            |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Successful guard             | The probe found the project ID, both build IDs and both SHAs in stdout (probe exit 1). No input matched either stream after the change (probe exit 0). The guard exited 0 both times. | Exact stdout and stderr assertions exclude extra lines and fields.                                                                                             |
| Failure and private original | The CLI forwarded exception codes and printed the absolute receipt path on incomplete lookup. It now withholds both. All 10 new cases failed at base and passed after repair.         | Invalid inputs and a filesystem error still exit 1. The test reads the file from `writeReceipt` and checks IDs, SHAs and both target lists.                    |
| Callers and regression       | Repository search found no consumer of guard JSON. The workflow, permissions, `guardConfig`, receipt producer, inspector, index and binding checks are unchanged.                     | 113 Vitest cases and 3 workflow timeout tests passed. Scoped typecheck, lint, formatting and diff checks exited 0. Signed fixtures cover parser behavior only. |

Repeat the checks from the repository root with Node 22.23.2 and pnpm 10.33.0.
The canonical workspace keeps commands and exit codes under
`.local/native-signed-build-readback-20261123-dev-3/` in `base-and-callers.log`,
`<sha>-probe.log`, `<sha>-cli.log` and `<candidate-sha>.log`.

```bash
tests=tests/unit/native-existing-builds
timeout 90s pnpm exec vitest run "$tests/lookup.test.ts" -t "lookup.cjs CLI output"
timeout 180s pnpm exec vitest run "$tests/" tests/unit/driver-native-build/driver-native-build.test.ts tests/unit/driver-native-production-order-api/driver-native-production-order-api.test.ts --maxWorkers=3
timeout 30s python3 -B -m unittest tools/ci/test_workflow_timeouts.py
```

After Gemini review and CI on the same candidate, cite the **merge SHA** and
offline results in the next `NATIVE-SIGNED-BUILD-READBACK-20261123` report
under PD-01 step 5. Dispatch inputs, runner logs, artifact paths, access and
retention still require independent verification. No hosted readback was run.
The original acceptance remains blocked, including the step 6 signed evidence.

## 8. Offline receipt CLI evidence and handoff (§0.7)

`NATIVE-SIGNED-BUILD-READBACK-20261123-DEV-4` started from `8e3183633`
with #3902, #3915 and #3933. At that revision §§5–6 required manual
JavaScript calls and there was no receipt CLI to rerun. The
[CLI tests](../../../tests/unit/native-existing-builds/receipt-cli.test.ts)
use `lookupExistingBuilds` and `writeReceipt` with synthetic Git, EAS,
download and inspection results. Each command runs in a new Node process
with an isolated environment.

| Check                     | Result at `31f551945`                                                                                                                                                                                              | Limit                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| Original bytes and output | `export` writes only the existing §5 projection. The digest covers private fields, whitespace and line endings. Exclusive creation rejects the original, hard links, symlinks and retained files.                  | A digest provides no proof of origin.                                              |
| Independent comparison    | `verify` requires the retained index and §6 expectations. A coordinated platform ID swap can pass export but fails verification. Missing fields, a wrong checkout, an altered index and private-only changes fail. | Release control must establish the provenance of all three files.                  |
| Failure handling          | A wrong source, missing build or missing artifact prevents export. A historical blocked index, absent files and malformed data fail closed. Tests check both streams exactly.                                      | The CLI does not determine hosted visibility.                                      |
| Scoped checks             | All 98 cases across five files passed, including 11 CLI cases. Strict typechecking, lint and formatting exited 0.                                                                                                  | Gemini review, required CI and merge must match the candidate recorded at handoff. |

Repeat from the repository root with Node 22.23.2 and pnpm 10.33.0.
The canonical workspace keeps the caller inventory, commands and exit codes
under `.local/native-signed-build-readback-20261123-dev-4/` in
`base-and-callers.log`, `expanded-entry.log`, `<code-sha>-vitest.log`
and `<candidate-sha>.log`.

```bash
dir=operations/verification/native-existing-builds
tests=tests/unit/native-existing-builds
timeout 180s pnpm exec vitest run "$tests/" --maxWorkers=3
timeout 90s pnpm exec tsc --noEmit --strict --noUncheckedIndexedAccess --exactOptionalPropertyTypes --target ES2022 --module preserve --moduleResolution bundler --types node --allowJs --checkJs "$dir/public-receipt-index.cjs" "$dir/controlled-receipt-binding.cjs" "$dir/receipt-cli.cjs" "$tests"/*.test.ts
timeout 60s pnpm exec eslint "$dir/receipt-cli.cjs" "$tests/receipt-cli.test.ts" --max-warnings=0
timeout 30s pnpm exec prettier --check "$dir/receipt-cli.cjs" "$tests/receipt-cli.test.ts" "$dir/README.md"
timeout 30s git diff --check 8e3183633 HEAD
```

After merge, cite the **merge SHA**, §§5–6 commands and scoped results in
the next `NATIVE-SIGNED-BUILD-READBACK-20261123` report at PD-01 step 6.
Before any official readback, release control must still check public
dispatch input visibility, runner logs and who can access the **full
receipt artifact** throughout retention (step 5). At that revision the workflow
uploaded the plaintext original, which [§10](#10-private-hosted-route) replaced.
This offline work grants no external acceptance
and leaves the original candidate and historical evidence in place.

## 9. Original receipt preservation

Use a fresh, controlled workspace for each lookup. Keep earlier originals
intact, including failed lookups. The CLI checks redaction, serializes the
original UTF-8 bytes with the trailing newline exactly as `writeReceipt` does,
and [encrypts them in memory](#10-private-hosted-route). It writes the
ciphertext to a staging directory beside the destination, flushes and closes
the file, then compares the bytes. [publishFile](lookup.cjs) creates the final
name with a hard link and removes the staging directory. The file has mode
`0600`. A collision or lack of hard-link support stops publication. A forced
stop may leave staging files, which are ciphertext. Exclude them from evidence.

The [workflow](../../../.github/workflows/build-driver-ios.yml) uses
`steps.existing_build_lookup.outputs.receipt_written` to decide whether to
upload. Only the CLI writes `receipt_written=true` to the step output after
the encrypted file is complete. The EAS child receives no `GITHUB_OUTPUT` path.
Each upload targets one exact file under the hidden `.artifacts` directory.

After the ciphertext is complete, the CLI runs `receipt-cli.cjs export`. That
command reads a file, so the original is held in a private temporary directory
(`0700`, file `0600`) and removed before the step ends. The index upload runs
only after the lookup step succeeds. An index left by another run makes the
export fail, so it is neither replaced nor uploaded.

| Lookup outcome                                                                                  | Exit         | Upload                           |
| ----------------------------------------------------------------------------------------------- | ------------ | -------------------------------- |
| Verified PD-01 pair                                                                             | 0            | Sealed original and public index |
| Any other complete receipt: another pair, build error, denial, incomplete lookup, failed export | 1            | Sealed failure original          |
| Guard rejection, skipped lookup, failed encryption, existing destination or interrupted write   | 1 or skipped | None                             |

If the step output cannot be written, nothing is uploaded. Repeat the read-only lookup.
A file at the expected path alone cannot authorize upload.

### Offline verification and handoff (§0.7)

`NATIVE-SIGNED-BUILD-READBACK-20261123-DEV-5` started at `6b4154ca0`.
The scoped files matched `origin/dev` at `f9f3fe457`, including #3933
(`d8bc858b4`) and #3938 (`b51c07e5e`). The
[origin tests](../../../tests/unit/native-existing-builds/receipt-origin.test.ts)
run the real writer and CLI in isolated temporary directories. The CLI uses
synthetic IDs and revisions, the pinned project constant, and a private PATH
with either no npx or a fixture executable. Only the partial-write cases
inject filesystem faults.

| Check                              | Base → code at `3e314577d`                                                                                                                                                                 | Evidence and limits                                                                                                                                                                                                                        |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Repeated writes                    | Both tests from `5e8adbcd3` failed against the base (exit 1). A second direct write and a second CLI lookup each changed the first file. Both now preserve every byte.                     | [lookup.cjs](lookup.cjs) rejects existing names, including hard links and live or dangling symlinks. Exactly one of four concurrent processes published and signalled its own receipt.                                                     |
| Upload eligibility                 | The old mode-only condition allowed a stale file. Guard failures, collisions, thrown writes and silent truncation now produce no signal. Complete failure receipts still signal on exit 1. | Tests check stdout, stderr and step outputs exactly. The [workflow test](../../../tests/unit/native-existing-builds/lookup.test.ts) checks the producer, condition and single path. No hosted upload ran.                                  |
| Index, binding and build contracts | [Receipt CLI fixtures](../../../tests/unit/native-existing-builds/receipt-cli.test.ts) now use separate files for variants. All 11 cases retain their positive and rejection checks.       | 134 tests passed across eight files, including build and submission modes. Two downstream lookup cases passed, with 232 unrelated cases filtered out. YAML comparison confirmed unchanged inputs, permissions, build and submission steps. |

Repeat with Node 22.23.2 and pnpm 10.33.0. The following checks exited 0.
The canonical workspace keeps the commands, versions and exits under
`.local/native-signed-build-readback-20261123-dev-5/` in
`base-and-callers.log`, `<base>-repro.log` and `<sha>-*.log`.

```bash
tests=tests/unit/native-existing-builds
timeout 60s pnpm exec vitest run "$tests/receipt-origin.test.ts"
timeout 180s pnpm exec vitest run "$tests/" tests/unit/driver-native-build/driver-native-build.test.ts tests/unit/driver-native-production-order-api/driver-native-production-order-api.test.ts --maxWorkers=3
timeout 120s pnpm exec vitest run tests/unit/system-remediation/sr-live-driver-001/evidence.test.ts -t 'lookup.cjs compareBuildViewMetadata|real lookupExistingBuilds receipts'
timeout 30s python3 -B -m unittest tools/ci/test_workflow_timeouts.py
```

Gemini review and required CI must match the handoff SHA before merge to
`dev`. After merge, cite the **merge SHA** and these checks in the next
`NATIVE-SIGNED-BUILD-READBACK-20261123` report at PD-01 steps 5–6.
Release control must still verify private inputs, transport, logs and
access throughout artifact retention before any official readback.
This change leaves the original candidate and external acceptance untouched.

## 10. Private hosted route

The repository's logs and artifacts are public, and an internal build's ID is
enough to reach its page. The [workflow](../../../.github/workflows/build-driver-ios.yml)
therefore takes the two IDs from Actions secrets, gives them only to the
`lookup.cjs guard` and `lookup.cjs lookup` steps, and uploads only the encrypted
original and, after a successful lookup, the [public index](#5-offline-public-index).
There are no ID inputs and no built-in values. The 11/22 IDs that remain in
`KNOWN_DRIVER_BUILDS` label historical builds and are never used as a default.

### Settings for release control

Nobody has set these values as part of this change. First confirm who can read
them. Anyone who can push a branch to this repository can run a workflow that
reads its Actions secrets.

| Name                                  | Kind             | Value                                                                              |
| ------------------------------------- | ---------------- | ---------------------------------------------------------------------------------- |
| `DRIVER_LOOKUP_ANDROID_BUILD_ID`      | Actions secret   | Lowercase UUID of the Android build, from the controlled mapping                   |
| `DRIVER_LOOKUP_IOS_BUILD_ID`          | Actions secret   | Lowercase UUID of the iOS build, different from the Android one                    |
| `DRIVER_LOOKUP_RECIPIENT_CERTIFICATE` | Actions variable | One PEM certificate as described below. It is public and appears in the log        |
| `expected_source_sha`                 | Workflow input   | The PD-01 build source, `fe90a5812bbf9ee3f2c31f1f0c35b674d5fcf2b2`. Has no default |

`EXPO_TOKEN` and `DRIVER_APP_EAS_PROJECT_ID` are unchanged. Enter the secrets
at the `gh secret set <name>` prompt or in the repository settings, never as an
argument. If any value is missing or malformed, both steps fail before EAS is
called and print only `LOOKUP_FAILED`. Remove the two secrets after the readback.

The certificate must be the only content of the variable, currently valid, and
hold an RSA key of at least 3072 bits. It can be self-signed. Use a neutral
subject, because it is public. Create it in a controlled directory outside the
checkout. The command asks for a passphrase to protect the private key.

```sh
umask 077
openssl req -x509 -newkey rsa:3072 -days 90 -subj /CN=receipt-recipient \
  -keyout recipient.key -out recipient.crt
```

Only `recipient.crt` goes to GitHub. The private key must never reach GitHub,
this repository or a runner. Keep it as long as the sealed receipts are needed.
Without it they cannot be read, and anyone who obtains it can read every
receipt sealed to it, including copies downloaded while the artifact was public.

### Decrypt and continue

The artifact `driver-eas-existing-builds-receipt-<run>-<attempt>` contains one
file, `driver-existing-builds-receipt.cms`. It is DER CMS with AES-256-GCM content and an RSA-OAEP (SHA-256) wrapped key. In a
controlled directory outside the checkout, export `PD01_SEALED_FILE` (that
file), `PD01_RECIPIENT_KEY_FILE` (the private key) and `PD01_RECEIPT_FILE` (a
**new** path for the original), then run this command with OpenSSL 3.0 or later.
LibreSSL, the macOS default, does not read this format.

```sh
umask 077
openssl cms -decrypt -binary -inform DER -in "$PD01_SEALED_FILE" \
  -inkey "$PD01_RECIPIENT_KEY_FILE" -out "$PD01_RECEIPT_FILE.unverified" &&
  ln "$PD01_RECEIPT_FILE.unverified" "$PD01_RECEIPT_FILE"
result=$?
rm -f "$PD01_RECEIPT_FILE.unverified"
(exit $result)
```

OpenSSL writes its output **before** it checks the authentication tag, so the
`.unverified` file must never be used. The command creates `PD01_RECEIPT_FILE`
only when the check passes and exits nonzero for a wrong key, an altered or
truncated file, or an existing destination. The result is byte for byte the
original receipt.

Continue with that same `PD01_RECEIPT_FILE`:

1. Download `driver-existing-builds-index.json` from the artifact
   `driver-eas-existing-builds-index-<run>-<attempt>` of the same run and retain
   it. Its `controlledReceiptSha256` is the SHA-256 of the decrypted file, and
   [`receipt-cli.cjs export`](#5-offline-public-index) creates the same bytes from
   that file. A failed run has no index. Keep its receipt private and record the
   blocker.
2. In a separate review, set `PD01_INDEX_FILE` to that index and run
   [`receipt-cli.cjs verify`](#6-controlled-pd-01-binding-check) with the
   independent expectations.

Encryption proves nothing about who produced a file, because the certificate is
public. Take the artifact from the reviewed run itself and let `verify` check
the checkout SHA.

### Offline verification and handoff (§0.7)

`NATIVE-SIGNED-BUILD-READBACK-20261123-DEV-6` started at `23d654b26` for the
original task `NATIVE-SIGNED-BUILD-READBACK-20261123`. The
[route tests](../../../tests/unit/native-existing-builds/private-route.test.ts)
read the real workflow, resolve its expressions with synthetic values and run its
guard and lookup commands. EAS, the download and the inspector are fixtures.
OpenSSL is real, with keys created for each run. No secret, variable, EAS data or
permission was read or changed, and the workflow was not run.

| Check                          | Base `23d654b26` → code at `c67f0f62b`                                                                                                                                                        | Evidence and limits                                                                                                                                                                      |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build IDs reach two steps only | The inputs and job environment carried both IDs, with built-in fallbacks. Now only the guard and lookup steps name the secrets, and the workflow contains no UUID.                            | A structural YAML comparison shows changes only in three inputs, three job variables and the three lookup steps. Permissions, build, submission and `apple-signing-check` are identical. |
| Missing or malformed value     | A missing ID, SHA or certificate still made two EAS calls. Each of the four values, when unset, blank or malformed, now stops both commands with 0 EAS calls.                                 | Short RSA, EC, expired, future, damaged, repeated and private-key input is also rejected.                                                                                                |
| Artifact                       | The uploaded file was plaintext with both IDs. Signed, build-error, incomplete and denied lookups now upload only ciphertext, and no plaintext stays in the workspace or temporary directory. | The public index is not uploaded. Release control creates it after decryption.                                                                                                           |
| Original bytes                 | There was no encrypted form. The decryption command above, run from this README by the test, returns the exact bytes, and `export` and `verify` accept them with the same SHA-256.            | A wrong key, changes across the file including the tag, truncation and an existing destination all fail without leaving a file.                                                          |
| Streams and names              | Stdout, stderr, the step output and the artifact name hold no synthetic ID, also when EAS answers with an ID in an error.                                                                     | GitHub's own secret masking can be confirmed only in a hosted run.                                                                                                                       |

Of the 13 route tests written first (`d14c71896`), 12 failed at the base. At
`c67f0f62b` all 123 tests in this directory passed, as did 36 driver-native-build
tests, 4 production order API tests and 2 downstream receipt cases (934 unrelated
cases filtered out). Strict scoped typechecking, lint, formatting, `actionlint`
and the workflow timeout tests exited 0. The canonical workspace keeps the logs
under `.local/native-signed-build-readback-20261123-dev-6/`.

```bash
dir=operations/verification/native-existing-builds
tests=tests/unit/native-existing-builds
timeout 110s pnpm exec vitest run "$tests/private-route.test.ts" "$tests/receipt-origin.test.ts"
timeout 180s pnpm exec vitest run "$tests/" tests/unit/driver-native-build/ tests/unit/driver-native-production-order-api/ --maxWorkers=3
timeout 90s pnpm exec tsc --noEmit --strict --noUncheckedIndexedAccess --exactOptionalPropertyTypes --target ES2022 --module preserve --moduleResolution bundler --types node --allowJs --checkJs "$dir/receipt-seal.cjs" "$tests"/*.test.ts
timeout 60s pnpm exec eslint "$dir/receipt-seal.cjs" "$dir/lookup.cjs" "$tests"/*.test.ts --max-warnings=0
```

After Claude review, CI and merge, resume the original task at PD-01 step 5.
Release control checks access, sets the values above and runs the readback of
the 12/01 pair, then continues at step 6 with the decrypted original. Its
blocker, dependencies, report and acceptance keys are unchanged, and this work
claims no official readback or signature acceptance. The
[driver runbook](../../../docs/03-runbooks/driver-app-native-dev-runbook.md) still
says the build ID is a workflow input. Correct that sentence once access is
confirmed. Its advice to keep unauthenticated access to internal builds off stands.

## 11. Hosted public index

`NATIVE-SIGNED-BUILD-READBACK-20261123-DEV-7` started at `b1e557e63` for the
original task `NATIVE-SIGNED-BUILD-READBACK-20261123`. That base contains DEV-6
(`159919829`, #4366), which already covers most of this task. The only missing
part was the public index, which the hosted run neither created nor uploaded.

| Acceptance item                       | Where it is met                                                                                                                                                                      | Result                                                                                                                                                                                                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No ID inputs or defaults              | DEV-6: workflow inputs and `guardConfig` in [lookup.cjs](lookup.cjs)                                                                                                                 | Unchanged                                                                                                                                                                                                                                                             |
| Secrets reach two steps only          | DEV-6: `env` of the guard and lookup steps                                                                                                                                           | Unchanged                                                                                                                                                                                                                                                             |
| Missing value stops before EAS        | DEV-6: `guardConfig` and `readRecipient` in [receipt-seal.cjs](receipt-seal.cjs)                                                                                                     | Unchanged. 0 EAS calls and one fixed message                                                                                                                                                                                                                          |
| Exact bytes, wrong key and tampering  | DEV-6: `sealReceipt` and [route tests](../../../tests/unit/native-existing-builds/private-route.test.ts)                                                                             | Unchanged. No second sealing script was added, because `receipt-seal.cjs` already does what the planned `seal-receipt.cjs` would                                                                                                                                      |
| Only the index and sealed receipt     | **DEV-7**: `exportPublicIndex` in [lookup.cjs](lookup.cjs) and a second upload step. [Index tests](../../../tests/unit/native-existing-builds/seal-receipt.test.ts) run the real CLI | All 7 new tests failed at the base and pass now. The hosted index equals `receipt-cli.cjs export` of the decrypted original, and `verify` accepts it                                                                                                                  |
| Failed export                         | **DEV-7**: `main` in [lookup.cjs](lookup.cjs)                                                                                                                                        | Exit 1 with the sealed receipt and no index, for another artifact, a build error, an unfinished build, a denial and an existing index. A build error exited 0 before. `export` accepts only a finished PD-01 pair, so a build error can never have an index or exit 0 |
| No synthetic ID in streams or uploads | Route and index tests                                                                                                                                                                | None in stdout, stderr, the index, the sealed file or any file left on disk                                                                                                                                                                                           |
| Other modes                           | Structural YAML comparison with the base                                                                                                                                             | One added step, limited to `lookup-existing`. Inputs, permissions, job settings and every existing step are identical                                                                                                                                                 |

The leak before DEV-6 was reproduced again with synthetic IDs. At `d14c71896`,
which has the production files of `23d654b26`, 12 of the 13 route tests failed.
Both IDs were in the job environment and the uploaded file was plaintext.

EAS, the download and the inspector are simulated. The pinned artifacts are
private, so the fixture sends the pinned number of bytes and reports the pinned
digests. No secret, variable, EAS data or permission was read or changed, and the
workflow was not run. GitHub's secret masking can be confirmed only in a hosted run.
The canonical workspace keeps the logs under
`.local/native-signed-build-readback-20261123-dev-7/`.

```bash
dir=operations/verification/native-existing-builds
tests=tests/unit/native-existing-builds
timeout 400s pnpm exec vitest run "$tests/" tests/unit/driver-native-build/ tests/unit/driver-native-production-order-api/ --maxWorkers=3
timeout 120s pnpm exec tsc --noEmit --strict --noUncheckedIndexedAccess --exactOptionalPropertyTypes --target ES2022 --module preserve --moduleResolution bundler --types node --allowJs --checkJs "$dir/receipt-seal.cjs" "$tests"/*.test.ts
timeout 90s pnpm exec eslint "$dir"/*.cjs "$tests"/*.test.ts --max-warnings=0
```

The original task resumes as described at the end of §10, with a full SHA that
contains this change and one `lookup-existing` run. This work does not show that
`actual_eas_builds_read_back_with_artifact_identity` has passed.
