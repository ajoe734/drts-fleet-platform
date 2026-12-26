#!/usr/bin/env python3
"""Offline replay of production C bodies; no Asterisk process or sockets.

The provider fixture stubs Asterisk channel/bridge/ao2 and grant plumbing;
the separate grant fixture executes the real grant helper with local var stubs.
PCM writer, timeline, digest, terminal checks and clock use production code.
"""
import hashlib
import json
from pathlib import Path
import re
import struct
import subprocess
import sys

modules = Path(__file__).resolve().parent.parent
source, output = (Path(p).resolve() for p in sys.argv[1:])
output.mkdir(parents=True, exist_ok=True)
body = (modules / "func_drts_paired_recording.c").read_text()
(output / "native-provider-body.inc").write_text(
    body[body.index("#define CAPTURE_UUID_LEN"):body.index("static struct ast_custom_function")]
)
grant = (modules / "paired-recording-grant.h").read_text()
helper = re.search(r"(?ms)^static inline int drts_take_paired_recording_grant\(.*?^\}", grant)
assert helper
(output / "native-grant-body.inc").write_text(helper.group() + "\n")


def run(args):
    subprocess.run([str(arg) for arg in args], check=True, timeout=30)


def compile_fixture(name, filename, extra=()):
    binary = output / name
    run(["gcc", "-std=gnu11", "-O1", "-Wall", "-Wextra", "-Werror",
         "-Wno-unused-function", "-fsanitize=undefined", "-pthread",
         "-I", source / "include", "-I", modules, "-I", output,
         modules / "fixtures" / filename, *extra, "-o", binary])
    return binary


provider = compile_fixture("provider", "native-provider-fixture.c", [modules / "sha256.c"])
normal = None
PUBLISH_MODES = (
    "normal", "contention", "late-real-hangup",
    "end-at-sample-end", "end-plus-1ms", "end-plus-5ms",
    "end-plus-10ms", "end-plus-19ms", "end-plus-20ms",
    "hangup-write-fail-dev", "hangup-write-fail-explicit",
    "write-after-depart",
)
REJECT_MODES = (
    "peer-first", "early-stasis", "third-leg",
    "later-stasis", "async-goto", "timeout", "continued-stasis",
    "end-before-1us", "end-before-1ms", "hangup-zero-samples",
    "live-write-fail", "async-goto-write-fail", "timeout-write-fail",
    "wrong-leg-slot", "gap-mid-call", "seq-jump", "ts-jump",
)
for mode in (*PUBLISH_MODES, *REJECT_MODES):
    destination = output / mode
    destination.mkdir()  # fresh output only; never reuse published PCM
    run([provider, destination, mode])
    final = destination / "00000000-0000-0000-0000-000000000001-final.raw"
    if mode in PUBLISH_MODES:
        cursor = json.loads(final.read_bytes())
        pcm = (destination / "00000000-0000-0000-0000-000000000001.raw").read_bytes()
        expected = b"".join(struct.pack("<hh", 1000 * slot + i, -(1000 * slot + i))
                            for slot in (1, 2) for i in range(160))
        assert pcm == expected
        assert cursor["committedSamples"] == 320
        assert cursor["terminalCutoff"]["carrierEndSample"] == 320
        assert cursor["prefixSha256"] == hashlib.sha256(pcm).hexdigest()
        if mode == "normal":
            normal = pcm
        assert pcm == normal
    else:
        assert not final.exists()
        assert not (destination / "00000000-0000-0000-0000-000000000001.raw").exists()
    print("PASS provider", mode)

for name, filename in (("grant", "channel-grant-fixture.c"),
                       ("timeline", "timeline.test.c"), ("clock", "clock.test.c")):
    binary = compile_fixture(name, filename)
    run([binary])
# The clock fixture checks both an actual kernel timerfd and unavailable support.
binary = compile_fixture("clock-timerfd", "clock.test.c", ["-DHAVE_TIMERFD"])
run([binary])
run(["gcc", "-std=gnu11", "-Wall", "-Wextra", "-Werror", "-fsanitize=undefined",
     "-I", source / "include", "-I", modules, modules / "paired-sample-window.test.c",
     "-o", output / "sample-window"])
run([output / "sample-window"])
