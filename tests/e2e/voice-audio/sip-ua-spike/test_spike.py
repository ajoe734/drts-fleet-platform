"""Offline evidence checks. Packet rows are synthetic fixtures, without SIP or RTP sockets."""

import asyncio
import contextlib
import copy
import dataclasses
import http.server
import importlib.util
import io
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import types
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from unittest import mock

from audio import (
    CALLER_FRAMES, FIRST_HZ, INTERRUPT_HZ, RETURN_HZ, SILENCE, count_tone, file_sha256,
    make_inputs, pcm_to_ulaw, read_wav, sha256, tone, ulaw_to_pcm, verify_ingress, write_wav,
)
from comparison_inputs import (
    BARESIP_AUDIO_DEV_MAX_BYTES, CAPTURE_FILTER, ComparisonInputError, ComparisonTarget,
    DEFAULT_BARESIP_MODULE_PATH, SAMPLES, SIPP_CONTROL_PORT, generate_comparison_inputs,
    parse_and_validate_baresip_config, parse_and_validate_sipp_xml, validate_comparison_bundle,
)
import comparison_results
import loss_report
import run_report
import verify_capture
from reconcile_ua_evidence import reconcile_ua_evidence
from verify_capture import (
    ELF_MAGIC, FIELDS, MANIFEST_MEMBER, PINNED_PBX_PACKAGE, REQUIRED_TIMING_MODULE,
    TIMING_MODULE_MEMBER, EvidenceError, PackagePin, inspect_package, summarize_run,
    validate_trace,
)

CALL_ID = sha256(b"test-dialog")
BARESIP_DIALOG_ID = "test-dialog-baresip"
BARESIP_CALL_ID = sha256(BARESIP_DIALOG_ID.encode())
# Stand-ins for a hosted run's actual PCAP SHA-256 (comparison_results.main() computes this
# from the real captured PCAP file); the two UAs' captures must come from distinct files.
SIPP_PCAP_SHA256 = sha256(b"sipp-pcap-fixture")
BARESIP_PCAP_SHA256 = sha256(b"baresip-pcap-fixture")
REPO_ROOT = Path(__file__).resolve().parents[4]
SPIKE_DIR = Path(__file__).resolve().parent
INPUTS_LOCK_PATH = REPO_ROOT / "operations/verification/voice-pbx-release-build/inputs.lock.json"
VERIFY_PBX_PATH = REPO_ROOT / "tests/e2e/voice-audio/asterisk/isolated/verify_pbx.py"
NO_RETURN_PATH = REPO_ROOT / "tests/e2e/voice-audio/sip-ua-preflight/no-return-evidence.mjs"
# The package that every tool here pinned before the module list grew to 45. It must stay refused.
OLD_41_MODULE_SHA256 = "77a9f65f480c41d05183e7b51cb77bfdb9313c67712ce746161cbbf42964baa7"
DEFAULT_TIMERFD_ELF = ELF_MAGIC + b"\x02\x01\x01\x00" + b"res_timing_timerfd-synthetic" * 16
DEFAULT_DAEMON_ELF = ELF_MAGIC + b"\x02\x01\x01\x00" + b"asterisk-daemon-synthetic" * 16


def row(time, src, dst, **fields):
    return dict.fromkeys(FIELDS, "") | {
        "frame.time_relative": str(time), "ip.src": "127.0.0.1", "ip.dst": "127.0.0.1",
        "udp.srcport": str(src), "udp.dstport": str(dst),
    } | fields


def sip(time, method, seq, status="", sdp="", dialog_id="test-dialog"):
    src, dst = (15060, 15061) if status else (15061, 15060)
    return row(time, src, dst, **{
        "sip.Call-ID": dialog_id, "sip.CSeq.method": method, "sip.CSeq.seq": seq,
        "sip.Status-Code": status, "sdp.media.port": sdp,
        "sip.r-uri.user": "media-spike" if method == "INVITE" and not status else "",
    })


def stream(start, src, dst, tones):
    return [
        row(start + 0.02 * number, src, dst, **{
            "rtp.ssrc": hex(src), "rtp.seq": str((65530 + number) % 65536),
            "rtp.timestamp": str((2**32 - 640 + number * 160) % 2**32),
            "rtp.p_type": "0",
            "rtp.payload": pcm_to_ulaw(tone(hz) if hz else SILENCE).hex(),
        })
        for number, hz in enumerate(tones)
    ]


def trace(dialog_id="test-dialog"):
    rows = [
        sip(0, "INVITE", "12", sdp="16000", dialog_id=dialog_id),
        sip(0.04, "INVITE", "12", "200", "16012", dialog_id=dialog_id),
        sip(0.05, "ACK", "12", dialog_id=dialog_id), sip(1.9, "BYE", "13", dialog_id=dialog_id),
        sip(1.91, "BYE", "13", "200", dialog_id=dialog_id),
    ]
    rows += stream(0.10, 16000, 16012, [FIRST_HZ] * 25 + [0] * 10 + [INTERRUPT_HZ] * 20)
    rows += stream(0.22, 16012, 16000, [RETURN_HZ] * 55)
    return sorted(rows, key=lambda record: float(record["frame.time_relative"]))


def by_time(rows):
    return sorted(rows, key=lambda record: float(record["frame.time_relative"]))


def with_send_pause(rows, frames, *, before=35, seconds=None, src="16000"):
    """Make one sender skip ``frames`` timestamps before its packet at index ``before``.

    The first interruption packet of ``trace()`` is at index 35.
    """
    rows = copy.deepcopy(rows)
    for record in [record for record in rows if record["udp.srcport"] == src][before:]:
        record["rtp.timestamp"] = str((int(record["rtp.timestamp"]) + frames * SAMPLES) % 2**32)
        record["frame.time_relative"] = str(
            float(record["frame.time_relative"]) + (frames * 0.02 if seconds is None else seconds)
        )
    return by_time(rows)


def without_rtp(rows, dropped):
    return [record for record in rows if not record["rtp.seq"] or not dropped(int(record["rtp.seq"]))]


def repeat_field(raw, field):
    """Duplicate one literal member in serialized evidence, without a dict round trip."""
    if field not in raw:
        raise AssertionError(f"missing fixture field: {field}")
    return raw.replace(field, f"{field}, {field}", 1)


def make_manifest(
    timing_bytes=DEFAULT_TIMERFD_ELF,
    *,
    required_timing_module=REQUIRED_TIMING_MODULE,
    elf_entries=None,
    overrides=None,
):
    if elf_entries is None:
        elf_entries = []
        if timing_bytes is not None:
            elf_entries.append({
                "file": TIMING_MODULE_MEMBER,
                "external": False,
                "bytes": len(timing_bytes),
                "sha256": sha256(timing_bytes),
                "soname": None,
                "needed": ["libc.so.6"],
                "versionNeeds": [["libc.so.6", "GLIBC_2.2.5"]],
            })
    manifest = {
        "asteriskVersion": PINNED_PBX_PACKAGE.asterisk_version,
        "pjprojectVersion": PINNED_PBX_PACKAGE.pjproject_version,
        "srtpVersion": PINNED_PBX_PACKAGE.srtp_version,
        "buildoptSum": PINNED_PBX_PACKAGE.buildopt_sum,
        "catalog": {"required": [REQUIRED_TIMING_MODULE]},
        "requiredTimingModule": required_timing_module,
        "runtimeExecuted": False,
        "lock": copy.deepcopy(PINNED_PBX_PACKAGE.lock),
        "elf": elf_entries,
    }
    if overrides:
        for key, value in overrides.items():
            if value is None and key in manifest and key != "requiredTimingModule":
                del manifest[key]
            else:
                manifest[key] = value
    return json.dumps(manifest, indent=2, sort_keys=True).encode("utf-8") + b"\n"


def make_package_fixture(
    path,
    *,
    manifest_bytes=None,
    omit_manifest=False,
    timing_bytes=DEFAULT_TIMERFD_ELF,
    extra_members=(),
):
    if manifest_bytes is None and not omit_manifest:
        manifest_bytes = make_manifest(timing_bytes=timing_bytes)
    with tarfile.open(path, "w:gz") as archive:
        if not omit_manifest:
            info = tarfile.TarInfo(MANIFEST_MEMBER)
            info.size = len(manifest_bytes)
            archive.addfile(info, io.BytesIO(manifest_bytes))
        if timing_bytes is not None:
            timing_info = tarfile.TarInfo(TIMING_MODULE_MEMBER)
            timing_info.size = len(timing_bytes)
            archive.addfile(timing_info, io.BytesIO(timing_bytes))
        for member_name, member_bytes in extra_members:
            member_info = tarfile.TarInfo(member_name)
            member_info.size = len(member_bytes)
            archive.addfile(member_info, io.BytesIO(member_bytes))
    return manifest_bytes, timing_bytes


def pin_for(path, manifest_bytes, timing_bytes=DEFAULT_TIMERFD_ELF, **overrides):
    data = {
        "archive_bytes": path.stat().st_size,
        "archive_sha256": file_sha256(path),
        "manifest_bytes": len(manifest_bytes) if manifest_bytes is not None else 0,
        "manifest_sha256": sha256(manifest_bytes) if manifest_bytes is not None else "",
        "timing_bytes": len(timing_bytes) if timing_bytes is not None else 0,
        "timing_sha256": sha256(timing_bytes) if timing_bytes is not None else "",
    }
    data.update(overrides)
    return dataclasses.replace(PINNED_PBX_PACKAGE, **data)


class AudioTests(unittest.TestCase):
    def test_g711_reference_octets(self):
        self.assertEqual(ulaw_to_pcm(bytes.fromhex("ff7f8000")), bytes.fromhex("000000007c7d8482"))
        self.assertEqual(pcm_to_ulaw(bytes.fromhex("0000ff7f0080")), bytes.fromhex("ff8000"))

    def test_pcm_markers_survive_g711_and_reject_silence_and_wrong_frequency(self):
        pcm = ulaw_to_pcm(pcm_to_ulaw(tone(FIRST_HZ)))
        self.assertEqual(count_tone(pcm, FIRST_HZ), 1)
        self.assertEqual(count_tone(pcm, RETURN_HZ), 0)
        self.assertEqual(count_tone(SILENCE, FIRST_HZ), 0)

    def test_no_return_requires_first_clip_and_rejects_interruption(self):
        first = tone(FIRST_HZ) * 7
        verify_ingress(first + SILENCE, suppress_return=True)
        with self.assertRaisesRegex(ValueError, "first caller WAV missing"):
            verify_ingress(SILENCE * 7, suppress_return=True)
        with self.assertRaisesRegex(ValueError, "unexpected second caller WAV"):
            verify_ingress(first + tone(INTERRUPT_HZ), suppress_return=True)


# The PJSUA2 2.17 object lifetimes that caller.py depends on, without sockets or a codec.
# A real CallInfo owns its media vector, and a real Call destroyed after libDestroy aborts.
FAKE_PJSUA2 = '''
import os, time, weakref
from types import SimpleNamespace
from audio import FIRST_HZ, FRAME_BYTES, RETURN_HZ, SILENCE, has_tone, tone

PJSIP_INV_STATE_CONFIRMED, PJSIP_INV_STATE_DISCONNECTED = 5, 6
PJMEDIA_TYPE_AUDIO = PJSUA_CALL_MEDIA_ACTIVE = PJMEDIA_FRAME_TYPE_AUDIO = 1
PJSIP_TRANSPORT_UDP = PJMEDIA_SRTP_DISABLED = PJMEDIA_FORMAT_L16 = 0
lib = SimpleNamespace(alive=False, sending=False, clock=0.0, call=None, port=None, first=0)
time.monotonic = lambda: lib.clock


class Error(Exception):
    pass


class Anything:
    def __init__(self, *_):
        pass

    def __getattr__(self, name):
        setattr(self, name, Anything())
        return getattr(self, name)

    def __call__(self, *_):
        return self


EpConfig = TransportConfig = AccountConfig = MediaFormatAudio = CallOpParam = Account = Anything


class MediaVector:
    def __init__(self, info):
        self.info = weakref.ref(info)

    def __iter__(self):
        return iter([SimpleNamespace(type=1, status=1)] if self.info() else [])


class CallInfo:
    lastStatusCode, callIdString = 200, "fake-call"

    def __init__(self, state):
        self.state = state

    @property
    def media(self):
        return MediaVector(self)


class Call:
    def __init__(self, _account):
        self.state = None
        self.ending = False

    def __del__(self):
        if self.state is not None and not lib.alive:
            os.write(2, b"Assertion `call_id' failed.\\n")
            os._exit(134)

    def makeCall(self, _target, options):
        if (options.opt.audioCount, options.opt.videoCount, options.opt.textCount) != (1, 0, 0):
            raise Error("the offer is not audio only")
        self.state = 0
        lib.call = weakref.ref(self)

    def getInfo(self):
        return CallInfo(self.state)

    def isActive(self):
        return self.state in (0, PJSIP_INV_STATE_CONFIRMED)

    def hangup(self, _options):
        if lib.sending:
            os.write(2, b"RTP sent after RTCP BYE\\n")
        self.ending = True

    def getAudioMedia(self, _index):
        return Anything()


class AudioMediaPort:
    def createPort(self, _name, _profile):
        pass

    def startTransmit(self, _media):
        lib.port = weakref.ref(self)


class Buffer:
    def assign_from_bytes(self, pcm):
        self.pcm = pcm

    def copy_to_bytearray(self, target):
        target[:] = self.pcm


class AudDevManager:
    def setNullDev(self):
        lib.sending = True

    def setNoDev(self):
        lib.sending = False


class Endpoint(Anything):
    def libCreate(self):
        lib.alive = True

    def audDevManager(self):
        return AudDevManager()

    def libVersion(self):
        return SimpleNamespace(full="2.17")

    def codecEnum2(self):
        return [SimpleNamespace(codecId="PCMU/8000/1"), SimpleNamespace(codecId="PCMA/8000/1")]

    def libHandleEvents(self, milliseconds):
        lib.clock += milliseconds / 1000
        call = lib.call()
        if call.state == 0:
            call.state = PJSIP_INV_STATE_CONFIRMED
            call.onCallState(None)
            call.onCallMediaState(None)
        elif call.ending:
            call.state = PJSIP_INV_STATE_DISCONNECTED
            call.onCallState(None)
        elif lib.port:
            port, frame = lib.port(), SimpleNamespace(size=FRAME_BYTES, type=0, buf=Buffer())
            port.onFrameRequested(frame)
            lib.first += has_tone(frame.buf.pcm, FIRST_HZ)
            returning = os.environ["FAKE_RETURN"] == "1" and lib.first >= 3
            frame.buf.assign_from_bytes(tone(RETURN_HZ) if returning else SILENCE)
            port.onFrameReceived(frame)

    def libDestroy(self):
        lib.alive = False
'''


class CallerTests(unittest.TestCase):
    def _run(self, *, returned):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="drts-sip-caller-")))
        (directory / "fake").mkdir()
        (directory / "fake/pjsua2.py").write_text(FAKE_PJSUA2)
        run_dir = directory / "run"
        run_dir.mkdir()
        result = subprocess.run(
            [sys.executable, "-B", str(SPIKE_DIR / "caller.py"), str(run_dir)],
            env=os.environ | {"PYTHONPATH": str(directory / "fake"), "FAKE_RETURN": str(int(returned))},
            capture_output=True, text=True, timeout=20, check=False,
        )
        return result, run_dir

    def test_return_audio_releases_the_second_clip(self):
        result, run_dir = self._run(returned=True)
        self.assertEqual((result.returncode, result.stderr), (0, ""))
        report = json.loads((run_dir / "ua.json").read_text())
        self.assertEqual(report["ua_version"], "2.17")
        self.assertEqual(report["call_id_sha256"], sha256(b"fake-call"))
        self.assertGreaterEqual(report["interrupt_after_rx_frames"], CALLER_FRAMES)
        self.assertGreaterEqual(count_tone(read_wav(run_dir / "ua-return.wav"), RETURN_HZ), CALLER_FRAMES)

    def test_missing_return_audio_reports_its_timeout_and_exits_one(self):
        # run-hosted.sh and no-return-evidence.mjs require exactly this line and exit code 1.
        result, run_dir = self._run(returned=False)
        self.assertEqual((result.returncode, result.stderr), (1, "duplex media: timeout\n"))
        self.assertEqual({path.name for path in run_dir.iterdir()}, {"caller-first.wav", "caller-interrupt.wav"})


class PeerCleanupTests(unittest.TestCase):
    """Run the peer's removal against a local HTTP stand-in for ARI."""

    BRIDGE = "bridges/synthetic"

    def _remove(self, visible_reads, delete_status=204):
        requests = []

        class Ari(http.server.BaseHTTPRequestHandler):
            def reply(self, status, body=b""):
                requests.append(f"{self.command} {self.path}")
                self.send_response(status)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_DELETE(self):
                self.reply(delete_status)

            def do_GET(self):
                reads = sum(line.startswith("GET") for line in requests)
                self.reply(*((200, b"{}") if reads < visible_reads else (404,)))

            def log_message(self, *_args):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Ari)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        self.addCleanup(server.shutdown)
        # Only the peer's WebSocket client needs this package, and CI does not install it.
        fakes = {name: types.ModuleType(name) for name in ("websockets", "websockets.asyncio", "websockets.asyncio.client")}
        fakes["websockets.asyncio.client"].connect = None
        with mock.patch.dict(sys.modules, fakes):
            sys.modules.pop("pbx_peer", None)
            import pbx_peer
        with mock.patch.multiple(pbx_peer, HTTP_PORT=server.server_port, REMOVAL_SECONDS=0.2):
            asyncio.run(pbx_peer.remove({}, self.BRIDGE))
        return requests

    def test_removal_waits_for_a_bridge_that_outlives_its_delete_response(self):
        path = f"/ari/{self.BRIDGE}"
        for visible_reads in (0, 1, 3):
            with self.subTest(visible_reads=visible_reads):
                self.assertEqual(self._remove(visible_reads), [f"DELETE {path}"] + [f"GET {path}"] * (visible_reads + 1))
        # The resource may be gone before the peer deletes it.
        self.assertEqual(len(self._remove(0, delete_status=404)), 2)

    def test_a_resource_that_stays_or_cannot_be_deleted_is_an_error(self):
        with self.assertRaisesRegex(ValueError, "was not removed"):
            self._remove(10**6)
        with self.assertRaisesRegex(ValueError, "ARI DELETE returned 500"):
            self._remove(0, delete_status=500)


class PackageTests(unittest.TestCase):
    def test_pkg_version_alone_cannot_supply_duplex_timing(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as directory:
            path = Path(directory) / "pbx.tar.gz"
            old_manifest = make_manifest(timing_bytes=None, required_timing_module=None)
            make_package_fixture(path, manifest_bytes=old_manifest, timing_bytes=None)
            with mock.patch.object(verify_capture, "PINNED_PBX_PACKAGE", pin_for(path, old_manifest)):
                with self.assertRaisesRegex(EvidenceError, "requiredTimingModule"):
                    inspect_package(path)

            valid_manifest, valid_timing = make_package_fixture(path)
            with mock.patch.object(
                verify_capture, "PINNED_PBX_PACKAGE", pin_for(path, valid_manifest, valid_timing)
            ):
                self.assertEqual(inspect_package(path)["asterisk_version"], "22.12.0")

    def test_official_entry_points_reject_synthetic_old_and_pthread_packages(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as directory:
            root = Path(directory)
            valid_pkg = root / "synthetic-valid.tar.gz"
            make_package_fixture(valid_pkg)

            old_pkg = root / "old-3821.tar.gz"
            old_manifest = make_manifest(timing_bytes=None, required_timing_module=None)
            make_package_fixture(old_pkg, manifest_bytes=old_manifest, timing_bytes=None)

            pthread_pkg = root / "pthread.tar.gz"
            pthread_member = "opt/drts-pbx/lib/asterisk/modules/res_timing_pthread.so"
            pthread_manifest = make_manifest(
                timing_bytes=None,
                required_timing_module="res_timing_pthread.so",
                elf_entries=[{
                    "file": pthread_member,
                    "external": False,
                    "bytes": len(DEFAULT_TIMERFD_ELF),
                    "sha256": sha256(DEFAULT_TIMERFD_ELF),
                }],
            )
            make_package_fixture(
                pthread_pkg,
                manifest_bytes=pthread_manifest,
                timing_bytes=None,
                extra_members=[(pthread_member, DEFAULT_TIMERFD_ELF)],
            )

            for label, pkg in (("synthetic", valid_pkg), ("old-3821", old_pkg), ("pthread", pthread_pkg)):
                with self.subTest(case=label):
                    with self.assertRaisesRegex(EvidenceError, "PBX package archive"):
                        inspect_package(pkg)

            cli = subprocess.run(
                [
                    sys.executable, "-B", str(SPIKE_DIR / "verify_capture.py"),
                    str(root), "--candidate-sha", "a" * 40,
                    "--pbx-package", str(valid_pkg), "--preflight-package-only",
                ],
                capture_output=True, text=True, timeout=15, check=False,
            )
            self.assertEqual(cli.returncode, 1, cli.stdout + cli.stderr)
            self.assertIn("PBX package archive", cli.stderr)

    def test_pinned_lock_matches_repo_inputs_lock(self):
        self.assertEqual(PINNED_PBX_PACKAGE.lock, json.loads(INPUTS_LOCK_PATH.read_text(encoding="utf-8")))

    def test_every_tool_pins_the_same_package(self):
        # verify_pbx.py approves the package for the other isolated runs, with its own digests.
        spec = importlib.util.spec_from_file_location("verify_pbx", VERIFY_PBX_PATH)
        verify_pbx = importlib.util.module_from_spec(spec)
        with mock.patch.object(sys, "path", list(sys.path)):
            spec.loader.exec_module(verify_pbx)
        self.assertEqual(verify_pbx.PIN, PINNED_PBX_PACKAGE)

        pins = re.search(r"^const pins = \{(.*?)^\};", NO_RETURN_PATH.read_text(encoding="utf-8"), re.M | re.S)[1]
        self.assertEqual(dict(re.findall(r'(\w+):\s*"([^"]*)"', pins)), {
            "pbx_package_sha256": PINNED_PBX_PACKAGE.archive_sha256,
            "pbx_package_manifest_sha256": PINNED_PBX_PACKAGE.manifest_sha256,
            "timerfd_sha256": PINNED_PBX_PACKAGE.timing_sha256,
        })

        # run-hosted.sh reads the pin from verify_capture.py and must not keep a second one.
        self.assertNotRegex((SPIKE_DIR / "run-hosted.sh").read_text(encoding="utf-8"), r"[0-9a-f]{64}|\d{8}")

    def test_archive_check_passes_the_current_package_and_refuses_the_41_module_one(self):
        # The archives are not in the repository. An empty file of the same size and a fixed digest
        # stand in for each. Only the current identity gets as far as opening the archive.
        current = (19_234_189, "a3795d4da93e4823d2b787d2b2dcc8b16b03c00abbd103b7a8ae883ef13f95e7")
        old_45 = (19_235_898, "778615daaa40e3e26dbf7d85e758fb3d6e4b86496fb0458bcd998213c67e54b6")
        old = (18_636_049, OLD_41_MODULE_SHA256)
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as directory:
            package = Path(directory) / "pbx.tar.gz"
            for size, digest, error, message in (
                (*current, tarfile.ReadError, "not a gzip file"),
                (*old_45, EvidenceError, "PBX package archive size mismatch"),
                (current[0], old_45[1], EvidenceError, "PBX package archive SHA-256 mismatch"),
                (*old, EvidenceError, "PBX package archive size mismatch"),
                (current[0], old[1], EvidenceError, "PBX package archive SHA-256 mismatch"),
            ):
                with self.subTest(size=size, digest=digest[:8]):
                    with package.open("wb") as file:
                        file.truncate(size)
                    with mock.patch.object(verify_capture, "file_sha256", return_value=digest):
                        with self.assertRaisesRegex(error, message):
                            inspect_package(package)

    def test_valid_synthetic_package_passes_pinned_verification(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as directory:
            path = Path(directory) / "pbx.tar.gz"
            daemon_path = "opt/drts-pbx/sbin/asterisk"
            elf_entries = [
                {
                    "file": daemon_path,
                    "external": False,
                    "bytes": len(DEFAULT_DAEMON_ELF),
                    "sha256": sha256(DEFAULT_DAEMON_ELF),
                },
                {
                    "file": TIMING_MODULE_MEMBER,
                    "external": False,
                    "bytes": len(DEFAULT_TIMERFD_ELF),
                    "sha256": sha256(DEFAULT_TIMERFD_ELF),
                },
                {
                    "file": "libc.so.6",
                    "external": True,
                    "bytes": 12345,
                    "sha256": "e" * 64,
                },
            ]
            manifest_bytes = make_manifest(elf_entries=elf_entries)
            make_package_fixture(
                path,
                manifest_bytes=manifest_bytes,
                extra_members=[(daemon_path, DEFAULT_DAEMON_ELF)],
            )
            pin = pin_for(path, manifest_bytes)
            with mock.patch.object(verify_capture, "PINNED_PBX_PACKAGE", pin):
                verified = inspect_package(path)
            self.assertEqual(verified, {
                "archive_bytes": pin.archive_bytes,
                "archive_sha256": pin.archive_sha256,
                "manifest_bytes": pin.manifest_bytes,
                "manifest_sha256": pin.manifest_sha256,
                "required_timing_module": REQUIRED_TIMING_MODULE,
                "timing_module_bytes": len(DEFAULT_TIMERFD_ELF),
                "timing_module_sha256": sha256(DEFAULT_TIMERFD_ELF),
                "source_commit": PINNED_PBX_PACKAGE.lock["sourceCommit"],
                "asterisk_version": "22.12.0",
                "pjproject_version": "2.17",
                "srtp_version": "2.6.0",
            })

    def test_package_rejects_duplicate_fields_even_with_matching_raw_hashes(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "pbx.tar.gz"
            valid = make_manifest().decode().replace("\n", "\r\n")
            for field in ('"runtimeExecuted": false', '"external": false'):
                with self.subTest(field=field):
                    raw = repeat_field(valid, field).encode()
                    pin = pin_for(path, *make_package_fixture(path, manifest_bytes=raw))
                    with mock.patch.object(verify_capture, "PINNED_PBX_PACKAGE", pin):
                        with self.assertRaisesRegex(EvidenceError, "invalid drts-build.json manifest"):
                            inspect_package(path)
            raw = valid.encode()
            pin = pin_for(path, *make_package_fixture(path, manifest_bytes=raw))
            with mock.patch.object(verify_capture, "PINNED_PBX_PACKAGE", pin):
                result = inspect_package(path)
            self.assertEqual(result["manifest_sha256"], sha256(raw))
            self.assertEqual(result["manifest_bytes"], len(raw))

    def test_rejects_archive_and_manifest_size_or_hash_mismatch(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as directory:
            root = Path(directory)
            path = root / "pbx.tar.gz"
            manifest_bytes, timing_bytes = make_package_fixture(path)
            pin = pin_for(path, manifest_bytes, timing_bytes)

            cases = [
                ("archive_bytes", dataclasses.replace(pin, archive_bytes=pin.archive_bytes + 1),
                 "PBX package archive size mismatch"),
                ("archive_sha256", dataclasses.replace(pin, archive_sha256="0" * 64),
                 "PBX package archive SHA-256 mismatch"),
                ("manifest_bytes", dataclasses.replace(pin, manifest_bytes=pin.manifest_bytes + 1),
                 "PBX package manifest size mismatch"),
                ("manifest_sha256", dataclasses.replace(pin, manifest_sha256="0" * 64),
                 "PBX package manifest SHA-256 mismatch"),
            ]
            for label, bad_pin, message in cases:
                with self.subTest(case=label), mock.patch.object(verify_capture, "PINNED_PBX_PACKAGE", bad_pin):
                    with self.assertRaisesRegex(EvidenceError, message):
                        inspect_package(path)

            missing_manifest = root / "missing-manifest.tar.gz"
            make_package_fixture(missing_manifest, omit_manifest=True)
            with mock.patch.object(
                verify_capture, "PINNED_PBX_PACKAGE", pin_for(missing_manifest, manifest_bytes)
            ):
                with self.assertRaisesRegex(EvidenceError, "missing drts-build.json manifest"):
                    inspect_package(missing_manifest)

            empty_manifest = root / "empty-manifest.tar.gz"
            make_package_fixture(empty_manifest, manifest_bytes=b"")
            with mock.patch.object(
                verify_capture, "PINNED_PBX_PACKAGE", pin_for(empty_manifest, b"")
            ):
                with self.assertRaisesRegex(EvidenceError, "manifest is empty or truncated"):
                    inspect_package(empty_manifest)

            dup_pkg = root / "duplicate-member.tar.gz"
            make_package_fixture(
                dup_pkg,
                manifest_bytes=manifest_bytes,
                extra_members=[(TIMING_MODULE_MEMBER, timing_bytes)],
            )
            with mock.patch.object(
                verify_capture, "PINNED_PBX_PACKAGE", pin_for(dup_pkg, manifest_bytes)
            ):
                with self.assertRaisesRegex(EvidenceError, "duplicate tar member"):
                    inspect_package(dup_pkg)

    def test_rejects_old_package_wrong_timing_declaration_and_pthread_substitute(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as directory:
            root = Path(directory)
            pthread_member = "opt/drts-pbx/lib/asterisk/modules/res_timing_pthread.so"
            cases = [
                (
                    "old_none_declaration",
                    make_manifest(timing_bytes=None, required_timing_module=None),
                    None,
                    (),
                ),
                (
                    "omitted_required_timing",
                    json.dumps({
                        k: v for k, v in json.loads(make_manifest()).items()
                        if k != "requiredTimingModule"
                    }).encode("utf-8"),
                    DEFAULT_TIMERFD_ELF,
                    (),
                ),
                (
                    "pthread_substitute",
                    make_manifest(
                        timing_bytes=None,
                        required_timing_module="res_timing_pthread.so",
                        elf_entries=[{
                            "file": pthread_member,
                            "external": False,
                            "bytes": len(DEFAULT_TIMERFD_ELF),
                            "sha256": sha256(DEFAULT_TIMERFD_ELF),
                        }],
                    ),
                    None,
                    [(pthread_member, DEFAULT_TIMERFD_ELF)],
                ),
                (
                    "empty_required_timing",
                    make_manifest(required_timing_module=""),
                    DEFAULT_TIMERFD_ELF,
                    (),
                ),
            ]
            for label, manifest_bytes, timing_bytes, extras in cases:
                with self.subTest(case=label):
                    pkg = root / f"{label}.tar.gz"
                    make_package_fixture(
                        pkg,
                        manifest_bytes=manifest_bytes,
                        timing_bytes=timing_bytes,
                        extra_members=extras,
                    )
                    with mock.patch.object(
                        verify_capture, "PINNED_PBX_PACKAGE", pin_for(pkg, manifest_bytes)
                    ):
                        with self.assertRaisesRegex(EvidenceError, "res_timing_timerfd.so"):
                            inspect_package(pkg)

    def test_rejects_missing_empty_non_elf_external_or_mismatched_timerfd_elf(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as directory:
            root = Path(directory)

            # Missing tar member even when manifest declares it
            missing_member_pkg = root / "missing-timerfd-member.tar.gz"
            m_bytes = make_manifest(timing_bytes=DEFAULT_TIMERFD_ELF)
            make_package_fixture(missing_member_pkg, manifest_bytes=m_bytes, timing_bytes=None)
            with mock.patch.object(
                verify_capture, "PINNED_PBX_PACKAGE", pin_for(missing_member_pkg, m_bytes)
            ):
                with self.assertRaisesRegex(EvidenceError, "missing res_timing_timerfd.so regular file"):
                    inspect_package(missing_member_pkg)

            # Empty 0-byte ELF (manifest bytes=0 -> size must be positive; or manifest bytes=pinned -> empty or truncated)
            empty_elf_pkg = root / "empty-timerfd.tar.gz"
            empty_m = make_manifest(timing_bytes=b"")
            make_package_fixture(empty_elf_pkg, manifest_bytes=empty_m, timing_bytes=b"")
            with mock.patch.object(
                verify_capture, "PINNED_PBX_PACKAGE", pin_for(empty_elf_pkg, empty_m, timing_bytes=b"")
            ):
                with self.assertRaisesRegex(EvidenceError, "size must be positive"):
                    inspect_package(empty_elf_pkg)

            empty_elf_pinned_pkg = root / "empty-timerfd-pinned.tar.gz"
            make_package_fixture(empty_elf_pinned_pkg, manifest_bytes=m_bytes, timing_bytes=b"")
            with mock.patch.object(
                verify_capture, "PINNED_PBX_PACKAGE", pin_for(empty_elf_pinned_pkg, m_bytes)
            ):
                with self.assertRaisesRegex(EvidenceError, "ELF is empty or truncated"):
                    inspect_package(empty_elf_pinned_pkg)

            # Non-ELF payload
            non_elf_bytes = b"not-an-elf-binary" * 8
            non_elf_pkg = root / "non-elf.tar.gz"
            non_elf_m = make_manifest(timing_bytes=non_elf_bytes)
            make_package_fixture(non_elf_pkg, manifest_bytes=non_elf_m, timing_bytes=non_elf_bytes)
            with mock.patch.object(
                verify_capture, "PINNED_PBX_PACKAGE", pin_for(non_elf_pkg, non_elf_m, timing_bytes=non_elf_bytes)
            ):
                with self.assertRaisesRegex(EvidenceError, "not an ELF binary"):
                    inspect_package(non_elf_pkg)

            # External=True in elf[]
            ext_pkg = root / "external-timerfd.tar.gz"
            ext_m = make_manifest(elf_entries=[{
                "file": TIMING_MODULE_MEMBER,
                "external": True,
                "bytes": len(DEFAULT_TIMERFD_ELF),
                "sha256": sha256(DEFAULT_TIMERFD_ELF),
            }])
            make_package_fixture(ext_pkg, manifest_bytes=ext_m)
            with mock.patch.object(verify_capture, "PINNED_PBX_PACKAGE", pin_for(ext_pkg, ext_m)):
                with self.assertRaisesRegex(EvidenceError, "must not be external"):
                    inspect_package(ext_pkg)

            # Manifest ELF size/hash mismatch vs pin, and tar ELF mismatch vs manifest
            wrong_elf_pin_pkg = root / "wrong-elf-pin.tar.gz"
            make_package_fixture(wrong_elf_pin_pkg, manifest_bytes=m_bytes)
            with mock.patch.object(
                verify_capture,
                "PINNED_PBX_PACKAGE",
                dataclasses.replace(
                    pin_for(wrong_elf_pin_pkg, m_bytes),
                    timing_bytes=len(DEFAULT_TIMERFD_ELF) + 1,
                ),
            ):
                with self.assertRaisesRegex(EvidenceError, "manifest ELF size mismatch"):
                    inspect_package(wrong_elf_pin_pkg)

            with mock.patch.object(
                verify_capture,
                "PINNED_PBX_PACKAGE",
                pin_for(wrong_elf_pin_pkg, m_bytes, timing_sha256="f" * 64),
            ):
                with self.assertRaisesRegex(EvidenceError, "manifest ELF SHA-256 mismatch"):
                    inspect_package(wrong_elf_pin_pkg)

            # Tar ELF content tampered after manifest was pinned
            tampered_elf_bytes = ELF_MAGIC + b"\x99" * (len(DEFAULT_TIMERFD_ELF) - 4)
            tampered_tar_pkg = root / "tampered-tar-elf.tar.gz"
            make_package_fixture(tampered_tar_pkg, manifest_bytes=m_bytes, timing_bytes=tampered_elf_bytes)
            with mock.patch.object(
                verify_capture, "PINNED_PBX_PACKAGE", pin_for(tampered_tar_pkg, m_bytes)
            ):
                with self.assertRaisesRegex(EvidenceError, "res_timing_timerfd.so ELF SHA-256 mismatch"):
                    inspect_package(tampered_tar_pkg)

            # Another internal ELF tampered in archive
            daemon_path = "opt/drts-pbx/sbin/asterisk"
            tampered_daemon_pkg = root / "tampered-daemon-elf.tar.gz"
            daemon_m = make_manifest(elf_entries=[
                {
                    "file": daemon_path,
                    "external": False,
                    "bytes": len(DEFAULT_DAEMON_ELF),
                    "sha256": sha256(DEFAULT_DAEMON_ELF),
                },
                {
                    "file": TIMING_MODULE_MEMBER,
                    "external": False,
                    "bytes": len(DEFAULT_TIMERFD_ELF),
                    "sha256": sha256(DEFAULT_TIMERFD_ELF),
                },
            ])
            make_package_fixture(
                tampered_daemon_pkg,
                manifest_bytes=daemon_m,
                extra_members=[(daemon_path, ELF_MAGIC + b"\x00" * (len(DEFAULT_DAEMON_ELF) - 4))],
            )
            with mock.patch.object(
                verify_capture, "PINNED_PBX_PACKAGE", pin_for(tampered_daemon_pkg, daemon_m)
            ):
                with self.assertRaisesRegex(EvidenceError, "internal ELF SHA-256 mismatch"):
                    inspect_package(tampered_daemon_pkg)

    def test_rejects_wrong_versions_runtime_flag_or_source_lock(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as directory:
            root = Path(directory)
            base_lock = copy.deepcopy(PINNED_PBX_PACKAGE.lock)

            lock_bad_commit = copy.deepcopy(base_lock)
            lock_bad_commit["sourceCommit"] = "0" * 40

            lock_bad_asterisk = copy.deepcopy(base_lock)
            lock_bad_asterisk["asterisk"]["sha256"] = "0" * 64

            lock_bad_pj = copy.deepcopy(base_lock)
            lock_bad_pj["pjproject"]["url"] = "https://example.invalid/pjproject.tar.bz2"

            lock_bad_srtp = copy.deepcopy(base_lock)
            lock_bad_srtp["libsrtp"]["version"] = "2.5.0"

            lock_bad_host = copy.deepcopy(base_lock)
            lock_bad_host["hostPackages"]["gcc-13"] = "13.3.0-6ubuntu2~24.04.1"

            # constants.ts holds the module catalog. This is its digest in the 41-module build.
            lock_old_catalog = copy.deepcopy(base_lock)
            lock_old_catalog["sourceFileSha256"]["infra/gcp/voice-pbx/lib/constants.ts"] = (
                "c05cbc50ad1671f5fd80e65d33051b64c5b8f03e4c09b356c2539dd3fea2c74e"
            )
            self.assertNotEqual(lock_old_catalog, base_lock)

            cases = [
                ("asterisk_version", {"asteriskVersion": "22.6.0"}, "Asterisk version"),
                ("pjproject_version", {"pjprojectVersion": "2.16"}, "pjproject version"),
                ("srtp_version", {"srtpVersion": "2.5.0"}, "libsrtp version"),
                ("buildopt_sum", {"buildoptSum": "0" * 32}, "buildoptSum"),
                ("runtime_executed_true", {"runtimeExecuted": True}, "runtimeExecuted"),
                ("lock_missing", {"lock": None}, "source lock"),
                ("lock_source_commit", {"lock": lock_bad_commit}, "sourceCommit"),
                ("lock_asterisk", {"lock": lock_bad_asterisk}, "lock asterisk"),
                ("lock_pjproject", {"lock": lock_bad_pj}, "lock pjproject"),
                ("lock_libsrtp", {"lock": lock_bad_srtp}, "lock libsrtp"),
                ("lock_host_packages", {"lock": lock_bad_host}, "inputs.lock.json"),
                ("lock_old_catalog", {"lock": lock_old_catalog}, "inputs.lock.json"),
            ]
            for label, overrides, message in cases:
                with self.subTest(case=label):
                    pkg = root / f"{label}.tar.gz"
                    m_bytes = make_manifest(overrides=overrides)
                    make_package_fixture(pkg, manifest_bytes=m_bytes)
                    with mock.patch.object(
                        verify_capture, "PINNED_PBX_PACKAGE", pin_for(pkg, m_bytes)
                    ):
                        with self.assertRaisesRegex(EvidenceError, message):
                            inspect_package(pkg)

    def test_run_hosted_preflight_guards_preserve_checkout_and_reject_unpinned_package(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as directory:
            root = Path(directory)
            repo = root / "repo"
            spike = repo / "tests/e2e/voice-audio/sip-ua-spike"
            spike.mkdir(parents=True)
            for name in ("run-hosted.sh", "verify_capture.py", "audio.py", "evidence_json.py"):
                shutil.copy2(SPIKE_DIR / name, spike / name)

            def git(*args):
                return subprocess.run(
                    [
                        "git", "-c", "user.name=CI", "-c", "user.email=ci@example.invalid",
                        "-c", "commit.gpgsign=false", *args,
                    ],
                    cwd=repo, capture_output=True, text=True, check=True, timeout=10,
                ).stdout.strip()

            git("init", "-q")
            git("add", "tests")
            git("commit", "-qm", "Spike preflight fixture")
            head = git("rev-parse", "HEAD")

            pkg = root / "pbx.tar.gz"
            make_package_fixture(pkg)
            run_dir = root / "run-output"

            def invoke(candidate_sha, package_sha, mode="baseline", *extra):
                return subprocess.run(
                    ["bash", str(spike / "run-hosted.sh"), mode, str(run_dir), str(pkg), *extra],
                    cwd=repo,
                    capture_output=True,
                    text=True,
                    env={
                        **os.environ,
                        "PYTHONDONTWRITEBYTECODE": "1",
                        "VOICE_SPIKE_ARI_PASSWORD": "offline-test-password",
                        "VOICE_SPIKE_CANDIDATE_SHA": candidate_sha,
                        "VOICE_SPIKE_PBX_PACKAGE_SHA256": package_sha,
                    },
                    timeout=15,
                    check=False,
                )

            for mode in (("baseline",), ("no-return",), ("sipp", "unread"), ("baresip", "unread")):
                with self.subTest(mode=mode[0]):
                    wrong_sha = invoke("0" * 40, PINNED_PBX_PACKAGE.archive_sha256, *mode)
                    self.assertEqual(wrong_sha.returncode, 2)
                    self.assertIn("clean spike checkout", wrong_sha.stderr)

                    dirty_file = spike / "dirty.tmp"
                    dirty_file.write_text("dirty\n", encoding="utf-8")
                    dirty = invoke(head, PINNED_PBX_PACKAGE.archive_sha256, *mode)
                    dirty_file.unlink()
                    self.assertEqual(dirty.returncode, 2)
                    self.assertIn("clean spike checkout", dirty.stderr)

                    old_3821_sha = "662c63b8675dad27c4eb462ab34a42bfe07247d30e83673aa9afc5d734472b22"
                    for old_sha in (old_3821_sha, OLD_41_MODULE_SHA256):
                        old_pin = invoke(head, old_sha, *mode)
                        self.assertEqual(old_pin.returncode, 2)
                        self.assertIn("VOICE_SPIKE_PBX_PACKAGE_SHA256 must match", old_pin.stderr)

                    bad_archive = invoke(head, PINNED_PBX_PACKAGE.archive_sha256, *mode)
                    self.assertEqual(bad_archive.returncode, 2)
                    self.assertIn("pinned archive size and approved SHA-256", bad_archive.stderr)
                    self.assertFalse(run_dir.exists())


def make_baseline_fixture(path, *, dialog_id, pcap_bytes, ingress):
    make_inputs(path)
    write_wav(path / "ua-return.wav", tone(RETURN_HZ) * 7)
    write_wav(path / "pbx-ingress.wav", ingress)
    (path / "ua.json").write_text(json.dumps({
        "ua_version": "2.17", "interrupt_after_rx_frames": 3, "call_id_sha256": sha256(dialog_id.encode()),
        "answer_ms": 2, "media_ms": 3, "bye_ms": 4, "extra": "private.example",
    }))
    (path / "peer.json").write_text(json.dumps({
        "cleanup": "verified", "pbx_channel_sha256": "b" * 64,
        "bridge_sha256": "c" * 64, "external_media_sha256": "d" * 64,
        "extra": "private.example",
    }))
    pcap = path / "sip-rtp.pcap"
    pcap.write_bytes(pcap_bytes)
    package = path / "pbx.tar.gz"
    return pcap, package, pin_for(package, *make_package_fixture(package))


class TraceTests(unittest.TestCase):
    def test_duplex_trace_preserves_both_tracks_and_sequence_wrap(self):
        sent, returned, report = validate_trace(trace(), CALL_ID)
        self.assertEqual(report["caller_to_pbx"]["packets"], 55)
        self.assertEqual(report["pbx_to_caller"]["packets"], 55)
        self.assertGreater(report["overlapping_return_packets"], 6)
        self.assertEqual(count_tone(sent, INTERRUPT_HZ), 20)
        self.assertEqual(count_tone(returned, RETURN_HZ), 55)

    def test_missing_bye_response(self):
        with self.assertRaisesRegex(ValueError, "BYE 200"):
            validate_trace(trace()[:-1], CALL_ID)

    def test_wrong_call_and_sip_sequence(self):
        with self.assertRaisesRegex(ValueError, "Call-ID"):
            validate_trace(trace(), "unrelated hash")
        rows = trace()
        rows[-1]["sip.CSeq.seq"] = "12"
        with self.assertRaisesRegex(ValueError, "CSeq"):
            validate_trace(rows, CALL_ID)

    def test_off_profile_rtp(self):
        for field, value, message in (
            ("rtp.p_type", "8", "expected 160-byte PCMU"),
            ("rtp.timestamp", "9", "timestamp step"),
            ("rtp.seq", "999", "loss, reorder or duplicate"),
            ("udp.srcport", "19999", "unexpected RTP flow"),
        ):
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, message):
                rows = trace()
                next(row for row in rows if row["rtp.seq"] == "65531")[field] = value
                validate_trace(rows, CALL_ID)

    def _scheduled_trace(self, rows, ua="sipp"):
        return validate_trace(rows, CALL_ID, ua=ua)

    def test_each_allowed_send_pause_is_listed_and_decoded_as_silence(self):
        frame = len(SILENCE)
        for ua in ("sipp", "baresip"):
            clean, _returned, report = self._scheduled_trace(trace(), ua)
            self.assertEqual(report["interrupt_packet"], 35)
            for direction in ("caller_to_pbx", "pbx_to_caller"):
                self.assertEqual(report[direction]["send_pauses"], [])
            # Each case lists (packet, frames). Packet 35 is the clip switch.
            for pauses in ([(35, 1)], [(35, 3)], *([] if ua == "sipp" else (
                [(1, 1)], [(20, 1)], [(54, 2)], [(20, 1), (35, 2), (36, 1)],
            ))):
                with self.subTest(ua=ua, pauses=pauses):
                    rows, expected = trace(), b""
                    for packet, frames in pauses:
                        rows = with_send_pause(rows, frames, before=packet)
                    for (packet, frames), end in zip([(0, 0), *pauses], [packet for packet, _ in pauses] + [55]):
                        expected += SILENCE * frames + clean[packet * frame : end * frame]
                    sent, _returned, report = self._scheduled_trace(rows, ua)
                    self.assertEqual(report["caller_to_pbx"]["send_pauses"],
                                     [{"packet": packet, "ms": 20 * frames} for packet, frames in pauses])
                    self.assertEqual(report["pbx_to_caller"]["send_pauses"], [])
                    self.assertEqual(report["caller_to_pbx"]["packets"], 55)
                    self.assertEqual(sent, expected)

    def test_send_pause_away_from_the_clip_switch_is_accepted_only_for_baresip(self):
        for before in (20, 34, 36):
            rows = with_send_pause(trace(), 1, before=before)
            with self.subTest(before=before):
                self._scheduled_trace(rows, "baresip")
                for ua in ("sipp", "pjsua2"):
                    with self.assertRaisesRegex(EvidenceError, "RTP timestamp step"):
                        self._scheduled_trace(rows, ua)
        with self.assertRaisesRegex(EvidenceError, "RTP timestamp step"):
            self._scheduled_trace(with_send_pause(trace(), 1), "pjsua2")

    def test_any_other_timestamp_gap_is_rejected(self):
        def lost(packet):
            return [record for record in with_send_pause(trace(), 1, before=packet)
                    if (record["udp.srcport"], record["rtp.seq"]) != ("16000", str((65530 + packet) % 65536))]

        # Six pauses of 20 ms each stay under any limit on one pause, but not under the total.
        many = trace()
        for packet in range(12, 18):
            many = with_send_pause(many, 1, before=packet)
        broken_frame = with_send_pause(trace(), 1)
        for record in broken_frame:
            if record["udp.srcport"] == "16000" and int(record["rtp.seq"]) in range(29, 100):
                record["rtp.timestamp"] = str(int(record["rtp.timestamp"]) + 8)
        for ua, packet in (("sipp", 35), ("baresip", 35), ("baresip", 20)):
            for case, rows, message in (
                ("return direction", with_send_pause(trace(), 1, before=packet, src="16012"), "RTP timestamp step"),
                ("no time passed", with_send_pause(trace(), 1, before=packet, seconds=0), "does not match its packet"),
                ("too much time", with_send_pause(trace(), 1, before=packet, seconds=0.06), "does not match its packet"),
                ("timestamp repeated", with_send_pause(trace(), -1, before=packet), "does not match its packet"),
                ("too long", with_send_pause(trace(), 6, before=packet), "exceed 100 ms in total"),
                ("packet lost", lost(packet), "RTP loss, reorder or duplicate"),
            ):
                with self.subTest(ua=ua, packet=packet, case=case), self.assertRaisesRegex(EvidenceError, message):
                    self._scheduled_trace(rows, ua)
            self._scheduled_trace(with_send_pause(trace(), 5, before=packet), ua)
        for case, rows, message in (
            ("too long in total", many, "exceed 100 ms in total"),
            ("not whole frames", broken_frame, "does not match its packet"),
        ):
            with self.subTest(case=case), self.assertRaisesRegex(EvidenceError, message):
                self._scheduled_trace(rows, "baresip")

    def test_return_audio_during_a_send_pause_is_not_duplex_overlap(self):
        # The interruption is audible in .70-.74 s and from .84 s on. Of the six return packets,
        # five (.75-.83 s) arrive while baresip sends nothing and one (.85 s) overlaps.
        rows = [record for record in self._late_return_trace(0.74) if record["sip.Call-ID"]]
        rows += stream(0.10, 16000, 16012, [FIRST_HZ] * 30 + [INTERRUPT_HZ] * 25)
        rows += stream(0.75, 16012, 16000, [RETURN_HZ] * 6)
        self._scheduled_trace(by_time(rows), "baresip")
        with self.assertRaisesRegex(EvidenceError, "no sustained duplex"):
            self._scheduled_trace(with_send_pause(rows, 5, before=32), "baresip")

    def test_missing_or_silent_return_is_rejected(self):
        rows = [row for row in trace() if row["udp.srcport"] != "16012"]
        with self.assertRaisesRegex(ValueError, "missing directional RTP"):
            validate_trace(rows, CALL_ID)
        for row in trace():
            if row["udp.srcport"] == "16012":
                rows.append(row | {"rtp.payload": pcm_to_ulaw(SILENCE).hex()})
        with self.assertRaisesRegex(ValueError, "missing synthetic WAV marker"):
            validate_trace(sorted(rows, key=lambda row: float(row["frame.time_relative"])), CALL_ID)

    def test_sequential_media_is_not_duplex(self):
        rows = [row for row in trace() if row["udp.srcport"] != "16012"]
        rows += stream(0.22, 16012, 16000, [RETURN_HZ] * 10)
        with self.assertRaisesRegex(ValueError, "no sustained duplex"):
            validate_trace(sorted(rows, key=lambda row: float(row["frame.time_relative"])), CALL_ID)

    def _late_return_trace(self, return_start, return_frames=32):
        rows = [
            sip(0, "INVITE", "12", sdp="16000"), sip(0.04, "INVITE", "12", "200", "16012"),
            sip(0.05, "ACK", "12"), sip(1.50, "BYE", "13"), sip(1.51, "BYE", "13", "200"),
        ]
        rows += stream(0.10, 16000, 16012, [FIRST_HZ] * 30 + [INTERRUPT_HZ] * 30)
        rows += stream(return_start, 16012, 16000, [RETURN_HZ] * return_frames)
        return sorted(rows, key=lambda record: float(record["frame.time_relative"]))

    def test_return_triggered_ordering_violation_is_rejected(self):
        # The return leg (0.74s) starts after the caller's interruption segment begins
        # (0.70s): a legitimate scheduled-playback timing, but not return-triggered.
        rows = self._late_return_trace(0.74)
        with self.assertRaisesRegex(ValueError, "return-driven interruption out of order"):
            validate_trace(rows, CALL_ID)

    def test_scheduled_mode_allows_late_return_with_sustained_overlap(self):
        rows = self._late_return_trace(0.74)
        sent, returned, report = validate_trace(rows, CALL_ID, ua="sipp")
        self.assertEqual(report["caller_to_pbx"]["packets"], 60)
        self.assertEqual(report["pbx_to_caller"]["packets"], 32)
        self.assertGreaterEqual(report["overlapping_return_packets"], 6)

    def test_scheduled_mode_still_rejects_missing_duplex_overlap(self):
        # The return leg finishes well before the caller's interruption segment starts
        # (0.70s): a timed playback is still required to show real bidirectional overlap.
        rows = self._late_return_trace(0.12, return_frames=20)
        with self.assertRaisesRegex(ValueError, "no sustained duplex"):
            validate_trace(rows, CALL_ID, ua="sipp")

    def test_caller_segment_order_violation_is_rejected_regardless_of_mode(self):
        rows = [
            sip(0, "INVITE", "12", sdp="16000"), sip(0.04, "INVITE", "12", "200", "16012"),
            sip(0.05, "ACK", "12"), sip(1.9, "BYE", "13"), sip(1.91, "BYE", "13", "200"),
        ]
        rows += stream(0.10, 16000, 16012, [INTERRUPT_HZ] * 25 + [0] * 10 + [FIRST_HZ] * 20)
        rows += stream(0.22, 16012, 16000, [RETURN_HZ] * 55)
        rows = sorted(rows, key=lambda record: float(record["frame.time_relative"]))
        for ua in loss_report.UAS:
            with self.subTest(ua=ua):
                with self.assertRaisesRegex(ValueError, "caller segments out of order"):
                    validate_trace(rows, CALL_ID, ua=ua)

    def test_return_audio_before_any_caller_audio_is_rejected_regardless_of_mode(self):
        # The return leg's first marker (.06s) arrives before the caller's first segment
        # even starts (.10s): the shared pbx_peer.py collect_media only replies after
        # receiving the caller's first segment, so this is physically impossible for either
        # a return-triggered (PJSUA2) or a scheduled-playback (SIPp/baresip) caller.
        rows = self._late_return_trace(0.06, 55)
        for ua in loss_report.UAS:
            with self.subTest(ua=ua):
                with self.assertRaisesRegex(ValueError, "before any caller audio"):
                    validate_trace(rows, CALL_ID, ua=ua)

    def test_timed_mode_rejects_overlap_counted_through_an_actual_silence_gap(self):
        # The caller's interruption tone plays .70-.80s, falls silent, then resumes
        # 1.18-1.28s; the return leg (.90-1.08s) only arrives during that silent gap, so
        # there is zero actual simultaneous tone overlap even though .90-1.08 falls between
        # the interruption's first (.70s) and last (1.28s) marker.
        rows = [row for row in self._late_return_trace(0.74) if row["sip.Call-ID"]]
        rows += stream(0.10, 16000, 16012, [FIRST_HZ] * 30 + [INTERRUPT_HZ] * 6 + [0] * 18 + [INTERRUPT_HZ] * 6)
        rows += stream(0.90, 16012, 16000, [RETURN_HZ] * 10)
        rows = sorted(rows, key=lambda record: float(record["frame.time_relative"]))
        with self.assertRaisesRegex(ValueError, "no sustained duplex"):
            validate_trace(rows, CALL_ID, ua="sipp")

    def test_strict_mode_also_rejects_overlap_counted_through_an_actual_silence_gap(self):
        # Same silent interruption gap (.80-1.18s) as above, but the return leg now spans
        # both before (.22-.40s) and during (.90-1.08s) the gap. The pre-fix ``interrupt[0]
        # < timestamp < interrupt[-1]`` window (.70, 1.28) wrongly counted the .90-1.08
        # packets as overlap for both the strict (PJSUA2) and timed ordering paths, even
        # though the caller was not actually sounding the interruption tone during that
        # window.
        rows = [row for row in self._late_return_trace(0.74) if row["sip.Call-ID"]]
        rows += stream(0.10, 16000, 16012, [FIRST_HZ] * 30 + [INTERRUPT_HZ] * 6 + [0] * 18 + [INTERRUPT_HZ] * 6)
        rows += stream(0.22, 16012, 16000, [RETURN_HZ] * 10 + [0] * 24 + [RETURN_HZ] * 10)
        rows = sorted(rows, key=lambda record: float(record["frame.time_relative"]))
        for ua in loss_report.UAS:
            with self.subTest(ua=ua):
                with self.assertRaisesRegex(ValueError, "no sustained duplex"):
                    validate_trace(rows, CALL_ID, ua=ua)

    def test_arrival_jitter_across_an_isolated_tone_frame_does_not_create_overlap(self):
        # Ten isolated single-frame interruption pulses (.70, .76, .82, ... each followed by
        # one real silent RTP packet, then a second isolated pulse ~40 ms later), with zero
        # true duplex overlap against the return leg. Capturing one pulse per pair 11 ms
        # early (still within the old 10-30 ms adjacency window) must not let the pre-fix,
        # arrival-time-gap-based segmenter bridge the real silent packet between the two
        # pulses into one fake continuously-audible segment.
        sig = [row for row in self._late_return_trace(0.74) if row["sip.Call-ID"]]
        tx = stream(0.10, 16000, 16012, [FIRST_HZ] * 30 + [INTERRUPT_HZ, 0, INTERRUPT_HZ] * 10)
        rx = stream(0.22, 16012, 16000, [RETURN_HZ] * 10 + [0] * 15 + [RETURN_HZ, 0, 0] * 10)
        for index in range(32, 60, 3):
            tx[index]["frame.time_relative"] = "%.6f" % (float(tx[index]["frame.time_relative"]) - 0.011)
        rows = sorted(sig + tx + rx, key=lambda record: float(record["frame.time_relative"]))
        for ua in loss_report.UAS:
            with self.subTest(ua=ua):
                with self.assertRaisesRegex(ValueError, "no sustained duplex"):
                    validate_trace(rows, CALL_ID, ua=ua)

    def test_jitter_shifted_tone_frame_next_to_a_real_silent_frame_is_not_counted(self):
        # A single interruption frame (tx[36]) captured 11 ms early, landing between a real
        # silent frame (.80s) and the next tone frame's true start (.809s < .82s original).
        # The true count of return packets actually overlapping audible interruption tone is
        # 5 (the .805s return packet lands in the genuine silent gap); MIN_MARKERS=6 must
        # still reject this, not let the shifted frame's arrival bridge the silence.
        sig = [row for row in self._late_return_trace(0.74) if row["sip.Call-ID"]]
        tx = stream(0.10, 16000, 16012, [FIRST_HZ] * 30 + [INTERRUPT_HZ] * 5 + [0] + [INTERRUPT_HZ] * 24)
        rx = stream(0.225, 16012, 16000, [RETURN_HZ] * 30)
        tx[36]["frame.time_relative"] = ".809"
        rows = sorted(sig + tx + rx, key=lambda record: float(record["frame.time_relative"]))
        for ua in loss_report.UAS:
            with self.subTest(ua=ua):
                with self.assertRaisesRegex(ValueError, "no sustained duplex"):
                    validate_trace(rows, CALL_ID, ua=ua)

    def test_jitter_shifted_tone_frame_within_a_continuous_run_still_overlaps(self):
        # A continuous 30-frame interruption run (.70-1.28s, no real silent packet inside it)
        # with one frame (tx[36]) captured late (.82s -> .832s). The run is still genuinely
        # one unbroken tone segment; the arrival-time-gap-based segmenter used to split it in
        # two there, pre-fix, and lose the return packet landing in the original frame's own
        # 20 ms window (.805s), undercounting 6 genuine overlapping packets as 5.
        sig = [row for row in self._late_return_trace(0.74) if row["sip.Call-ID"]]
        tx = stream(0.10, 16000, 16012, [FIRST_HZ] * 30 + [INTERRUPT_HZ] * 30)
        rx = stream(0.225, 16012, 16000, [RETURN_HZ] * 30)
        tx[36]["frame.time_relative"] = ".832"
        rows = sorted(sig + tx + rx, key=lambda record: float(record["frame.time_relative"]))
        for ua in loss_report.UAS:
            with self.subTest(ua=ua):
                _, _, report = validate_trace(rows, CALL_ID, ua=ua)
                self.assertGreaterEqual(report["overlapping_return_packets"], 6)

    def test_last_tone_frames_full_20ms_window_counts_toward_overlap(self):
        # No arrival jitter at all: the interruption run's last frame starts at 1.28s (so it
        # is audible through 1.30s); a return packet arriving at 1.285s is still within that
        # final frame's window. The pre-fix segment end (the last marker's own timestamp,
        # 1.28s with no +20 ms) dropped this packet and undercounted 6 genuine overlapping
        # packets as 5.
        rows = self._late_return_trace(1.185, 12)
        _, _, report = validate_trace(rows, CALL_ID, ua="sipp")
        self.assertGreaterEqual(report["overlapping_return_packets"], 6)

    def test_duplicate_ua_and_peer_fields_rejected_before_writing_tracks(self):
        for name, field in (("ua.json", '"answer_ms": 2'), ("peer.json", '"cleanup": "verified"')):
            for nested in (False, True):
                with self.subTest(name=name, nested=nested), tempfile.TemporaryDirectory() as directory:
                    path = Path(directory)
                    pcap, package, pin = make_baseline_fixture(
                        path, dialog_id="test-dialog", pcap_bytes=b"offline fixture",
                        ingress=tone(FIRST_HZ) * 7 + tone(INTERRUPT_HZ) * 7,
                    )
                    source = path / name
                    raw = source.read_text()
                    if nested:
                        # Unknown metadata is otherwise ignored. Escaped names decode to the same key.
                        raw = raw.replace('"private.example"', r'[{"key":1,"k\u0065y":1}]')
                    else:
                        raw = repeat_field(raw, field)
                    source.write_text(raw)
                    with mock.patch.object(verify_capture, "PINNED_PBX_PACKAGE", pin):
                        with self.assertRaisesRegex(EvidenceError, "duplicate JSON field"):
                            summarize_run(path, pcap, trace(), "a" * 40, package)
                    for track in verify_capture.RECONSTRUCTED_TRACK_NAMES:
                        self.assertFalse((path / track).exists())

    def test_wire_evidence_also_requires_pbx_ingress_wav(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as directory:
            path = Path(directory)
            pcap, package, pin = make_baseline_fixture(
                path, dialog_id="test-dialog", pcap_bytes=b"offline fixture, no packets", ingress=tone(FIRST_HZ) * 7,
            )

            with self.assertRaisesRegex(EvidenceError, "PBX package archive"):
                summarize_run(path, pcap, trace(), "a" * 40, package)

            with mock.patch.object(verify_capture, "PINNED_PBX_PACKAGE", pin):
                with self.assertRaisesRegex(ValueError, "second caller WAV missing"):
                    summarize_run(path, pcap, trace(), "a" * 40, package)
                (path / "pbx-ingress.wav").unlink()
                write_wav(path / "pbx-ingress.wav", tone(FIRST_HZ) * 7 + tone(INTERRUPT_HZ) * 7)
                summary = summarize_run(path, pcap, trace(), "a" * 40, package)
            self.assertEqual(len(summary["wav_sha256"]), 6)
            self.assertNotEqual(summary["wav_sha256"]["caller-rtp.wav"], summary["wav_sha256"]["return-rtp.wav"])
            self.assertNotIn("127.0.0.1", json.dumps(summary))
            self.assertNotIn("test-dialog", json.dumps(summary))
            self.assertNotIn("private.example", json.dumps(summary))
            self.assertEqual(count_tone(read_wav(path / "return-rtp.wav"), RETURN_HZ), 55)
            self.assertEqual(summary["pbx_package_sha256"], pin.archive_sha256)
            self.assertEqual(summary["pbx_package_manifest_sha256"], pin.manifest_sha256)
            self.assertEqual(summary["pbx_package"]["required_timing_module"], REQUIRED_TIMING_MODULE)
            self.assertEqual(summary["pbx_package"]["source_commit"], pin.lock["sourceCommit"])
            self.assertEqual(summary["pbx_package"]["timing_module_bytes"], len(DEFAULT_TIMERFD_ELF))
            self.assertEqual(summary["pbx_package"]["timing_module_sha256"], sha256(DEFAULT_TIMERFD_ELF))


class ComparisonInputsTests(unittest.TestCase):
    def _short_tmpdir(self):
        return tempfile.TemporaryDirectory(prefix="drts-sip-cmp-")

    def _build_rtp_rows_from_ulaws(self, first_ulaw: bytes, interrupt_ulaw: bytes, second_start_ms: int):
        rows = []
        seq = 1
        for start_ms, raw in ((0, first_ulaw), (second_start_ms, interrupt_ulaw)):
            for idx in range(0, len(raw), SAMPLES):
                rel_s = (start_ms / 1000.0) + (idx // SAMPLES) * 0.02
                ts = int(round(rel_s * 8000))
                rows.append({
                    "rtp.ssrc": "0x1",
                    "rtp.seq": str(seq),
                    "rtp.timestamp": str(ts),
                    "frame.time_relative": f"{rel_s:.6f}",
                    "rtp.p_type": "0",
                    "rtp.payload": raw[idx : idx + SAMPLES].hex(),
                })
                seq += 1
        return rows

    def _rewrite_bundle_file_and_manifest(self, bundle_dir: Path, file_key: str, rel_path: str, new_content: str | bytes):
        target_file = bundle_dir / rel_path
        if isinstance(new_content, bytes):
            target_file.write_bytes(new_content)
        else:
            target_file.write_text(new_content, encoding="utf-8")
        manifest_path = bundle_dir / "comparison-manifest.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["files"][file_key]["bytes"] = target_file.stat().st_size
        manifest["files"][file_key]["sha256"] = file_sha256(target_file)
        manifest_path.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    def test_generates_reproducible_isolated_inputs_and_passes_offline_validation(self):
        with self._short_tmpdir() as directory:
            root = Path(directory)
            ref_audio = root / "ref-audio"
            ref_audio.mkdir(mode=0o700)
            make_inputs(ref_audio)

            out_a = root / "b-a"
            out_b = root / "b-b"
            manifest_a = generate_comparison_inputs(out_a)
            manifest_b = generate_comparison_inputs(out_b)

            report = validate_comparison_bundle(out_a)
            self.assertEqual(report["runtime_status"], "not_run")
            self.assertEqual(report["sipp"]["payload_type"], 0)
            self.assertEqual(report["sipp"]["media_schedule"], {
                "first_segment_ms": 600,
                "between_pause_ms": 600,
                "interrupt_segment_ms": 600,
                "post_interrupt_pause_ms": 800,
                "bye_drain_ms": 200,
                "scheduled_playback_only": True,
            })
            self.assertEqual(report["baresip"]["regint"], "0")
            self.assertEqual(report["baresip"]["audio_codecs"], "PCMU/8000/1")
            self.assertEqual(report["baresip"]["sip_transports"], "udp")
            self.assertEqual(report["baresip"]["net_interface"], "127.0.0.1")
            self.assertEqual(report["baresip"]["sip_listen"], "127.0.0.1:15061")
            self.assertEqual(report["baresip"]["module_path"], DEFAULT_BARESIP_MODULE_PATH)
            self.assertEqual(report["baresip"]["module_apps"], ["account.so", "menu.so"])
            self.assertEqual(manifest_a["baresip"]["return_capture"]["interface"], "lo")

            for wav_key in ("first_wav", "interrupt_wav", "return_capture_wav"):
                self.assertLessEqual(
                    len(report["baresip"][wav_key].encode("utf-8")),
                    BARESIP_AUDIO_DEV_MAX_BYTES,
                    wav_key,
                )

            self.assertEqual(
                (out_a / "audio/caller-first.wav").read_bytes(),
                (ref_audio / "caller-first.wav").read_bytes(),
            )
            self.assertEqual(
                (out_a / "audio/caller-interrupt.wav").read_bytes(),
                (ref_audio / "caller-interrupt.wav").read_bytes(),
            )

            first_pcm = ulaw_to_pcm((out_a / "sipp/caller-first.ulaw").read_bytes())
            interrupt_pcm = ulaw_to_pcm((out_a / "sipp/caller-interrupt.ulaw").read_bytes())
            self.assertEqual(count_tone(first_pcm, FIRST_HZ), CALLER_FRAMES)
            self.assertEqual(count_tone(interrupt_pcm, INTERRUPT_HZ), CALLER_FRAMES)
            self.assertEqual(
                (out_a / "sipp/caller-first.ulaw").read_bytes(),
                pcm_to_ulaw(read_wav(out_a / "audio/caller-first.wav")),
            )
            self.assertEqual(
                (out_a / "sipp/caller-interrupt.ulaw").read_bytes(),
                pcm_to_ulaw(read_wav(out_a / "audio/caller-interrupt.wav")),
            )

            for dir_rel in (".", "audio", "sipp", "baresip", "baresip/capture"):
                self.assertEqual(stat.S_IMODE((out_a / dir_rel).stat().st_mode), 0o700)
            for file_rel in (
                "audio/caller-first.wav",
                "audio/caller-interrupt.wav",
                "sipp/caller-first.ulaw",
                "sipp/caller-interrupt.ulaw",
                "sipp/uac-media-spike.xml",
                "baresip/config",
                "baresip/accounts",
                "baresip/contacts",
                "baresip/control-sequence.txt",
                "comparison-manifest.json",
            ):
                self.assertEqual(stat.S_IMODE((out_a / file_rel).stat().st_mode), 0o600)

            for key in ("first_wav", "interrupt_wav", "first_ulaw", "interrupt_ulaw", "baresip_accounts", "baresip_contacts"):
                self.assertEqual(manifest_a["files"][key]["sha256"], manifest_b["files"][key]["sha256"])

            for rel in ("sipp/uac-media-spike.xml", "baresip/config", "baresip/control-sequence.txt"):
                norm_a = (out_a / rel).read_text(encoding="utf-8").replace(str(out_a.resolve()), "<OUT>")
                norm_b = (out_b / rel).read_text(encoding="utf-8").replace(str(out_b.resolve()), "<OUT>")
                self.assertEqual(norm_a, norm_b)

            sipp_cmd = manifest_a["sipp"]["command"]
            self.assertEqual(sipp_cmd[sipp_cmd.index("-ci") + 1], "127.0.0.1")
            self.assertEqual(sipp_cmd[sipp_cmd.index("-cp") + 1], str(SIPP_CONTROL_PORT))
            self.assertTrue(any("127.0.0.1:15062" in item for item in manifest_a["sipp"]["cleanup"]))

            baresip_cfg = (out_a / "baresip/config").read_text(encoding="utf-8")
            self.assertIn("sip_transports udp\n", baresip_cfg)
            self.assertIn("sip_listen 127.0.0.1:15061\n", baresip_cfg)
            self.assertIn("net_interface 127.0.0.1\n", baresip_cfg)
            self.assertNotIn("net_interface lo\n", baresip_cfg)
            self.assertIn(f"module_path {DEFAULT_BARESIP_MODULE_PATH}\n", baresip_cfg)
            self.assertIn("module_app account.so\n", baresip_cfg)
            self.assertIn("module_app menu.so\n", baresip_cfg)
            self.assertIn("only loopback (lo) up", manifest_a["baresip"]["network_isolation_premise"])
            self.assertTrue(
                any(
                    "0.0.0.0" in item and "16000-16001" in item
                    for item in manifest_a["baresip"]["cleanup"]
                )
            )

            safe_punct_dir = root / "run_01-v4.14.0+ok"
            generate_comparison_inputs(safe_punct_dir)
            self.assertEqual(validate_comparison_bundle(safe_punct_dir)["runtime_status"], "not_run")

            custom_mod_dir = root / "custom-mods"
            custom_bundle = root / "b-custom"
            custom_manifest = generate_comparison_inputs(custom_bundle, baresip_module_path=str(custom_mod_dir))
            self.assertEqual(custom_manifest["baresip"]["module_path"], str(custom_mod_dir))
            self.assertEqual(validate_comparison_bundle(custom_bundle)["baresip"]["module_path"], str(custom_mod_dir))

            self.assertEqual(manifest_a["runtime_status"], "not_run")
            self.assertEqual(manifest_a["official_spike_driver"]["entrypoint"], "tests/e2e/voice-audio/sip-ua-spike/caller.py")
            self.assertEqual(manifest_a["official_spike_driver"]["version"], "2.17")
            self.assertFalse(manifest_a["sipp"]["return_triggered_interruption"])
            self.assertTrue(manifest_a["sipp"]["scheduled_playback_only"])
            self.assertFalse(manifest_a["baresip"]["return_triggered_interruption"])
            self.assertTrue(manifest_a["baresip"]["scheduled_playback_only"])
            self.assertIn(CAPTURE_FILTER, (SPIKE_DIR / "run-hosted.sh").read_text(encoding="utf-8"))

    def test_rejects_non_isolated_targets_and_off_profile_parameters(self):
        with self._short_tmpdir() as directory:
            root = Path(directory)
            cases = [
                ("external_ip", ComparisonTarget(host="203.0.113.10"), "loopback 127.0.0.1"),
                ("wildcard_ip", ComparisonTarget(host="0.0.0.0"), "loopback 127.0.0.1"),
                ("fqdn", ComparisonTarget(host="pbx.example.invalid"), "loopback 127.0.0.1"),
                ("target_user", ComparisonTarget(target_user="911"), "target SIP user"),
                ("target_port", ComparisonTarget(target_sip_port=5060), "target SIP port"),
                ("caller_port", ComparisonTarget(caller_sip_port=5061), "caller SIP port"),
                ("caller_rtp", ComparisonTarget(caller_rtp_port=17000), "caller RTP port"),
                ("caller_rtcp", ComparisonTarget(caller_rtcp_port=17001), "caller RTCP port"),
                ("sipp_ctrl_port", ComparisonTarget(sipp_control_port=8888), "control port"),
                ("pbx_rtp", ComparisonTarget(pbx_rtp_port_start=17010), "PBX RTP start"),
                ("max_calls_two", ComparisonTarget(max_calls=2), "single-call"),
                ("max_calls_bool", ComparisonTarget(max_calls=True), "must be an integer"),
                ("register_enabled", ComparisonTarget(register_interval=3600), "registration must be disabled"),
                ("codec_pcma", ComparisonTarget(codec="PCMA"), "PCMU"),
                ("payload_pcma", ComparisonTarget(payload_type=8), "payload type must be 0"),
                ("ptime_30", ComparisonTarget(ptime_ms=30), "ptime must be 20 ms"),
            ]
            for label, bad_target, message in cases:
                with self.subTest(case=label):
                    out = root / f"bad-{label}"
                    with self.assertRaisesRegex(ComparisonInputError, message):
                        generate_comparison_inputs(out, target=bad_target)
                    self.assertFalse(out.exists())

            for label, bad_mod_path, message in (
                ("relative_dot", ".", "absolute directory path"),
                ("relative_subdir", "./modules", "absolute directory path"),
                ("traversal", "/usr/local/../tmp", "traversal"),
                ("whitespace", "/opt/bare sip/modules", "whitespace"),
                ("empty", "", "missing module_path"),
            ):
                with self.subTest(case=f"mod_path_{label}"):
                    out = root / f"bad-mp-{label}"
                    with self.assertRaisesRegex(ComparisonInputError, message):
                        generate_comparison_inputs(out, baresip_module_path=bad_mod_path)
                    self.assertFalse(out.exists())

    def test_rejects_overwriting_existing_directory_or_files(self):
        with self._short_tmpdir() as directory:
            root = Path(directory)

            existing_dir = root / "existing-dir"
            existing_dir.mkdir()
            with self.assertRaisesRegex(ComparisonInputError, "refusing to overwrite"):
                generate_comparison_inputs(existing_dir)

            existing_file = root / "existing-file"
            existing_file.write_text("keep-me\n", encoding="utf-8")
            with self.assertRaisesRegex(ComparisonInputError, "refusing to overwrite"):
                generate_comparison_inputs(existing_file)
            self.assertEqual(existing_file.read_text(encoding="utf-8"), "keep-me\n")

            symlink_target = root / "link-target"
            symlink_path = root / "existing-symlink"
            symlink_path.symlink_to(symlink_target)
            with self.assertRaisesRegex(ComparisonInputError, "refusing to overwrite"):
                generate_comparison_inputs(symlink_path)

            populated = root / "populated"
            before = generate_comparison_inputs(populated)
            manifest_sha_before = file_sha256(populated / "comparison-manifest.json")
            sipp_xml_sha_before = file_sha256(populated / "sipp/uac-media-spike.xml")
            baresip_cfg_sha_before = file_sha256(populated / "baresip/config")
            with self.assertRaisesRegex(ComparisonInputError, "refusing to overwrite"):
                generate_comparison_inputs(populated)
            self.assertEqual(file_sha256(populated / "comparison-manifest.json"), manifest_sha_before)
            self.assertEqual(file_sha256(populated / "sipp/uac-media-spike.xml"), sipp_xml_sha_before)
            self.assertEqual(file_sha256(populated / "baresip/config"), baresip_cfg_sha_before)
            self.assertEqual(before["files"]["sipp_xml"]["sha256"], sipp_xml_sha_before)

            unsafe_dir = root / "unsafe,comma"
            with self.assertRaisesRegex(ComparisonInputError, "unsafe delimiter"):
                generate_comparison_inputs(unsafe_dir)
            self.assertFalse(unsafe_dir.exists())

            for bad_name in ("run[pid]", "a&b", "bad#name", "has space"):
                with self.subTest(bad_name=bad_name):
                    bad_dir = root / bad_name
                    with self.assertRaisesRegex(ComparisonInputError, "unsafe delimiter|whitespace"):
                        generate_comparison_inputs(bad_dir)
                    self.assertFalse(bad_dir.exists())

            manual_bad_dir = root / "run[pid]"
            shutil.copytree(populated, manual_bad_dir)
            for dir_rel in (".", "audio", "sipp", "baresip", "baresip/capture"):
                os.chmod(manual_bad_dir / dir_rel, 0o700)
            for rel_path in (
                "sipp/uac-media-spike.xml",
                "baresip/config",
                "baresip/control-sequence.txt",
            ):
                p = manual_bad_dir / rel_path
                p.write_text(
                    p.read_text(encoding="utf-8").replace(str(populated.resolve()), str(manual_bad_dir.resolve())),
                    encoding="utf-8",
                )
            manifest_data = json.loads((manual_bad_dir / "comparison-manifest.json").read_text(encoding="utf-8"))
            manifest_data["sipp"]["command"] = [
                item.replace(str(populated.resolve()), str(manual_bad_dir.resolve()))
                for item in manifest_data["sipp"]["command"]
            ]
            manifest_data["baresip"]["command"] = [
                item.replace(str(populated.resolve()), str(manual_bad_dir.resolve()))
                for item in manifest_data["baresip"]["command"]
            ]
            manifest_data["baresip"]["return_capture"]["ua_rx_dump"] = str(
                manual_bad_dir.resolve() / "baresip/capture/ua-return.wav"
            )
            for key, entry in manifest_data["files"].items():
                fp = manual_bad_dir / entry["path"]
                entry["bytes"] = fp.stat().st_size
                entry["sha256"] = file_sha256(fp)
            (manual_bad_dir / "comparison-manifest.json").write_text(
                json.dumps(manifest_data, indent=2, sort_keys=True) + "\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ComparisonInputError, "unsafe delimiter"):
                validate_comparison_bundle(manual_bad_dir)

    def test_baresip_path_length_limit_enforces_128_byte_c_buffer(self):
        with self._short_tmpdir() as directory:
            root = Path(directory)
            suffix_len = len("/baresip/capture/ua-return.wav")

            # Exact 127-byte boundary (128 bytes including NUL terminator) must pass.
            ok_name_len = BARESIP_AUDIO_DEV_MAX_BYTES - len(str(root.resolve())) - 1 - suffix_len
            self.assertGreater(ok_name_len, 0)
            ok_dir = root / ("a" * ok_name_len)
            self.assertEqual(len(str(ok_dir / "baresip/capture/ua-return.wav").encode("utf-8")), BARESIP_AUDIO_DEV_MAX_BYTES)
            generate_comparison_inputs(ok_dir)
            validate_comparison_bundle(ok_dir)

            # Mutating /capture/ua-return.wav -> /capture//ua-return.wav makes raw string 128 bytes
            # (truncating pl_strcpy in baresip play_dev[128]) and must be rejected before Path().
            raw_128_player = str(ok_dir.resolve() / "baresip/capture") + "//ua-return.wav"
            self.assertEqual(len(raw_128_player.encode("utf-8")), BARESIP_AUDIO_DEV_MAX_BYTES + 1)
            self._rewrite_bundle_file_and_manifest(
                ok_dir,
                "baresip_config",
                "baresip/config",
                (ok_dir / "baresip/config").read_text(encoding="utf-8").replace(
                    "/capture/ua-return.wav",
                    "/capture//ua-return.wav",
                ),
            )
            with self.assertRaisesRegex(ComparisonInputError, "128-byte"):
                validate_comparison_bundle(ok_dir)

            # 128-byte overflow must fail cleanly without leaving a partial directory.
            bad_dir = root / ("b" * (ok_name_len + 1))
            self.assertEqual(len(str(bad_dir / "baresip/capture/ua-return.wav").encode("utf-8")), BARESIP_AUDIO_DEV_MAX_BYTES + 1)
            with self.assertRaisesRegex(ComparisonInputError, "128-byte"):
                generate_comparison_inputs(bad_dir)
            self.assertFalse(bad_dir.exists())

    def test_sipp_xml_parser_rejects_register_external_target_setdest_pacing_and_missing_bye(self):
        with self._short_tmpdir() as directory:
            out = Path(directory) / "bundle"
            generate_comparison_inputs(out)
            xml_path = out / "sipp/uac-media-spike.xml"
            baseline_xml = xml_path.read_text(encoding="utf-8")
            first_ulaw = out / "sipp/caller-first.ulaw"
            interrupt_ulaw = out / "sipp/caller-interrupt.ulaw"

            def check_mutated(label, mutated_text, expected_msg):
                with self.subTest(case=label):
                    mutated = out / f"sipp/mutated-{label}.xml"
                    mutated.write_text(mutated_text, encoding="utf-8")
                    with self.assertRaisesRegex(ComparisonInputError, expected_msg):
                        parse_and_validate_sipp_xml(
                            mutated,
                            expected_first_ulaw=first_ulaw,
                            expected_interrupt_ulaw=interrupt_ulaw,
                        )

            check_mutated(
                "register",
                baseline_xml.replace(
                    '<scenario name="drts_sip_ua_spike_sipp_uac_comparison">',
                    '<scenario name="drts_sip_ua_spike_sipp_uac_comparison">\n'
                    '  <send><![CDATA[\nREGISTER sip:127.0.0.1:15060 SIP/2.0\nVia: SIP/2.0/UDP 127.0.0.1:15061;branch=[branch]\nFrom: <sip:synthetic-caller@127.0.0.1:15061>;tag=1\nTo: <sip:media-spike@127.0.0.1:15060>\nCSeq: 1 REGISTER\nContact: <sip:synthetic-caller@127.0.0.1:15061>\n]]></send>',
                ),
                "REGISTER",
            )
            check_mutated(
                "external_ruri",
                baseline_xml.replace(
                    "INVITE sip:media-spike@127.0.0.1:15060 SIP/2.0",
                    "INVITE sip:media-spike@203.0.113.5:15060 SIP/2.0",
                ),
                "non-loopback",
            )
            check_mutated(
                "external_sdp_c",
                baseline_xml.replace("c=IN IP4 127.0.0.1", "c=IN IP4 198.51.100.2"),
                "127.0.0.1",
            )
            check_mutated(
                "extra_sdp_candidate",
                baseline_xml.replace("a=sendrecv", "a=sendrecv\na=candidate:1 1 UDP 1 192.0.2.1 5000 typ host"),
                "unexpected SDP line",
            )
            check_mutated(
                "route_header",
                baseline_xml.replace("Max-Forwards: 70\nSubject:", "Max-Forwards: 70\nRoute: <sip:192.0.2.1:5060;lr>\nSubject:"),
                "unexpected SIP header",
            )
            check_mutated(
                "wrong_target_port",
                baseline_xml.replace(
                    "INVITE sip:media-spike@127.0.0.1:15060 SIP/2.0",
                    "INVITE sip:media-spike@127.0.0.1:5060 SIP/2.0",
                ),
                "port",
            )
            check_mutated(
                "wrong_target_user",
                baseline_xml.replace(
                    "INVITE sip:media-spike@127.0.0.1:15060 SIP/2.0",
                    "INVITE sip:other-user@127.0.0.1:15060 SIP/2.0",
                ),
                "SIP user",
            )
            check_mutated(
                "wrong_via_port",
                baseline_xml.replace("Via: SIP/2.0/UDP 127.0.0.1:15061;", "Via: SIP/2.0/UDP 127.0.0.1:5061;"),
                "15061",
            )
            check_mutated(
                "pcma_sdp",
                baseline_xml.replace("m=audio [media_port] RTP/AVP 0", "m=audio [media_port] RTP/AVP 8"),
                "PCMU",
            )
            check_mutated(
                "video_sdp",
                baseline_xml.replace("a=sendrecv", "a=sendrecv\nm=video 0 RTP/AVP 96"),
                "PCMU",
            )
            check_mutated(
                "wrong_rtp_stream_pt",
                baseline_xml.replace(f"{first_ulaw},1,0", f"{first_ulaw},1,8"),
                "payload type must be 0",
            )
            check_mutated(
                "wrong_rtp_stream_loop",
                baseline_xml.replace(f"{first_ulaw},1,0", f"{first_ulaw},-1,0"),
                "loop count must be 1",
            )
            check_mutated(
                "swapped_segments",
                baseline_xml.replace(f"{first_ulaw},1,0", "__SWAP__")
                .replace(f"{interrupt_ulaw},1,0", f"{first_ulaw},1,0")
                .replace("__SWAP__", f"{interrupt_ulaw},1,0"),
                "450 Hz",
            )
            check_mutated(
                "missing_second_segment",
                baseline_xml.replace(f'<exec rtp_stream="{interrupt_ulaw},1,0"/>', '<exec rtp_stream="bad"/>')
                .replace('  <nop>\n    <action>\n      <exec rtp_stream="bad"/>\n    </action>\n  </nop>\n', ""),
                "strictly two audio segments",
            )
            check_mutated(
                "missing_bye",
                baseline_xml.replace("CSeq: 2 BYE", "CSeq: 2 INFO").replace("BYE sip:", "INFO sip:"),
                "unexpected SIP method",
            )
            check_mutated(
                "missing_bye_200",
                baseline_xml.replace('  <recv response="200" crlf="true"/>\n', ""),
                "INVITE -> 200 -> ACK -> media -> BYE -> 200",
            )
            check_mutated(
                "non_increasing_bye_cseq",
                baseline_xml.replace("CSeq: 2 BYE", "CSeq: 1 BYE"),
                "CSeq ordering",
            )
            check_mutated(
                "setdest_in_nop_action",
                baseline_xml.replace(
                    "    <action>\n      <exec rtp_stream=",
                    '    <action>\n      <setdest host="192.0.2.1" port="5060" protocol="udp"/>\n      <exec rtp_stream=',
                    1,
                ),
                "rejecting setdest",
            )
            check_mutated(
                "setdest_in_recv_action",
                baseline_xml.replace(
                    '  <recv response="200" rtd="true" crlf="true"/>',
                    '  <recv response="200" rtd="true" crlf="true"><action><setdest host="192.0.2.1" port="5060" protocol="udp"/></action></recv>',
                ),
                "nested elements",
            )
            check_mutated(
                "exec_system_command",
                baseline_xml.replace(f'<exec rtp_stream="{first_ulaw},1,0"/>', '<exec command="id"/>'),
                "unsupported <exec>",
            )
            check_mutated(
                "recv_flow_next",
                baseline_xml.replace('  <recv response="200" crlf="true"/>', '  <recv response="200" crlf="true" next="1"/>'),
                "unexpected attributes on <recv>",
            )
            check_mutated(
                "nop_flow_next",
                baseline_xml.replace("  <nop>", '  <nop next="1">', 1),
                "flow-control attributes",
            )
            check_mutated(
                "pause_flow_next",
                baseline_xml.replace('  <pause milliseconds="600"/>', '  <pause milliseconds="600" next="1"/>'),
                "milliseconds",
            )
            check_mutated(
                "xml_entity",
                baseline_xml.replace("<scenario ", '<!DOCTYPE scenario [<!ENTITY x "y">]>\n<scenario '),
                "XML entities",
            )
            check_mutated(
                "pause_1ms_truncated",
                baseline_xml.replace('milliseconds="600"', 'milliseconds="1"').replace('milliseconds="800"', 'milliseconds="1"'),
                "must equal first segment duration",
            )
            check_mutated(
                "pause_800ms_gap",
                baseline_xml.replace('milliseconds="600"', 'milliseconds="800"'),
                "must equal first segment duration",
            )
            check_mutated(
                "pause_580ms_short",
                baseline_xml.replace('milliseconds="600"', 'milliseconds="580"'),
                "must equal first segment duration",
            )
            check_mutated(
                "after_pause_600ms_no_drain",
                baseline_xml.replace('milliseconds="800"', 'milliseconds="600"'),
                "pre-BYE drain",
            )
            check_mutated(
                "after_pause_599ms_truncated",
                baseline_xml.replace('milliseconds="800"', 'milliseconds="599"'),
                "pre-BYE drain",
            )

            silent_ulaw = out / "sipp/silent.ulaw"
            silent_ulaw.write_bytes(pcm_to_ulaw(SILENCE * CALLER_FRAMES))
            check_mutated(
                "silent_ulaw",
                baseline_xml.replace(str(first_ulaw), str(silent_ulaw)),
                "missing 450 Hz",
            )
            check_mutated(
                "bye_wrong_call_id",
                baseline_xml.replace("Call-ID: [call_id]\nCSeq: 2 BYE", "Call-ID: wrong-dialog\nCSeq: 2 BYE"),
                "Call-ID",
            )
            check_mutated(
                "missing_invite_call_id",
                baseline_xml.replace("Call-ID: [call_id]\nCSeq: 1 INVITE", "CSeq: 1 INVITE"),
                "missing required SIP header.*call-id",
            )
            check_mutated(
                "missing_bye_peer_tag",
                baseline_xml.replace(
                    "To: <sip:media-spike@127.0.0.1:15060>[peer_tag_param]\nCall-ID: [call_id]\nCSeq: 2 BYE",
                    "To: <sip:media-spike@127.0.0.1:15060>\nCall-ID: [call_id]\nCSeq: 2 BYE",
                ),
                "peer_tag_param",
            )
            check_mutated(
                "missing_ack_peer_tag",
                baseline_xml.replace(
                    "To: <sip:media-spike@127.0.0.1:15060>[peer_tag_param]\nCall-ID: [call_id]\nCSeq: 1 ACK",
                    "To: <sip:media-spike@127.0.0.1:15060>\nCall-ID: [call_id]\nCSeq: 1 ACK",
                ),
                "peer_tag_param",
            )
            check_mutated(
                "invite_content_length_zero",
                baseline_xml.replace("Content-Length: [len]", "Content-Length: 0"),
                "Content-Length",
            )
            check_mutated(
                "sdp_duplicate_s_replaces_v0",
                baseline_xml.replace("v=0\n", "s=-\n"),
                "duplicate lines",
            )
            check_mutated(
                "sdp_missing_v0",
                baseline_xml.replace("v=0\n", ""),
                "missing required line.*v=0",
            )
            check_mutated(
                "sdp_out_of_order",
                baseline_xml.replace("s=-\nc=IN IP4 127.0.0.1\n", "c=IN IP4 127.0.0.1\ns=-\n"),
                "RFC 4566 order",
            )
            check_mutated(
                "stripped_cdata_et_reencode",
                ET.tostring(ET.fromstring(baseline_xml), encoding="unicode"),
                "CDATA",
            )
            check_mutated(
                "rtp_stream_sipp_bracket_path",
                baseline_xml.replace(str(first_ulaw), "/tmp/run[pid]/caller-first.ulaw"),
                "unsafe delimiter",
            )
            check_mutated(
                "non_canonical_extra_comment",
                baseline_xml + "\n<!-- extra -->\n",
                "canonical",
            )

    def test_sipp_dialog_headers_align_with_verify_capture_dialog(self):
        with self._short_tmpdir() as directory:
            out = Path(directory) / "bundle"
            generate_comparison_inputs(out)
            report = validate_comparison_bundle(out)
            requests = report["sipp"]["dialog_requests"]
            self.assertEqual([req["method"] for req in requests], ["INVITE", "ACK", "BYE"])

            by_method = {req["method"]: req for req in requests}
            resolved = {
                method: info["call_id"].replace("[call_id]", "test-dialog")
                for method, info in by_method.items()
            }
            invite_seq = str(by_method["INVITE"]["cseq"])
            ack_seq = str(by_method["ACK"]["cseq"])
            bye_seq = str(by_method["BYE"]["cseq"])
            rows = [
                row(0.0, 15061, 15060, **{
                    "sip.Call-ID": resolved["INVITE"],
                    "sip.CSeq.method": "INVITE",
                    "sip.CSeq.seq": invite_seq,
                    "sip.Status-Code": "",
                    "sdp.media.port": "16000",
                    "sip.r-uri.user": "media-spike",
                }),
                row(0.04, 15060, 15061, **{
                    "sip.Call-ID": resolved["INVITE"],
                    "sip.CSeq.method": "INVITE",
                    "sip.CSeq.seq": invite_seq,
                    "sip.Status-Code": "200",
                    "sdp.media.port": "16012",
                }),
                row(0.05, 15061, 15060, **{
                    "sip.Call-ID": resolved["ACK"],
                    "sip.CSeq.method": "ACK",
                    "sip.CSeq.seq": ack_seq,
                    "sip.Status-Code": "",
                }),
                row(1.90, 15061, 15060, **{
                    "sip.Call-ID": resolved["BYE"],
                    "sip.CSeq.method": "BYE",
                    "sip.CSeq.seq": bye_seq,
                    "sip.Status-Code": "",
                }),
                row(1.91, 15060, 15061, **{
                    "sip.Call-ID": resolved["BYE"],
                    "sip.CSeq.method": "BYE",
                    "sip.CSeq.seq": bye_seq,
                    "sip.Status-Code": "200",
                }),
            ]
            direction, _, _ = verify_capture.dialog(rows, CALL_ID)
            self.assertEqual(direction, ("16000", "16012"))

            bad_rows = copy.deepcopy(rows)
            bad_rows[3]["sip.Call-ID"] = "wrong-dialog"
            with self.assertRaisesRegex(EvidenceError, "missing, unrelated or ambiguous SIP Call-ID"):
                verify_capture.dialog(bad_rows, CALL_ID)

    def test_sipp_schedule_continuity_offline_model_against_verify_capture_rtp_stream(self):
        with self._short_tmpdir() as directory:
            out = Path(directory) / "bundle"
            generate_comparison_inputs(out)
            report = validate_comparison_bundle(out)
            first_ulaw = (out / "sipp/caller-first.ulaw").read_bytes()
            interrupt_ulaw = (out / "sipp/caller-interrupt.ulaw").read_bytes()

            between_ms = report["sipp"]["media_schedule"]["between_pause_ms"]
            self.assertEqual(between_ms, 600)

            contiguous_rows = self._build_rtp_rows_from_ulaws(first_ulaw, interrupt_ulaw, between_ms)
            pcm, summary = verify_capture.rtp_stream(contiguous_rows)
            self.assertEqual(summary["packets"], CALLER_FRAMES * 2)
            self.assertEqual(count_tone(pcm, FIRST_HZ), CALLER_FRAMES)
            self.assertEqual(count_tone(pcm, INTERRUPT_HZ), CALLER_FRAMES)

            gapped_rows = self._build_rtp_rows_from_ulaws(first_ulaw, interrupt_ulaw, 800)
            with self.assertRaisesRegex(ValueError, "RTP timestamp step differs from 20 ms"):
                verify_capture.rtp_stream(gapped_rows)

    def test_baresip_parser_rejects_registration_external_target_multicall_wrong_codec_and_unsafe_paths(self):
        with self._short_tmpdir() as directory:
            root = Path(directory)
            out = root / "bundle"
            generate_comparison_inputs(out)
            baresip_dir = out / "baresip"
            first_wav = out / "audio/caller-first.wav"
            interrupt_wav = out / "audio/caller-interrupt.wav"

            def edit_text(path, old, new):
                path.write_text(path.read_text(encoding="utf-8").replace(old, new), encoding="utf-8")

            def mutated_copy(label, mutator, expected_msg):
                with self.subTest(case=label):
                    clone = root / f"br-{label}"
                    shutil.copytree(baresip_dir, clone)
                    os.chmod(clone, 0o700)
                    os.chmod(clone / "capture", 0o700)
                    edit_text(clone / "config", str(baresip_dir), str(clone))
                    mutator(clone)
                    with self.assertRaisesRegex(ComparisonInputError, expected_msg):
                        parse_and_validate_baresip_config(
                            clone,
                            expected_first_wav=first_wav,
                            expected_interrupt_wav=interrupt_wav,
                        )

            mutated_copy(
                "regint_nonzero",
                lambda d: edit_text(d / "accounts", "regint=0", "regint=3600"),
                "regint=0",
            )
            mutated_copy(
                "regint_missing",
                lambda d: edit_text(d / "accounts", ";regint=0", ""),
                "regint=0",
            )
            mutated_copy(
                "outbound_proxy",
                lambda d: edit_text(d / "accounts", "answermode=manual", "answermode=manual;outbound=sip:10.0.0.1:5060"),
                "forbidden baresip account parameter",
            )
            mutated_copy(
                "external_account_fqdn",
                lambda d: edit_text(d / "accounts", "127.0.0.1:15061", "pbx.example.invalid:15061"),
                "escapes isolated loopback",
            )
            mutated_copy(
                "external_account_ip",
                lambda d: edit_text(d / "accounts", "127.0.0.1:15061", "203.0.113.5:15061"),
                "non-loopback",
            )
            mutated_copy(
                "pcma_codec",
                lambda d: edit_text(d / "accounts", "PCMU/8000/1", "PCMA/8000/1"),
                "PCMU/8000/1",
            )
            mutated_copy(
                "wrong_ptime",
                lambda d: edit_text(d / "accounts", "ptime=20", "ptime=30"),
                "ptime=20",
            )
            mutated_copy(
                "second_account",
                lambda d: (d / "accounts").write_text(
                    (d / "accounts").read_text(encoding="utf-8")
                    + "<sip:extra@127.0.0.1:15061;transport=udp>;regint=0\n",
                    encoding="utf-8",
                ),
                "exactly 1 baresip loopback account",
            )
            mutated_copy(
                "leading_space_hash_extra_account",
                lambda d: (d / "accounts").write_text(
                    (d / "accounts").read_text(encoding="utf-8")
                    + " #<sip:extra@192.0.2.1:5060>;regint=3600\n",
                    encoding="utf-8",
                ),
                "exactly 1 baresip loopback account",
            )
            mutated_copy(
                "account_missing_leading_semicolon",
                lambda d: edit_text(d / "accounts", ">;regint=0", ">regint=0"),
                "begin with ';'",
            )
            mutated_copy(
                "account_double_semicolon",
                lambda d: edit_text(d / "accounts", ";regint=0", ";;regint=0"),
                "empty baresip account parameter",
            )
            mutated_copy(
                "account_reordered_params",
                lambda d: edit_text(d / "accounts", "ptime=20;answermode=manual", "answermode=manual;ptime=20"),
                "canonical isolated format",
            )
            mutated_copy(
                "leading_space_hash_contacts",
                lambda d: (d / "contacts").write_text(
                    (d / "contacts").read_text(encoding="utf-8")
                    + " #<sip:ext@192.0.2.1:5060>\n",
                    encoding="utf-8",
                ),
                "contacts must remain empty",
            )
            mutated_copy(
                "leading_space_hash_config",
                lambda d: (d / "config").write_text(
                    (d / "config").read_text(encoding="utf-8")
                    + " #module opus.so\n",
                    encoding="utf-8",
                ),
                "whitespace",
            )
            mutated_copy(
                "audio_source_trailing_slash",
                lambda d: edit_text(
                    d / "config",
                    f"audio_source aufile,{first_wav}",
                    f"audio_source aufile,{first_wav}/",
                ),
                "canonical path",
            )
            mutated_copy(
                "audio_player_trailing_slash",
                lambda d: edit_text(
                    d / "config",
                    f"audio_player aufile,{d / 'capture' / 'ua-return.wav'}",
                    f"audio_player aufile,{d / 'capture' / 'ua-return.wav'}/",
                ),
                "canonical path",
            )
            mutated_copy(
                "ausrc_trailing_slash",
                lambda d: edit_text(
                    d / "control-sequence.txt",
                    f"/ausrc aufile,{interrupt_wav}",
                    f"/ausrc aufile,{interrupt_wav}/",
                ),
                "canonical path",
            )
            mutated_copy(
                "audio_player_double_slash_under_limit",
                lambda d: edit_text(
                    d / "config",
                    "/capture/ua-return.wav",
                    "/capture//ua-return.wav",
                ),
                "canonical path",
            )
            mutated_copy(
                "snd_path_trailing_slash",
                lambda d: edit_text(
                    d / "config",
                    f"snd_path {d / 'capture'}",
                    f"snd_path {d / 'capture'}/",
                ),
                "canonical path",
            )
            mutated_copy(
                "max_calls_two",
                lambda d: edit_text(d / "config", "call_max_calls 1", "call_max_calls 2"),
                "call_max_calls must be 1",
            )
            mutated_copy(
                "wildcard_sip_listen",
                lambda d: edit_text(d / "config", "sip_listen 127.0.0.1:15061", "sip_listen 0.0.0.0:15061"),
                "127.0.0.1:15061",
            )
            mutated_copy(
                "loopback_name_interface",
                lambda d: edit_text(d / "config", "net_interface 127.0.0.1", "net_interface lo"),
                r"127\.0\.0\.1",
            )
            mutated_copy(
                "external_interface",
                lambda d: edit_text(d / "config", "net_interface 127.0.0.1", "net_interface eth0"),
                r"127\.0\.0\.1",
            )
            mutated_copy(
                "wildcard_interface",
                lambda d: edit_text(d / "config", "net_interface 127.0.0.1", "net_interface 0.0.0.0"),
                r"127\.0\.0\.1",
            )
            mutated_copy(
                "missing_net_interface",
                lambda d: edit_text(d / "config", "net_interface 127.0.0.1\n", ""),
                r"127\.0\.0\.1",
            )
            mutated_copy(
                "missing_sip_transports",
                lambda d: edit_text(d / "config", "sip_transports udp\n", ""),
                "sip_transports must be udp",
            )
            mutated_copy(
                "multi_sip_transports",
                lambda d: edit_text(d / "config", "sip_transports udp", "sip_transports udp,tcp"),
                "sip_transports must be udp",
            )
            mutated_copy(
                "tls_transport",
                lambda d: edit_text(d / "config", "sip_trans_def udp", "sip_trans_def tls"),
                "sip_trans_def must be udp",
            )
            mutated_copy(
                "wide_rtp_ports",
                lambda d: edit_text(d / "config", "rtp_ports 16000-16001", "rtp_ports 10000-20000"),
                "16000-16001",
            )
            mutated_copy(
                "opus_module",
                lambda d: (d / "config").write_text(
                    (d / "config").read_text(encoding="utf-8") + "module opus.so\n",
                    encoding="utf-8",
                ),
                "baresip modules must match",
            )
            mutated_copy(
                "duplicate_module",
                lambda d: (d / "config").write_text(
                    (d / "config").read_text(encoding="utf-8") + "module g711.so\n",
                    encoding="utf-8",
                ),
                "duplicate baresip module directive",
            )
            mutated_copy(
                "missing_sndfile",
                lambda d: edit_text(d / "config", "module sndfile.so\n", ""),
                "baresip modules must match",
            )
            mutated_copy(
                "missing_account_app_module",
                lambda d: edit_text(d / "config", "module_app account.so\n", ""),
                "module_app entries must match",
            )
            mutated_copy(
                "missing_menu_app_module",
                lambda d: edit_text(d / "config", "module_app menu.so\n", ""),
                "module_app entries must match",
            )
            mutated_copy(
                "duplicate_account_app_module",
                lambda d: (d / "config").write_text(
                    (d / "config").read_text(encoding="utf-8") + "module_app account.so\n",
                    encoding="utf-8",
                ),
                "duplicate baresip module_app directive",
            )
            mutated_copy(
                "extra_ctrl_tcp_app_module",
                lambda d: (d / "config").write_text(
                    (d / "config").read_text(encoding="utf-8") + "module_app ctrl_tcp.so\n",
                    encoding="utf-8",
                ),
                "module_app entries must match",
            )
            mutated_copy(
                "missing_module_path",
                lambda d: edit_text(d / "config", f"module_path {DEFAULT_BARESIP_MODULE_PATH}\n", ""),
                "missing module_path",
            )
            mutated_copy(
                "duplicate_module_path",
                lambda d: (d / "config").write_text(
                    (d / "config").read_text(encoding="utf-8") + f"module_path {DEFAULT_BARESIP_MODULE_PATH}\n",
                    encoding="utf-8",
                ),
                "duplicate baresip config directive",
            )
            mutated_copy(
                "relative_module_path",
                lambda d: edit_text(d / "config", f"module_path {DEFAULT_BARESIP_MODULE_PATH}", "module_path ."),
                "absolute directory path",
            )
            mutated_copy(
                "nonempty_contacts",
                lambda d: (d / "contacts").write_text("<sip:ext@203.0.113.1:5060>\n", encoding="utf-8"),
                "contacts must remain empty",
            )
            mutated_copy(
                "escape_snd_path",
                lambda d: edit_text(d / "config", f"snd_path {d / 'capture'}", f"snd_path {root}"),
                "permissions|escapes",
            )
            mutated_copy(
                "escape_audio_player",
                lambda d: edit_text(
                    d / "config",
                    f"audio_player aufile,{d / 'capture' / 'ua-return.wav'}",
                    "audio_player aufile,/tmp/escape.wav",
                ),
                "escapes private snd_path",
            )
            mutated_copy(
                "preexisting_ua_return_wav",
                lambda d: (d / "capture" / "ua-return.wav").write_bytes(b"preexisting"),
                "already exists or is a symlink",
            )
            mutated_copy(
                "preexisting_ua_return_symlink",
                lambda d: (d / "capture" / "ua-return.wav").symlink_to(first_wav),
                "already exists or is a symlink",
            )
            mutated_copy(
                "non_empty_capture_dir",
                lambda d: (d / "capture" / "stale.wav").write_bytes(b"stale"),
                "snd_path must be empty before run",
            )
            mutated_copy(
                "audio_source_over_127_bytes",
                lambda d: edit_text(
                    d / "config",
                    f"audio_source aufile,{first_wav}",
                    f"audio_source aufile,/{'a' * 124}.wav",
                ),
                "128-byte",
            )
            mutated_copy(
                "audio_player_over_127_bytes",
                lambda d: edit_text(
                    d / "config",
                    f"audio_player aufile,{d / 'capture' / 'ua-return.wav'}",
                    f"audio_player aufile,/{'b' * 124}.wav",
                ),
                "128-byte",
            )
            mutated_copy(
                "ausrc_over_127_bytes",
                lambda d: edit_text(
                    d / "control-sequence.txt",
                    f"/ausrc aufile,{interrupt_wav}",
                    f"/ausrc aufile,/{'c' * 124}.wav",
                ),
                "128-byte",
            )
            mutated_copy(
                "external_dial",
                lambda d: edit_text(
                    d / "control-sequence.txt",
                    "/dial sip:media-spike@127.0.0.1:15060",
                    "/dial sip:media-spike@198.51.100.9:15060",
                ),
                "non-loopback",
            )
            mutated_copy(
                "missing_hangup",
                lambda d: edit_text(d / "control-sequence.txt", "/hangup\n", ""),
                "4 commands",
            )
            mutated_copy(
                "wrong_tone_wav",
                lambda d: edit_text(d / "control-sequence.txt", str(interrupt_wav), str(first_wav)),
                "missing 700 Hz",
            )
            mutated_copy(
                "permissive_dir",
                lambda d: os.chmod(d, 0o755),
                "permissions too permissive",
            )

    def test_manifest_validator_rejects_tampered_profile_capture_xml_and_preexisting_targets(self):
        with self._short_tmpdir() as directory:
            root = Path(directory)

            def check_standalone_mutation(label, mutate_fn, expected_msg):
                with self.subTest(case=label):
                    bundle = root / f"case-{label}"
                    generate_comparison_inputs(bundle)
                    mutate_fn(bundle)
                    with self.assertRaisesRegex(ComparisonInputError, expected_msg):
                        validate_comparison_bundle(bundle)

            def mutate_manifest(bundle: Path, fn):
                m_path = bundle / "comparison-manifest.json"
                data = json.loads(m_path.read_text(encoding="utf-8"))
                fn(data, bundle)
                m_path.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")

            check_standalone_mutation(
                "sipp_claims_return_trigger",
                lambda b: mutate_manifest(b, lambda d, _: d["sipp"].__setitem__("return_triggered_interruption", True)),
                "return_triggered_interruption=false",
            )
            check_standalone_mutation(
                "baresip_claims_return_trigger",
                lambda b: mutate_manifest(b, lambda d, _: d["baresip"].__setitem__("return_triggered_interruption", True)),
                "return_triggered_interruption=false",
            )
            check_standalone_mutation(
                "runtime_status_passed",
                lambda b: mutate_manifest(b, lambda d, _: d.__setitem__("runtime_status", "passed")),
                "not_run",
            )
            check_standalone_mutation(
                "runtime_tested_true",
                lambda b: mutate_manifest(b, lambda d, _: d["limitations"].__setitem__("runtime_tested", True)),
                "runtime_tested must be false",
            )
            check_standalone_mutation(
                "replaced_official_driver",
                lambda b: mutate_manifest(b, lambda d, _: d["official_spike_driver"].__setitem__("entrypoint", "comparison_inputs.py")),
                "caller.py",
            )
            check_standalone_mutation(
                "sipp_multicall_cli",
                lambda b: mutate_manifest(b, lambda d, _: d["sipp"]["command"].__setitem__(d["sipp"]["command"].index("-m") + 1, "2")),
                "isolated single-call",
            )
            check_standalone_mutation(
                "sipp_missing_ci",
                lambda b: mutate_manifest(b, lambda d, _: [
                    d["sipp"]["command"].pop(d["sipp"]["command"].index("-ci") + 1),
                    d["sipp"]["command"].pop(d["sipp"]["command"].index("-ci")),
                ]),
                "-ci",
            )
            check_standalone_mutation(
                "sipp_wildcard_ci",
                lambda b: mutate_manifest(b, lambda d, _: d["sipp"]["command"].__setitem__(d["sipp"]["command"].index("-ci") + 1, "0.0.0.0")),
                "-ci",
            )
            check_standalone_mutation(
                "sipp_wrong_cp",
                lambda b: mutate_manifest(b, lambda d, _: d["sipp"]["command"].__setitem__(d["sipp"]["command"].index("-cp") + 1, "8888")),
                "-cp",
            )
            check_standalone_mutation(
                "tampered_xml_sha256",
                lambda b: (b / "sipp/uac-media-spike.xml").write_text(
                    (b / "sipp/uac-media-spike.xml").read_text(encoding="utf-8") + "\n<!-- tampered -->\n",
                    encoding="utf-8",
                ),
                "byte count|SHA-256 mismatch",
            )
            check_standalone_mutation(
                "tampered_xml_bytes",
                lambda b: mutate_manifest(b, lambda d, _: d["files"]["sipp_xml"].__setitem__("bytes", 1)),
                "byte count mismatch",
            )
            check_standalone_mutation(
                "setdest_with_recomputed_manifest_hash",
                lambda b: self._rewrite_bundle_file_and_manifest(
                    b,
                    "sipp_xml",
                    "sipp/uac-media-spike.xml",
                    (b / "sipp/uac-media-spike.xml").read_text(encoding="utf-8").replace(
                        "    <action>\n      <exec rtp_stream=",
                        '    <action>\n      <setdest host="192.0.2.1" port="5060" protocol="udp"/>\n      <exec rtp_stream=',
                        1,
                    ),
                ),
                "rejecting setdest",
            )
            check_standalone_mutation(
                "pause_1ms_with_recomputed_manifest_hash",
                lambda b: self._rewrite_bundle_file_and_manifest(
                    b,
                    "sipp_xml",
                    "sipp/uac-media-spike.xml",
                    (b / "sipp/uac-media-spike.xml").read_text(encoding="utf-8")
                    .replace('milliseconds="600"', 'milliseconds="1"')
                    .replace('milliseconds="800"', 'milliseconds="1"'),
                ),
                "must equal first segment duration",
            )
            check_standalone_mutation(
                "fixture_profile_external_target",
                lambda b: mutate_manifest(b, lambda d, _: d["fixture_profile"].__setitem__("target_uri", "sip:ext@203.0.113.9:5060")),
                "fixture_profile.target_uri",
            )
            check_standalone_mutation(
                "fixture_profile_max_calls_two",
                lambda b: mutate_manifest(b, lambda d, _: d["fixture_profile"].__setitem__("max_calls", 2)),
                "fixture_profile.max_calls",
            )
            check_standalone_mutation(
                "fixture_profile_max_calls_bool",
                lambda b: mutate_manifest(b, lambda d, _: d["fixture_profile"].__setitem__("max_calls", True)),
                "fixture_profile.max_calls",
            )
            check_standalone_mutation(
                "fixture_profile_register_nonzero",
                lambda b: mutate_manifest(b, lambda d, _: d["fixture_profile"].__setitem__("register_interval", 3600)),
                "fixture_profile.register_interval",
            )
            check_standalone_mutation(
                "empty_sipp_reconstructed_wavs",
                lambda b: mutate_manifest(b, lambda d, _: d["sipp"]["return_capture"].__setitem__("reconstructed_wavs", [])),
                "reconstructed_wavs",
            )
            check_standalone_mutation(
                "empty_baresip_reconstructed_wavs",
                lambda b: mutate_manifest(b, lambda d, _: d["baresip"]["return_capture"].__setitem__("reconstructed_wavs", [])),
                "reconstructed_wavs",
            )
            check_standalone_mutation(
                "baresip_ua_rx_dump_outside_bundle",
                lambda b: mutate_manifest(b, lambda d, _: d["baresip"]["return_capture"].__setitem__("ua_rx_dump", "/tmp/outside.wav")),
                "ua_rx_dump",
            )
            check_standalone_mutation(
                "preexisting_baresip_ua_return_wav",
                lambda b: (b / "baresip/capture/ua-return.wav").write_bytes(b"preexisting"),
                "already exists or is a symlink",
            )
            check_standalone_mutation(
                "preexisting_sipp_log_file",
                lambda b: (b / "sipp/sipp-messages.log").write_text("stale\n", encoding="utf-8"),
                "SIPp log output target already exists",
            )
            check_standalone_mutation(
                "preexisting_sipp_log_symlink",
                lambda b: (b / "sipp/sipp-messages.log").symlink_to(b / "sipp/uac-media-spike.xml"),
                "SIPp log output target already exists",
            )
            check_standalone_mutation(
                "manifest_config_module_path_mismatch",
                lambda b: self._rewrite_bundle_file_and_manifest(
                    b,
                    "baresip_config",
                    "baresip/config",
                    (b / "baresip/config").read_text(encoding="utf-8").replace(
                        f"module_path {DEFAULT_BARESIP_MODULE_PATH}",
                        "module_path /opt/other/baresip/modules",
                    ),
                ),
                "module_path disagrees",
            )
            check_standalone_mutation(
                "manifest_sipp_schedule_tampered",
                lambda b: mutate_manifest(b, lambda d, _: d["sipp"]["media_schedule"].__setitem__("between_pause_ms", 1)),
                "media_schedule",
            )
            check_standalone_mutation(
                "baresip_net_interface_lo_recomputed_hash",
                lambda b: self._rewrite_bundle_file_and_manifest(
                    b,
                    "baresip_config",
                    "baresip/config",
                    (b / "baresip/config").read_text(encoding="utf-8").replace(
                        "net_interface 127.0.0.1",
                        "net_interface lo",
                    ),
                ),
                r"127\.0\.0\.1",
            )
            check_standalone_mutation(
                "sipp_bye_wrong_call_id_recomputed_hash",
                lambda b: self._rewrite_bundle_file_and_manifest(
                    b,
                    "sipp_xml",
                    "sipp/uac-media-spike.xml",
                    (b / "sipp/uac-media-spike.xml").read_text(encoding="utf-8").replace(
                        "Call-ID: [call_id]\nCSeq: 2 BYE",
                        "Call-ID: wrong-dialog\nCSeq: 2 BYE",
                    ),
                ),
                "Call-ID",
            )
            check_standalone_mutation(
                "sipp_missing_invite_call_id_recomputed_hash",
                lambda b: self._rewrite_bundle_file_and_manifest(
                    b,
                    "sipp_xml",
                    "sipp/uac-media-spike.xml",
                    (b / "sipp/uac-media-spike.xml").read_text(encoding="utf-8").replace(
                        "Call-ID: [call_id]\nCSeq: 1 INVITE",
                        "CSeq: 1 INVITE",
                    ),
                ),
                "call-id",
            )
            check_standalone_mutation(
                "sipp_missing_bye_peer_tag_recomputed_hash",
                lambda b: self._rewrite_bundle_file_and_manifest(
                    b,
                    "sipp_xml",
                    "sipp/uac-media-spike.xml",
                    (b / "sipp/uac-media-spike.xml").read_text(encoding="utf-8").replace(
                        "To: <sip:media-spike@127.0.0.1:15060>[peer_tag_param]\nCall-ID: [call_id]\nCSeq: 2 BYE",
                        "To: <sip:media-spike@127.0.0.1:15060>\nCall-ID: [call_id]\nCSeq: 2 BYE",
                    ),
                ),
                "peer_tag_param",
            )
            check_standalone_mutation(
                "sipp_invite_cl_zero_recomputed_hash",
                lambda b: self._rewrite_bundle_file_and_manifest(
                    b,
                    "sipp_xml",
                    "sipp/uac-media-spike.xml",
                    (b / "sipp/uac-media-spike.xml").read_text(encoding="utf-8").replace(
                        "Content-Length: [len]",
                        "Content-Length: 0",
                    ),
                ),
                "Content-Length",
            )
            check_standalone_mutation(
                "sipp_sdp_dup_s_replaces_v0_recomputed_hash",
                lambda b: self._rewrite_bundle_file_and_manifest(
                    b,
                    "sipp_xml",
                    "sipp/uac-media-spike.xml",
                    (b / "sipp/uac-media-spike.xml").read_text(encoding="utf-8").replace(
                        "v=0\n",
                        "s=-\n",
                    ),
                ),
                "duplicate lines",
            )
            check_standalone_mutation(
                "sipp_stripped_cdata_recomputed_hash",
                lambda b: self._rewrite_bundle_file_and_manifest(
                    b,
                    "sipp_xml",
                    "sipp/uac-media-spike.xml",
                    ET.tostring(
                        ET.fromstring((b / "sipp/uac-media-spike.xml").read_text(encoding="utf-8")),
                        encoding="unicode",
                    ),
                ),
                "CDATA",
            )
            check_standalone_mutation(
                "first_ulaw_xor_0x80_recomputed_hash",
                lambda b: self._rewrite_bundle_file_and_manifest(
                    b,
                    "first_ulaw",
                    "sipp/caller-first.ulaw",
                    bytes(byte ^ 0x80 for byte in (b / "sipp/caller-first.ulaw").read_bytes()),
                ),
                "ulaw bytes do not match",
            )
            check_standalone_mutation(
                "interrupt_ulaw_xor_0x80_recomputed_hash",
                lambda b: self._rewrite_bundle_file_and_manifest(
                    b,
                    "interrupt_ulaw",
                    "sipp/caller-interrupt.ulaw",
                    bytes(byte ^ 0x80 for byte in (b / "sipp/caller-interrupt.ulaw").read_bytes()),
                ),
                "ulaw bytes do not match",
            )
            check_standalone_mutation(
                "sipp_empty_cleanup",
                lambda b: mutate_manifest(b, lambda d, _: d["sipp"].__setitem__("cleanup", [])),
                "cleanup specification mismatch",
            )
            check_standalone_mutation(
                "baresip_empty_cleanup",
                lambda b: mutate_manifest(b, lambda d, _: d["baresip"].__setitem__("cleanup", [])),
                "cleanup specification mismatch",
            )
            check_standalone_mutation(
                "baresip_missing_isolation_premise",
                lambda b: mutate_manifest(b, lambda d, _: d["baresip"].pop("network_isolation_premise", None)),
                "baresip manifest section keys mismatch",
            )
            check_standalone_mutation(
                "baresip_leading_space_hash_account_recomputed_hash",
                lambda b: self._rewrite_bundle_file_and_manifest(
                    b,
                    "baresip_accounts",
                    "baresip/accounts",
                    (b / "baresip/accounts").read_text(encoding="utf-8")
                    + " #<sip:extra@192.0.2.1:5060>;regint=3600\n",
                ),
                "exactly 1 baresip loopback account",
            )
            check_standalone_mutation(
                "baresip_missing_semicolon_regint_recomputed_hash",
                lambda b: self._rewrite_bundle_file_and_manifest(
                    b,
                    "baresip_accounts",
                    "baresip/accounts",
                    (b / "baresip/accounts").read_text(encoding="utf-8").replace(">;regint=0", ">regint=0"),
                ),
                "begin with ';'",
            )
            check_standalone_mutation(
                "baresip_audio_source_trailing_slash_recomputed_hash",
                lambda b: self._rewrite_bundle_file_and_manifest(
                    b,
                    "baresip_config",
                    "baresip/config",
                    (b / "baresip/config").read_text(encoding="utf-8").replace(
                        f"audio_source aufile,{(b / 'audio/caller-first.wav').resolve()}",
                        f"audio_source aufile,{(b / 'audio/caller-first.wav').resolve()}/",
                    ),
                ),
                "canonical path",
            )
            check_standalone_mutation(
                "baresip_audio_player_trailing_slash_recomputed_hash",
                lambda b: self._rewrite_bundle_file_and_manifest(
                    b,
                    "baresip_config",
                    "baresip/config",
                    (b / "baresip/config").read_text(encoding="utf-8").replace(
                        f"audio_player aufile,{(b / 'baresip/capture/ua-return.wav').resolve()}",
                        f"audio_player aufile,{(b / 'baresip/capture/ua-return.wav').resolve()}/",
                    ),
                ),
                "canonical path",
            )
            check_standalone_mutation(
                "baresip_ausrc_trailing_slash_recomputed_hash",
                lambda b: self._rewrite_bundle_file_and_manifest(
                    b,
                    "baresip_control_sequence",
                    "baresip/control-sequence.txt",
                    (b / "baresip/control-sequence.txt").read_text(encoding="utf-8").replace(
                        f"/ausrc aufile,{(b / 'audio/caller-interrupt.wav').resolve()}",
                        f"/ausrc aufile,{(b / 'audio/caller-interrupt.wav').resolve()}/",
                    ),
                ),
                "canonical path",
            )
            check_standalone_mutation(
                "limitations_must_not_changed_to_must",
                lambda b: mutate_manifest(
                    b,
                    lambda d, _: d["limitations"].__setitem__(
                        "timed_playback_not_return_trigger",
                        d["limitations"]["timed_playback_not_return_trigger"].replace("MUST NOT", "MUST"),
                    ),
                ),
                "pinned prohibition notice",
            )

    def test_cli_generate_and_validate_offline_and_refuse_overwrite(self):
        with self._short_tmpdir() as directory:
            out = Path(directory) / "cli-b"
            script = str(SPIKE_DIR / "comparison_inputs.py")

            gen = subprocess.run(
                [sys.executable, "-B", script, "generate", str(out), "--baresip-module-path", "/opt/baresip/lib/baresip/modules"],
                capture_output=True, text=True, timeout=15, check=False,
            )
            self.assertEqual(gen.returncode, 0, gen.stdout + gen.stderr)
            self.assertIn("Generated isolated SIPp 3.8.0 and baresip 4.14.0", gen.stdout)
            self.assertIn("module_path /opt/baresip/lib/baresip/modules", (out / "baresip/config").read_text(encoding="utf-8"))

            val = subprocess.run(
                [sys.executable, "-B", script, "validate", str(out)],
                capture_output=True, text=True, timeout=15, check=False,
            )
            self.assertEqual(val.returncode, 0, val.stdout + val.stderr)
            self.assertIn("runtime not_run", val.stdout)

            regen = subprocess.run(
                [sys.executable, "-B", script, "generate", str(out)],
                capture_output=True, text=True, timeout=15, check=False,
            )
            self.assertEqual(regen.returncode, 1)
            self.assertIn("refusing to overwrite", regen.stderr)

            missing = subprocess.run(
                [sys.executable, "-B", script, "validate", str(Path(directory) / "missing")],
                capture_output=True, text=True, timeout=15, check=False,
            )
            self.assertEqual(missing.returncode, 1)

            self._rewrite_bundle_file_and_manifest(
                out,
                "baresip_accounts",
                "baresip/accounts",
                (out / "baresip/accounts").read_text(encoding="utf-8")
                + " #<sip:extra@192.0.2.1:5060>;regint=3600\n",
            )
            tampered_cli = subprocess.run(
                [sys.executable, "-B", script, "validate", str(out)],
                capture_output=True, text=True, timeout=15, check=False,
            )
            self.assertEqual(tampered_cli.returncode, 1, tampered_cli.stdout + tampered_cli.stderr)
            self.assertIn("exactly 1 baresip loopback account", tampered_cli.stderr)


class ComparisonFixtures:
    def _short_tmpdir(self):
        return tempfile.TemporaryDirectory(prefix="drts-sip-cmp-result-")

    def _bundle_and_manifest(self, directory):
        out = Path(directory) / "bundle"
        generate_comparison_inputs(out)
        manifest = json.loads((out / "comparison-manifest.json").read_text(encoding="utf-8"))
        return out, manifest

    def _valid_report(self, manifest, ua_key, *, candidate_sha="a" * 40, call_id_sha256=None, pcap_sha256=None):
        # call_id_sha256/pcap_sha256 default per ua_key (not a single shared default): a
        # caller that overrides only one UA's identifiers via ``_captures`` below must not
        # silently get the other UA's defaults baked into an unrelated report.
        if call_id_sha256 is None:
            call_id_sha256 = CALL_ID if ua_key == "sipp" else BARESIP_CALL_ID
        if pcap_sha256 is None:
            pcap_sha256 = SIPP_PCAP_SHA256 if ua_key == "sipp" else BARESIP_PCAP_SHA256
        section = manifest[ua_key]
        return {field: section[field] for field in comparison_results.RUN_REPORT_MANIFEST_FIELDS} | {
            "candidate_sha": candidate_sha, "call_id_sha256": call_id_sha256, "pcap_sha256": pcap_sha256,
        }

    def _captures(
        self,
        directory,
        manifest,
        *,
        sipp_rows=None,
        baresip_rows=None,
        sipp_call_id=None,
        baresip_call_id=None,
        sipp_pcap_sha256=None,
        baresip_pcap_sha256=None,
        sipp_report=None,
        baresip_report=None,
        candidate_sha="a" * 40,
    ):
        # SIPp and baresip are two independent calls against the PBX; the default
        # fixtures use two distinct dialogs (Call-IDs) and distinct synthetic PCAP
        # identifiers so a normal passing comparison never relies on a single reused
        # capture being counted for both UAs.
        sipp_dir = Path(tempfile.mkdtemp(dir=directory, prefix="sipp-capture-"))
        baresip_dir = Path(tempfile.mkdtemp(dir=directory, prefix="baresip-capture-"))
        sipp_call_id_sha256 = CALL_ID if sipp_call_id is None else sipp_call_id
        baresip_call_id_sha256 = BARESIP_CALL_ID if baresip_call_id is None else baresip_call_id
        sipp_pcap = SIPP_PCAP_SHA256 if sipp_pcap_sha256 is None else sipp_pcap_sha256
        baresip_pcap = BARESIP_PCAP_SHA256 if baresip_pcap_sha256 is None else baresip_pcap_sha256
        return {
            "sipp": {
                "directory": sipp_dir,
                "rows": trace() if sipp_rows is None else sipp_rows,
                "call_id_sha256": sipp_call_id_sha256,
                "pcap_sha256": sipp_pcap,
                "report": (
                    self._valid_report(
                        manifest, "sipp", candidate_sha=candidate_sha,
                        call_id_sha256=sipp_call_id_sha256, pcap_sha256=sipp_pcap,
                    )
                    if sipp_report is None else sipp_report
                ),
            },
            "baresip": {
                "directory": baresip_dir,
                "rows": trace(BARESIP_DIALOG_ID) if baresip_rows is None else baresip_rows,
                "call_id_sha256": baresip_call_id_sha256,
                "pcap_sha256": baresip_pcap,
                "report": (
                    self._valid_report(
                        manifest, "baresip", candidate_sha=candidate_sha,
                        call_id_sha256=baresip_call_id_sha256, pcap_sha256=baresip_pcap,
                    )
                    if baresip_report is None else baresip_report
                ),
            },
        }


class ComparisonResultsTests(ComparisonFixtures, unittest.TestCase):
    """Offline post-run SIPp/baresip comparison evidence checks sharing verify_capture's parsing path."""

    def test_both_manifest_readers_reject_duplicate_fields_and_invalid_json(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            path = out / "comparison-manifest.json"
            valid = path.read_text()
            for case, raw in (
                ("top", repeat_field(valid, '"evidence_class": ' + json.dumps(manifest["evidence_class"])).encode()),
                ("nested", repeat_field(valid, '"caller_rtp_port": 16000').encode()),
                ("syntax", b"{"), ("encoding", b"\xff"),
            ):
                with self.subTest(case=case):
                    path.write_bytes(raw)
                    message = r"invalid comparison-manifest\.json"
                    if case in ("top", "nested"):
                        message += ": duplicate JSON field"
                    with self.subTest(stage="pre-run"), self.assertRaisesRegex(ComparisonInputError, message):
                        validate_comparison_bundle(out)
                    captures = self._captures(directory, manifest)
                    with (
                        self.subTest(stage="post-run"),
                        self.assertRaisesRegex(comparison_results.ComparisonResultError, message),
                    ):
                        comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_run_report_rejects_nested_duplicates_before_schema_checks(self):
        with self._short_tmpdir() as directory:
            path = Path(directory) / "report.json"
            path.write_text('{"version":{"value":"private.example","value":"private.example"}}')
            with self.assertRaisesRegex(comparison_results.ComparisonResultError, "duplicate JSON field") as failure:
                comparison_results._load_run_report(path)
            self.assertNotIn("private.example", str(failure.exception))

    def _comparison_cli(self, directory, candidate):
        out, manifest = self._bundle_and_manifest(directory)
        captures = self._captures(directory, manifest, candidate_sha=candidate)
        argv = ["comparison_results.py", str(out), "--candidate-sha", candidate]
        rows = {}
        for name, dialog_id in (("sipp", "test-dialog"), ("baresip", BARESIP_DIALOG_ID)):
            capture = captures[name]
            pcap = out / f"{name}.pcap"
            pcap.write_bytes(f"{name}-pcap-fixture".encode())
            rows[pcap] = capture["rows"]
            report = out / f"{name}.json"
            report.write_text(json.dumps(capture["report"]))
            argv.extend([
                f"--{name}-directory", str(capture["directory"]), f"--{name}-pcap", str(pcap),
                f"--{name}-call-id", dialog_id, f"--{name}-report", str(report),
            ])

        def invoke():
            # Replace only tshark. Exercise the real CLI, file readers, validators and writers.
            with (
                mock.patch.object(sys, "argv", argv),
                mock.patch.object(comparison_results, "trace_rows", rows.__getitem__),
            ):
                comparison_results.main()

        return out, captures, invoke

    def test_cli_rejects_duplicate_candidate_before_writing_receipt_or_tracks(self):
        candidate, other = "a" * 40, "b" * 40
        for name in comparison_results.UA_KEYS:
            for first, last in ((other, candidate), (candidate, other), (candidate, candidate)):
                with self.subTest(ua=name, first=first, last=last), self._short_tmpdir() as directory:
                    out, captures, invoke = self._comparison_cli(directory, candidate)
                    report = captures[name]["report"] | {"candidate_sha": last}
                    (out / f"{name}.json").write_text('{"candidate_sha":"' + first + '",' + json.dumps(report)[1:])
                    with (
                        contextlib.redirect_stdout(io.StringIO()) as stdout,
                        contextlib.redirect_stderr(io.StringIO()) as stderr,
                        self.assertRaises(SystemExit) as failure,
                    ):
                        invoke()
                    self.assertEqual(failure.exception.code, 1)
                    self.assertEqual(stdout.getvalue(), "")
                    self.assertIn("invalid run report", stderr.getvalue())
                    self.assertIn("duplicate JSON field", stderr.getvalue())
                    self.assertFalse((out / "comparison-results.json").exists())
                    for capture in captures.values():
                        self.assertEqual(list(capture["directory"].iterdir()), [])

    def test_cli_reads_valid_reports_for_both_uas(self):
        with self._short_tmpdir() as directory:
            out, captures, invoke = self._comparison_cli(directory, "a" * 40)
            with contextlib.redirect_stdout(io.StringIO()):
                invoke()
            result = json.loads((out / "comparison-results.json").read_bytes())
            self.assertEqual(result["candidate_sha"], "a" * 40)
            for name, capture in captures.items():
                self.assertEqual(result[name]["pcap_sha256"], capture["pcap_sha256"])

    def test_normal_duplex_comparison_passes_for_both_uas(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            captures = self._captures(directory, manifest)
            result = comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)
            self.assertEqual(result["evidence_class"], "sip_ua_comparison_result")
            self.assertEqual(result["candidate_sha"], "a" * 40)
            for ua_key in ("sipp", "baresip"):
                section = result[ua_key]
                self.assertEqual(section["ua"], ua_key)
                self.assertEqual(section["version"], manifest[ua_key]["version"])
                self.assertIs(section["return_triggered_interruption"], False)
                self.assertIs(section["scheduled_playback_only"], True)
                self.assertEqual(section["dynamic_barge_in_status"], "not_run")
                self.assertEqual(section["fault_injection_status"], "not_run")
                self.assertEqual(section["candidate_sha"], "a" * 40)
                expected_call_id = CALL_ID if ua_key == "sipp" else BARESIP_CALL_ID
                expected_pcap = SIPP_PCAP_SHA256 if ua_key == "sipp" else BARESIP_PCAP_SHA256
                self.assertEqual(section["call_id_sha256"], expected_call_id)
                self.assertEqual(section["pcap_sha256"], expected_pcap)
                self.assertEqual(section["trace"]["call_id_sha256"], expected_call_id)
                self.assertGreater(section["trace"]["overlapping_return_packets"], 6)
                self.assertEqual(
                    set(section["reconstructed_wav_sha256"]), {"caller-rtp.wav", "return-rtp.wav"},
                )
                self.assertNotEqual(
                    section["reconstructed_wav_sha256"]["caller-rtp.wav"],
                    section["reconstructed_wav_sha256"]["return-rtp.wav"],
                )

    def test_missing_return_audio_is_rejected(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            baresip_trace = trace(BARESIP_DIALOG_ID)
            silent_rows = [row for row in baresip_trace if row["udp.srcport"] != "16012"]
            for original in baresip_trace:
                if original["udp.srcport"] == "16012":
                    silent_rows.append(original | {"rtp.payload": pcm_to_ulaw(SILENCE).hex()})
            silent_rows = sorted(silent_rows, key=lambda row: float(row["frame.time_relative"]))
            captures = self._captures(directory, manifest, baresip_rows=silent_rows)
            with self.assertRaisesRegex(EvidenceError, "missing synthetic WAV marker"):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_missing_track_is_rejected(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            no_return_rows = [row for row in trace() if row["udp.srcport"] != "16012"]
            captures = self._captures(directory, manifest, sipp_rows=no_return_rows)
            with self.assertRaisesRegex(EvidenceError, "missing directional RTP"):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_wrong_call_is_rejected(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            captures = self._captures(directory, manifest, sipp_call_id=sha256(b"unrelated-call"))
            with self.assertRaisesRegex(EvidenceError, "Call-ID"):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_version_mismatch_is_rejected(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            baresip_report = self._valid_report(manifest, "baresip") | {"version": "4.13.0"}
            captures = self._captures(directory, manifest, baresip_report=baresip_report)
            with self.assertRaisesRegex(comparison_results.ComparisonResultError, "version"):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_false_capability_claim_is_rejected(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)

            sipp_report = self._valid_report(manifest, "sipp") | {"return_triggered_interruption": True}
            captures = self._captures(directory, manifest, sipp_report=sipp_report)
            with self.assertRaisesRegex(comparison_results.ComparisonResultError, "disagrees with pinned"):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

            baresip_report = self._valid_report(manifest, "baresip") | {"dynamic_barge_in_status": "passed"}
            captures = self._captures(directory, manifest, baresip_report=baresip_report)
            with self.assertRaisesRegex(comparison_results.ComparisonResultError, "disagrees with pinned"):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_fault_injection_passed_claim_is_rejected_for_both_uas(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)

            sipp_report = self._valid_report(manifest, "sipp") | {"fault_injection_status": "passed"}
            captures = self._captures(directory, manifest, sipp_report=sipp_report)
            with self.assertRaisesRegex(comparison_results.ComparisonResultError, "disagrees with pinned"):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

            baresip_report = self._valid_report(manifest, "baresip") | {"fault_injection_status": "passed"}
            captures = self._captures(directory, manifest, baresip_report=baresip_report)
            with self.assertRaisesRegex(comparison_results.ComparisonResultError, "disagrees with pinned"):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_run_report_rejects_malformed_or_extra_keys(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            incomplete_report = {
                key: value for key, value in self._valid_report(manifest, "sipp").items()
                if key != "fault_injection_status"
            }
            captures = self._captures(directory, manifest, sipp_report=incomplete_report)
            with self.assertRaisesRegex(comparison_results.ComparisonResultError, "keys mismatch"):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_manifest_tampering_toward_false_capability_is_also_rejected(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            manifest_path = out / "comparison-manifest.json"
            tampered = json.loads(manifest_path.read_text(encoding="utf-8"))
            tampered["sipp"]["return_triggered_interruption"] = True
            manifest_path.unlink()
            manifest_path.write_text(json.dumps(tampered, indent=2, sort_keys=True) + "\n", encoding="utf-8")
            captures = self._captures(
                directory, manifest, sipp_report=self._valid_report(tampered, "sipp"),
            )
            with self.assertRaisesRegex(
                comparison_results.ComparisonResultError, "return_triggered_interruption must be false",
            ):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_tampered_manifest_contract_is_rejected(self):
        mutations = {
            "truncated_sipp_return_capture_wavs": lambda data: data["sipp"]["return_capture"].__setitem__(
                "reconstructed_wavs", data["sipp"]["return_capture"]["reconstructed_wavs"][:-1],
            ),
            "missing_baresip_return_capture": lambda data: data["baresip"].pop("return_capture"),
            "forged_official_driver_version": lambda data: data["official_spike_driver"].__setitem__(
                "version", "0.0.0",
            ),
            "forged_fixture_profile_ptime": lambda data: data["fixture_profile"].__setitem__("ptime_ms", 40),
            "forged_first_wav_sha256": lambda data: data["files"]["first_wav"].__setitem__("sha256", "0" * 64),
        }
        for label, mutate in mutations.items():
            with self.subTest(case=label):
                with self._short_tmpdir() as directory:
                    out, manifest = self._bundle_and_manifest(directory)
                    manifest_path = out / "comparison-manifest.json"
                    tampered = json.loads(manifest_path.read_text(encoding="utf-8"))
                    mutate(tampered)
                    manifest_path.unlink()
                    manifest_path.write_text(json.dumps(tampered, indent=2, sort_keys=True) + "\n", encoding="utf-8")
                    # The existing pre-run validator independently confirms this mutation is a
                    # genuine comparison-manifest.json contract violation, not a quirk of the
                    # post-run-specific checks this module adds.
                    with self.assertRaises(ComparisonInputError):
                        validate_comparison_bundle(out)
                    captures = self._captures(directory, tampered)
                    with self.assertRaises(comparison_results.ComparisonResultError):
                        comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_tampered_return_capture_and_source_audio_contract_is_rejected(self):
        def _replace_first_wav_with_interrupt_bytes(out, data):
            first_path = out / "audio" / "caller-first.wav"
            interrupt_path = out / "audio" / "caller-interrupt.wav"
            first_path.write_bytes(interrupt_path.read_bytes())
            data["files"]["first_wav"]["bytes"] = first_path.stat().st_size
            data["files"]["first_wav"]["sha256"] = file_sha256(first_path)

        mutations = {
            # ``set(capture.keys())`` only confirms ``ua_rx_dump`` is present as a key;
            # it never checks that its value still points at the pinned capture path.
            "null_baresip_ua_rx_dump": (
                lambda out, data: data["baresip"]["return_capture"].__setitem__("ua_rx_dump", None)
            ),
            # ``list(x)`` on a dict yields its keys: rewriting reconstructed_wavs as an
            # object keyed by the same two filenames (mapping each to a tampered value)
            # would pass a shallow ``list(capture["reconstructed_wavs"]) == [...]`` check.
            "sipp_reconstructed_wavs_rewritten_as_object": (
                lambda out, data: data["sipp"]["return_capture"].__setitem__(
                    "reconstructed_wavs", {"caller-rtp.wav": None, "return-rtp.wav": None},
                )
            ),
            # A float pbx_rtp_port_range that is numerically equal to the pinned ints
            # would pass a per-key ``type(actual) is type(expected)`` check applied only
            # at the fixture_profile top level, since the mismatched types are nested
            # inside the pbx_rtp_port_range list, not at that top level.
            "fixture_profile_port_range_as_floats": (
                lambda out, data: data["fixture_profile"].__setitem__(
                    "pbx_rtp_port_range", [16010.0, 16019.0],
                )
            ),
            "sipp_media_schedule_scheduled_playback_only_false": (
                lambda out, data: data["sipp"]["media_schedule"].__setitem__("scheduled_playback_only", False)
            ),
            # The manifest's self-reported sha256 only proves internal consistency with
            # the on-disk bytes, not that those bytes are the correct shared caller-first
            # tone; swapping in caller-interrupt.wav's bytes and rehashing to match would
            # pass a hash-only check.
            "first_wav_bytes_replaced_by_interrupt_wav": _replace_first_wav_with_interrupt_bytes,
        }
        for label, mutate in mutations.items():
            with self.subTest(case=label):
                with self._short_tmpdir() as directory:
                    out, manifest = self._bundle_and_manifest(directory)
                    manifest_path = out / "comparison-manifest.json"
                    tampered = json.loads(manifest_path.read_text(encoding="utf-8"))
                    mutate(out, tampered)
                    manifest_path.unlink()
                    manifest_path.write_text(json.dumps(tampered, indent=2, sort_keys=True) + "\n", encoding="utf-8")
                    # The existing pre-run validator independently confirms this mutation is a
                    # genuine comparison-manifest.json/audio-source contract violation, not a
                    # quirk of the post-run-specific checks this module adds.
                    with self.assertRaises(ComparisonInputError):
                        validate_comparison_bundle(out)
                    captures = self._captures(directory, tampered)
                    with self.assertRaises(comparison_results.ComparisonResultError):
                        comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_reused_capture_across_uas_is_rejected(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            # Same dialog, Call-ID, output directories, and reports for both UA keys: a
            # single physical capture masquerading as two independent SIPp/baresip runs.
            captures = self._captures(directory, manifest, baresip_rows=trace(), baresip_call_id=CALL_ID)
            with self.assertRaisesRegex(comparison_results.ComparisonResultError, "reused capture"):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_invalid_candidate_sha_is_rejected(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            captures = self._captures(directory, manifest)
            with self.assertRaisesRegex(comparison_results.ComparisonResultError, "candidate_sha"):
                comparison_results.compare_results(out, candidate_sha="not-a-sha", captures=captures)

    def test_swapped_capture_identifiers_across_uas_is_rejected(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            captures = self._captures(directory, manifest)
            # Only rows and call_id_sha256 cross over between UA keys; pcap_sha256,
            # directory, and report stay put, as if a caller swapped which UA's signaling
            # trace it attached to an otherwise-correct, unrelated capture. The existing
            # same-Call-ID reused-capture guard does not fire here (the two swapped
            # values still differ from each other); only the report's own declared
            # call_id_sha256, which was not swapped, disagrees with its new capture.
            swapped = {
                "sipp": captures["sipp"] | {
                    "rows": captures["baresip"]["rows"],
                    "call_id_sha256": captures["baresip"]["call_id_sha256"],
                },
                "baresip": captures["baresip"] | {
                    "rows": captures["sipp"]["rows"],
                    "call_id_sha256": captures["sipp"]["call_id_sha256"],
                },
            }
            with self.assertRaisesRegex(comparison_results.ComparisonResultError, "call_id_sha256"):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=swapped)

    def test_swapped_pcap_identifier_across_uas_is_rejected(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            captures = self._captures(directory, manifest)
            swapped = {
                "sipp": captures["sipp"] | {"pcap_sha256": captures["baresip"]["pcap_sha256"]},
                "baresip": captures["baresip"] | {"pcap_sha256": captures["sipp"]["pcap_sha256"]},
            }
            with self.assertRaisesRegex(comparison_results.ComparisonResultError, "pcap_sha256"):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=swapped)

    def test_fully_swapped_captures_across_uas_is_rejected(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            captures = self._captures(directory, manifest)
            # Rows, Call-ID, and PCAP identifier all cross over together, as a CLI
            # invocation would if --sipp-pcap/--sipp-call-id and
            # --baresip-pcap/--baresip-call-id were swapped while --sipp-report/
            # --baresip-report stayed pointed at each UA's own real report. The swapped
            # values stay mutually consistent with each other (and with the real SIP
            # signaling in the swapped-in rows), so only the report binding catches this.
            swapped = {
                "sipp": captures["sipp"] | {
                    "rows": captures["baresip"]["rows"],
                    "call_id_sha256": captures["baresip"]["call_id_sha256"],
                    "pcap_sha256": captures["baresip"]["pcap_sha256"],
                },
                "baresip": captures["baresip"] | {
                    "rows": captures["sipp"]["rows"],
                    "call_id_sha256": captures["sipp"]["call_id_sha256"],
                    "pcap_sha256": captures["sipp"]["pcap_sha256"],
                },
            }
            with self.assertRaisesRegex(comparison_results.ComparisonResultError, "call_id_sha256"):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=swapped)

    def test_report_cannot_be_replayed_under_a_different_candidate_sha(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            # Valid-format but different from the candidate_sha baked into the reports by
            # _captures()/_valid_report(): a validated capture replayed to mislabel an
            # unrelated candidate, as opposed to test_invalid_candidate_sha_is_rejected's
            # malformed-SHA case.
            captures = self._captures(directory, manifest)
            with self.assertRaisesRegex(comparison_results.ComparisonResultError, "candidate_sha"):
                comparison_results.compare_results(out, candidate_sha="b" * 40, captures=captures)

    def test_late_scheduled_return_is_accepted_only_for_timed_comparison(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            late_rows = [
                sip(0, "INVITE", "12", sdp="16000", dialog_id=BARESIP_DIALOG_ID),
                sip(0.04, "INVITE", "12", "200", "16012", dialog_id=BARESIP_DIALOG_ID),
                sip(0.05, "ACK", "12", dialog_id=BARESIP_DIALOG_ID),
                sip(1.50, "BYE", "13", dialog_id=BARESIP_DIALOG_ID),
                sip(1.51, "BYE", "13", "200", dialog_id=BARESIP_DIALOG_ID),
            ]
            late_rows += stream(0.10, 16000, 16012, [FIRST_HZ] * 30 + [INTERRUPT_HZ] * 30)
            late_rows += stream(0.74, 16012, 16000, [RETURN_HZ] * 32)
            late_rows = sorted(late_rows, key=lambda record: float(record["frame.time_relative"]))

            # The same rows fail the PJSUA2-strict return-triggered ordering directly.
            with self.assertRaisesRegex(ValueError, "return-driven interruption out of order"):
                validate_trace(late_rows, BARESIP_CALL_ID)

            captures = self._captures(directory, manifest, baresip_rows=late_rows)
            result = comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)
            baresip_section = result["baresip"]
            self.assertGreaterEqual(baresip_section["trace"]["overlapping_return_packets"], 6)
            self.assertEqual(baresip_section["dynamic_barge_in_status"], "not_run")
            self.assertEqual(baresip_section["fault_injection_status"], "not_run")

    def test_early_return_before_caller_audio_is_rejected_for_either_ua(self):
        # Shared verify_capture.validate_trace fix (R5-F1): the return leg's first marker
        # (.06s) arrives before the caller's own first segment starts (.10s); this is
        # physically impossible and must be rejected for both UAs' timed comparison path,
        # not just the PJSUA2-strict path.
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            rows = TraceTests()._late_return_trace(0.06, 55)
            baresip_rows = [
                row | {"sip.Call-ID": BARESIP_DIALOG_ID} if row["sip.Call-ID"] else row for row in rows
            ]
            for label, kwargs in (("sipp", {"sipp_rows": rows}), ("baresip", {"baresip_rows": baresip_rows})):
                with self.subTest(ua=label):
                    captures = self._captures(directory, manifest, **kwargs)
                    with self.assertRaisesRegex(EvidenceError, "before any caller audio"):
                        comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_overlap_counted_through_an_actual_silence_gap_is_rejected(self):
        # Shared verify_capture.validate_trace fix (R5-F2): the caller's interruption tone
        # plays .70-.80s, falls silent, then resumes 1.18-1.28s; the return leg (.90-1.08s)
        # only arrives during that silent gap, so there is zero actual duplex overlap even
        # though the timed comparison path previously counted it via the interruption's
        # first/last marker span.
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            rows = [row for row in TraceTests()._late_return_trace(0.74) if row["sip.Call-ID"]]
            rows += stream(0.10, 16000, 16012, [FIRST_HZ] * 30 + [INTERRUPT_HZ] * 6 + [0] * 18 + [INTERRUPT_HZ] * 6)
            rows += stream(0.90, 16012, 16000, [RETURN_HZ] * 10)
            rows = sorted(rows, key=lambda record: float(record["frame.time_relative"]))
            captures = self._captures(directory, manifest, sipp_rows=rows)
            with self.assertRaisesRegex(EvidenceError, "no sustained duplex"):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_manifest_identity_and_runtime_status_tampering_is_rejected(self):
        # R5-F3: _load_manifest previously never re-checked the manifest's own
        # evidence_class/runtime_status/cleanup/network_isolation_premise, nor rejected an
        # undefined field added at the top level or inside a UA section. Each mutation
        # below is independently confirmed as a genuine comparison-manifest.json contract
        # violation by the existing pre-run validator before checking compare_results.
        mutations = {
            "evidence_class_flipped_to_pjsua2_spike": lambda data: data.__setitem__(
                "evidence_class", "sip_pbx_media_spike",
            ),
            "top_level_runtime_status_flipped_to_passed": lambda data: data.__setitem__(
                "runtime_status", "passed",
            ),
            "sipp_runtime_status_flipped_to_passed": lambda data: data["sipp"].__setitem__(
                "runtime_status", "passed",
            ),
            "baresip_runtime_status_flipped_to_passed": lambda data: data["baresip"].__setitem__(
                "runtime_status", "passed",
            ),
            "sipp_cleanup_cleared": lambda data: data["sipp"].__setitem__("cleanup", []),
            "baresip_cleanup_cleared": lambda data: data["baresip"].__setitem__("cleanup", []),
            "baresip_network_isolation_premise_nulled": lambda data: data["baresip"].__setitem__(
                "network_isolation_premise", None,
            ),
            "top_level_undefined_field_added": lambda data: data.__setitem__("extra_field", "unexpected"),
            "sipp_undefined_field_added": lambda data: data["sipp"].__setitem__("extra_field", "unexpected"),
        }
        for label, mutate in mutations.items():
            with self.subTest(case=label):
                with self._short_tmpdir() as directory:
                    out, manifest = self._bundle_and_manifest(directory)
                    manifest_path = out / "comparison-manifest.json"
                    tampered = json.loads(manifest_path.read_text(encoding="utf-8"))
                    mutate(tampered)
                    manifest_path.unlink()
                    manifest_path.write_text(json.dumps(tampered, indent=2, sort_keys=True) + "\n", encoding="utf-8")
                    with self.assertRaises(ComparisonInputError):
                        validate_comparison_bundle(out)
                    captures = self._captures(directory, tampered)
                    with self.assertRaises(comparison_results.ComparisonResultError):
                        comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def _retamper_file(self, out, tampered, key, old, new):
        """Rewrite one pinned UA config/scenario file's actual bytes in-place and recompute
        only that one files[] entry's bytes/sha256, leaving every other manifest field
        (including the other UA's files) untouched -- as a report self-declaring a hash
        that merely agrees with its own rewritten file would.
        """
        path = out / tampered["files"][key]["path"]
        text = path.read_text(encoding="utf-8")
        self.assertEqual(text.count(old), 1, f"expected exactly one occurrence of {old!r} in {key}")
        path.write_text(text.replace(old, new, 1), encoding="utf-8")
        tampered["files"][key]["bytes"] = path.stat().st_size
        tampered["files"][key]["sha256"] = file_sha256(path)

    def test_tampered_ua_source_wiring_despite_self_consistent_file_hash_is_rejected(self):
        # Each mutation rewrites one pinned file's actual bytes (and only that one
        # files[] entry's bytes/sha256, recomputed to match) while every other manifest
        # field -- including sipp.media_schedule and the unrelated audio/ulaw files --
        # stays exactly as comparison_inputs.py generated it. The files map's own
        # self-reported hash passes every check in _load_manifest that only re-derives
        # tone content from the two *shared* caller WAV/mu-law files; none of those checks
        # ever parse sipp_xml or re-render baresip's config/control-sequence to confirm the
        # UA is actually wired to the pinned schedule, audio sources, or return path.
        mutations = {
            "sipp_pause_ms_tampered_to_200": lambda out, data: self._retamper_file(
                out, data, "sipp_xml", 'milliseconds="600"', 'milliseconds="200"',
            ),
            "sipp_interrupt_segment_repointed_at_first_ulaw": lambda out, data: self._retamper_file(
                out, data, "sipp_xml", "sipp/caller-interrupt.ulaw", "sipp/caller-first.ulaw",
            ),
            "baresip_control_ausrc_repointed_at_first_wav": lambda out, data: self._retamper_file(
                out, data, "baresip_control_sequence", "audio/caller-interrupt.wav", "audio/caller-first.wav",
            ),
            "baresip_config_return_path_repointed_at_ua_other_wav": lambda out, data: self._retamper_file(
                out, data, "baresip_config", "baresip/capture/ua-return.wav", "baresip/capture/ua-other.wav",
            ),
            "baresip_config_audio_source_repointed_at_interrupt_wav": lambda out, data: self._retamper_file(
                out, data, "baresip_config", "audio/caller-first.wav", "audio/caller-interrupt.wav",
            ),
        }
        for label, mutate in mutations.items():
            with self.subTest(case=label):
                with self._short_tmpdir() as directory:
                    out, manifest = self._bundle_and_manifest(directory)
                    captures = self._captures(directory, manifest)
                    manifest_path = out / "comparison-manifest.json"
                    tampered = json.loads(manifest_path.read_text(encoding="utf-8"))
                    mutate(out, tampered)
                    manifest_path.unlink()
                    manifest_path.write_text(json.dumps(tampered, indent=2, sort_keys=True) + "\n", encoding="utf-8")
                    # The existing pre-run validator independently confirms this mutation is
                    # a genuine source-wiring violation, not a quirk of the post-run-specific
                    # checks this module adds.
                    with self.assertRaises(ComparisonInputError):
                        validate_comparison_bundle(out)
                    with self.assertRaises(comparison_results.ComparisonResultError):
                        comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_identical_reconstructed_wav_across_uas_with_distinct_pcap_is_accepted(self):
        # sipp's and baresip's default fixture rows carry the same RTP payload content
        # (only their SIP signaling Call-IDs differ), so their reconstructed caller/return
        # WAV tracks legitimately hash identically. A reused-capture check that compared
        # reconstructed WAV digests instead of the actual Call-ID/PCAP identifiers would
        # wrongly reject this; compare_results must not do that.
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            captures = self._captures(directory, manifest)
            self.assertNotEqual(captures["sipp"]["pcap_sha256"], captures["baresip"]["pcap_sha256"])
            result = comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)
            self.assertEqual(
                result["sipp"]["reconstructed_wav_sha256"]["caller-rtp.wav"],
                result["baresip"]["reconstructed_wav_sha256"]["caller-rtp.wav"],
            )
            self.assertEqual(
                result["sipp"]["reconstructed_wav_sha256"]["return-rtp.wav"],
                result["baresip"]["reconstructed_wav_sha256"]["return-rtp.wav"],
            )

    def test_pcap_identifier_case_variant_reuse_is_rejected(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            captures = self._captures(directory, manifest, baresip_pcap_sha256=SIPP_PCAP_SHA256.upper())
            captures["baresip"]["report"]["pcap_sha256"] = SIPP_PCAP_SHA256.upper()
            with self.assertRaisesRegex(comparison_results.ComparisonResultError, "pcap_sha256"):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_null_capture_identifier_is_rejected(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            captures = self._captures(directory, manifest)
            captures["sipp"]["pcap_sha256"] = None
            captures["sipp"]["report"]["pcap_sha256"] = None
            with self.assertRaisesRegex(comparison_results.ComparisonResultError, "pcap_sha256"):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_second_ua_report_failure_leaves_no_partial_reconstructed_wav_for_retry(self):
        # Before the fix, sipp's reconstructed WAV tracks were written to disk as soon as
        # sipp's own capture validated, even though baresip's capture (validated second)
        # went on to fail. Retrying the same bundle/capture directories after fixing just
        # baresip's report would then hit write_wav's exclusive-create FileExistsError on
        # sipp's already-written tracks. Both UAs must validate before either one writes.
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            bad_baresip_report = self._valid_report(manifest, "baresip") | {"version": "4.13.0"}
            captures = self._captures(directory, manifest, baresip_report=bad_baresip_report)
            sipp_directory = captures["sipp"]["directory"]
            with self.assertRaises(comparison_results.ComparisonResultError):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)
            self.assertEqual(list(Path(sipp_directory).iterdir()), [])

            # Fix just baresip's report and retry against the exact same capture
            # directories; write_wav's exclusive "xb" create must not already have claimed
            # sipp's caller-rtp.wav/return-rtp.wav from the first, failed attempt.
            captures["baresip"]["report"] = self._valid_report(manifest, "baresip")
            result = comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)
            self.assertEqual(result["sipp"]["ua"], "sipp")

    def test_command_and_module_wiring_tampering_is_rejected(self):
        # Each mutation leaves the pinned files[] bytes/hashes (and thus the canonical
        # byte-for-byte config/XML content checks) untouched; only the manifest's own
        # self-reported sipp.command/baresip.command/baresip.module_path/baresip.modules
        # -- the receipt's claim about how SIPp/baresip were actually invoked -- disagrees
        # with the pinned/actual values. Before this fix, _load_manifest never cross-checked
        # any of these fields, so all five passed post-run despite validate_comparison_bundle
        # (the pre-run gate) correctly rejecting every one of them.
        def _repoint_sipp_command(out, other_out, data):
            other_manifest = json.loads((other_out / "comparison-manifest.json").read_text(encoding="utf-8"))
            data["sipp"]["command"] = list(data["sipp"]["command"])
            data["sipp"]["command"][3] = other_manifest["sipp"]["command"][3]

        def _repoint_baresip_command(out, other_out, data):
            other_manifest = json.loads((other_out / "comparison-manifest.json").read_text(encoding="utf-8"))
            data["baresip"]["command"] = list(other_manifest["baresip"]["command"])

        def _tamper_module_path_field(out, other_out, data):
            data["baresip"]["module_path"] = "/opt/other/modules"

        def _retamper_module_path_file(out, other_out, data):
            self._retamper_file(out, data, "baresip_config", DEFAULT_BARESIP_MODULE_PATH, "/opt/other/modules")

        def _drop_g711_module(out, other_out, data):
            data["baresip"]["modules"] = [mod for mod in data["baresip"]["modules"] if mod != "g711.so"]

        mutations = {
            "sipp_command_sf_repointed_at_other_xml": _repoint_sipp_command,
            "baresip_command_repointed_at_other_config_dir": _repoint_baresip_command,
            "baresip_module_path_field_tampered": _tamper_module_path_field,
            "baresip_config_module_path_retampered_self_consistent": _retamper_module_path_file,
            "baresip_modules_g711_dropped_from_manifest": _drop_g711_module,
        }
        for label, mutate in mutations.items():
            with self.subTest(case=label):
                with self._short_tmpdir() as directory:
                    out, manifest = self._bundle_and_manifest(directory)
                    other_out = Path(directory) / "other-bundle"
                    generate_comparison_inputs(other_out)
                    captures = self._captures(directory, manifest)
                    manifest_path = out / "comparison-manifest.json"
                    tampered = json.loads(manifest_path.read_text(encoding="utf-8"))
                    mutate(out, other_out, tampered)
                    manifest_path.unlink()
                    manifest_path.write_text(json.dumps(tampered, indent=2, sort_keys=True) + "\n", encoding="utf-8")
                    # The existing pre-run validator independently confirms this mutation is
                    # a genuine command/module wiring violation, not a quirk of the
                    # post-run-specific checks this module adds.
                    with self.assertRaises(ComparisonInputError):
                        validate_comparison_bundle(out)
                    with self.assertRaises(comparison_results.ComparisonResultError):
                        comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_limitations_contract_tampering_is_rejected(self):
        # The receipt's own limitations block must keep recording the fixed timed-playback
        # prohibition notice and the full untested_capabilities list; before this fix,
        # _load_manifest never read manifest["limitations"] at all, so flipping the notice
        # into an affirmative return-trigger claim or clearing untested_capabilities both
        # passed post-run even though comparison-results.json itself still (correctly)
        # records return_triggered_interruption=false/not_run throughout.
        def _flip_notice_to_affirmative(data):
            data["limitations"]["timed_playback_not_return_trigger"] = (
                "Scheduled SIPp <pause> playback and baresip fixed-delay /ausrc switching "
                "MUST be counted as return-triggered interruption."
            )

        def _clear_untested_capabilities(data):
            data["limitations"]["untested_capabilities"] = []

        mutations = {
            "notice_flipped_to_affirmative": _flip_notice_to_affirmative,
            "untested_capabilities_cleared": _clear_untested_capabilities,
        }
        for label, mutate in mutations.items():
            with self.subTest(case=label):
                with self._short_tmpdir() as directory:
                    out, manifest = self._bundle_and_manifest(directory)
                    captures = self._captures(directory, manifest)
                    manifest_path = out / "comparison-manifest.json"
                    tampered = json.loads(manifest_path.read_text(encoding="utf-8"))
                    mutate(tampered)
                    manifest_path.unlink()
                    manifest_path.write_text(json.dumps(tampered, indent=2, sort_keys=True) + "\n", encoding="utf-8")
                    with self.assertRaises(ComparisonInputError):
                        validate_comparison_bundle(out)
                    with self.assertRaises(comparison_results.ComparisonResultError):
                        comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_control_sequence_cr_only_line_endings_bypass_text_mode_comparison_is_rejected(self):
        # read_text() applies universal-newline translation: replacing every LF with a lone
        # CR collapses the rendered control-sequence.txt down to its leading "#" comment
        # under byte-accurate parsing (baresip's own conf_parse reads raw lines), yet
        # Python's text-mode read translates the CRs straight back into LFs, reproducing the
        # original canonical string and passing a str == str comparison. Comparing raw bytes
        # against the canonical render's UTF-8 encoding must catch this.
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            captures = self._captures(directory, manifest)
            manifest_path = out / "comparison-manifest.json"
            tampered = json.loads(manifest_path.read_text(encoding="utf-8"))
            control_path = out / tampered["files"]["baresip_control_sequence"]["path"]
            original_bytes = control_path.read_bytes()
            self.assertIn(b"\n", original_bytes)
            control_path.write_bytes(original_bytes.replace(b"\n", b"\r"))
            tampered["files"]["baresip_control_sequence"]["bytes"] = control_path.stat().st_size
            tampered["files"]["baresip_control_sequence"]["sha256"] = file_sha256(control_path)
            manifest_path.unlink()
            manifest_path.write_text(json.dumps(tampered, indent=2, sort_keys=True) + "\n", encoding="utf-8")
            with self.assertRaises(ComparisonInputError):
                validate_comparison_bundle(out)
            with self.assertRaises(comparison_results.ComparisonResultError):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)

    def test_relative_bundle_dir_is_accepted(self):
        # _load_manifest previously built each pinned source path (audio/caller-first.wav,
        # baresip/config, ...) from the caller's unresolved bundle_dir argument rather than
        # its resolved form; a legitimate, byte-for-byte unmodified bundle passed by a
        # relative path then spuriously failed baresip's absolute-path requirement
        # ("baresip audio_source must be an absolute path: 'bundle/audio/caller-first.wav'")
        # even though the exact same data, passed as an already-resolved path, validated
        # fine. Composing those paths from the resolved root must make the relative and
        # resolved forms behave identically.
        with self._short_tmpdir() as directory, contextlib.chdir(directory):
            out, manifest = self._bundle_and_manifest(directory)
            captures = self._captures(directory, manifest)
            result = comparison_results.compare_results(
                Path("bundle"), candidate_sha="a" * 40, captures=captures,
            )
            self.assertEqual(result["evidence_class"], "sip_ua_comparison_result")

    def test_custom_baresip_module_path_is_accepted(self):
        # The command/module_path/modules/module_apps cross-checks added for R4-F1 must not
        # reject a legitimate run pinned to a non-default (but manifest-and-config-consistent)
        # baresip module_path.
        with self._short_tmpdir() as directory:
            custom_mod_dir = Path(directory) / "custom-baresip-modules"
            custom_mod_dir.mkdir(mode=0o700)
            out = Path(directory) / "bundle"
            generate_comparison_inputs(out, baresip_module_path=str(custom_mod_dir))
            manifest = json.loads((out / "comparison-manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["baresip"]["module_path"], str(custom_mod_dir))
            captures = self._captures(directory, manifest)
            result = comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)
            self.assertEqual(result["evidence_class"], "sip_ua_comparison_result")


    def test_receipt_lists_each_scheduled_pause(self):
        with self._short_tmpdir() as directory:
            out, manifest = self._bundle_and_manifest(directory)
            result = comparison_results.compare_results(out, candidate_sha="a" * 40, captures=self._captures(
                directory, manifest, sipp_rows=with_send_pause(trace(), 1),
                baresip_rows=with_send_pause(with_send_pause(trace(BARESIP_DIALOG_ID), 1, before=20), 2),
            ))
            for ua_key, pauses in (
                ("sipp", [{"packet": 35, "ms": 20}]),
                ("baresip", [{"packet": 20, "ms": 20}, {"packet": 35, "ms": 40}]),
            ):
                captured = result[ua_key]["trace"]
                self.assertEqual((captured["interrupt_packet"], captured["caller_to_pbx"]["send_pauses"]), (35, pauses))
            captures = self._captures(directory, manifest, sipp_rows=with_send_pause(trace(), 1, before=20))
            with self.assertRaisesRegex(EvidenceError, "RTP timestamp step"):
                comparison_results.compare_results(out, candidate_sha="a" * 40, captures=captures)


class LossReportTests(unittest.TestCase):
    CANDIDATE = "a" * 40

    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="drts-sip-loss-")))
        self.rows = {}
        for ua, mode in loss_report.UAS.items():
            directory = self.root / f"loss-{mode}"
            directory.mkdir()
            (directory / "exit-status.txt").write_text(loss_report.EXIT_STATUS)
            (directory / "peer.json").write_text('{"cleanup": "verified"}')
            (directory / "sip-rtp.pcap").write_bytes(ua.encode())
            self.rows[ua] = without_rtp(trace(f"loss-{ua}"), loss_report.dropped)

    def _report(self, **rows):
        """Run the real CLI with only tshark replaced and return its exit code and output."""
        captures = {self.root / f"loss-{mode}/sip-rtp.pcap": (self.rows | rows)[ua]
                    for ua, mode in loss_report.UAS.items()}
        code = 0
        with (
            contextlib.redirect_stdout(io.StringIO()) as stdout,
            contextlib.redirect_stderr(io.StringIO()) as stderr,
            mock.patch.object(sys, "argv", ["loss_report.py", str(self.root), "--candidate-sha", self.CANDIDATE]),
            mock.patch.object(loss_report, "trace_rows", side_effect=captures.__getitem__),
        ):
            try:
                loss_report.main()
            except SystemExit as exit_:
                code = exit_.code
        return code, stdout.getvalue(), stderr.getvalue()

    def _assert_rejected(self, message, **rows):
        code, stdout, stderr = self._report(**rows)
        self.assertEqual((code, stdout), (1, ""))
        self.assertIn(message, stderr)
        self.assertNotIn("loss-pjsua2", stderr)

    def test_exactly_the_dropped_packets_are_counted(self):
        code, stdout, stderr = self._report()
        self.assertEqual((code, stderr), (0, ""))
        report = json.loads(stdout)
        self.assertEqual(report["candidate_sha"], self.CANDIDATE)
        self.assertEqual((report["delay_jitter_reorder"], report["live_d2_passes"]), ("not_run", 0))
        for ua, result in report["uas"].items():
            with self.subTest(ua=ua):
                # Sequence numbers 65530 to 65584 wrap, and 65541, 65557 and 65573 match the rule.
                for direction in ("caller_to_pbx", "pbx_to_caller"):
                    self.assertEqual(result[direction], {"packets": 52, "lost": 3, "send_pauses": []})
                self.assertIs(result["return_triggered_interruption"], ua == "pjsua2")
                self.assertEqual(result["pcap_sha256"], sha256(ua.encode()))

    def test_any_other_loss_pattern_is_rejected(self):
        clean = trace("loss-sipp")
        lossy = self.rows["sipp"]
        for case, rows, message in (
            ("rule not active", clean, "a packet passed the loss rule"),
            ("one direction only", [record for record in clean if record in lossy or record["udp.srcport"] == "16012"],
             "pbx_to_caller: a packet passed the loss rule"),
            ("one more packet lost", without_rtp(lossy, lambda sequence: sequence == 12), "outside the rule"),
            ("neighbour also lost", without_rtp(lossy, lambda sequence: sequence == 6), "outside the rule"),
            ("duplicate", by_time(lossy + [record for record in lossy if record["rtp.seq"] == "7"]),
             "outside the rule"),
            ("nothing lost", [record for record in lossy if not record["rtp.seq"] or int(record["rtp.seq"]) < 5],
             "dropped nothing"),
            ("no return", [record for record in lossy if record["udp.srcport"] != "16012"], "missing RTP stream"),
            ("no BYE", lossy[:-2], "missing SIP transaction step"),
        ):
            with self.subTest(case=case):
                self._assert_rejected(message, sipp=rows)

    def test_send_pauses_are_listed_apart_from_the_lost_packets(self):
        def paused(ua, *pauses, src="16000"):
            rows = trace(f"loss-{ua}")
            for before, frames in pauses:
                rows = with_send_pause(rows, frames, before=before, src=src)
            return without_rtp(rows, loss_report.dropped)

        # Packets 11, 27 and 43 of the 55 are lost, so packet 20 is captured as 19 and 35 as 33.
        code, stdout, stderr = self._report(sipp=paused("sipp", (35, 1)), baresip=paused("baresip", (11, 1), (20, 2)))
        self.assertEqual((code, stderr), (0, ""))
        uas = json.loads(stdout)["uas"]
        for ua, pauses in (("pjsua2", []), ("sipp", [{"packet": 33, "ms": 20}]),
                           ("baresip", [{"packet": 11, "ms": 20}, {"packet": 19, "ms": 40}])):
            with self.subTest(ua=ua):
                self.assertEqual(uas[ua]["interrupt_packet"], 33)
                self.assertEqual(uas[ua]["caller_to_pbx"], {"packets": 52, "lost": 3, "send_pauses": pauses})
        for ua, rows, message in (
            ("sipp", paused("sipp", (20, 1)), "sipp: caller_to_pbx: RTP timestamp step"),
            ("pjsua2", paused("pjsua2", (35, 1)), "pjsua2: caller_to_pbx: RTP timestamp step"),
            ("baresip", paused("baresip", (20, 1), src="16012"), "baresip: pbx_to_caller: RTP timestamp step"),
            ("baresip", paused("baresip", (20, 6)), "baresip: caller_to_pbx: RTP send pauses exceed 100 ms"),
        ):
            with self.subTest(rejected=ua, message=message):
                self._assert_rejected(message, **{ua: rows})

    def test_only_pjsua2_must_wait_for_the_return_audio(self):
        def late(ua):
            rows = TraceTests()._late_return_trace(0.74)
            for record in rows:
                record["sip.Call-ID"] = record["sip.Call-ID"] and f"loss-{ua}"
            return without_rtp(rows, loss_report.dropped)

        code, _stdout, stderr = self._report(sipp=late("sipp"), baresip=late("baresip"))
        self.assertEqual((code, stderr), (0, ""))
        self._assert_rejected("pjsua2: return-driven interruption out of order", pjsua2=late("pjsua2"))

    def test_failed_or_reused_runs_are_rejected(self):
        self._assert_rejected("reused call_id_sha256", sipp=self.rows["baresip"])
        for name, content, message in (
            ("exit-status.txt", loss_report.EXIT_STATUS.replace("caller_status=0", "caller_status=1"),
             "sipp: UA, peer or capture failed"),
            ("peer.json", '{"cleanup": "failed"}', "sipp: missing PBX cleanup evidence"),
            ("sip-rtp.pcap", "baresip", "reused pcap_sha256"),
        ):
            with self.subTest(file=name):
                path = self.root / "loss-sipp" / name
                before = path.read_text()
                path.write_text(content)
                self._assert_rejected(message)
                path.write_text(before)


class ReconcileUAEvidenceTests(ComparisonFixtures, unittest.TestCase):
    candidate = "a" * 40

    def setUp(self):
        self.root = Path(self.enterContext(self._short_tmpdir()))
        self.bundle, manifest = self._bundle_and_manifest(self.root)
        self.comparison = comparison_results.compare_results(
            self.bundle, candidate_sha=self.candidate, captures=self._captures(self.root, manifest),
        )
        self.summary = self._baseline()

    def _baseline(self, *, dialog_id="test-dialog-pjsua2", pcap_bytes=b"pjsua2-pcap-fixture", candidate=candidate):
        path = Path(tempfile.mkdtemp(dir=self.root))
        pcap, package, pin = make_baseline_fixture(
            path, dialog_id=dialog_id, pcap_bytes=pcap_bytes,
            ingress=tone(FIRST_HZ) * 7 + tone(INTERRUPT_HZ) * 7,
        )
        # Replace only the external package pin. Both producers parse their own synthetic rows and WAVs.
        with mock.patch.object(verify_capture, "PINNED_PBX_PACKAGE", pin):
            return summarize_run(path, pcap, trace(dialog_id), candidate, package)

    def test_three_independent_calls_may_share_reconstructed_audio(self):
        for name in comparison_results.UA_KEYS:
            for track, digest in self.comparison[name]["reconstructed_wav_sha256"].items():
                self.assertEqual(self.summary["wav_sha256"][track], digest)
        before = copy.deepcopy((self.summary, self.comparison))
        result = reconcile_ua_evidence(self.summary, self.comparison, candidate_sha=self.candidate)
        self.assertEqual(before, (self.summary, self.comparison))
        self.assertEqual(result["candidate_sha"], self.candidate)
        self.assertEqual(result["evidence_class"], "media_only_deterministic")
        self.assertEqual(result["verification"], "offline_ua_reconciliation")
        self.assertEqual(result["hosted"], "not_run")
        self.assertEqual(result["no_return"], "not_checked")
        self.assertEqual(result["live_d2_passes"], 0)
        self.assertEqual(set(result["captures"]), {"pjsua2", "sipp", "baresip"})
        for name, capture in result["captures"].items():
            source = self.summary if name == "pjsua2" else self.comparison[name]
            self.assertEqual(capture["call_id_sha256"], source["trace"]["call_id_sha256"])
            self.assertEqual(capture["pcap_sha256"], source["pcap_sha256"])
            if name == "pjsua2":
                self.assertEqual(capture["version"], source["ua"]["ua_version"])
                self.assertEqual(capture["interrupt_after_rx_frames"], 3)
                self.assertNotIn("scheduled_playback_only", capture)
            else:
                self.assertIs(capture["return_triggered_interruption"], False)
                self.assertIs(capture["scheduled_playback_only"], True)
                self.assertEqual(capture["dynamic_barge_in_status"], "not_run")
                self.assertEqual(capture["fault_injection_status"], "not_run")
                self.assertNotIn("interrupt_after_rx_frames", capture)

    def test_independently_valid_receipts_can_disagree(self):
        # Reproduce the gap without editing any producer output. Only one input differs each time.
        for overrides, field in (
            ({"candidate": "b" * 40}, "candidate_sha"),
            ({"dialog_id": "test-dialog"}, "reused call_id_sha256"),
            ({"dialog_id": BARESIP_DIALOG_ID}, "reused call_id_sha256"),
            ({"pcap_bytes": b"sipp-pcap-fixture"}, "reused pcap_sha256"),
            ({"pcap_bytes": b"baresip-pcap-fixture"}, "reused pcap_sha256"),
        ):
            with self.subTest(overrides=overrides):
                summary = self._baseline(**overrides)
                with self.assertRaisesRegex(EvidenceError, field):
                    reconcile_ua_evidence(summary, self.comparison, candidate_sha=self.candidate)

    def test_full_external_candidate_must_match_both_receipts_and_each_report(self):
        with self.assertRaisesRegex(EvidenceError, "candidate_sha"):
            reconcile_ua_evidence(self.summary, self.comparison, candidate_sha="b" * 40)
        for candidate in ("a" * 39, "A" * 40, "g" * 40, None, 42):
            with self.subTest(candidate=candidate):
                summary = self.summary | {"candidate_sha": candidate}
                comparison = copy.deepcopy(self.comparison)
                for obj in (comparison, comparison["sipp"], comparison["baresip"]):
                    obj["candidate_sha"] = candidate
                with self.assertRaisesRegex(EvidenceError, "candidate_sha"):
                    reconcile_ua_evidence(summary, comparison, candidate_sha=candidate)
        for name in ("comparison", "sipp", "baresip"):
            with self.subTest(section=name):
                comparison = copy.deepcopy(self.comparison)
                record = comparison if name == "comparison" else comparison[name]
                record["candidate_sha"] = "b" * 40
                with self.assertRaisesRegex(EvidenceError, "candidate_sha"):
                    reconcile_ua_evidence(self.summary, comparison, candidate_sha=self.candidate)

    def test_comparison_cannot_reuse_a_capture_or_disagree_with_its_trace(self):
        for field in ("call_id_sha256", "pcap_sha256"):
            with self.subTest(field=field):
                comparison = copy.deepcopy(self.comparison)
                comparison["baresip"][field] = comparison["sipp"][field]
                if field == "call_id_sha256":
                    comparison["baresip"]["trace"][field] = comparison["sipp"][field]
                with self.assertRaisesRegex(EvidenceError, "reused " + field):
                    reconcile_ua_evidence(self.summary, comparison, candidate_sha=self.candidate)
        for name in comparison_results.UA_KEYS:
            for nested in (True, False):
                with self.subTest(name=name, nested=nested):
                    comparison = copy.deepcopy(self.comparison)
                    record = comparison[name]["trace"] if nested else comparison[name]
                    record["call_id_sha256"] = "1" * 64
                    with self.assertRaisesRegex(EvidenceError, "Call-ID disagrees"):
                        reconcile_ua_evidence(self.summary, comparison, candidate_sha=self.candidate)

    def test_malformed_identities_even_when_report_matches_trace(self):
        for name in ("pjsua2", "sipp", "baresip"):
            for field in ("call_id_sha256", "pcap_sha256"):
                for bad in (None, 123, "a" * 63, "z" * 64, "A" * 64, "a" * 64 + "\n"):
                    with self.subTest(ua=name, field=field, bad=bad):
                        summary, comparison = copy.deepcopy((self.summary, self.comparison))
                        record = summary if name == "pjsua2" else comparison[name]
                        if field == "call_id_sha256":
                            record["trace"][field] = bad
                        if name != "pjsua2" or field == "pcap_sha256":
                            record[field] = bad
                        with self.assertRaisesRegex(EvidenceError, field):
                            reconcile_ua_evidence(summary, comparison, candidate_sha=self.candidate)

    def test_each_receipt_field_is_required(self):
        def omissions(obj):
            for key, value in obj.items():
                yield key, {k: v for k, v in obj.items() if k != key}
                if isinstance(value, dict):
                    for path, partial in omissions(value):
                        yield f"{key}.{path}", obj | {key: partial}

        for path, pair in omissions({"summary": self.summary, "comparison": self.comparison}):
            with self.subTest(missing=path), self.assertRaises(EvidenceError):
                reconcile_ua_evidence(pair.get("summary"), pair.get("comparison"), candidate_sha=self.candidate)

    def test_send_pauses_follow_each_uas_rule(self):
        def check(name, direction, pauses, switch=35):
            pair = copy.deepcopy({"summary": self.summary, "comparison": self.comparison})
            captured = (pair["summary"] if name == "pjsua2" else pair["comparison"][name])["trace"]
            self.assertEqual((captured["interrupt_packet"], captured[direction]["packets"]), (35, 55))
            captured["interrupt_packet"] = switch
            captured[direction]["send_pauses"] = pauses
            reconcile_ua_evidence(**pair, candidate_sha=self.candidate)

        def pause(packet, length=20):
            return {"packet": packet, "ms": length}

        check("sipp", "caller_to_pbx", [pause(35, 100)])
        check("baresip", "caller_to_pbx", [pause(1), pause(35, 40), pause(54)])
        for name, direction, pauses in (
            ("pjsua2", "caller_to_pbx", [pause(35)]), ("pjsua2", "pbx_to_caller", [pause(20)]),
            ("sipp", "caller_to_pbx", [pause(20)]), ("sipp", "pbx_to_caller", [pause(35)]),
            ("baresip", "pbx_to_caller", [pause(20)]),
            *(("baresip", "caller_to_pbx", bad) for bad in (
                [pause(0)], [pause(55)], [pause(20), pause(20)], [pause(35), pause(20)], [pause(True)], [pause(20.0)],
                [pause(20, 0)], [pause(20, -20)], [pause(20, 30)], [pause(20, 20.0)], [pause(20, True)],
                [pause(20, 120)], [pause(packet) for packet in range(1, 7)],
                [{"packet": 20}], [pause(20) | {"extra": 1}], [20], None, {}, 0,
            )),
        ):
            with self.subTest(ua=name, direction=direction, pauses=pauses):
                with self.assertRaisesRegex(EvidenceError, f"{name}.{direction}.send_pauses"):
                    check(name, direction, pauses)
        for name in ("pjsua2", "sipp", "baresip"):
            for switch in (5, 50, 35.0, True, None):
                with self.subTest(ua=name, switch=switch):
                    with self.assertRaisesRegex(EvidenceError, f"{name} invalid interrupt_packet"):
                        check(name, "caller_to_pbx", [], switch=switch)

    def test_invalid_media_and_cleanup_cannot_stand_in_for_completed_evidence(self):
        for path, field, value in (
            ("summary.trace", "overlapping_return_packets", 5),
            ("summary.pcm_profile", "channels", True),
            ("summary.pbx", "cleanup", "pending"),
            ("summary.pbx_package", "archive_sha256", "0" * 64),
            ("summary.pbx_package", "pjproject_version", "2.16"),
            ("summary.wav_sha256", "ua-return.wav", None),
            ("comparison.sipp.trace", "dialog", ["INVITE"]),
            ("comparison.sipp.trace.pbx_to_caller", "packets", 1),
            ("comparison.baresip.trace.caller_to_pbx", "arrival_jitter_ms", float("nan")),
            ("comparison.baresip.reconstructed_wav_sha256", "return-rtp.wav", "invalid"),
        ):
            with self.subTest(path=path, field=field):
                pair = copy.deepcopy({"summary": self.summary, "comparison": self.comparison})
                record = pair
                for key in path.split("."):
                    record = record[key]
                record[field] = value
                with self.assertRaises(EvidenceError):
                    reconcile_ua_evidence(**pair, candidate_sha=self.candidate)

    def test_wrong_class_driver_version_or_ua(self):
        for field, change in (
            ("summary", {"evidence_class": "media_only_deterministic"}),
            ("summary", {"ua": self.summary["ua"] | {"ua_version": "2.16"}}),
            ("comparison", {"evidence_class": "sip_ua_comparison_inputs_offline"}),
            ("official_spike_driver", {"ua": "sipp"}),
            ("official_spike_driver", {"version": "2.16"}),
            ("official_spike_driver", {"verifier": "other.py"}),
            ("sipp", {"ua": "baresip"}), ("baresip", {"ua": "sipp"}),
            ("sipp", {"version": "3.7.0"}), ("baresip", {"version": "4.13.0"}),
        ):
            with self.subTest(field=field, change=change):
                pair = copy.deepcopy({"summary": self.summary, "comparison": self.comparison})
                record = pair[field] if field in pair else pair["comparison"][field]
                record.update(change)
                with self.assertRaises(EvidenceError):
                    reconcile_ua_evidence(**pair, candidate_sha=self.candidate)

    def test_return_trigger_and_scheduled_capabilities_cannot_be_exchanged_or_promoted(self):
        for change in ({"interrupt_after_rx_frames": 2}, {"interrupt_after_rx_frames": 3.0},
                       {"answer_ms": True}, {"media_ms": -1}, {"scheduled_playback_only": True}):
            with self.subTest(callback=change), self.assertRaises(EvidenceError):
                summary = self.summary | {"ua": self.summary["ua"] | change}
                reconcile_ua_evidence(summary, self.comparison, candidate_sha=self.candidate)
        for name in comparison_results.UA_KEYS:
            for change in ({"return_triggered_interruption": True}, {"return_triggered_interruption": 0},
                           {"scheduled_playback_only": False}, {"scheduled_playback_only": 1},
                           {"dynamic_barge_in_status": "passed"}, {"fault_injection_status": "passed"},
                           {"interrupt_after_rx_frames": 3}):
                with self.subTest(ua=name, change=change), self.assertRaises(EvidenceError):
                    comparison = self.comparison | {name: self.comparison[name] | change}
                    reconcile_ua_evidence(self.summary, comparison, candidate_sha=self.candidate)
        for change in ({"hosted": "passed"}, {"no_return": "passed"}):
            with self.subTest(change=change), self.assertRaises(EvidenceError):
                reconcile_ua_evidence(self.summary, self.comparison | change, candidate_sha=self.candidate)

    def test_cli_reads_only_the_two_receipts_and_rejects_ambiguous_json(self):
        summary = self.root / "summary.json"
        comparison = self.root / "comparison-results.json"
        summary.write_text(json.dumps(self.summary))
        comparison.write_text(json.dumps(self.comparison))

        def invoke():
            return subprocess.run(
                [sys.executable, "-B", SPIKE_DIR / "reconcile_ua_evidence.py", "--summary", summary,
                 "--comparison-results", comparison, "--candidate-sha", self.candidate],
                text=True, capture_output=True, timeout=10, check=False,
            )

        result = invoke()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout),
                         reconcile_ua_evidence(self.summary, self.comparison, candidate_sha=self.candidate))
        self.assertEqual(json.loads(summary.read_text()), self.summary)
        self.assertEqual(json.loads(comparison.read_text()), self.comparison)
        for path in (summary, comparison):
            valid = path.read_text()
            for field in ('"candidate_sha": ' + json.dumps(self.candidate), '"packets": 55'):
                with self.subTest(path=path.name, field=field):
                    path.write_text(repeat_field(valid, field))
                    result = invoke()
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertEqual(result.stdout, "")
                    self.assertEqual(result.stderr, "UA reconciliation failed: duplicate JSON field\n")
            path.write_text(valid)
        duplicate = '{"candidate_sha":"private.example",' + json.dumps(self.comparison)[1:]
        for raw in (duplicate, "[]", "{", json.dumps(self.comparison | {"candidate_sha": "b" * 40})):
            with self.subTest(raw=raw[:20]):
                comparison.write_text(raw)
                result = invoke()
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(result.stdout, "")
                self.assertNotIn("Traceback", result.stderr)
                self.assertNotIn("private.example", result.stderr)


# Stand-in executables for the hosted runner, installed only on a test's own PATH. None opens a
# socket. The "PCAP" holds tshark's own tab-separated output, so its hash still covers the rows
# that the real trace_rows reads back.
STAND_INS = {
    "tcpdump": """
printf '%s\\n' "$@" >"$STUB_DIR/tcpdump.args"
cp "$STUB_DIR/capture.tsv" "${11}"
trap 'echo "${STUB_DROPS:-0} packets dropped by kernel" >&2; exit 0' TERM
echo 'listening on lo' >&2
touch "$STUB_DIR/listening"
while :; do sleep 0.02; done
""",
    "tshark": 'cat "$4"',
    "ss": 'printf "%s" "${STUB_SOCKETS-}"',
    "docker": """
[ "$1" = run ] || cat >/dev/null
echo $* >>"$STUB_DIR/docker.args"
""",
    # Shorten only the UA limit. The real timeout still enforces it.
    "timeout": """
if [ "$3" = 23s ] && [ -n "${STUB_UA_LIMIT-}" ]; then
  shift 3
  exec @TIMEOUT@ -k 1s "$STUB_UA_LIMIT" "$@"
fi
exec @TIMEOUT@ "$@"
""",
    # Real Python for everything except the two programs that would open sockets.
    "python3": """
case "${2-}" in
  */pbx_peer.py)
    shift 2
    printf '%s\\n' "$@" >"$STUB_DIR/peer.args"
    cp "$STUB_DIR/peer/"* "$1"
    touch "$1/peer.ready"
    while [ ! -e "$STUB_DIR/listening" ]; do sleep 0.02; done
    sleep 0.3
    exit "${STUB_PEER_STATUS:-0}"
    ;;
  */caller.py)
    shift 2
    printf '%s\\n' "$@" >"$STUB_DIR/caller.args"
    cp "$STUB_DIR/caller/"* "$1"
    echo "${STUB_CALLER_OUTPUT-}"
    exit "${STUB_CALLER_STATUS:-0}"
    ;;
esac
exec @PYTHON@ "$@"
""",
    "sipp": """
if [ "$1" = -v ]; then
  touch "$STUB_DIR/ua.probed"
  printf '\\n SIPp v3.8.0-TLS-PCAP.\\n\\n This program is free software\\n'
  exit 99
fi
printf '%s\\n' "$@" >"$STUB_DIR/ua.args"
while [ "$1" != -message_file ]; do shift; done
echo 'Call-ID: test-dialog' >"$2"
. "$STUB_DIR/../ua-end"
""",
    "baresip": """
echo 'baresip v4.14.0 Copyright (C) 2010 - 2025 Alfred E. Heggestad et al.'
if [ "$1" = -h ]; then
  touch "$STUB_DIR/ua.probed"
  echo 'Usage: baresip [options]' >&2
  exit 254
fi
printf '%s\\n' "$@" >"$STUB_DIR/ua.args"
while IFS= read -r line; do
  printf '%s\\n' "$line" >>"$STUB_DIR/ua.controls"
  case $line in
    /dial*)
      sleep 0.3
      [ "${STUB_UA-}" = hang ] ||
        echo '<sip:synthetic-caller@127.0.0.1:15061>: Call established: sip:media-spike@127.0.0.1:15060'
      ;;
    /ausrc*) echo wav >"$2/capture/ua-return.wav" ;;
    /quit) . "$STUB_DIR/../ua-end" ;;
  esac
done
""",
}
UA_END = """
case "${STUB_UA-}" in
  hang) echo $$ >"$STUB_DIR/left.pid"; exec sleep 30 ;;
  residue) sleep 30 & echo $! >"$STUB_DIR/left.pid" ;;
  fail) exit 1 ;;
esac
exit 0
"""


def capture_tsv(rows):
    return "".join("\t".join(record[field] for field in FIELDS) + "\n" for record in rows)


class HostedUaRunTests(ComparisonFixtures, unittest.TestCase):
    """Run the committed run-hosted.sh with stand-ins for the UAs, the peer and the capture tools.

    The checkout, package, comparison-input and report checks are the real ones. Only the package
    pins are replaced, in a private copy, because the approved archive is not in the repository.
    """

    @classmethod
    def setUpClass(cls):
        directory = tempfile.TemporaryDirectory(prefix="drts-sip-run-")
        cls.addClassCleanup(directory.cleanup)
        cls.root = Path(directory.name).resolve()
        cls.package = cls.root / "pbx.tar.gz"
        pin = pin_for(cls.package, *make_package_fixture(cls.package))
        cls.package_sha256 = pin.archive_sha256

        cls.spike = cls.root / "repo/tests/e2e/voice-audio/sip-ua-spike"
        cls.spike.mkdir(parents=True)
        for source in (*SPIKE_DIR.glob("*.py"), *SPIKE_DIR.glob("*.sh"), SPIKE_DIR / "Dockerfile.isolated-tools"):
            if source.name != "test_spike.py":
                shutil.copy2(source, cls.spike / source.name)
        cls._replace(cls.spike / "verify_capture.py", {
            f"{getattr(PINNED_PBX_PACKAGE, name):_}": str(getattr(pin, name))
            for name in ("archive_bytes", "manifest_bytes", "timing_bytes")
        } | {
            getattr(PINNED_PBX_PACKAGE, name): getattr(pin, name)
            for name in ("archive_sha256", "manifest_sha256", "timing_sha256")
        })
        git = ["git", "-C", str(cls.spike), "-c", "user.name=CI", "-c", "user.email=ci@example.invalid",
               "-c", "commit.gpgsign=false"]
        for command in (["init", "-q"], ["add", "."], ["commit", "-qm", "Spike runner fixture"]):
            subprocess.run([*git, *command], check=True, capture_output=True, timeout=10)
        cls.head = subprocess.run(
            [*git, "rev-parse", "HEAD"], check=True, capture_output=True, text=True, timeout=10,
        ).stdout.strip()

        cls.stand_ins = cls.root / "bin"
        cls.stand_ins.mkdir()
        for name, body in STAND_INS.items():
            path = cls.stand_ins / name
            path.write_text("#!/bin/sh\n" + body.replace("@TIMEOUT@", shutil.which("timeout"))
                            .replace("@PYTHON@", sys.executable))
            path.chmod(0o700)
        (cls.root / "ua-end").write_text(UA_END)

    @staticmethod
    def _replace(path, replacements):
        text = path.read_text()
        for old, new in replacements.items():
            if text.count(old) != 1:
                raise AssertionError(f"expected one {old} in {path.name}")
            text = text.replace(old, new)
        path.write_text(text)

    def setUp(self):
        # Beside the shared ua-end file, and short enough for baresip's 127-byte device paths.
        directory = tempfile.TemporaryDirectory(dir=self.root, prefix="t")
        self.addCleanup(directory.cleanup)
        self.work = Path(directory.name)
        self.bundle, self.manifest = self._bundle_and_manifest(self.work)

    def _prepare(self, mode, *arguments, dialog_id="test-dialog", name=None, **stub):
        """Return Popen arguments for one run, its run directory and the stand-ins' own records."""
        stub_dir = Path(tempfile.mkdtemp(dir=self.root, prefix="s"))
        self.addCleanup(shutil.rmtree, stub_dir)
        fixture = stub_dir / "caller"
        fixture.mkdir()
        pcap, package, _pin = make_baseline_fixture(
            fixture, dialog_id=dialog_id, pcap_bytes=b"unused",
            ingress=tone(FIRST_HZ) * CALLER_FRAMES + tone(INTERRUPT_HZ) * CALLER_FRAMES,
        )
        pcap.unlink()
        package.unlink()
        (stub_dir / "peer").mkdir()
        for file_name in ("peer.json", "pbx-ingress.wav"):
            (fixture / file_name).rename(stub_dir / "peer" / file_name)
        (stub_dir / "capture.tsv").write_text(capture_tsv(trace(dialog_id)))
        run_dir = self.work / (name or f"run-{mode}")
        return {
            "args": ["bash", str(self.spike / "run-hosted.sh"), mode, str(run_dir), str(self.package),
                     *map(str, arguments)],
            "env": self._env() | {
                "STUB_DIR": str(stub_dir),
                "VOICE_SPIKE_ARI_PASSWORD": "offline-test-password",
                "VOICE_SPIKE_CANDIDATE_SHA": self.head,
                "VOICE_SPIKE_PBX_PACKAGE_SHA256": self.package_sha256,
            } | {f"STUB_{key}": value for key, value in stub.items()},
        }, run_dir, stub_dir

    def _run(self, *arguments, **options):
        process, run_dir, stub_dir = self._prepare(*arguments, **options)
        result = subprocess.run(**process, capture_output=True, text=True, timeout=30, check=False)
        return result, run_dir, stub_dir

    def _assert_stopped(self, pid_file):
        # An unreaped entry may remain briefly as a zombie after the runner killed it.
        entry = Path("/proc", pid_file.read_text().strip(), "stat")
        try:
            state = entry.read_text().split()[2]
        except (FileNotFoundError, ProcessLookupError):
            return
        self.assertIn(state, ("Z", "X"))

    def _env(self):
        return os.environ | {"PATH": f"{self.stand_ins}{os.pathsep}{os.environ['PATH']}"}

    def _assert_no_report(self, result, run_dir, message):
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn(message, result.stderr)
        for file_name in ("run-report.json", "call-id"):
            self.assertFalse((run_dir / file_name).exists(), file_name)

    def test_both_ua_runs_and_their_reports_produce_a_comparison_receipt(self):
        control_lines = [
            line for line in (self.bundle / "baresip/control-sequence.txt").read_text().splitlines()
            if not line.startswith("#")
        ]
        arguments = []
        for ua, dialog_id, output in (
            ("sipp", "test-dialog", "sipp-messages.log"), ("baresip", BARESIP_DIALOG_ID, "ua-return.wav"),
        ):
            with self.subTest(ua=ua):
                result, run_dir, stubs = self._run(ua, self.bundle, dialog_id=dialog_id)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual((stubs / "ua.args").read_text().splitlines(), self.manifest[ua]["command"][1:])
                self.assertEqual((stubs / "peer.args").read_text().splitlines(), [str(run_dir)])
                self.assertEqual((stubs / "tcpdump.args").read_text().splitlines()[-1], CAPTURE_FILTER)

                report = json.loads((run_dir / "run-report.json").read_text())
                self.assertEqual(report, {
                    "candidate_sha": self.head,
                    "call_id_sha256": sha256(dialog_id.encode()),
                    "pcap_sha256": file_sha256(run_dir / "sip-rtp.pcap"),
                    "version": {"sipp": "3.8.0", "baresip": "4.14.0"}[ua],
                    "return_triggered_interruption": False,
                    "scheduled_playback_only": True,
                    "dynamic_barge_in_status": "not_run",
                    "fault_injection_status": "not_run",
                })
                self.assertEqual(set(report), set(comparison_results.RUN_REPORT_FIELDS))
                self.assertEqual((run_dir / "call-id").read_text(), dialog_id)
                for file_name in ("call-id", "run-report.json"):
                    self.assertEqual(stat.S_IMODE((run_dir / file_name).stat().st_mode), 0o600)
                self.assertNotIn(dialog_id, result.stdout + result.stderr)
                # The UA's own output moved to its run, so the other UA accepts the same inputs.
                self.assertEqual([path.name for path in (run_dir / "ua-output").iterdir()], [output])
                validate_comparison_bundle(self.bundle)
                if ua == "baresip":
                    self.assertEqual((stubs / "ua.controls").read_text().splitlines(), control_lines)
                    sent = [line.split(" ", 1) for line in (run_dir / "ua-control.log").read_text().splitlines()]
                    self.assertEqual([command for _, command in sent], control_lines)
                    gaps = [float(later[0]) - float(earlier[0]) for earlier, later in zip(sent, sent[1:])]
                    # The stand-in answers 0.3 s after /dial. The first pause starts there.
                    for gap, minimum in zip(gaps, (0.9, 0.8, 0.2), strict=True):
                        self.assertGreaterEqual(gap, minimum)
                arguments += [
                    f"--{ua}-directory", run_dir, f"--{ua}-pcap", run_dir / "sip-rtp.pcap",
                    f"--{ua}-call-id", (run_dir / "call-id").read_text(), f"--{ua}-report", run_dir / "run-report.json",
                ]
        compared = subprocess.run(
            [sys.executable, "-B", self.spike / "comparison_results.py", self.bundle,
             "--candidate-sha", self.head, *arguments],
            env=self._env(), capture_output=True, text=True, timeout=30, check=False,
        )
        self.assertEqual(compared.returncode, 0, compared.stderr)
        receipt = json.loads((self.bundle / "comparison-results.json").read_text())
        self.assertEqual(receipt["evidence_class"], "sip_ua_comparison_result")
        for ua in comparison_results.UA_KEYS:
            self.assertIs(receipt[ua]["scheduled_playback_only"], True)
            self.assertIs(receipt[ua]["return_triggered_interruption"], False)
            self.assertEqual(receipt[ua]["dynamic_barge_in_status"], "not_run")
            self.assertEqual(receipt[ua]["fault_injection_status"], "not_run")

    def test_failed_runs_leave_no_report_and_reusable_inputs(self):
        failed = "SIP caller or PBX peer failed"
        for case, ua, stub, message in (
            ("ua timeout", "sipp", {"UA": "hang", "UA_LIMIT": "1s"}, failed),
            ("call never established", "baresip", {"UA": "hang", "UA_LIMIT": "1s"}, failed),
            ("ua failure", "sipp", {"UA": "fail"}, failed),
            ("peer failure", "sipp", {"PEER_STATUS": "1"}, failed),
            ("capture drops", "sipp", {"DROPS": "3"}, ""),
            ("process left behind", "sipp", {"UA": "residue"}, "The UA left a process running."),
            ("process left behind", "baresip", {"UA": "residue"}, "The UA left a process running."),
            ("port left open", "sipp", {"SOCKETS": "UNCONN 0 0 0.0.0.0:16000 0.0.0.0:*"}, "UDP ports are not confirmed free"),
        ):
            with self.subTest(case=case, ua=ua):
                result, run_dir, stubs = self._run(ua, self.bundle, name=f"{ua}-{case.replace(' ', '-')}", **stub)
                self._assert_no_report(result, run_dir, message)
                validate_comparison_bundle(self.bundle)
                if stub.get("UA") == "residue":
                    self._assert_stopped(stubs / "left.pid")

    def test_interrupted_run_stops_the_ua_and_its_used_inputs_are_refused(self):
        process, run_dir, stubs = self._prepare("sipp", self.bundle, UA="hang")
        with subprocess.Popen(**process, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as runner:
            deadline = time.monotonic() + 15
            while not (stubs / "left.pid").exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            runner.terminate()
            runner.communicate(timeout=10)
        self.assertEqual(runner.returncode, 1)
        self._assert_stopped(stubs / "left.pid")
        self.assertFalse((run_dir / "run-report.json").exists())
        result, _run_dir, _stubs = self._run("baresip", self.bundle)
        self.assertEqual(result.returncode, 1)
        self.assertIn("SIPp log output target already exists", result.stderr)

    def test_unusable_comparison_inputs_are_rejected_before_any_process_starts(self):
        def missing(bundle):
            (bundle / "sipp/uac-media-spike.xml").unlink()

        def tampered(bundle):
            path = bundle / "comparison-manifest.json"
            path.write_text(path.read_text().replace('"-nostdin"', '"-bg"'))

        def sipp_output(bundle):
            (bundle / "sipp/sipp-messages.log").touch()

        def baresip_output(bundle):
            (bundle / "baresip/capture/ua-return.wav").touch()

        for spoil in (missing, tampered, sipp_output, baresip_output):
            bundle = self.work / spoil.__name__
            generate_comparison_inputs(bundle)
            spoil(bundle)
            for ua in comparison_results.UA_KEYS:
                with self.subTest(case=spoil.__name__, ua=ua):
                    result, run_dir, stubs = self._run(ua, bundle)
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertIn("Comparison inputs failed", result.stderr)
                    self.assertFalse(run_dir.exists())
                    self.assertEqual({path.name for path in stubs.iterdir()}, {"caller", "peer", "capture.tsv"})

    def test_isolated_runner_starts_one_loopback_only_container_for_a_clean_candidate(self):
        def run(*arguments):
            return subprocess.run(
                ["bash", str(self.spike / "run-isolated.sh"), *map(str, arguments)],
                env=self._env() | {"STUB_DIR": str(self.work)}, capture_output=True, text=True, timeout=20, check=False,
            )

        evidence = self.work / "evidence"
        self.assertEqual(run(evidence).returncode, 2)
        untracked = self.spike / "untracked"
        untracked.touch()
        try:
            result = run(evidence, self.package)
        finally:
            untracked.unlink()
        self.assertEqual((result.returncode, result.stderr), (2, "Commit the candidate before running it.\n"))
        self.assertFalse(evidence.exists())
        self.assertFalse((self.work / "docker.args").exists())

        result = run(evidence, self.package)
        self.assertEqual(result.returncode, 0, result.stderr)
        build, start = (line.split() for line in (self.work / "docker.args").read_text().splitlines())
        self.assertEqual(build[0], "build")
        self.assertEqual(start[start.index("--network") + 1], "none")
        self.assertEqual(start[start.index("--cap-drop") + 1], "ALL")
        self.assertEqual([start[index + 1] for index, word in enumerate(start) if word == "--cap-add"],
                         ["NET_RAW", "NET_ADMIN"])
        self.assertIn("--read-only", start)
        self.assertIn(f"VOICE_SPIKE_CANDIDATE_SHA={self.head}", start)
        self.assertEqual([word for word in start if word.startswith(("--privileged", "--publish", "-p"))], [])
        self.assertEqual([word.rsplit(":", 1)[1] for word in start if word.count(":") == 2 and word[0] == "/"],
                         ["ro", "ro", "ro"])

    def test_modes_accept_only_their_own_arguments(self):
        for mode, arguments in (
            ("sipp", ()), ("baresip", ()), ("baseline", (self.bundle,)), ("no-return", (self.bundle,)),
            ("pjsua2", ()), ("sipp", (self.bundle, "extra")),
        ):
            with self.subTest(mode=mode, arguments=len(arguments)):
                result, run_dir, _stubs = self._run(mode, *arguments)
                self.assertEqual(result.returncode, 2)
                self.assertIn("{sipp|baresip} NEW_PRIVATE_RUN_DIRECTORY PBX_PACKAGE COMPARISON_DIRECTORY", result.stderr)
                self.assertFalse(run_dir.exists())

    def test_baseline_and_no_return_still_run_the_pjsua2_caller(self):
        for mode, stub, peer_options, message in (
            ("baseline", {}, [], "SIP dialog, duplex RTP and WAV evidence verified"),
            ("no-return", {"CALLER_STATUS": "1", "CALLER_OUTPUT": "duplex media: timeout"}, ["--no-return"],
             "No-return control verified first caller WAV ingress and the expected duplex-media timeout."),
        ):
            with self.subTest(mode=mode):
                result, run_dir, stubs = self._run(mode, **stub)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(message, result.stdout)
                self.assertEqual((stubs / "caller.args").read_text().splitlines(), [str(run_dir)])
                self.assertEqual((stubs / "peer.args").read_text().splitlines(), [str(run_dir), *peer_options])
                self.assertEqual((stubs / "tcpdump.args").read_text().splitlines(), [
                    "-n", "-U", "--immediate-mode", "-B", "32768", "-s", "0", "-i", "lo", "-w",
                    str(run_dir / "sip-rtp.pcap"), CAPTURE_FILTER,
                ])
                self.assertEqual((run_dir / "summary.json").exists(), mode == "baseline")
                for file_name in ("ua.args", "ua.probed"):
                    self.assertFalse((stubs / file_name).exists())
                for file_name in ("run-report.json", "ua-version.txt", "ua-output"):
                    self.assertFalse((run_dir / file_name).exists())


class RunReportTests(unittest.TestCase):
    OUTPUT = {
        "sipp": "\n SIPp v3.8.0-TLS-PCAP.\n\n This program is free software\n",
        "baresip": "baresip v4.14.0 Copyright (C) 2010 - 2025 Alfred E. Heggestad et al.\nUsage: baresip [options]\n",
    }

    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="drts-sip-report-")
        self.addCleanup(directory.cleanup)
        self.run_dir = Path(directory.name)
        (self.run_dir / "sip-rtp.pcap").write_bytes(b"pcap")
        (self.run_dir / "peer.json").write_text('{"cleanup": "verified"}')

    def _report(self, ua="sipp", *, rows=None, version=None, candidate="a" * 40):
        """Run the real CLI with only tshark replaced and return its exit code and output."""
        (self.run_dir / "ua-version.txt").write_text(self.OUTPUT[ua] if version is None else version)
        argv = ["run_report.py", str(self.run_dir), "--ua", ua, "--candidate-sha", candidate]
        code = 0
        with (
            contextlib.redirect_stdout(io.StringIO()) as stdout,
            contextlib.redirect_stderr(io.StringIO()) as stderr,
            mock.patch.object(sys, "argv", argv),
            mock.patch.object(run_report, "trace_rows", return_value=trace() if rows is None else rows),
        ):
            try:
                run_report.main()
            except SystemExit as exit_:
                code = exit_.code
        return code, stdout.getvalue() + stderr.getvalue()

    def _assert_rejected(self, message, **case):
        code, output = self._report(**case)
        self.assertEqual(code, 1, output)
        self.assertIn(message, output)
        self.assertNotIn("test-dialog", output)
        self.assertEqual({path.name for path in self.run_dir.iterdir()},
                         {"sip-rtp.pcap", "peer.json", "ua-version.txt"})

    def test_version_comes_from_the_ua_output_and_must_match_the_pin(self):
        for ua, output, message in (
            ("sipp", self.OUTPUT["sipp"].replace("3.8.0", "3.7.7"), "reported version 3.7.7"),
            ("sipp", self.OUTPUT["sipp"].replace("3.8.0", "3.8.0-5-gabc1234"), "reported version 3.8.0-5-gabc1234"),
            ("baresip", self.OUTPUT["baresip"].replace("4.14.0", "4.14.0-dev"), "reported version 4.14.0-dev"),
            ("sipp", self.OUTPUT["baresip"], "expected one sipp version line, found 0"),
            ("baresip", "", "expected one baresip version line, found 0"),
            ("baresip", self.OUTPUT["baresip"] * 2, "expected one baresip version line, found 2"),
        ):
            with self.subTest(ua=ua, message=message):
                self._assert_rejected(message, ua=ua, version=output)

    def test_a_send_pause_inside_a_clip_is_accepted_only_for_baresip(self):
        inside = with_send_pause(trace(), 1, before=20)
        self._assert_rejected("RTP timestamp step", ua="sipp", rows=inside)
        for ua, rows in (("sipp", with_send_pause(trace(), 1)), ("baresip", with_send_pause(trace(), 1)),
                         ("baresip", inside)):
            with self.subTest(ua=ua):
                code, output = self._report(ua, rows=rows)
                self.assertEqual(code, 0, output)
                for name in ("call-id", "run-report.json"):
                    (self.run_dir / name).unlink()

    def test_capture_must_hold_exactly_one_completed_dialog(self):
        media_only = [record for record in trace() if not record["sip.Call-ID"]]
        unanswered = [sip(0, "INVITE", "12", sdp="16000")]
        for case, rows, message in (
            ("no packets", [], "found 0"),
            ("media without signaling", media_only, "found 0"),
            ("two dialogs", trace() + trace(BARESIP_DIALOG_ID), "found 2"),
            ("unanswered call", unanswered, "missing SIP transaction step"),
        ):
            with self.subTest(case=case):
                self._assert_rejected(message, rows=rows)

    def test_incomplete_run_or_wrong_candidate_is_rejected(self):
        self._assert_rejected("expected the full candidate SHA", candidate="a" * 39)
        for raw, message in (
            ('{"cleanup": "failed"}', "missing PBX cleanup evidence"),
            ('{"cleanup": "failed", "cleanup": "verified"}', "duplicate JSON field"),
            ("{}", "KeyError"),
        ):
            with self.subTest(peer=raw):
                (self.run_dir / "peer.json").write_text(raw)
                self._assert_rejected(message)
        (self.run_dir / "peer.json").write_text('{"cleanup": "verified"}')
        (self.run_dir / "sip-rtp.pcap").write_bytes(b"")
        self._assert_rejected("PCAP missing or exceeds 50 MiB")

    def test_existing_report_is_not_replaced(self):
        self.assertEqual(self._report()[0], 0)
        first = (self.run_dir / "run-report.json").read_bytes()
        code, output = self._report(candidate="b" * 40)
        self.assertEqual(code, 1)
        self.assertNotIn("test-dialog", output)
        self.assertEqual((self.run_dir / "run-report.json").read_bytes(), first)
