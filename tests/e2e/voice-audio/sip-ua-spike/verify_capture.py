"""Validate a controlled SIP/RTP PCAP and export a media-only evidence summary."""

import argparse
import csv
from dataclasses import dataclass
import io
import json
import re
import subprocess
import tarfile
from pathlib import Path
from typing import Any

from audio import (
    CALLER_FRAMES, FIRST_HZ, INTERRUPT_HZ, MIN_MARKERS, RATE, RETURN_HZ, SAMPLES, SILENCE,
    count_tone, file_sha256, read_wav, sha256, ulaw_to_pcm, verify_ingress, write_wav,
)
from evidence_json import JSON_ERRORS, EvidenceError, load_evidence, parse_evidence

FIELDS = (
    "frame.time_relative", "ip.src", "ip.dst", "udp.srcport", "udp.dstport",
    "sip.Call-ID", "sip.CSeq.method", "sip.CSeq.seq", "sip.Status-Code",
    "sip.r-uri.user", "sdp.media.port", "rtp.ssrc", "rtp.seq",
    "rtp.timestamp", "rtp.p_type", "rtp.payload",
)
SIGNAL_OUT = ("15061", "15060")
SIGNAL_IN = SIGNAL_OUT[::-1]
PBX_PREFIX = "opt/drts-pbx"
MANIFEST_MEMBER = f"{PBX_PREFIX}/share/drts-build.json"
REQUIRED_TIMING_MODULE = "res_timing_timerfd.so"
TIMING_MODULE_MEMBER = f"{PBX_PREFIX}/lib/asterisk/modules/{REQUIRED_TIMING_MODULE}"
ELF_MAGIC = b"\x7fELF"
RECONSTRUCTED_TRACK_NAMES = ("caller-rtp.wav", "return-rtp.wav")
FRAME_MS = SAMPLES * 1000 // RATE
# The comparison schedule leaves 200 ms between the end of the second clip and BYE, and every pause
# delays that end. Using up more than half of it means the host was too slow for a fair comparison.
MAX_SEND_PAUSE_MS = 100


@dataclass(frozen=True)
class PackagePin:
    archive_bytes: int
    archive_sha256: str
    manifest_bytes: int
    manifest_sha256: str
    timing_bytes: int
    timing_sha256: str
    asterisk_version: str
    pjproject_version: str
    srtp_version: str
    buildopt_sum: str
    lock: dict[str, Any]


# The 45-module package from asterisk/isolated/build-pbx.sh. run-hosted.sh reads this pin. verify_pbx.py
# and no-return-evidence.mjs have their own copies, and test_spike.py compares them.
PINNED_PBX_PACKAGE = PackagePin(
    archive_bytes=19_234_067,
    archive_sha256="b189f9157e0137456a74d702137ed611ca8638d91e59261b8306c0c9d0768cae",
    manifest_bytes=57_222,
    manifest_sha256="cb3b87b8a26b1fa97cabe87aedc0aa908b982b8509703ff7b04dd0babd128b68",
    timing_bytes=257_224,
    timing_sha256="6f23b7da49173766de39cfb99009ea89a4f59ba22091501624fef0b0b4d2ada9",
    asterisk_version="22.12.0",
    pjproject_version="2.17",
    srtp_version="2.6.0",
    buildopt_sum="da6642af068ee5e6490c5b1d2cc1d238",
    lock={
        "asterisk": {
            "sha256": "f8b2ba98aac6c4ff3376bc0a2868bea6ed577ca684efb7ec739ae6e8ce6e35e2",
            "url": "https://downloads.asterisk.org/pub/telephony/asterisk/releases/asterisk-22.12.0.tar.gz",
            "version": "22.12.0",
        },
        "hostLibrarySha256": {
            "libcrypto.so.3": "2785b623b3867b92d9c996b65b475a2e7ea048fd62155b80db5fbc1ead88b05e",
            "libedit.so.2": "195c607216f8581dbf516346ed38f4c73500cac4b84e18eb0a4fd49931e4cd56",
            "libjansson.so.4": "c49935a4b3ac599064281b1f257576087806d0dad7ec46f353bd983b052c5e26",
            "libmd.so.0": "423e18586b6ea740f4465afd64f7a9a4cb7264ed979c8e7256f9085af5345fef",
            "libsqlite3.so.0": "fa6d79b17cd5245e288746e4de641e1b75bae90e56aa6287866030efb55a59ba",
            "libssl.so.3": "4d1e02ad7927d724df5b3d59d6ec4f5a04e871fb74daf01c18d0714e2fafed2f",
            "libtinfo.so.6": "e6089d7bb95eee5b545f3770dd69095b0bca47d26701cad145af429561d16306",
            "libuuid.so.1": "1f948265b4fb93282cf6cc720a61779cf14a6a063d1e275564589f15dc0bd33b",
        },
        "hostLinkAliases": {
            "libcrypto.so": "libcrypto.so.3",
            "libedit.so": "libedit.so.2",
            "libjansson.so": "libjansson.so.4",
            "libmd.so": "libmd.so.0",
            "libsqlite3.so": "libsqlite3.so.0",
            "libssl.so": "libssl.so.3",
            "libtinfo.so": "libtinfo.so.6",
            "libuuid.so": "libuuid.so.1",
        },
        "hostPackages": {
            "binutils": "2.42-4ubuntu2.11",
            "gcc-13": "13.3.0-6ubuntu2~24.04.2",
            "libc6-dev:amd64": "2.39-0ubuntu8.13",
            "libc6:amd64": "2.39-0ubuntu8.13",
            "libedit2:amd64": "3.1-20230828-1build1",
            "libgcc-13-dev:amd64": "13.3.0-6ubuntu2~24.04.2",
            "libjansson4:amd64": "2.14-2build2",
            "libmd0:amd64": "1.1.0-2build1.1",
            "libsqlite3-0:amd64": "3.45.1-1ubuntu2.12",
            "libssl3t64:amd64": "3.0.13-0ubuntu3.18",
            "libtinfo6:amd64": "6.4+20240113-1ubuntu2.2",
            "libuuid1:amd64": "2.39.3-9ubuntu6.7",
            "linux-libc-dev:amd64": "6.8.0-155.155",
            "make": "4.3-4.1build2",
        },
        "libsrtp": {
            "revision": "fd08747fa6800b321d53e15feb34da12dc697dee",
            "sha256": "bf641aa654861be10570bfc137d1441283822418e9757dc71ebb69a6cf84ea6b",
            "url": "https://codeload.github.com/cisco/libsrtp/tar.gz/refs/tags/v2.6.0",
            "version": "2.6.0",
        },
        "pjproject": {
            "revision": "4d3b9cfdf9fe4f68d3674191707415faceec0ec6",
            "sha256": "04b2eb1f0f01aa0ad1945b167171843448a51aa6b7c3e806496d434f13a112b7",
            "url": "https://raw.githubusercontent.com/asterisk/third-party/4d3b9cfdf9fe4f68d3674191707415faceec0ec6/pjproject/2.17/pjproject-2.17.tar.bz2",
            "version": "2.17",
        },
        "sourceBytes": 195_774,
        "sourceCommit": "dd5eabd330731366e281b2ce6ae18508d86737e8",
        "sourceFileMode": "100644",
        "sourceFileSha256": {
            "infra/gcp/voice-pbx/asterisk-modules/.gitattributes": "3e3fe343fb2de6327c65cb92fa20f87fd6c574f0be1d02cd1f22896da8e683ee",
            "infra/gcp/voice-pbx/asterisk-modules/Makefile": "6a9894072d7cf4222af86259b7c79369a4f3b36ddb48e3557080c44f21861126",
            "infra/gcp/voice-pbx/asterisk-modules/README.md": "9bbe42fed3d98976d335bec58cd82da11308f2ecb114bbe5be3f3c2c2e75b136",
            "infra/gcp/voice-pbx/asterisk-modules/asterisk-22.12.0-media.sha256": "fc8622a167c2a99f5c83382bcf584c244ca3b2ec9373c03d04563090aa295a57",
            "infra/gcp/voice-pbx/asterisk-modules/asterisk-22.12.0-original.sha256": "1408539f3fdf234e78ff1902de782e250ac800ffadb28d729fe63f97eb0369d2",
            "infra/gcp/voice-pbx/asterisk-modules/asterisk-22.12.0-patched.sha256": "1477f0c294a0581e08931a799b4f570e41fde0992c982e7d959a5a94d1373c04",
            "infra/gcp/voice-pbx/asterisk-modules/asterisk-22.6.0-original.sha256": "e8f28968c87a3bb944f448caca2df52bcc140ab7b3382c48e4d8bda0eb05eca8",
            "infra/gcp/voice-pbx/asterisk-modules/drts-paired-pilot-22.6.0.patch": "21dd57c7dce7098d1eded0cd6663673b5b4e00aff91643bbceb477302a8be7c1",
            "infra/gcp/voice-pbx/asterisk-modules/drts-paired-pilot.patch": "442444e5a1f55b7c0c5a7b1fbb6473844c30f6cb6d62d55c559568b80c2c3431",
            "infra/gcp/voice-pbx/asterisk-modules/extract-pinned-source.sh": "7e835547d962ac2c0cb39981760fc1e4e4c65b7f02e47aa1d8431a67a53f3075",
            "infra/gcp/voice-pbx/asterisk-modules/fixtures/channel-grant-fixture.c": "e2daede99b80539c31a9cd920efb44597da10d46e8286e1ec4005de02c1a3c50",
            "infra/gcp/voice-pbx/asterisk-modules/fixtures/clock.test.c": "495c72afcf274a7a5f64f306689b698b91a9b6a4a5d448d6f59c6230d2a06e8c",
            "infra/gcp/voice-pbx/asterisk-modules/fixtures/native-provider-fixture.c": "35055deff4adfeba78e229463a03a2e548483bbe92bd095c0f045e1609cb4c83",
            "infra/gcp/voice-pbx/asterisk-modules/fixtures/run-native.py": "b1c40788bf2bdd54495faf4607053408e3387e1a3a5156132b2ca0c30c1c3c25",
            "infra/gcp/voice-pbx/asterisk-modules/fixtures/timeline.test.c": "ef9a1284cf223caa976f0b1e401e4fc1b5a44217ac051783613d5f556b3a7f4b",
            "infra/gcp/voice-pbx/asterisk-modules/format_drts_paired.c": "cd037a17675589f787d3d466b5e1edcbbdb62c74762acc8381486bd821e4006e",
            "infra/gcp/voice-pbx/asterisk-modules/func_drts_paired_recording.c": "8ddd942755cb3b79d298d9d144e813a87c36b87bbed5df62cd9adf32f27d5012",
            "infra/gcp/voice-pbx/asterisk-modules/offline-native-objects.mk": "7486af754c9ed4f472d7cdf94e2f8abf982ae520cbe29eae6d7d0b8d66b2ecb3",
            "infra/gcp/voice-pbx/asterisk-modules/paired-capture-timeline.h": "875a469a606b74beec42573d05ee51be06cf626bfd117f59f6308ec786bdafab",
            "infra/gcp/voice-pbx/asterisk-modules/paired-recording-grant.h": "979acb76eee430e500d4525c5eb5858badd5e9199764f83aff86fe05204ac5f1",
            "infra/gcp/voice-pbx/asterisk-modules/paired-sample-window.h": "188400162faa80485c5f4df107ca9fb9060a242f1c9ec3f944ee4b7c4cc7b169",
            "infra/gcp/voice-pbx/asterisk-modules/paired-sample-window.test.c": "3718b96bdb0e2319f68c60fa0f83ad7ab32ba7879ac74f6017a85a50efac4a7c",
            "infra/gcp/voice-pbx/asterisk-modules/pinned-source.sh": "7f7e897b6813a0d28b1924837a0b8cd86f057d70738fc9273becd5799c72afd9",
            "infra/gcp/voice-pbx/asterisk-modules/prepare-asterisk-source.sh": "e1c6e76b83fc511dc1459761720b45fd8bd85a32cb5e8d41ab6478517943c1a1",
            "infra/gcp/voice-pbx/asterisk-modules/sha256.c": "5d398ea4a7d35be921ecaeb629b8cb326cdce62400587cf1ff3a017a0b6c1ad4",
            "infra/gcp/voice-pbx/asterisk-modules/sha256.h": "a11d49c3b5446fe3390001a2a2e96b1dd2e6cba6e7eabf3a068022173321299e",
            "infra/gcp/voice-pbx/lib/constants.ts": "01d5088c39b7a490942ce934598ffa8e01baa6f1667041610e46a1664d5f8293",
            "infra/gcp/voice-pbx/templates/asterisk-build-manifest.yaml.template": "f4e7651b71b12f23015a34f1166510025043d61f0342ba76ed9e1319daa29b50",
        },
        "sysrootProfileSha256": "9921edbdfebdf4ad9d47487d40a7af24c9465be1be8f488fa734c63ef439b5c3",
    },
)


def require(condition, reason):
    if not condition:
        raise EvidenceError(reason)


def _verify_package(package, pin):
    """Verify the pinned PBX archive, drts-build.json manifest, source lock, and internal ELFs."""
    package = Path(package)
    require(package.is_file(), "PBX package archive missing or not a regular file")
    archive_bytes = package.stat().st_size
    archive_sha256 = file_sha256(package)
    require(archive_bytes == pin.archive_bytes, "PBX package archive size mismatch")
    require(archive_sha256 == pin.archive_sha256, "PBX package archive SHA-256 mismatch")

    with tarfile.open(package, "r:gz") as archive:
        members = {}
        for member in archive.getmembers():
            require(member.name not in members, f"duplicate tar member in PBX package: {member.name}")
            members[member.name] = member

        manifest_member = members.get(MANIFEST_MEMBER)
        require(manifest_member is not None and manifest_member.isfile(),
                "PBX package missing drts-build.json manifest")
        with archive.extractfile(manifest_member) as manifest_file:
            manifest_bytes = manifest_file.read()
        require(len(manifest_bytes) > 0 and len(manifest_bytes) == manifest_member.size,
                "PBX package manifest is empty or truncated")
        require(len(manifest_bytes) == pin.manifest_bytes, "PBX package manifest size mismatch")
        manifest_sha256 = sha256(manifest_bytes)
        require(manifest_sha256 == pin.manifest_sha256, "PBX package manifest SHA-256 mismatch")

        try:
            manifest = parse_evidence(manifest_bytes)
        except JSON_ERRORS as error:
            raise EvidenceError("invalid drts-build.json manifest") from error
        require(isinstance(manifest, dict), "PBX package manifest must be a JSON object")

        require(manifest.get("asteriskVersion") == pin.asterisk_version, "wrong pinned PBX Asterisk version")
        require(manifest.get("pjprojectVersion") == pin.pjproject_version, "wrong pinned PBX pjproject version")
        require(manifest.get("srtpVersion") == pin.srtp_version, "wrong pinned PBX libsrtp version")
        require(manifest.get("buildoptSum") == pin.buildopt_sum, "wrong pinned PBX buildoptSum")
        require(manifest.get("runtimeExecuted") is False,
                "PBX package manifest must record runtimeExecuted as false")
        require(manifest.get("requiredTimingModule") == REQUIRED_TIMING_MODULE,
                "PBX package manifest must declare res_timing_timerfd.so as requiredTimingModule")

        lock = manifest.get("lock")
        require(isinstance(lock, dict), "PBX package manifest missing source lock")
        require(lock.get("sourceCommit") == pin.lock["sourceCommit"], "PBX package lock sourceCommit mismatch")
        for component in ("asterisk", "pjproject", "libsrtp"):
            require(lock.get(component) == pin.lock[component], f"PBX package lock {component} mismatch")
        require(lock == pin.lock, "PBX package lock does not match the pinned inputs.lock.json")

        elf_entries = manifest.get("elf")
        require(isinstance(elf_entries, list) and bool(elf_entries), "PBX package manifest missing elf inventory")
        timing_entries = [
            entry for entry in elf_entries
            if isinstance(entry, dict) and entry.get("file") == TIMING_MODULE_MEMBER
        ]
        require(len(timing_entries) == 1, "PBX package manifest missing unique res_timing_timerfd.so ELF entry")
        timing_entry = timing_entries[0]
        require(timing_entry.get("external") is False, "res_timing_timerfd.so ELF entry must not be external")
        require(type(timing_entry.get("bytes")) is int and timing_entry["bytes"] > 0,
                "res_timing_timerfd.so manifest ELF size must be positive")
        require(timing_entry["bytes"] == pin.timing_bytes, "res_timing_timerfd.so manifest ELF size mismatch")
        require(timing_entry.get("sha256") == pin.timing_sha256,
                "res_timing_timerfd.so manifest ELF SHA-256 mismatch")

        timing_member = members.get(TIMING_MODULE_MEMBER)
        require(timing_member is not None and timing_member.isfile(),
                "PBX package missing res_timing_timerfd.so regular file")
        with archive.extractfile(timing_member) as timing_file:
            timing_raw = timing_file.read()
        require(len(timing_raw) > 0 and len(timing_raw) == timing_member.size,
                "res_timing_timerfd.so ELF is empty or truncated")
        require(timing_raw[:4] == ELF_MAGIC, "res_timing_timerfd.so is not an ELF binary")
        require(len(timing_raw) == pin.timing_bytes, "res_timing_timerfd.so ELF size mismatch")
        timing_sha256 = sha256(timing_raw)
        require(timing_sha256 == pin.timing_sha256, "res_timing_timerfd.so ELF SHA-256 mismatch")

        for entry in elf_entries:
            require(
                isinstance(entry, dict) and isinstance(entry.get("file"), str)
                and isinstance(entry.get("external"), bool),
                "malformed ELF entry in PBX package manifest",
            )
            if entry["external"] is False:
                elf_member = members.get(entry["file"])
                require(elf_member is not None and elf_member.isfile(),
                        f"missing internal ELF in PBX package: {entry['file']}")
                with archive.extractfile(elf_member) as elf_file:
                    elf_raw = elf_file.read()
                require(len(elf_raw) > 0 and len(elf_raw) == elf_member.size,
                        f"empty or truncated internal ELF: {entry['file']}")
                require(elf_raw[:4] == ELF_MAGIC,
                        f"internal package member is not an ELF binary: {entry['file']}")
                require(type(entry.get("bytes")) is int and len(elf_raw) == entry["bytes"],
                        f"internal ELF size mismatch: {entry['file']}")
                require(sha256(elf_raw) == entry.get("sha256"),
                        f"internal ELF SHA-256 mismatch: {entry['file']}")

    return {
        "archive_bytes": archive_bytes,
        "archive_sha256": archive_sha256,
        "manifest_bytes": len(manifest_bytes),
        "manifest_sha256": manifest_sha256,
        "required_timing_module": REQUIRED_TIMING_MODULE,
        "timing_module_bytes": len(timing_raw),
        "timing_module_sha256": timing_sha256,
        "source_commit": lock["sourceCommit"],
        "asterisk_version": manifest["asteriskVersion"],
        "pjproject_version": manifest["pjprojectVersion"],
        "srtp_version": manifest["srtpVersion"],
    }


def inspect_package(package):
    """Official pinned PBX package verification entry point."""
    return _verify_package(package, PINNED_PBX_PACKAGE)


def trace_rows(pcap):
    fields = [part for name in FIELDS for part in ("-e", name)]
    result = subprocess.run(
        ["tshark", "-n", "-2", "-r", str(pcap), "-d", "udp.port==15060,sip",
         "-d", "udp.port==16000,rtp",
         "-Y", "sip || rtp", "-T", "fields", "-E", "occurrence=f", *fields],
        capture_output=True, text=True, timeout=20, check=True,
    )
    return list(csv.DictReader(io.StringIO(result.stdout), fieldnames=FIELDS, delimiter="\t"))


def ports(row):
    return row["udp.srcport"], row["udp.dstport"]


def dialog(rows, expected_call_id):
    signaling = [row for row in rows if row["sip.Call-ID"]]
    call_ids = {sha256(row["sip.Call-ID"].encode()) for row in signaling}
    require(call_ids == {expected_call_id}, "missing, unrelated or ambiguous SIP Call-ID")
    steps = (
        ("INVITE", "", SIGNAL_OUT), ("INVITE", "200", SIGNAL_IN),
        ("ACK", "", SIGNAL_OUT), ("BYE", "", SIGNAL_OUT), ("BYE", "200", SIGNAL_IN),
    )
    position = 0
    matched = []
    for method, status, direction in steps:
        for index in range(position, len(signaling)):
            row = signaling[index]
            if (row["sip.CSeq.method"], row["sip.Status-Code"], ports(row)) == (method, status, direction):
                matched.append(row)
                position = index + 1
                break
        else:
            raise EvidenceError(f"missing SIP transaction step: {method} {status}".strip())
    invite, answer, ack, bye, bye_ok = matched
    invite_seq = int(invite["sip.CSeq.seq"])
    bye_seq = int(bye["sip.CSeq.seq"])
    require(
        int(answer["sip.CSeq.seq"]) == int(ack["sip.CSeq.seq"]) == invite_seq
        and int(bye_ok["sip.CSeq.seq"]) == bye_seq > invite_seq,
        "SIP transaction CSeq mismatch",
    )
    require(invite["sip.r-uri.user"] == "media-spike", "unexpected test URI")
    caller_port, pbx_port = invite["sdp.media.port"], answer["sdp.media.port"]
    require(caller_port == "16000" and pbx_port in {str(port) for port in range(16010, 16020)},
            "SDP RTP port outside isolated profile")
    return (caller_port, pbx_port), float(ack["frame.time_relative"]), float(bye["frame.time_relative"])


def may_pause(ua, switch, count):
    """Return the caller packets, by index, that may follow a send pause.

    ``switch`` is the first interruption packet and ``count`` is the number of caller packets.

    - baresip 4.14.0 skips one timestamp step whenever its file thread has not delivered the next
      frame in time (``tx_thread`` in ``src/audio.c``). That can happen before any packet.
    - SIPp 3.8.0 aligns its timestamp with the clock only when it starts a file
      (``rtpstream_grid_timestamp`` in ``src/rtpstream.cpp``), so only the clip switch can follow one.
    - PJSUA2 2.17 sends silence while it has no audio, so its stream has no pause.
    """
    return {"pjsua2": (), "sipp": (switch,), "baresip": range(1, count)}[ua]


def send_pauses(packets, allowed=()):
    """List every point where the sender of one RTP direction skipped timestamps without sending.

    Lost packets are not a pause: their sequence numbers are missing too. A pause must be at an
    ``allowed`` packet index, last whole frames and match the time that really passed. All pauses of
    the direction together must stay within ``MAX_SEND_PAUSE_MS``.
    """
    pauses = []
    for index, (last, row) in enumerate(zip(packets, packets[1:]), 1):
        sent = (int(row["rtp.seq"]) - int(last["rtp.seq"])) % 65536 * SAMPLES
        step = (int(row["rtp.timestamp"]) - int(last["rtp.timestamp"])) % 2**32
        if step == sent:
            continue
        require(index in allowed, "RTP timestamp step differs from 20 ms")
        elapsed = (float(row["frame.time_relative"]) - float(last["frame.time_relative"])) * RATE
        require(step > sent and step % SAMPLES == 0 and abs(elapsed - step) < SAMPLES / 2,
                "RTP send pause does not match its packet times")
        pauses.append({"packet": index, "ms": (step - sent) * 1000 // RATE})
    require(sum(pause["ms"] for pause in pauses) <= MAX_SEND_PAUSE_MS,
            f"RTP send pauses exceed {MAX_SEND_PAUSE_MS} ms in total")
    return pauses


def rtp_stream(packets, *, allowed_pauses=()):
    """Decode one RTP stream that lost no packet, with silence in place of each send pause."""
    require(bool(packets), "missing directional RTP stream")
    require(len({row["rtp.ssrc"] for row in packets}) == 1, "unexpected RTP SSRC change")
    for last, row in zip(packets, packets[1:]):
        require((int(row["rtp.seq"]) - int(last["rtp.seq"])) % 65536 == 1, "RTP loss, reorder or duplicate")
    pauses = send_pauses(packets, allowed_pauses)
    paused_frames = {pause["packet"]: pause["ms"] // FRAME_MS for pause in pauses}
    last = None
    pcm = bytearray()
    jitter = 0.0
    for index, row in enumerate(packets):
        timestamp = int(row["rtp.timestamp"])
        arrival = float(row["frame.time_relative"])
        payload = bytes.fromhex(row["rtp.payload"].replace(":", ""))
        require(row["rtp.p_type"] == "0" and len(payload) == SAMPLES, "expected 160-byte PCMU RTP")
        if last is not None:
            last_ts, last_arrival = last
            difference = abs((arrival - last_arrival) * RATE - (timestamp - last_ts) % 2**32)
            jitter += (difference - jitter) / 16
        pcm += SILENCE * paused_frames.get(index, 0) + ulaw_to_pcm(payload)
        last = timestamp, arrival
    return bytes(pcm), {
        "packets": len(packets),
        "arrival_jitter_ms": round(jitter * 1000 / RATE, 3),
        "send_pauses": pauses,
    }


def _tone_mask(packets, hz):
    return [
        bool(count_tone(ulaw_to_pcm(bytes.fromhex(row["rtp.payload"].replace(":", ""))), hz))
        for row in packets
    ]


def marker_times(packets, hz):
    return [
        float(row["frame.time_relative"])
        for row, is_tone in zip(packets, _tone_mask(packets, hz)) if is_tone
    ]


FRAME_SECONDS = SAMPLES / RATE


def _tone_segments(packets, hz, pauses=()):
    """Group one direction's packets into maximal runs of consecutive frames carrying ``hz``.

    Adjacency is taken from each packet's position in ``packets`` (already proven gapless and
    in order by ``rtp_stream``'s sequence/timestamp-step check), not from arrival-time gaps:
    capture jitter on a frame's arrival must not merge a run across an intervening silent RTP
    packet, nor split a genuinely back-to-back run. A segment's end covers its last frame's
    full 20 ms window, so a return packet arriving anywhere during that frame still counts.
    The sender is silent during each of its ``pauses``, so a run also ends there.
    """
    paused = {pause["packet"] for pause in pauses}
    segments = []
    start = end = None
    for index, (row, is_tone) in enumerate(zip(packets, _tone_mask(packets, hz))):
        if start is not None and index in paused:
            segments.append((start, end + FRAME_SECONDS))
            start = end = None
        if is_tone:
            arrival = float(row["frame.time_relative"])
            start = arrival if start is None else start
            end = arrival
        elif start is not None:
            segments.append((start, end + FRAME_SECONDS))
            start = end = None
    if start is not None:
        segments.append((start, end + FRAME_SECONDS))
    return segments


def first_packet(packets, hz):
    """Return the index of the first packet that carries ``hz``, or 0 if none does."""
    return next((index for index, is_tone in enumerate(_tone_mask(packets, hz)) if is_tone), 0)


def validate_trace(rows, call_id, *, ua="pjsua2"):
    """Validate one UA's SIP dialog and duplex RTP.

    Only PJSUA2 must start its interruption segment after the return leg starts, because only its
    interruption is triggered by the return audio. SIPp's ``<pause>`` scheduling and baresip's
    fixed-delay ``/ausrc`` switch run on a timer, independent of when the return leg starts. The
    two-segment caller ordering, the return leg starting no earlier than the caller's first
    segment, and the sustained duplex-overlap requirement apply to every UA.

    The caller of a scheduled UA may also skip timestamps without sending. ``may_pause`` says where
    for each UA. ``send_pauses`` in the receipt lists every pause with its packet index and length,
    and ``interrupt_packet`` is the index of the clip switch. The return leg must have no pause.
    """
    require(all(row["ip.src"] == row["ip.dst"] == "127.0.0.1" for row in rows),
            "trace escaped the loopback profile")
    direction, ack, bye = dialog(rows, call_id)
    outgoing, incoming = [], []
    for row in rows:
        if row["rtp.ssrc"] and ack < float(row["frame.time_relative"]) < bye:
            if ports(row) == direction:
                outgoing.append(row)
            elif ports(row) == direction[::-1]:
                incoming.append(row)
            else:
                raise EvidenceError("unexpected RTP flow in call window")
    switch = first_packet(outgoing, INTERRUPT_HZ)
    sent, sent_summary = rtp_stream(outgoing, allowed_pauses=may_pause(ua, switch, len(outgoing)))
    received, received_summary = rtp_stream(incoming)
    first = marker_times(outgoing, FIRST_HZ)
    interrupt = marker_times(outgoing, INTERRUPT_HZ)
    returned = marker_times(incoming, RETURN_HZ)
    require(min(len(first), len(interrupt), len(returned)) >= MIN_MARKERS, "missing synthetic WAV marker on wire")
    require(first[-1] < interrupt[0], "caller segments out of order")
    # The return leg cannot physically precede any caller audio (the shared pbx_peer.py
    # collect_media only replies after receiving the caller's first segment), regardless of
    # whether this UA's interruption is return-triggered or scheduled on a timer.
    require(first[0] < returned[0], "return audio observed before any caller audio was sent")
    if ua == "pjsua2":
        require(returned[0] < interrupt[0], "return-driven interruption out of order")
    # Count overlap against the interruption tone's actual audible segments (maximal runs of
    # consecutive 20 ms frames), not just the span between its first and last marker: a
    # caller interruption segment that falls silent partway through and resumes later must
    # not let return packets arriving during that silent gap count as real duplex overlap.
    interrupt_segments = _tone_segments(outgoing, INTERRUPT_HZ, sent_summary["send_pauses"])
    # Each segment's end is the instant the next (non-tone) frame starts, so the upper bound
    # is exclusive: a return packet landing exactly there belongs to that next frame, not to
    # the tone frame that just ended.
    overlap = sum(
        any(segment_start <= timestamp < segment_end for segment_start, segment_end in interrupt_segments)
        for timestamp in returned
    )
    require(overlap >= MIN_MARKERS, "no sustained duplex RTP during caller interruption")
    return sent, received, {
        "call_id_sha256": call_id,
        "dialog": ["INVITE", "200", "ACK", "BYE", "200"],
        "interrupt_packet": switch,
        "caller_to_pbx": sent_summary,
        "pbx_to_caller": received_summary,
        "overlapping_return_packets": overlap,
    }


def write_reconstructed_tracks(directory, sent, received):
    """Write the shared sent/received RTP-to-WAV reconstruction every UA driver's evidence path uses."""
    caller_name, return_name = RECONSTRUCTED_TRACK_NAMES
    write_wav(directory / caller_name, sent)
    write_wav(directory / return_name, received)
    return {name: file_sha256(directory / name) for name in RECONSTRUCTED_TRACK_NAMES}


def summarize_run(directory, pcap, rows, candidate, package):
    ua = load_evidence(directory / "ua.json")
    peer = load_evidence(directory / "peer.json")
    times = ("answer_ms", "media_ms", "bye_ms")
    require(
        ua["ua_version"] == "2.17" and ua["interrupt_after_rx_frames"] >= 3
        and all(type(ua[key]) is int and ua[key] >= 0 for key in times),
        "missing UA callback evidence",
    )
    require(peer["cleanup"] == "verified", "missing PBX cleanup evidence")
    peer_keys = ("pbx_channel_sha256", "bridge_sha256", "external_media_sha256")
    require(all(re.fullmatch(r"[a-f0-9]{64}", peer[key]) for key in peer_keys),
            "missing PBX correlation hashes")
    sent, returned, trace = validate_trace(rows, ua["call_id_sha256"])
    pkg = inspect_package(package)
    sources = {
        "caller-first.wav": (FIRST_HZ, CALLER_FRAMES),
        "caller-interrupt.wav": (INTERRUPT_HZ, CALLER_FRAMES),
        "ua-return.wav": (RETURN_HZ, MIN_MARKERS),
    }
    for name, (hz, minimum) in sources.items():
        require(count_tone(read_wav(directory / name), hz) >= minimum, f"missing WAV marker: {name}")
    try:
        verify_ingress(read_wav(directory / "pbx-ingress.wav"))
    except ValueError as error:
        raise EvidenceError(str(error)) from error
    reconstructed_wav_sha256 = write_reconstructed_tracks(directory, sent, returned)
    wav_names = (*sources, "pbx-ingress.wav")
    return {
        "evidence_class": "sip_pbx_media_spike",
        "candidate_sha": candidate,
        "pbx_package_sha256": pkg["archive_sha256"],
        "pbx_package_manifest_sha256": pkg["manifest_sha256"],
        "pbx_package": pkg,
        "pcap_sha256": file_sha256(pcap),
        "pcm_profile": {"codec": "PCMU", "rate_hz": RATE, "ptime_ms": 20, "channels": 1},
        "trace": trace,
        "ua": {key: ua[key] for key in ("ua_version", "interrupt_after_rx_frames", *times)},
        "pbx": {key: peer[key] for key in ("cleanup", *peer_keys)},
        "wav_sha256": {
            name: file_sha256(directory / name) for name in wav_names
        } | reconstructed_wav_sha256,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--candidate-sha", required=True)
    parser.add_argument("--pbx-package", required=True, type=Path)
    parser.add_argument("--preflight-package-only", action="store_true")
    args = parser.parse_args()
    try:
        require(re.fullmatch(r"[a-f0-9]{40}", args.candidate_sha), "expected the full candidate SHA")
        if args.preflight_package_only:
            inspect_package(args.pbx_package)
            print("Pinned PBX package archive, manifest, source lock and res_timing_timerfd.so ELF verified")
            return
        pcap = args.directory / "sip-rtp.pcap"
        require(0 < pcap.stat().st_size <= 50 * 1024 * 1024, "PCAP missing or exceeds 50 MiB")
        summary = summarize_run(args.directory, pcap, trace_rows(pcap), args.candidate_sha, args.pbx_package)
        with (args.directory / "summary.json").open("x") as output:
            json.dump(summary, output, indent=2, sort_keys=True)
            output.write("\n")
    except EvidenceError as error:
        parser.exit(1, f"Evidence verification failed: {error}\n")
    except (OSError, ValueError, KeyError, TypeError, tarfile.TarError, subprocess.SubprocessError) as error:
        parser.exit(1, f"Evidence verification failed ({type(error).__name__})\n")
    print("SIP dialog, duplex RTP and WAV evidence verified")


if __name__ == "__main__":
    main()
