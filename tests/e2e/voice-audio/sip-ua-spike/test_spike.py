"""Offline evidence checks. Packet rows are synthetic fixtures, without SIP or RTP sockets."""

import copy
import dataclasses
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from audio import (
    FIRST_HZ, INTERRUPT_HZ, RETURN_HZ, SILENCE, count_tone, file_sha256, make_inputs,
    pcm_to_ulaw, read_wav, sha256, tone, ulaw_to_pcm, verify_ingress, write_wav,
)
import verify_capture
from verify_capture import (
    ELF_MAGIC, FIELDS, MANIFEST_MEMBER, PINNED_PBX_PACKAGE, REQUIRED_TIMING_MODULE,
    TIMING_MODULE_MEMBER, EvidenceError, PackagePin, inspect_package, summarize_run,
    validate_trace,
)

CALL_ID = sha256(b"test-dialog")
REPO_ROOT = Path(__file__).resolve().parents[4]
SPIKE_DIR = Path(__file__).resolve().parent
INPUTS_LOCK_PATH = REPO_ROOT / "operations/verification/voice-pbx-release-build/inputs.lock.json"
DEFAULT_TIMERFD_ELF = ELF_MAGIC + b"\x02\x01\x01\x00" + b"res_timing_timerfd-synthetic" * 16
DEFAULT_DAEMON_ELF = ELF_MAGIC + b"\x02\x01\x01\x00" + b"asterisk-daemon-synthetic" * 16


def row(time, src, dst, **fields):
    return dict.fromkeys(FIELDS, "") | {
        "frame.time_relative": str(time), "ip.src": "127.0.0.1", "ip.dst": "127.0.0.1",
        "udp.srcport": str(src), "udp.dstport": str(dst),
    } | fields


def sip(time, method, seq, status="", sdp=""):
    src, dst = (15060, 15061) if status else (15061, 15060)
    return row(time, src, dst, **{
        "sip.Call-ID": "test-dialog", "sip.CSeq.method": method, "sip.CSeq.seq": seq,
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


def trace():
    rows = [
        sip(0, "INVITE", "12", sdp="16000"), sip(0.04, "INVITE", "12", "200", "16012"),
        sip(0.05, "ACK", "12"), sip(1.9, "BYE", "13"), sip(1.91, "BYE", "13", "200"),
    ]
    rows += stream(0.10, 16000, 16012, [FIRST_HZ] * 25 + [0] * 10 + [INTERRUPT_HZ] * 20)
    rows += stream(0.22, 16012, 16000, [RETURN_HZ] * 55)
    return sorted(rows, key=lambda record: float(record["frame.time_relative"]))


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
        repo_lock = json.loads(INPUTS_LOCK_PATH.read_text(encoding="utf-8"))
        pinned_lock = PINNED_PBX_PACKAGE.lock
        for key in (
            "sourceCommit",
            "sysrootProfileSha256",
            "hostPackages",
            "hostLibrarySha256",
            "asterisk",
            "pjproject",
            "libsrtp",
            "hostLinkAliases",
        ):
            self.assertEqual(pinned_lock[key], repo_lock[key], key)
        for path, digest in pinned_lock["sourceFileSha256"].items():
            self.assertEqual(repo_lock["sourceFileSha256"].get(path), digest, path)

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
            for name in ("run-hosted.sh", "verify_capture.py", "audio.py"):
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

            def invoke(candidate_sha, package_sha):
                return subprocess.run(
                    ["bash", str(spike / "run-hosted.sh"), "baseline", str(run_dir), str(pkg)],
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

            wrong_sha = invoke("0" * 40, PINNED_PBX_PACKAGE.archive_sha256)
            self.assertEqual(wrong_sha.returncode, 2)
            self.assertIn("clean spike checkout", wrong_sha.stderr)

            dirty_file = spike / "dirty.tmp"
            dirty_file.write_text("dirty\n", encoding="utf-8")
            dirty = invoke(head, PINNED_PBX_PACKAGE.archive_sha256)
            dirty_file.unlink()
            self.assertEqual(dirty.returncode, 2)
            self.assertIn("clean spike checkout", dirty.stderr)

            old_3821_sha = "662c63b8675dad27c4eb462ab34a42bfe07247d30e83673aa9afc5d734472b22"
            old_pin = invoke(head, old_3821_sha)
            self.assertEqual(old_pin.returncode, 2)
            self.assertIn("pinned #3866", old_pin.stderr)

            bad_archive = invoke(head, PINNED_PBX_PACKAGE.archive_sha256)
            self.assertEqual(bad_archive.returncode, 2)
            self.assertIn("pinned #3866 archive size and approved SHA-256", bad_archive.stderr)
            self.assertFalse(run_dir.exists())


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

    def test_wire_evidence_also_requires_pbx_ingress_wav(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as directory:
            path = Path(directory)
            make_inputs(path)
            write_wav(path / "ua-return.wav", tone(RETURN_HZ) * 7)
            write_wav(path / "pbx-ingress.wav", tone(FIRST_HZ) * 7)
            (path / "ua.json").write_text(json.dumps({
                "ua_version": "2.17", "interrupt_after_rx_frames": 3, "call_id_sha256": CALL_ID,
                "answer_ms": 2, "media_ms": 3, "bye_ms": 4, "extra": "private.example",
            }))
            (path / "peer.json").write_text(json.dumps({
                "cleanup": "verified", "pbx_channel_sha256": "b" * 64,
                "bridge_sha256": "c" * 64, "external_media_sha256": "d" * 64,
                "extra": "private.example",
            }))
            pcap = path / "sip-rtp.pcap"
            pcap.write_bytes(b"offline fixture, no packets")
            package = path / "pbx.tar.gz"
            manifest_bytes, timing_bytes = make_package_fixture(package)

            with self.assertRaisesRegex(EvidenceError, "PBX package archive"):
                summarize_run(path, pcap, trace(), "a" * 40, package)

            pin = pin_for(package, manifest_bytes, timing_bytes)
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
            self.assertEqual(summary["pbx_package"]["timing_module_bytes"], len(timing_bytes))
            self.assertEqual(summary["pbx_package"]["timing_module_sha256"], sha256(timing_bytes))
