# Linked PBX staging package

Tasks: `UV-PBX-LINKED-PACKAGE-20261212`, `UV-PBX-PACKAGE-TIMING-20261213`.
Reviewer: Claude2.

This builds the pinned Asterisk 22.12.0 daemon, bundled pjproject 2.17,
libsrtp 2.6.0, the upstream and DRTS pilot catalogs, and the Linux timing
backend into `WORK/stage/opt/drts-pbx`. It never runs Asterisk, loads its modules, installs
into the host, creates services, calls a phone number, or builds a cloud image.
Only compiler/configure probes execute during building. Verification reads ELF
files directly; it does not use `ldd`, `dlopen` or an ELF loader.

## Inputs and environment

`inputs.lock.json` pins upstream URLs, archive SHA256, the #3813 source commit,
the authoritative catalog/manifest hashes, the existing dependency sysroot
profile, and Ubuntu amd64 compiler/header packages. Supply the original tarballs
at those digests; no network download occurs in this tool. The Asterisk bundled
pjproject cache uses the supplied verified archive. Source preparation reuses
#3813's extraction, patch and integrity scripts. The original immutable pin
`6336b2b94982e5adbe4b02c24221d53a7b130d8c` takes precedence whenever
available. A squash merge or shallow checkout can omit that intermediate
commit. In that case the builder resolves the local HEAD once and reads only
its Git blobs. No working-tree files, archive filters, replacement objects or
network fetches are used.

Both paths require exactly the locked 28 files under the three input paths,
all Git mode `100644`, 156051 bytes total and each matching its own SHA256.
These files were compared byte for byte against #3813 head
`5b16080500ed6ea410db68c56d89ee337c1caeec`. Any difference stops the build
before running any of those scripts. The build records both the original
`lock.sourceCommit` and the actual `resolvedSourceCommit` in `WORK/inputs.json`.
A checkout predating the matching #3813 sources still requires the original
pin locally.

Run the isolated Git fixtures and ELF tests from the repository root with
`timeout 180s python3 -B -m unittest discover -s tests/unit/voice-pbx-release-build -p 'test_*.py' -v`.
The shallow clone test uses only a small temporary local repository.

The supported build profile is Ubuntu 24.04 amd64, GCC 13.3, binutils 2.42,
GNU make 4.3 and Python 3.12. `build.py` rejects a changed sysroot or mismatched
listed host package before building. It reuses the existing offline sysroot
and `local-pkg-config` wrapper from the native PBX validation tooling. The
wrapper runs pkgconf against that sysroot, not an Asterisk artifact. Each build
records the wrapper's digest, every sysroot file's digest/size, source identities,
toolchain versions, full argv, logs, and command exit codes. A fresh work directory
is mandatory. Archives and the shared sysroot are referenced in place, not copied.
The sysroot's dangling development links are bypassed through private
`WORK/link-libs` aliases to the host's UUID, editline, terminal-info, MD,
OpenSSL, Jansson and SQLite shared libraries. Their package versions and SHA256
are pinned in the lock and checked before build; the shared sysroot is never
modified. This prevents accidental static-archive fallback, including the
non-PIC UUID archive and editline's unresolved static transitive dependencies.

Machine-specific paths and current results are in [EVIDENCE.md](EVIDENCE.md).
The build is reproducible within this dependency/toolchain profile, not across
arbitrary OS/compiler versions. External OS libraries remain prerequisites;
their actual SONAMEs, symbol versions, sizes and digests enter the package's
`share/drts-build.json`. This is a runtime staging archive, without deployment
configuration, SDK headers, service units or credentials.

## Build twice, check, and compare

Run from the repository task worktree. Set `EVIDENCE` to an existing evidence
parent, `ASTERISK_ARCHIVE`, `PJPROJECT_ARCHIVE`, `LIBSRTP_ARCHIVE`, `SYSROOT`
and `PKG_CONFIG_WRAPPER` to the verified inputs. The two work directories and
two check directories below must not already exist.

```bash
TOOL=operations/verification/voice-pbx-release-build
df -h /
for ROUND in 1 2; do
  timeout --signal=TERM --kill-after=10s 3600s python3 "$TOOL/build.py" \
    --work "$EVIDENCE/build-$ROUND" \
    --asterisk-archive "$ASTERISK_ARCHIVE" \
    --pjproject-archive "$PJPROJECT_ARCHIVE" \
    --libsrtp-archive "$LIBSRTP_ARCHIVE" \
    --sysroot "$SYSROOT" --pkg-config "$PKG_CONFIG_WRAPPER" --jobs 2
done
timeout --signal=TERM --kill-after=10s 900s python3 "$TOOL/check.py" \
  --build "$EVIDENCE/build-1" --output "$EVIDENCE/check-1"
timeout --signal=TERM --kill-after=10s 900s python3 "$TOOL/check.py" \
  --build "$EVIDENCE/build-2" --output "$EVIDENCE/check-2" \
  --compare-package "$EVIDENCE/check-1/drts-pbx.tar.gz"
timeout 180s pnpm exec vitest run tests/unit/voice-pbx-release-build/
git diff --check
```

Every subprocess has a timeout (full compile: 1800s, configure: 600s, other
steps: 120–300s); `--jobs` accepts 1–4 and defaults to 2. GNU timeout terminates
the command process group and kills it after a 10s grace period. Both build and
check refuse to start with less than 20 GiB free. New logs over 50 MiB are
compressed with `zstd --rm`. Preserve failed evidence and choose a new directory
for another full build; do not silently resume a partially compiled tree.

`check.py` requires the successful final `source-recheck` command. It verifies
the actual staged artifacts, runs the negative tests, creates a normalized
gzip/tar archive, extracts only that runtime archive, verifies the extracted
ELF closure, then removes the extraction. Its optional comparison requires
both archive entry identities and the entire archive SHA256 to match. Check
one build at a time: negative tests temporarily mutate individual staged files
and restore their exact bytes in `finally` blocks.

## What is checked

The Linux staging profile requires `res_timing_timerfd.so` for duplex
`chan_websocket`. Upstream `chan_websocket` calls `ast_timer_open()` and the
timing core uses an interface registered by a loaded backend. The channel's
`.requires` names its WebSocket dependencies and leaves the choice of timing
backend to the package. The builder selects timerfd with native menuselect
from the same pinned Asterisk archive. Asterisk's `timerfd` configure check
controls whether the module can build on this profile.

The two pinned catalog arrays remain the source of the pilot requirements.
The report and `share/drts-build.json` record `requiredTimingModule` alongside
the catalog. Upstream `.requires` expands the build selection and provides
the module dependency closure. The verifier requires a regular timerfd ELF
inside the stage, checks its build-option ABI with the daemon, checks the
channel and backend imports against the timing core, and includes the timerfd
library dependencies and module digest in the ELF closure. The checked archive
can be passed to the #3850 SIP-UA package preflight with its recorded SHA-256.
The hosted runner still needs to demonstrate `timing test` and duplex SIP media.

`verify.py` binds the catalog to the reviewed files, checks the staged daemon's
version and patched exports, and reads each module's `__mod_info`, defined self
function (upstream may localize it) and registration API imports from ELF.
All required filenames, all installed modules, the daemon's
builtin modules, build-option ABI sums and module `requires` closure must agree.
It proves the daemon links `libasteriskpj.so.2`, `res_pjproject` imports its
`pj_init`, `res_pjsip` imports its `pj_get_version` and `pjsip_endpt_create`, and
`res_srtp` imports `srtp_init` from the staged `libsrtp2.so.1`, then checks those
libraries' version strings and key exports.
The paired module's four optional-API hooks and the matching daemon API exports
are mandatory; the builder explicitly enables `OPTIONAL_API` after disabling
unneeded modules and build options.

For every DT_NEEDED edge, the explicit search policy is staged `lib/`, supplied
sysroot `usr/lib/x86_64-linux-gnu`, then `/lib/x86_64-linux-gnu`. It checks ELF64
amd64 ABI, SONAME, GNU symbol-version requirements, and all strong undefined
symbols against the inspected closure. This is a static prerequisite check;
it does not claim module initialization, runtime loader ordering, SIP/ARI/RTP
behavior, or compatibility with a different target host. The reports retain
absolute dependency paths; only normalized identities enter the archive.

The Python suite first compiles small ELF inspector fixtures. With
`PBX_STAGED_BUILD` and `PBX_LIBRARY_DIRS` set (as `check.py` does), it also verifies
the real staged build and removes each required module in turn, including the
timerfd backend. It rejects timerfd with a mismatched build-option ABI or missing
Linux timerfd linkage. It also rejects source text substituted for a module and
changed daemon/PJ/SRTP versions, module ABI, ELF machine, DT_NEEDED, symbol
version and patched daemon export.
It also rejects a changed catalog, unresolved strong module import and changed
dependency SONAME.
Without those variables, full-build tests are explicitly skipped; a fixture-only
Vitest pass does not satisfy the linked-package acceptance.

## Independent review

The reviewer uses the frozen candidate's `verify.py`, `check.py` and tests with
the recorded build directories and new output directories, and can repeat the
two fresh builds above. Rechecking existing artifacts is distinct from an
independent rebuild. The owner hands off the pushed full candidate SHA, branch,
PR and evidence. Same-SHA independent review, protected-branch CI and merge to
`dev` remain separate gates; no owner command marks this task `done`.
