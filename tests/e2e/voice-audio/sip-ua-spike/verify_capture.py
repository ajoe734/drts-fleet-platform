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


PINNED_PBX_PACKAGE = PackagePin(
    archive_bytes=18_636_049,
    archive_sha256="77a9f65f480c41d05183e7b51cb77bfdb9313c67712ce746161cbbf42964baa7",
    manifest_bytes=51_399,
    manifest_sha256="38b941471bc23900be82f14260be7a832360c8ea822aad417d6a07eb173dbdbb",
    timing_bytes=257_224,
    timing_sha256="6f23b7da49173766de39cfb99009ea89a4f59ba22091501624fef0b0b4d2ada9",
    asterisk_version="22.12.0",
    pjproject_version="2.17",
    srtp_version="2.6.0",
    buildopt_sum="da6642af068ee5e6490c5b1d2cc1d238",
    lock={
        "sourceCommit": "6336b2b94982e5adbe4b02c24221d53a7b130d8c",
        "sourceFileSha256": {
            "infra/gcp/voice-pbx/lib/constants.ts": "c05cbc50ad1671f5fd80e65d33051b64c5b8f03e4c09b356c2539dd3fea2c74e",
            "infra/gcp/voice-pbx/templates/asterisk-build-manifest.yaml.template": "f4e7651b71b12f23015a34f1166510025043d61f0342ba76ed9e1319daa29b50",
        },
        "sysrootProfileSha256": "9921edbdfebdf4ad9d47487d40a7af24c9465be1be8f488fa734c63ef439b5c3",
        "hostPackages": {
            "libuuid1:amd64": "2.39.3-9ubuntu6.7",
            "binutils": "2.42-4ubuntu2.11",
            "gcc-13": "13.3.0-6ubuntu2~24.04.2",
            "libc6:amd64": "2.39-0ubuntu8.13",
            "libc6-dev:amd64": "2.39-0ubuntu8.13",
            "libgcc-13-dev:amd64": "13.3.0-6ubuntu2~24.04.2",
            "linux-libc-dev:amd64": "6.8.0-155.155",
            "make": "4.3-4.1build2",
            "libedit2:amd64": "3.1-20230828-1build1",
            "libjansson4:amd64": "2.14-2build2",
            "libmd0:amd64": "1.1.0-2build1.1",
            "libsqlite3-0:amd64": "3.45.1-1ubuntu2.12",
            "libssl3t64:amd64": "3.0.13-0ubuntu3.18",
            "libtinfo6:amd64": "6.4+20240113-1ubuntu2.2",
        },
        "hostLibrarySha256": {
            "libuuid.so.1": "1f948265b4fb93282cf6cc720a61779cf14a6a063d1e275564589f15dc0bd33b",
            "libedit.so.2": "195c607216f8581dbf516346ed38f4c73500cac4b84e18eb0a4fd49931e4cd56",
            "libtinfo.so.6": "e6089d7bb95eee5b545f3770dd69095b0bca47d26701cad145af429561d16306",
            "libmd.so.0": "423e18586b6ea740f4465afd64f7a9a4cb7264ed979c8e7256f9085af5345fef",
            "libssl.so.3": "4d1e02ad7927d724df5b3d59d6ec4f5a04e871fb74daf01c18d0714e2fafed2f",
            "libcrypto.so.3": "2785b623b3867b92d9c996b65b475a2e7ea048fd62155b80db5fbc1ead88b05e",
            "libjansson.so.4": "c49935a4b3ac599064281b1f257576087806d0dad7ec46f353bd983b052c5e26",
            "libsqlite3.so.0": "fa6d79b17cd5245e288746e4de641e1b75bae90e56aa6287866030efb55a59ba",
        },
        "asterisk": {
            "version": "22.12.0",
            "url": "https://downloads.asterisk.org/pub/telephony/asterisk/releases/asterisk-22.12.0.tar.gz",
            "sha256": "f8b2ba98aac6c4ff3376bc0a2868bea6ed577ca684efb7ec739ae6e8ce6e35e2",
        },
        "pjproject": {
            "version": "2.17",
            "revision": "4d3b9cfdf9fe4f68d3674191707415faceec0ec6",
            "url": "https://raw.githubusercontent.com/asterisk/third-party/4d3b9cfdf9fe4f68d3674191707415faceec0ec6/pjproject/2.17/pjproject-2.17.tar.bz2",
            "sha256": "04b2eb1f0f01aa0ad1945b167171843448a51aa6b7c3e806496d434f13a112b7",
        },
        "libsrtp": {
            "version": "2.6.0",
            "revision": "fd08747fa6800b321d53e15feb34da12dc697dee",
            "url": "https://codeload.github.com/cisco/libsrtp/tar.gz/refs/tags/v2.6.0",
            "sha256": "bf641aa654861be10570bfc137d1441283822418e9757dc71ebb69a6cf84ea6b",
        },
        "hostLinkAliases": {
            "libuuid.so": "libuuid.so.1",
            "libedit.so": "libedit.so.2",
            "libtinfo.so": "libtinfo.so.6",
            "libmd.so": "libmd.so.0",
            "libssl.so": "libssl.so.3",
            "libcrypto.so": "libcrypto.so.3",
            "libjansson.so": "libjansson.so.4",
            "libsqlite3.so": "libsqlite3.so.0",
        },
    },
)


def require(condition, reason):
    if not condition:
        raise EvidenceError(reason)


def _verify_package(package, pin):
    """Verify the pinned #3866 PBX archive, drts-build.json manifest, source lock, and internal ELFs."""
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
        require(lock == pin.lock, "PBX package lock does not match pinned #3866 inputs.lock.json")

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


def rtp_stream(packets, *, pause_at=None):
    """Decode one gapless RTP stream.

    Only the packet at index ``pause_at`` may follow a send pause. Its sequence number must still
    be the next one, and the skipped timestamps must match the time that really passed. The
    decoded track then gets the same length of silence.
    """
    require(bool(packets), "missing directional RTP stream")
    require(len({row["rtp.ssrc"] for row in packets}) == 1, "unexpected RTP SSRC change")
    last = None
    pcm = bytearray()
    jitter = 0.0
    paused_frames = 0
    for index, row in enumerate(packets):
        sequence = int(row["rtp.seq"])
        timestamp = int(row["rtp.timestamp"])
        arrival = float(row["frame.time_relative"])
        payload = bytes.fromhex(row["rtp.payload"].replace(":", ""))
        require(row["rtp.p_type"] == "0" and len(payload) == SAMPLES, "expected 160-byte PCMU RTP")
        if last is not None:
            last_seq, last_ts, last_arrival = last
            require((sequence - last_seq) % 65536 == 1, "RTP loss, reorder or duplicate")
            step = (timestamp - last_ts) % 2**32
            elapsed = (arrival - last_arrival) * RATE
            if index == pause_at and step != SAMPLES:
                require(step > SAMPLES and step % SAMPLES == 0 and abs(elapsed - step) < SAMPLES / 2,
                        "RTP send pause does not match its packet times")
                paused_frames = step // SAMPLES - 1
                pcm += SILENCE * paused_frames
            else:
                require(step == SAMPLES, "RTP timestamp step differs from 20 ms")
            difference = abs(elapsed - step)
            jitter += (difference - jitter) / 16
        pcm += ulaw_to_pcm(payload)
        last = sequence, timestamp, arrival
    summary = {"packets": len(packets), "arrival_jitter_ms": round(jitter * 1000 / RATE, 3)}
    if pause_at is not None:
        summary["switch_pause_ms"] = paused_frames * SAMPLES * 1000 // RATE
    return bytes(pcm), summary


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


def _tone_segments(packets, hz):
    """Group one direction's packets into maximal runs of consecutive frames carrying ``hz``.

    Adjacency is taken from each packet's position in ``packets`` (already proven gapless and
    in order by ``rtp_stream``'s sequence/timestamp-step check), not from arrival-time gaps:
    capture jitter on a frame's arrival must not merge a run across an intervening silent RTP
    packet, nor split a genuinely back-to-back run. A segment's end covers its last frame's
    full 20 ms window, so a return packet arriving anywhere during that frame still counts.
    """
    segments = []
    start = end = None
    for row, is_tone in zip(packets, _tone_mask(packets, hz)):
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


def validate_trace(rows, call_id, *, require_return_triggered=True):
    """Validate one UA's SIP dialog and duplex RTP.

    ``require_return_triggered`` gates the PJSUA2-only check that the return leg must start
    before the caller's interruption segment (i.e. the interruption was triggered by the
    return audio). SIPp's ``<pause>`` scheduling and baresip's fixed-delay ``/ausrc`` switch
    their caller segment on a timer, independent of when the return leg happens to start, so
    callers comparing scheduled playback must pass ``require_return_triggered=False``; the
    two-segment caller ordering, the return leg starting no earlier than the caller's first
    segment, and the sustained duplex-overlap requirement always apply regardless of this flag.

    A scheduled second file may also start a little late. Both UAs then skip the timestamps of the
    frames that they did not send, so the first interruption packet may follow a pause. The pause
    length is reported. PJSUA2 sends silence instead, so its stream must have no pause.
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
    switch = None
    if not require_return_triggered:
        switch = next((index for index, is_tone in enumerate(_tone_mask(outgoing, INTERRUPT_HZ)) if is_tone), 0)
    sent, sent_summary = rtp_stream(outgoing, pause_at=switch)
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
    if require_return_triggered:
        require(returned[0] < interrupt[0], "return-driven interruption out of order")
    # Count overlap against the interruption tone's actual audible segments (maximal runs of
    # consecutive 20 ms frames), not just the span between its first and last marker: a
    # caller interruption segment that falls silent partway through and resumes later must
    # not let return packets arriving during that silent gap count as real duplex overlap.
    interrupt_segments = _tone_segments(outgoing, INTERRUPT_HZ)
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
