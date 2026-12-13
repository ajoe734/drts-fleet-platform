# Linked PBX staging package evidence

## UV-PBX-PACKAGE-TIMING-20261213

Incremental evidence is under
`/home/lupin/workspace/drts-fleet-platform/.local/voice-pbx-package-timing-20261213/`.
The original #3821 artifact is `codex-check-5b/drts-pbx.tar.gz` under the
linked-package evidence root below. It is 18,532,088 bytes and its SHA-256 is
`662c63b8675dad27c4eb462ab34a42bfe07247d30e83673aa9afc5d734472b22`.
The preflight uses the actual `inspect_package` and `audio.py` from #3850
`eb6ae108877cf0b70ed72279f9d9f3ed05114b4e`, exported as small source files.

Asterisk 22.12.0 `channels/chan_websocket.c` opens a timer through
`ast_timer_open` from `main/timing.c`. The channel's `.requires` names
`res_http_websocket` and `res_websocket_client`. The timing core needs a
registered interface. `res/res_timing_timerfd.c` registers that interface and
uses `timerfd_create`, `timerfd_settime` and `timerfd_gettime`. Its native
`MODULEINFO` declares `timerfd`, which configure detected in the #3821 build.
The two original pilot arrays still come from the `6336b2b94982e5adbe4b02c24221d53a7b130d8c`
Git snapshot. `build.py` selects the Linux backend directly in menuselect and
expands `.requires` for build dependencies. `verify.py` checks the module's
presence, metadata and timing imports. `package.py` carries its role and ELF
digest into the staged archive manifest. An incompatible module build-option
ABI is rejected by the existing module/daemon check. The pinned archive
establishes source version for the build. A standalone upstream module's
build-option checksum describes its ABI.

Codex2 continued from `82b67fdf9d332bcdab91993de4013a08b29b5053`. The original
lock still rejects this host at exact package comparison, as reproduced in
`codex2-old-lock-probe.log` (exit 1 before creating a build tree). The Supervisor
approved updating `hostPackages.gcc-13` and `hostPackages.libgcc-13-dev:amd64`
from `13.3.0-6ubuntu2~24.04.1` to `13.3.0-6ubuntu2~24.04.2` in
`8b9ea1bb9f29e1bd7327defe293642168815b154`. The archives, source snapshot,
sysroot fingerprint, host library hashes and comparison code retain the
original pins and checks. `codex2-source-pin-merge-tree-verified.log` records a
clean merge tree against the frozen #3832 candidate and compares the whole
merged lock with #3832's lock plus the two authorized versions.

The successful builds are `codex2-offline/build-1` and `codex2-offline/build-2`.
Each ran with two jobs in its own Bubblewrap network namespace with no routes,
using the original archives and dependency paths listed below. The first
sandbox attempt stopped at `git archive` because `/dev/null` was read-only
(`codex2-approved-toolchain/build-{1,2}-driver.log`). The fresh runs supplied a
private `/dev` and reached `source-recheck` with exit 0. `build-provenance.log`,
`inputs.json`, `commands.jsonl` and the driver logs identify the inputs,
subprocesses and exits. The driver is `codex2-offline-builds.sh` in the task
evidence root.

The original timing verifier failed on the first real stage with
`Missing key linked symbol: ast_register_timing_interface`
(`codex2-offline/check-1/verify.log`, exit 1). The pinned
`include/asterisk/timing.h` macro expands to `_ast_register_timing_interface`.
Both built modules import that symbol and both daemons export it, as recorded
by `readelf` in `codex2-offline/registration-symbols.log`. Commit
`24d0f5ed881e4d754a784bccf106256acdb7ac53` checks that exact import and export
and adds a real-stage regression for a missing registration import. The two
builds used the same builder and lock as the corrected verifier candidate.

`codex2-offline/check-fixed-1/drts-pbx.tar.gz` is the controlled package for
`VOICE-E2E-SIP-UA-SPIKE-001` (#3850). Both checked archives are 18,636,049 bytes
and have SHA-256 `77a9f65f480c41d05183e7b51cb77bfdb9313c67712ce746161cbbf42964baa7`.
Their embedded manifest has SHA-256
`38b941471bc23900be82f14260be7a832360c8ea822aad417d6a07eb173dbdbb`.
The timerfd ELF is 257,224 bytes with SHA-256
`6f23b7da49173766de39cfb99009ea89a4f59ba22091501624fef0b0b4d2ada9`.
`codex2-offline/package-identity-audit.json` compares the timerfd member bytes
with the manifest and extracted ELF report and records its `libc.so.6`
dependency. Both archives contain 41 staged modules, with 65 ELFs and 100
dependency edges in each report.

| Finding or acceptance    | Source and change                                                                                   | Previous → current result                                                                                                                                                                                                                                                                                                                                                             | Commands and evidence                                                                                                                                                                                                                                                                                                                    | Remaining verification                                                   |
| ------------------------ | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `required_timing_module` | `build.py:main`, `verify.py:verify`, `package.py:pack`, `RealStagedPackageTests`                    | The old verifier accepts the original 40-module stage. The timing-aware verifier rejects that stage. #3850 rejects the old archive and accepts both new archives. Each real-stage suite rejects a missing module, an incorrect module ABI, a missing Linux timerfd import and a missing registration import. Both rounds restore the original bytes and pass round-trip verification. | `verifier-before.log` exit 0, `verifier-previous-stage-rejected.log` exit 1 and `menuselect-probe.log` exit 0. In `codex2-offline/`, `preflight-baseline-cli.log` exits 1, `preflight-{1,2}.log` exit 0 and `check-fixed-{1,2}/negative-tests.log` report 29 tests per round with 60 recorded mutations in each `negative-results.json`. | Hosted `timing test` and duplex SIP/RTP evidence belong to #3850.        |
| `reproducible_stage`     | `build.py:dependency_profile`, `inputs.lock.json:hostPackages`, `check.py` and `package.py:compare` | The prior build attempts and Codex2's old-lock probe reject the installed compiler packages before compilation. The authorized pins permit both isolated builds and package checks to complete. Archive entry identities and full SHA-256 match.                                                                                                                                      | `host-packages.diff`, `codex2-old-lock-probe.log`, `codex2-offline/build-{1,2}-driver.log` and `check-fixed-{1,2}-driver.log`. Each build has a 3600 s bound and each check a 900 s bound. `check-fixed-2/compare.log` exits 0 with `differentEntries: []` and `identical: true`.                                                        | Independent same-candidate review.                                       |
| `review_ci_dev_merge`    | #3832's frozen `cbbd5c1ac8c8b5d47e367017759f753ab8de4af8` and the existing candidate lifecycle      | The merge tree composes the #3832 source lock fields with the two compiler pins. Local Python discovery and Vitest pass. CI discovery includes all 119 files.                                                                                                                                                                                                                         | `codex2-source-pin-merge-tree-verified.log` and `codex2-offline/{unittest-fixtures,vitest,ci-test-discovery}.log` exit 0. Fixture-only discovery runs seven tests and skips 22 real-stage tests, which are run in both package checks.                                                                                                   | Claude2 independent review, same-candidate hosted CI and merge to `dev`. |

The package, manifest and both SIP preflight logs provide static evidence for
the hosted runner to check before starting a test call.

## UV-PBX-LINKED-PACKAGE-20261212

Owner: Codex (reassigned from Codex2). Reviewer: Claude2. Evidence root on the build machine:
`/home/lupin/workspace/drts-fleet-platform/.local/voice-pbx-linked-package-20261212`.
This file follows the original task. Candidate identity is supplied through the
same-SHA handoff; independent review, protected CI and merge remain pending.

## CI discovery repair, 2026-12-12

Candidate `e4fd713a6cbbc6d8986fb751a02b1af48380db47` failed the CI Python
discovery gate: the Vitest wrapper invokes the Python suite, but
`tools/ci/check_test_coverage.py:covered_targets` reads explicit unittest
commands from workflows. Its actual discovery therefore omitted
`tests/unit/voice-pbx-release-build/test_elf_verifier.py`.
The original candidate was reproduced locally with exit 1 and that single
uncovered file. Anchor `87e51a75c420dbde50e513ff15cef8b66feb9fc9`
adds the bounded unittest discovery command to the existing `changes`
job in `.github/workflows/ci-integ.yml`, immediately before its coverage gate.
No checker exclusion, test rename, build input or native tool changed.

The dispatch had carried a wait for root collaboration to publish this patch.
Readback found the task branch and PR still at the original candidate; the
canonical root's workflow diff concerned a separate migration step, not PBX.
With the workflow now explicitly in this task's write scope, the owner applied
the existing proposal in the assigned isolated worktree and pushed normally.
The canonical root was left untouched.

Incremental evidence is under
`/home/lupin/workspace/drts-fleet-platform/.local/voice-pbx-linked-package-20261212/ci-fix-20261212T0254Z/`:
`recheck.py`, `commands.jsonl`, `readback.json`, original/fixed coverage logs,
workflow/unit logs, actual ELF reports, negative results and archive comparison.
Every recorded fixed command exited 0. Coverage collects all 119 tracked Python
test files; 75 workflow/coverage/partition/classifier contract tests pass.
The exact new workflow command passes six fixture tests and explicitly skips
19 real-stage tests when its artifact variables are absent. Scoped Vitest and
workflow Prettier also pass. A separate run of that same discovery command with
the recorded `codex-build-6` stage runs all 25 tests with no skips, including
56 negative mutations; stage restoration is followed by a successful verifier
run. Both existing build stages pass the current verifier, and both original
archives still compare identically at the digest below.

This round neither rebuilt nor copied source trees or runtime archives. Tool
digests match the successful `codex-check-6` invocation; `readback.json` records
original paths, SHA256 and sizes. The final handoff SHA includes this evidence
update and the two-line workflow repair. Independent review and hosted CI must
use that new SHA; the original candidate's failed CI is retained as history.

| Finding / acceptance                                          | Source / repair                                                                            | Old → fixed result                                                                                                                                  | Commands / evidence / exit                                                                                                                                   | Remaining limit                                                                                            |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `CI-PYTHON-DISCOVERY`                                         | `covered_targets`, `collected_files`; explicit PBX unittest step in `ci-integ.yml:changes` | Original candidate coverage exit 1, one omitted PBX test file → repaired anchor coverage exit 0, 119 files collected; exact workflow command exit 0 | `old-coverage.log`, `coverage.log`, `workflow-python.log`; full argv/exits in `commands.jsonl`; 75 contract tests exit 0                                     | Hosted candidate CI pending; fixture-only workflow run skips 19 real-stage tests explicitly                |
| `reproducible_staged_daemon_and_full_required_module_linkage` | Unchanged build/verify/package/check tools and real-stage tests                            | Prior two fresh successful builds → both stages reverified; all 25 tests / 56 mutations pass; original archives compare identical                   | `readback.json`, `elf-report-{5,6}.json`, `staged-tests.log`, `negative-results.json`, `elf-report-6-restored.json`, `compare-existing-packages.log`; exit 0 | Existing successful build artifacts rechecked; no fresh rebuild this round; independent acceptance pending |
| `independent_same_sha_ci_dev_merge`                           | New immutable owner handoff to Claude2, PR #3821                                           | Original CI failure addressed locally; new candidate review / CI / merge pending                                                                    | Full candidate identity supplied through handoff after local/remote/PR head equality check                                                                   | Requires independent reviewer, protected CI and dev merge on the new candidate                             |

## Successful build and package evidence

Both fresh full builds, `codex-build-5` and `codex-build-6`, completed with
overall exit 0. Every recorded step, including full build, staging, both DRTS
modules and final pinned-source recheck, exited 0. Both used `--jobs 2`, the
README's exact input paths, 3600s outer timeout and 1800s compile timeout.
Their `inputs.json`, `toolchain.log`, `sysroot-inventory.json` and
`commands.jsonl` preserve the actual commands, versions, digests, sizes and exits.

The current checker passed against both builds with no skipped real-stage
tests: 40 required loadable modules (38 upstream + 2 DRTS), 16 builtin daemon
modules, 64 ELF files in dependency closure, 99 DT_NEEDED edges, matching
build-option ABI `da6642af068ee5e6490c5b1d2cc1d238`, and actual Asterisk
22.12.0 / pjproject 2.17 / libsrtp 2.6.0 strings and key symbol linkage.
Each check ran 25 Python tests, including 56 individual negative mutations
(all 40 required-module removals and 16 other changes), restored the artifacts,
packaged them and successfully rechecked the extracted runtime archive.

Both runtime archives are **18,532,088 bytes**, SHA256
`662c63b8675dad27c4eb462ab34a42bfe07247d30e83673aa9afc5d734472b22`.
The comparison exited 0 with `differentEntries: []` and `identical: true`.
No daemon, module loader, service, call, container or cloud image was run.

Successful commands (run from the assigned task worktree):

```bash
TOOL=operations/verification/voice-pbx-release-build
EVIDENCE=/home/lupin/workspace/drts-fleet-platform/.local/voice-pbx-linked-package-20261212
timeout --signal=TERM --kill-after=10s 900s python3 "$TOOL/check.py" \
  --build "$EVIDENCE/codex-build-5" --output "$EVIDENCE/codex-check-5b"
# exit 0; verify, negative-tests, package, archive-verify all exit 0
timeout --signal=TERM --kill-after=10s 900s python3 "$TOOL/check.py" \
  --build "$EVIDENCE/codex-build-6" --output "$EVIDENCE/codex-check-6" \
  --compare-package "$EVIDENCE/codex-check-5b/drts-pbx.tar.gz"
# exit 0; same four steps plus compare all exit 0
timeout 180s pnpm exec vitest run tests/unit/voice-pbx-release-build/
# exit 0; 1 wrapper passed (fixture-only run; full-stage tests are above)
```

Use new output directories for independent review. The full fresh build
commands are recorded verbatim in each build's `inputs.json` `invocation`
field; README documents the equivalent reusable command. Per-check evidence is
`invocation.json`, `commands.jsonl`, `elf-report.json`, `negative-results.json`,
`negative-tests.log`, `archive-elf-report.json`, `result.json`; the second also
has `compare.log`. The initial `codex-check-5` is failed evidence: it rejected
upstream's localized self function as if it had to be a dynamic export.
`readelf -Ws` and the upstream module macro proved that self functions may be
LOCAL, while constructors import `ast_module_register/unregister`. The fixed
checker requires the actual defined self function and registration imports,
retains its binding/visibility in the report, and has a negative symbol-removal
test. The custom optional hooks still must be dynamic exports.

| Finding / acceptance                                          | Source / repair                                                                 | Old → final result                                                             | Evidence / exit                                                                   | Remaining limit                                                     |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| UUID static fallback                                          | `build.py:main`, `inputs.lock.json`; pinned shared aliases                      | Old probe 1 → fixed probe 0; complete builds 5/6 passed                        | UUID probe and both build command journals, exit 0                                | Locked Ubuntu amd64 dependency profile                              |
| Editline static fallback                                      | Same overlay; related dangling development aliases pinned                       | Builds 1/2 make exit 2 → builds 5/6 full build and stage 0                     | Editline probe old 1/fixed 0; full command journals                               | No shared sysroot mutation                                          |
| OPTIONAL_API disabled                                         | `build.py:main`, `verify.py:verify`; explicit compiler feature plus hook checks | Builds 3/4 custom-build 2 → builds 5/6 custom-build and source-recheck 0       | Full build journals; daemon exports and four recorder hook exports in ELF reports | No runtime hook initialization claim                                |
| PJ linkage assumption                                         | `verify.py:verify`; daemon dependency and real module imports                   | Earlier source-only/per-module assumption → actual imports/providers verified  | `keyLinkage` and dependency edges in both ELF reports, verify 0                   | Global daemon dependency scope checked statically                   |
| Localized module self functions                               | `verify.py:verify`; defined self + registration imports                         | `codex-check-5` verify 1 → `codex-check-5b`/`codex-check-6` verify 0           | Failed verify log; final positive/negative logs                                   | No module loading                                                   |
| Required catalog, dependency, version and ABI refusals        | `RealStagedPackageTests`, actual staged bytes                                   | Source existence alone → 40 required modules + 56 mutations per build verified | 25 tests per build, exit 0, no skips; extracted archive verify 0                  | Static checks only                                                  |
| `reproducible_staged_daemon_and_full_required_module_linkage` | Build / ELF / package / check entry points                                      | Two fresh full builds → identical archives, entry identities and SHA256        | Both result files and `codex-check-6/compare.log`, exit 0                         | Owner evidence ready for independent acceptance                     |
| `independent_same_sha_ci_dev_merge`                           | Candidate lifecycle, reviewer Claude2                                           | Pending                                                                        | Candidate SHA / PR recorded by handoff                                            | Independent same-SHA review, protected CI and merge to dev required |

The following continuation and checkpoint ledger retain the original failures
and repair boundaries; their pending statements describe those checkpoints.

## Codex continuation, 2026-12-12

The assigned `codex/uv-pbx-linked-package-20261212` worktree initially contained
only base `2ae74ce39`. The owner fast-forwarded the published Codex2 history
through `326bfd48751e78eda4ad8c5401112f0bcb54b7c0`, preserving all five anchors,
then pushed UUID-link repair `0dab2be6742d6b9c8d7e2935d295e354b0f69f12` normally.
No previous candidate/PR existed. The prior build status below is historical:
`persisted-build-1` failed its full build with exit 2; `independent-build-2`
was interrupted during main-object compilation and has no successful stage.
Neither is acceptance evidence.

`uuid-link-probe/result.json` contains the minimal old/fixed commands and exits:
linking a shared object with `-luuid` selected the sysroot's non-PIC `libuuid.a`
and exited 1; `-l:libuuid.so.1` selected the host shared library and exited 0.
The production fix instead supplies a private pinned shared-library alias
before the sysroot in `-L` search order, leaving upstream source and shared
dependencies intact. The lock now checks host `libuuid1:amd64` version and
shared-library digest. `dependency-deb-identities.json` references all 14
existing dependency debs by original path, package/version/architecture,
digest and size, without copying the archives or sysroot.

Fresh builds are `codex-build-1` and `codex-build-2` under the same evidence root,
both from the README command with `--jobs 2`, outer timeout 3600s and each make
timeout 1800s. Their `inputs.json` records the full actual invocation and
`commands.jsonl` records each step's exit. Both builds exited 1 overall (make
exit 2): UUID/PJ linking succeeded, then the daemon selected static `libedit.a`
and failed with unresolved BSD/terminal imports (`strvis`, `tputs`, etc.).

`edit-link-probe/result.json` now reproduces this independently: a shared
object using `el_init`, linked with `-Wl,-z,defs`, exits 1 with the old sysroot
search and 0 with the production overlay. Inspection found the same dangling
development-link pattern for OpenSSL, Jansson, SQLite, MD and terminal info.
Anchor `0a63be4e51d809a9edf3fbb03b7a0b25ce15cf2d` pins all eight relevant
shared-library aliases and validates their package versions/digests before
creating the private overlay. Fresh `codex-build-3` and `codex-build-4` use
that repair, each with the same limits above. Both compiled and staged the
daemon and all 38 upstream required modules (build and stage exit 0), but
`custom-build` exited 2: `--disable-all` also disabled `OPTIONAL_API`, causing
the pilot header's disabled inline stubs to conflict with the provider's hook
definitions. The precise compiler diagnostics remain in both `custom-build.log`
files. The builder now explicitly enables `OPTIONAL_API`; no patch/source was
changed. Verifier checks the daemon's four optional-API exports and all four
provider hook exports/imports. Fresh `codex-build-5` and `codex-build-6` are
pending at this checkpoint; no linked-package pass or reproducibility is claimed.

The partial stages also exposed an incorrect verifier assumption before full
verification: bundled PJ is linked by the daemon, not via each module's
DT_NEEDED. `upstream-stage-layout-probe.json` reads actual ELF bytes: daemon
needs `libasteriskpj.so.2`, `res_pjproject` imports `pj_init`, and `res_pjsip`
imports `pj_get_version` and `pjsip_endpt_create`. The verifier now follows that
actual upstream model and reports key import/provider identities. No catalog
filename change was needed. Missing PJ daemon dependency and missing SRTP or
transitive library have separate negative probes.

| Finding / acceptance                                          | Code basis and change                                                            | Previous → current result                                                                                | Commands / evidence                                                      | Unverified constraint                                              |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| Broken sysroot UUID development link                          | `build.py:main`, `inputs.lock.json`; private shared alias with pinned host bytes | Old shared-link probe exit 1 → fixed probe exit 0; PJ shared link passed in both full builds             | `uuid-link-probe/result.json`, `codex-build-{1,2}/commands.jsonl`        | Daemon link encountered separate editline failure                  |
| Static editline fallback / related dangling development links | `build.py:main`, `inputs.lock.json`; eight shared aliases                        | Builds 1/2 make exit 2; old editline probe exit 1 → overlay probe exit 0; builds 3/4 daemon/stage exit 0 | `edit-link-probe/result.json`, `codex-build-{3,4}/commands.jsonl`        | Separate optional-API feature failure found in custom module build |
| Optional-API compiler feature disabled with modules           | `build.py:main`, `verify.py:verify`; explicit feature and hook checks            | Builds 3/4 custom-build exit 2 → builds 5/6 pending                                                      | `codex-build-{3,4}/custom-build.log`, `codex-build-{5,6}/commands.jsonl` | Await complete paired module and daemon verification               |
| Incorrect per-module PJ DT_NEEDED assumption                  | `verify.py:verify`; daemon DT_NEEDED + module imports + provider exports         | Actual staged ELF contradicted old assumption → checker follows upstream linkage model                   | `upstream-stage-layout-probe.json`                                       | Await full verifier and dependency negative probes                 |
| Catalog/strong-import/SONAME rejection coverage               | `RealStagedPackageTests`; mutate actual staged files, restore bytes in `finally` | New probes added; execution pending full stage                                                           | `test_elf_verifier.py`                                                   | Fixture-only pass cannot validate real stage                       |
| `reproducible_staged_daemon_and_full_required_module_linkage` | Existing build/verify/check/package entry points                                 | Prior failures retained; builds 5/6 pending after optional-API repair                                    | `codex-build-{5,6}`                                                      | Await real ELF, negative probes and archive digest comparison      |
| `independent_same_sha_ci_dev_merge`                           | Assigned reviewer Claude2; candidate lifecycle                                   | Pending; pushed checkpoint is not a candidate                                                            | Candidate/PR evidence to follow                                          | Independent review, CI and merge required                          |

Scoped fixture-only Vitest exited 0 again at 00:58:42 UTC. Real-stage tests were
explicitly skipped in that run. No Asterisk executable or loader was invoked.

## Provenance and recovery

The first worker's configure was terminated during worktree reclamation at
2026-12-12 00:19:55 UTC. This is interrupted evidence, not a successful build.
The Supervisor recovered the two uncommitted license/runtime-package changes
from the official worktree archive onto published anchor
`6fa6a2fc1acbae3c6c24baab77e6786099601f46`. The original patch, four tool files,
and their provenance hashes are in `recovered-tools-6fa6a2f/source.json` and
`worker-recovery.patch` under the evidence root. The owner adopted that exact
patch in anchor `661b0e79f` and pushed it normally.

Source/manifest/custom modules come from #3813 commit
`6336b2b94982e5adbe4b02c24221d53a7b130d8c`, not the older constants at the
task branch's base. The package lock binds both authoritative catalog/manifest
files by SHA256 and the full upstream tarballs by SHA256. The first fresh
`persisted-build-1` was launched by the Supervisor using recovered tools and
must not be restarted or deleted. `independent-build-2` is a fresh extraction
and compilation with the owner branch's identical recovered build logic.

## Reproduction paths

Set these variables from the task worktree and use the commands in README:

```bash
CANONICAL=/home/lupin/workspace/drts-fleet-platform
EVIDENCE="$CANONICAL/.local/voice-pbx-linked-package-20261212"
INPUTS="$CANONICAL/.local/voice-native-sip-gcp-20261130/verification-20261211"
ASTERISK_ARCHIVE="$INPUTS/maintained-build/asterisk-22.12.0.tar.gz"
PJPROJECT_ARCHIVE="$INPUTS/linked-build-inputs/pjproject-2.17.tar.bz2"
LIBSRTP_ARCHIVE="$INPUTS/linked-build-inputs/libsrtp-2.6.0.tar.gz"
DEPENDENCIES="$CANONICAL/.local/supervisor-monitor-20261202/1821-asterisk-22.6.0-native-validation"
SYSROOT="$DEPENDENCIES/sysroot"
PKG_CONFIG_WRAPPER="$DEPENDENCIES/local-pkg-config"
```

Do not use README's fresh `build-1`/`build-2` loop to overwrite the currently
running builds. Their actual `inputs.json` records full invocation and archive
path/hash/bytes. `commands.jsonl` records each executed argv, working directory,
exit code, elapsed seconds and log identity. Toolchain output and per-file
sysroot inventory remain in each build directory. The second driver's output
and final exit are `independent-build-2-driver.log` and `independent-build-2.exit`.

## Finding and acceptance ledger

| Finding / acceptance                                          | Code basis and change                                                                | Previous → current result                                                       | Commands / evidence                                                                 | Unverified constraint                                                                        |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Interrupted configure / recovered diff                        | `build.py`, `package.py`; restored exact official patch                              | Terminated old tree → fresh first and second builds running                     | `build-c/configure.log`; recovery `source.json`; both new `commands.jsonl`          | Await full compilation and final source recheck                                              |
| Source-only checks do not prove usable installed modules      | `verify.py:verify`, `Elf.module_info`; `test_elf_verifier.py:RealStagedPackageTests` | #3813 had recording objects/two custom modules → full staged ELF check pending  | `check.py` runs real artifacts plus per-module and ABI/version/dependency mutations | No daemon or module initialization executed                                                  |
| `reproducible_staged_daemon_and_full_required_module_linkage` | `build.py:main`, `verify.py:verify`, `package.py:pack/compare`, `check.py:main`      | Two independent source extractions/builds pending; no reproducibility claim yet | Per-build metadata; check outputs to follow                                         | Await actual ELF closure, all negative tests, extracted archive and identical archive digest |
| `independent_same_sha_ci_dev_merge`                           | Candidate lifecycle, assigned reviewer Claude2                                       | Pending; anchors are not candidates                                             | Candidate/PR, reviewer and CI/merge evidence to follow                              | Independent reviewer and protected CI/merge remain required                                  |

Fixture-only check: `timeout 180s pnpm exec vitest run tests/unit/voice-pbx-release-build/`
exited 0 at 2026-12-12 00:27:35 UTC (1 Vitest wrapper passed; the Python real-stage
class was skipped because `PBX_STAGED_BUILD` was absent). This is inspector
coverage, not full linked-package acceptance.
