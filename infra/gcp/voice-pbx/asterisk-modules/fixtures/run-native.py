#!/usr/bin/env python3
"""Offline replay of production C bodies; no Asterisk process or sockets.

The provider fixture stubs Asterisk channel/bridge/ao2/write boundaries;
the separate grant fixture executes the real grant helper with local var stubs.
PCM writer, timeline, digest, terminal checks, bridge write helper, softmix
unpaired-window helper, and clock all use production code.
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

patch = (modules / "drts-paired-pilot.patch").read_text()


def extract_added_fn(pattern, label):
    match = re.search(pattern, patch)
    assert match, f"Could not extract {label} from drts-paired-pilot.patch"
    return "\n".join(line[1:] for line in match.group().splitlines()) + "\n"


(output / "native-terminal-helpers.inc").write_text(
    extract_added_fn(
        r"(?ms)^\+static inline int ast_drts_paired_terminal_hangup_flags\(.*?^\+\}",
        "ast_drts_paired_terminal_hangup_flags",
    )
    + extract_added_fn(
        r"(?ms)^\+static inline int ast_drts_paired_terminal_hangup\(.*?^\+\}",
        "ast_drts_paired_terminal_hangup",
    )
)
(output / "native-bridge-write-body.inc").write_text(
    extract_added_fn(
        r"(?ms)^\+static void bridge_channel_write_paired_voice\(.*?^\+\}",
        "bridge_channel_write_paired_voice",
    )
)
(output / "native-softmix-unpaired-body.inc").write_text(
    extract_added_fn(
        r"(?ms)^\+static void softmix_handle_unpaired_window\(.*?^\+\}",
        "softmix_handle_unpaired_window",
    )
)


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
normal_by_slots = {}
PUBLISH_MODES_2 = (
    "normal", "contention", "late-real-hangup",
    "end-at-sample-end", "end-plus-1ms", "end-plus-5ms",
    "end-plus-10ms", "end-plus-19ms", "end-plus-20ms",
    "hangup-write-fail-dev", "hangup-write-fail-explicit",
    "write-after-depart",
    "softmix-close-then-inflight-skip",
    "two-leg-control-after-write-skip",
    "post-close-missed-window",
)
PUBLISH_MODES_3 = (
    "softmix-close-before-tail-written",
    "softmix-close-after-tail-written",
    "three-windows-ok",
)
PUBLISH_MODES_LEADING_GAP_2 = (
    "leading-unpaired-then-two-ok",
)
PUBLISH_MODES = (*PUBLISH_MODES_2, *PUBLISH_MODES_3, *PUBLISH_MODES_LEADING_GAP_2)
REJECT_MODES = (
    "peer-first", "early-stasis", "third-leg",
    "later-stasis", "async-goto", "timeout", "continued-stasis",
    "end-before-1us", "end-before-1ms", "hangup-zero-samples",
    "write-fail-adds-dev", "live-write-fail", "async-goto-write-fail",
    "timeout-write-fail", "write-fail-obs0", "write-fail-unmatched",
    "softmix-close-before-tail-write-fail", "softmix-close-before-tail-obs0",
    "softmix-close-before-tail-seq-jump", "softmix-peer-missing-with-carrier-dev",
    "softmix-both-hangup", "softmix-close-no-depart", "revoked-grant",
    "wrong-leg-slot", "gap-mid-call", "seq-jump", "ts-jump",
    "missed-window-before-softmix-close", "missed-window-before-write-skip",
    "missed-window-write-ok-control", "unresolved-gap-before-depart",
    "third-leg-before-write-skip", "third-leg-after-write-skip",
    "third-leg-after-softmix-close",
    "first-window-obs0-then-ok", "first-window-sendto-fail-then-ok",
    "first-window-unmatched-then-ok", "first-window-partial-send-fail-then-ok",
    "first-window-tech-fail-adds-dev", "first-window-async-goto-then-ok",
    "mid-window-obs0-then-ok", "mid-window-unmatched-then-ok",
)
for mode in (*PUBLISH_MODES, *REJECT_MODES):
    destination = output / mode
    destination.mkdir()  # fresh output only; never reuse published PCM
    run([provider, destination, mode])
    final = destination / "00000000-0000-0000-0000-000000000001-final.raw"
    if mode in PUBLISH_MODES:
        if mode in PUBLISH_MODES_LEADING_GAP_2:
            slot_range = range(2, 4)
            slot_count = 2
        elif mode in PUBLISH_MODES_3:
            slot_range = range(1, 4)
            slot_count = 3
        else:
            slot_range = range(1, 3)
            slot_count = 2
        expected_samples = 160 * slot_count
        cursor = json.loads(final.read_bytes())
        pcm = (destination / "00000000-0000-0000-0000-000000000001.raw").read_bytes()
        expected = b"".join(struct.pack("<hh", 1000 * slot + i, -(1000 * slot + i))
                            for slot in slot_range for i in range(160))
        assert pcm == expected, f"{mode}: pcm mismatch ({len(pcm)} != {len(expected)})"
        assert cursor["committedSamples"] == expected_samples
        assert cursor["terminalCutoff"]["carrierEndSample"] == expected_samples
        assert cursor["prefixSha256"] == hashlib.sha256(pcm).hexdigest()
        if mode == "three-windows-ok":
            assert cursor["sampleZeroUtc"] == "2023-11-14T22:13:20.980Z"
        elif mode == "leading-unpaired-then-two-ok":
            assert cursor["sampleZeroUtc"] == "2023-11-14T22:13:21.000Z"
        else:
            if slot_count not in normal_by_slots:
                normal_by_slots[slot_count] = pcm
            assert pcm == normal_by_slots[slot_count]
    else:
        assert not final.exists(), f"{mode}: unexpected final cursor"
        assert not (destination / "00000000-0000-0000-0000-000000000001.raw").exists(), f"{mode}: unexpected raw pcm"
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
