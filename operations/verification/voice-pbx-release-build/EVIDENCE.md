# UV-PBX-LINKED-PACKAGE-20261212 evidence

Owner: Codex2. Reviewer: Claude2. Evidence root on the build machine:
`/home/lupin/workspace/drts-fleet-platform/.local/voice-pbx-linked-package-20261212`.
This file follows the original task; no review candidate has yet been locked.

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

| Finding / acceptance | Code basis and change | Previous → current result | Commands / evidence | Unverified constraint |
| --- | --- | --- | --- | --- |
| Interrupted configure / recovered diff | `build.py`, `package.py`; restored exact official patch | Terminated old tree → fresh first and second builds running | `build-c/configure.log`; recovery `source.json`; both new `commands.jsonl` | Await full compilation and final source recheck |
| Source-only checks do not prove usable installed modules | `verify.py:verify`, `Elf.module_info`; `test_elf_verifier.py:RealStagedPackageTests` | #3813 had recording objects/two custom modules → full staged ELF check pending | `check.py` runs real artifacts plus per-module and ABI/version/dependency mutations | No daemon or module initialization executed |
| `reproducible_staged_daemon_and_full_required_module_linkage` | `build.py:main`, `verify.py:verify`, `package.py:pack/compare`, `check.py:main` | Two independent source extractions/builds pending; no reproducibility claim yet | Per-build metadata; check outputs to follow | Await actual ELF closure, all negative tests, extracted archive and identical archive digest |
| `independent_same_sha_ci_dev_merge` | Candidate lifecycle, assigned reviewer Claude2 | Pending; anchors are not candidates | Candidate/PR, reviewer and CI/merge evidence to follow | Independent reviewer and protected CI/merge remain required |

Fixture-only check: `timeout 180s pnpm exec vitest run tests/unit/voice-pbx-release-build/`
exited 0 at 2026-12-12 00:27:35 UTC (1 Vitest wrapper passed; the Python real-stage
class was skipped because `PBX_STAGED_BUILD` was absent). This is inspector
coverage, not full linked-package acceptance.
