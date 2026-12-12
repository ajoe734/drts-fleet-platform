"""Validate a controlled SIP/RTP PCAP and export a media-only evidence summary."""

import argparse
import csv
import io
import json
import re
import subprocess
import tarfile
from pathlib import Path

from audio import (
    CALLER_FRAMES, FIRST_HZ, INTERRUPT_HZ, MIN_MARKERS, RATE, RETURN_HZ, SAMPLES,
    count_tone, file_sha256, read_wav, sha256, ulaw_to_pcm, verify_ingress, write_wav,
)

FIELDS = (
    "frame.time_relative", "ip.src", "ip.dst", "udp.srcport", "udp.dstport",
    "sip.Call-ID", "sip.CSeq.method", "sip.CSeq.seq", "sip.Status-Code",
    "sip.r-uri.user", "sdp.media.port", "rtp.ssrc", "rtp.seq",
    "rtp.timestamp", "rtp.p_type", "rtp.payload",
)
SIGNAL_OUT = ("15061", "15060")
SIGNAL_IN = SIGNAL_OUT[::-1]
PBX_PREFIX = "opt/drts-pbx"
TIMING_MODULES = {"res_timing_timerfd.so", "res_timing_pthread.so"}


class EvidenceError(ValueError):
    pass


def require(condition, reason):
    if not condition:
        raise EvidenceError(reason)


def inspect_package(package):
    with tarfile.open(package, "r:gz") as archive:
        with archive.extractfile(f"{PBX_PREFIX}/share/drts-build.json") as manifest_file:
            manifest = manifest_file.read()
        require(json.loads(manifest)["asteriskVersion"] == "22.12.0", "wrong pinned PBX package version")
        timing_paths = {f"{PBX_PREFIX}/lib/asterisk/modules/{name}" for name in TIMING_MODULES}
        require(any(member.isfile() and member.name in timing_paths for member in archive),
                "PBX package missing an Asterisk timing module for duplex chan_websocket")
    return manifest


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


def rtp_stream(packets):
    require(bool(packets), "missing directional RTP stream")
    require(len({row["rtp.ssrc"] for row in packets}) == 1, "unexpected RTP SSRC change")
    last = None
    pcm = bytearray()
    jitter = 0.0
    for row in packets:
        sequence = int(row["rtp.seq"])
        timestamp = int(row["rtp.timestamp"])
        arrival = float(row["frame.time_relative"])
        payload = bytes.fromhex(row["rtp.payload"].replace(":", ""))
        require(row["rtp.p_type"] == "0" and len(payload) == SAMPLES, "expected 160-byte PCMU RTP")
        if last is not None:
            last_seq, last_ts, last_arrival = last
            require((sequence - last_seq) % 65536 == 1, "RTP loss, reorder or duplicate")
            require((timestamp - last_ts) % 2**32 == SAMPLES, "RTP timestamp step differs from 20 ms")
            difference = abs((arrival - last_arrival) * RATE - SAMPLES)
            jitter += (difference - jitter) / 16
        pcm += ulaw_to_pcm(payload)
        last = sequence, timestamp, arrival
    return bytes(pcm), {"packets": len(packets), "arrival_jitter_ms": round(jitter * 1000 / RATE, 3)}


def marker_times(packets, hz):
    return [
        float(row["frame.time_relative"]) for row in packets
        if count_tone(ulaw_to_pcm(bytes.fromhex(row["rtp.payload"].replace(":", ""))), hz)
    ]


def validate_trace(rows, call_id):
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
    sent, sent_summary = rtp_stream(outgoing)
    received, received_summary = rtp_stream(incoming)
    first = marker_times(outgoing, FIRST_HZ)
    interrupt = marker_times(outgoing, INTERRUPT_HZ)
    returned = marker_times(incoming, RETURN_HZ)
    require(min(len(first), len(interrupt), len(returned)) >= MIN_MARKERS, "missing synthetic WAV marker on wire")
    require(first[0] < returned[0] < interrupt[0] and first[-1] < interrupt[0],
            "caller segments or return-driven interruption out of order")
    overlap = sum(interrupt[0] < timestamp < interrupt[-1] for timestamp in returned)
    require(overlap >= MIN_MARKERS, "no sustained duplex RTP during caller interruption")
    return sent, received, {
        "call_id_sha256": call_id,
        "dialog": ["INVITE", "200", "ACK", "BYE", "200"],
        "caller_to_pbx": sent_summary,
        "pbx_to_caller": received_summary,
        "overlapping_return_packets": overlap,
    }


def summarize_run(directory, pcap, rows, candidate, package):
    ua = json.loads((directory / "ua.json").read_text())
    peer = json.loads((directory / "peer.json").read_text())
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
    manifest = inspect_package(package)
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
    write_wav(directory / "caller-rtp.wav", sent)
    write_wav(directory / "return-rtp.wav", returned)
    wav_names = (*sources, "pbx-ingress.wav", "caller-rtp.wav", "return-rtp.wav")
    return {
        "evidence_class": "sip_pbx_media_spike",
        "candidate_sha": candidate,
        "pbx_package_sha256": file_sha256(package),
        "pbx_package_manifest_sha256": sha256(manifest),
        "pcap_sha256": file_sha256(pcap),
        "pcm_profile": {"codec": "PCMU", "rate_hz": RATE, "ptime_ms": 20, "channels": 1},
        "trace": trace,
        "ua": {key: ua[key] for key in ("ua_version", "interrupt_after_rx_frames", *times)},
        "pbx": {key: peer[key] for key in ("cleanup", *peer_keys)},
        "wav_sha256": {name: file_sha256(directory / name) for name in wav_names},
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
            print("Pinned PBX package version and timing module verified")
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
