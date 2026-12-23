"""Cross-check PJSUA2 summary.json and SIPp/baresip comparison-results.json offline."""

import argparse
import json
import math
from pathlib import Path

from audio import MIN_MARKERS, RATE
from comparison_inputs import PJSUA2_VERSION, _strict_equal_json
from comparison_results import (
    CANDIDATE_SHA_RE, EXPECTED_OFFICIAL_SPIKE_DRIVER, HEX_SHA256_RE,
    PINNED_UA_VERSIONS, RUN_REPORT_FIELDS, RUN_REPORT_MANIFEST_FIELDS, UA_KEYS,
)
from evidence_json import load_evidence
from verify_capture import (
    FRAME_MS, MAX_SEND_PAUSE_MS, PINNED_PBX_PACKAGE, RECONSTRUCTED_TRACK_NAMES, REQUIRED_TIMING_MODULE,
    EvidenceError, may_pause, require,
)


def _fields(value, keys, label):
    require(isinstance(value, dict) and set(value) == set(keys), f"{label} fields mismatch")


def _digest(value, label):
    require(isinstance(value, str) and HEX_SHA256_RE.fullmatch(value),
            f"{label} must be a lowercase SHA-256 digest")
    return value


def _check_hashes(values, names, label):
    _fields(values, names, label)
    for name in names:
        _digest(values[name], f"{label}.{name}")


def _check_pauses(pauses, allowed, label):
    require(isinstance(pauses, list), f"{label} must be a list")
    last = 0
    for pause in pauses:
        _fields(pause, {"packet", "ms"}, label)
        packet, length = pause["packet"], pause["ms"]
        require(type(packet) is int and packet > last and packet in allowed, f"{label} has a pause at a wrong packet")
        require(type(length) is int and length > 0 and length % FRAME_MS == 0, f"{label} has an invalid length")
        last = packet
    require(sum(pause["ms"] for pause in pauses) <= MAX_SEND_PAUSE_MS, f"{label} exceed {MAX_SEND_PAUSE_MS} ms")


def _capture(record, name):
    """Read the identity bound to the dialog, common to both producer formats."""
    trace = record["trace"]
    _fields(trace, {"call_id_sha256", "dialog", "interrupt_packet", "caller_to_pbx", "pbx_to_caller",
                    "overlapping_return_packets"}, f"{name}.trace")
    require(trace["dialog"] == ["INVITE", "200", "ACK", "BYE", "200"], f"{name} dialog mismatch")
    overlap = trace["overlapping_return_packets"]
    require(type(overlap) is int and overlap >= MIN_MARKERS, f"{name} missing duplex overlap")
    for direction in ("caller_to_pbx", "pbx_to_caller"):
        stream = trace[direction]
        _fields(stream, {"packets", "arrival_jitter_ms", "send_pauses"}, f"{name}.{direction}")
        packets, jitter = stream["packets"], stream["arrival_jitter_ms"]
        minimum = overlap if direction == "pbx_to_caller" else 2 * MIN_MARKERS
        require(type(packets) is int and packets >= minimum, f"{name} invalid {direction} packet count")
        require(type(jitter) in (int, float) and 0 <= jitter < math.inf, f"{name} invalid jitter")
        allowed = ()
        if direction == "caller_to_pbx":
            switch = trace["interrupt_packet"]
            require(type(switch) is int and MIN_MARKERS <= switch <= packets - MIN_MARKERS,
                    f"{name} invalid interrupt_packet")
            allowed = may_pause(name, switch, packets)
        _check_pauses(stream["send_pauses"], allowed, f"{name}.{direction}.send_pauses")
    return {
        "call_id_sha256": _digest(trace["call_id_sha256"], f"{name}.trace.call_id_sha256"),
        "pcap_sha256": _digest(record["pcap_sha256"], f"{name}.pcap_sha256"),
    }


def _check_pbx(summary):
    pbx = summary["pbx"]
    correlation = ("pbx_channel_sha256", "bridge_sha256", "external_media_sha256")
    _fields(pbx, {"cleanup", *correlation}, "summary.pbx")
    require(pbx["cleanup"] == "verified", "missing PBX cleanup")
    for field in correlation:
        _digest(pbx[field], f"summary.pbx.{field}")

    # inspect_package owns archive verification. Check the receipt's versions and repeated digests.
    package = summary["pbx_package"]
    sizes = ("archive_bytes", "manifest_bytes", "timing_module_bytes")
    _fields(package, {*sizes, "archive_sha256", "manifest_sha256", "timing_module_sha256",
                      "required_timing_module", "source_commit", "asterisk_version",
                      "pjproject_version", "srtp_version"}, "summary.pbx_package")
    require(all(type(package[k]) is int and package[k] > 0 for k in sizes)
            and package["required_timing_module"] == REQUIRED_TIMING_MODULE
            and package["source_commit"] == PINNED_PBX_PACKAGE.lock["sourceCommit"]
            and package["asterisk_version"] == PINNED_PBX_PACKAGE.asterisk_version
            and package["pjproject_version"] == PINNED_PBX_PACKAGE.pjproject_version
            and package["srtp_version"] == PINNED_PBX_PACKAGE.srtp_version,
            "PBX package metadata mismatch")
    _digest(package["timing_module_sha256"], "timing_module_sha256")
    for field, nested in (("pbx_package_sha256", "archive_sha256"),
                          ("pbx_package_manifest_sha256", "manifest_sha256")):
        require(_digest(summary[field], field) == package[nested], f"{field} mismatch")


def _check_baseline(summary, candidate_sha):
    _fields(summary, {"evidence_class", "candidate_sha", "pbx_package_sha256", "pbx_package_manifest_sha256",
                      "pbx_package", "pcap_sha256", "pcm_profile", "trace", "ua", "pbx", "wav_sha256"},
            "summary")
    require(summary["evidence_class"] == "sip_pbx_media_spike", "wrong summary evidence_class")
    require(summary["candidate_sha"] == candidate_sha, "summary candidate_sha mismatch")
    ua = summary["ua"]
    times = ("answer_ms", "media_ms", "bye_ms")
    _fields(ua, {"ua_version", "interrupt_after_rx_frames", *times}, "summary.ua")
    require(ua["ua_version"] == PJSUA2_VERSION, "PJSUA2 version mismatch")
    frames = ua["interrupt_after_rx_frames"]
    require(type(frames) is int and frames >= 3 and all(type(ua[k]) is int and ua[k] >= 0 for k in times),
            "PJSUA2 requires return-triggered callback evidence")
    require(_strict_equal_json(summary["pcm_profile"], {
        "codec": "PCMU", "rate_hz": RATE, "ptime_ms": 20, "channels": 1,
    }), "PJSUA2 PCM profile mismatch")
    tracks = (*RECONSTRUCTED_TRACK_NAMES, "caller-first.wav", "caller-interrupt.wav",
              "ua-return.wav", "pbx-ingress.wav")
    _check_hashes(summary["wav_sha256"], tracks, "summary.wav_sha256")
    _check_pbx(summary)
    return _capture(summary, "pjsua2") | {"version": ua["ua_version"], "interrupt_after_rx_frames": frames}


def _check_scheduled(record, name, candidate_sha):
    _fields(record, {"ua", "trace", "reconstructed_wav_sha256", *RUN_REPORT_FIELDS}, name)
    require(record["ua"] == name and record["version"] == PINNED_UA_VERSIONS[name],
            f"{name} UA or version mismatch")
    require(record["candidate_sha"] == candidate_sha, f"{name} candidate_sha mismatch")
    require(record["return_triggered_interruption"] is False and record["scheduled_playback_only"] is True
            and record["dynamic_barge_in_status"] == record["fault_injection_status"] == "not_run",
            f"{name} requires scheduled playback only and untested dynamic barge-in and fault injection")
    _check_hashes(record["reconstructed_wav_sha256"], RECONSTRUCTED_TRACK_NAMES, f"{name}.reconstructed_wav_sha256")
    capture = _capture(record, name)
    require(record["call_id_sha256"] == capture["call_id_sha256"], f"{name} Call-ID disagrees with trace")
    return capture | {key: record[key] for key in RUN_REPORT_MANIFEST_FIELDS}


def reconcile_ua_evidence(summary: dict, comparison: dict, *, candidate_sha: str) -> dict:
    """Check the two completed receipts without reading raw captures or awarding hosted credit."""
    require(isinstance(candidate_sha, str) and CANDIDATE_SHA_RE.fullmatch(candidate_sha),
            "expected a full lowercase candidate_sha")
    captures = {"pjsua2": _check_baseline(summary, candidate_sha)}
    _fields(comparison, {"evidence_class", "candidate_sha", "official_spike_driver", *UA_KEYS}, "comparison")
    require(comparison["evidence_class"] == "sip_ua_comparison_result", "wrong comparison evidence_class")
    require(comparison["candidate_sha"] == candidate_sha, "comparison candidate_sha mismatch")
    require(comparison["official_spike_driver"] == EXPECTED_OFFICIAL_SPIKE_DRIVER,
            "official_spike_driver mismatch")
    for name in UA_KEYS:
        captures[name] = _check_scheduled(comparison[name], name, candidate_sha)
    for field in ("call_id_sha256", "pcap_sha256"):
        require(len({capture[field] for capture in captures.values()}) == len(captures),
                f"reused {field} across UAs")
    return {
        "evidence_class": "media_only_deterministic",
        "verification": "offline_ua_reconciliation",
        "candidate_sha": candidate_sha,
        "captures": captures,
        "hosted": "not_run",
        "no_return": "not_checked",
        "live_d2_passes": 0,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--summary", type=Path, required=True)
    parser.add_argument("--comparison-results", type=Path, required=True)
    parser.add_argument("--candidate-sha", required=True)
    args = parser.parse_args()
    try:
        result = reconcile_ua_evidence(
            load_evidence(args.summary), load_evidence(args.comparison_results), candidate_sha=args.candidate_sha,
        )
    except EvidenceError as error:
        parser.exit(1, f"UA reconciliation failed: {error}\n")
    except (OSError, ValueError, RecursionError) as error:
        parser.exit(1, f"Cannot read UA receipts ({type(error).__name__})\n")
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()
