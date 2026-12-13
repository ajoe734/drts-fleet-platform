# Asterisk paired recording

The pilot bridge places the carrier and its ExternalMedia peer on a shared
8 kHz clock. Capture starts only after a carrier-local, single-use consent
marker is consumed. A window is recorded after the exact G.711 payload reaches
the carrier RTP send boundary. The writer interleaves both directions, checks
continuity and publishes a digest for the committed prefix.

The live ARI variable describes `<capture-id>.raw`. A real carrier hangup at
bridge departure and again at `StasisEnd` permits atomic publication of
`<capture-id>-final.raw` (the JSON terminal cursor). A live bridge/application
move, peer loss or gap prevents publication. Both files are read through the
private authenticated ARI stored-recording endpoint using their stems.

## Fixed upstream source

The pilot now selects **22.12.0**, from the official
[release archive](https://downloads.asterisk.org/pub/telephony/asterisk/releases/asterisk-22.12.0.tar.gz)
and [versioned checksum](https://downloads.asterisk.org/pub/telephony/asterisk/releases/asterisk-22.12.0.sha256):

```text
f8b2ba98aac6c4ff3376bc0a2868bea6ed577ca684efb7ec739ae6e8ce6e35e2  asterisk-22.12.0.tar.gz
```

`pinned-source.sh` fixes the archive and patch identities. The three SHA-256
lists fix eight stock patch inputs, eleven resulting files and forty unpatched
sources (all required modules plus ARI resources, channel flags and `.version`).
Preparation checks these repository-owned fingerprints, including on retries;
an edited or truncated build stamp cannot authorize changed bytes. All scripts
must come from the same reviewed commit. The extraction marker records a
successful full archive check; it is provenance metadata, not a substitute for
the source fingerprints or protection against an attacker who controls the build host.

The previous patch used zero-context insertions. Its dry run on 22.12.0 passed,
but real compilation found insertions in the wrong functions in `main/channel.c`,
`res/res_stasis.c` and `res/res_rtp_asterisk.c`. The new patch preserves the old
pilot behavior using three-way relocation against verified 22.6.0 stock bytes,
then records explicit context against 22.12.0. The build also requires the three
carrier-write functions to be global text symbols, catching silently compiled
nested functions.

## Reproduce offline

Use a disposable tree and existing build dependencies/sysroot. Do not install
packages, run `make install`, start Asterisk or host any product service on the
development VM. Download the named archive; never resolve `22-current` or latest.
From the repository root:

```sh
modules="$PWD/infra/gcp/voice-pbx/asterisk-modules"
# Choose a NEW directory on a filesystem with adequate space.
sh "$modules/extract-pinned-source.sh" /path/to/asterisk-22.12.0.tar.gz /path/to/new-build
asterisk_source=/path/to/new-build/asterisk-22.12.0
make -C "$modules" ASTERISK_SRC="$asterisk_source" prepare-paired-source
```

The 2026-12-11 offline build reused the sysroot at
`.local/supervisor-monitor-20261202/1821-asterisk-22.6.0-native-validation/`.
It does not contain pjproject. The reproducible configure/build commands are:

```sh
native_deps=/absolute/repository/.local/supervisor-monitor-20261202/1821-asterisk-22.6.0-native-validation
sysroot="$native_deps/sysroot"
inc="-I$sysroot/usr/include -I$sysroot/usr/include/x86_64-linux-gnu"
lib="$sysroot/usr/lib/x86_64-linux-gnu"
(
  cd "$asterisk_source"
  timeout 180s ./configure --without-pjproject \
    CPPFLAGS="$inc -I$sysroot/usr/include/libxml2" \
    LDFLAGS="-L$lib -Wl,-rpath-link,$lib" \
    PKG_CONFIG="$native_deps/local-pkg-config"
  timeout 90s make BUILD_CFLAGS="$inc" BUILD_LDFLAGS="-L$lib -Wl,-rpath,$lib" \
    menuselect.makeopts include/asterisk/buildopts.h
)
timeout 300s make -C "$modules" ASTERISK_SRC="$asterisk_source" ASTCFLAGS="$inc" \
  BUILD_CFLAGS="$inc" BUILD_LDFLAGS="-L$lib -Wl,-rpath,$lib" verify-native-objects all
# Output must be new; the runner refuses to reuse published PCM.
timeout 90s python3 "$modules/fixtures/run-native.py" "$asterisk_source" /path/to/new-fixture-output
ASTERISK_TEST_ARCHIVE=/path/to/asterisk-22.12.0.tar.gz timeout 180s pnpm exec vitest run \
  tests/unit/voice-native-sip-gcp/uv-pbx-maintained-build.test.ts \
  tests/unit/voice-native-sip-gcp/uv-pbx-001.test.ts \
  tests/unit/voice-native-sip-gcp/uv-rec-002-pbx-paired-source.test.ts \
  tests/unit/voice-native-sip-gcp/uv-pbx-002.test.ts \
  tests/unit/voice-native-sip-gcp/uv-rec-002.test.ts
```

`verify-native-objects` uses the upstream compile recipes for channel,
bridge_channel, softmix, Stasis, RTP, ARI resources/handlers and chan_websocket;
`all` links both custom `.so` files against the same generated headers. Without
`ASTERISK_TEST_ARCHIVE`, unit CI explicitly skips the full-tar integrity test;
the C fixture and source gate rejection tests still run without network access.
The C runner executes the production writer/timeline/digest/terminal code, with
Asterisk channel, bridge, ao2 and grant plumbing stubbed. The separate grant
fixture executes the real grant helper with local-variable/list/lock stubs.

## Verification boundary and evidence

Native object and custom module compilation, source hashes and offline fixtures
are build evidence. This is **not** a complete linked Asterisk image, loaded
module, PJSIP/pjproject link, live ARI/SIP/RTP/SRTP session or deployment check.
PJSIP and the remaining required modules have verified 22.12.0 **source** evidence;
a separately authorized image build must enable all manifest modules and verify
their actual linked dependencies before installation or pilot use.

Original task evidence lives under
`.local/voice-native-sip-gcp-20261130/verification-20261211/maintained-build/`;
see `verification.md`, `archive-input.json`, `prepare.log`, `objects.log`,
`final-make.log`, `native-verified.log`, `vitest.log` and `artifact-hashes.json`.
The dependency inventory records source paths, sizes and hashes rather than
copying existing archives or sysroots. Independent review, CI and dev merge must
refer to the same final candidate SHA; they remain separate acceptance gates.

## Rollback

22.6.0 evidence is retained at
`.local/supervisor-monitor-20261202/2050-native-queue-contention-fix/result.json`
and `.local/supervisor-monitor-20261202/2149-pbx-handoff-recording-boundary/result.json`.
`asterisk-22.6.0-original.sha256` and `drts-paired-pilot-22.6.0.patch` preserve the
old inputs. The full pre-upgrade repository is commit
`2ae74ce396874c9a9fb5306faddda313fc585a8c` (the legacy patch hash is
`21dd57c7dce7098d1eded0cd6663673b5b4e00aff91643bbceb477302a8be7c1`).
The new preparation gate deliberately refuses 22.6.0. To roll back, use that
immutable repository version with its original source and matching custom
modules, or revert this task's commits through a reviewed PR. Do not mix the
new patch/module ABI with old Asterisk artifacts. The older version is recovery
evidence, not approval to deploy an outdated release; any installation remains
subject to the runbook's maintained-version and deployment gates.
