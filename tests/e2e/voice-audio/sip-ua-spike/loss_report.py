"""Compare how the three UAs keep one call going while run-isolated.sh drops known RTP packets.

The runner's nftables rule drops each RTP packet whose sequence number has 5 in its low four
bits, in both directions, before the capture sees it. SIP is not touched. The capture must miss
exactly those packets. The strict verifier's send pause rules still apply, and the report lists each
pause. Delay, jitter and reordering are not part of this run.
"""

import argparse
import json
import subprocess
from pathlib import Path

from audio import FIRST_HZ, INTERRUPT_HZ, MIN_MARKERS, RETURN_HZ, sha256
from comparison_results import CANDIDATE_SHA_RE
from evidence_json import load_evidence
from verify_capture import (
    EvidenceError, dialog, file_sha256, first_packet, marker_times, may_pause, ports, require, send_pauses, trace_rows,
)

UAS = {"pjsua2": "baseline", "sipp": "sipp", "baresip": "baresip"}
EXIT_STATUS = "caller_status=0\npeer_status=0\ncapture_status=0\n"


def dropped(sequence):
    return sequence % 16 == 5


def check_direction(packets, name, allowed_pauses=()):
    """Return one direction's packet and loss counts and send pauses, or raise on any other gap."""
    require(bool(packets), f"{name}: missing RTP stream")
    require(len({row["rtp.ssrc"] for row in packets}) == 1, f"{name}: unexpected RTP SSRC change")
    sequences = [int(row["rtp.seq"]) for row in packets]
    require(not any(map(dropped, sequences)), f"{name}: a packet passed the loss rule")
    lost = 0
    for last, current in zip(sequences, sequences[1:]):
        gap = [(last + step) % 65536 for step in range(1, (current - last) % 65536)]
        require(current != last and len(gap) <= 1 and all(map(dropped, gap)),
                f"{name}: loss, reorder or duplicate outside the rule")
        lost += len(gap)
    require(lost > 0, f"{name}: the loss rule dropped nothing")
    try:
        pauses = send_pauses(packets, allowed_pauses)
    except EvidenceError as error:
        raise EvidenceError(f"{name}: {error}") from error
    return {"packets": len(packets), "lost": lost, "send_pauses": pauses}


def check_ua(rows, ua):
    call_ids = {row["sip.Call-ID"] for row in rows} - {""}
    require(len(call_ids) == 1, f"expected one SIP dialog, found {len(call_ids)}")
    call_id_sha256 = sha256(call_ids.pop().encode())
    direction, ack, bye = dialog(rows, call_id_sha256)
    media = [row for row in rows if row["rtp.ssrc"] and ack < float(row["frame.time_relative"]) < bye]
    require({ports(row) for row in media} <= {direction, direction[::-1]}, "unexpected RTP flow in call window")
    outgoing = [row for row in media if ports(row) == direction]
    incoming = [row for row in media if ports(row) == direction[::-1]]
    switch = first_packet(outgoing, INTERRUPT_HZ)
    result = {
        "call_id_sha256": call_id_sha256,
        "interrupt_packet": switch,
        "caller_to_pbx": check_direction(outgoing, "caller_to_pbx", may_pause(ua, switch, len(outgoing))),
        "pbx_to_caller": check_direction(incoming, "pbx_to_caller"),
    }
    first, interrupt = (marker_times(outgoing, hz) for hz in (FIRST_HZ, INTERRUPT_HZ))
    returned = marker_times(incoming, RETURN_HZ)
    require(min(len(first), len(interrupt), len(returned)) >= MIN_MARKERS, "missing synthetic WAV marker on wire")
    require(first[0] < returned[0] and first[-1] < interrupt[0], "media segments out of order")
    if ua == "pjsua2":
        require(returned[0] < interrupt[0], "return-driven interruption out of order")
    return result | {
        "markers": {"first": len(first), "interrupt": len(interrupt), "return": len(returned)},
        "return_triggered_interruption": ua == "pjsua2",
    }


def build_report(evidence, candidate_sha):
    require(CANDIDATE_SHA_RE.fullmatch(candidate_sha), "expected the full candidate SHA")
    results = {}
    for ua, mode in UAS.items():
        directory = evidence / f"loss-{mode}"
        try:
            require((directory / "exit-status.txt").read_text() == EXIT_STATUS, "UA, peer or capture failed")
            require(load_evidence(directory / "peer.json")["cleanup"] == "verified", "missing PBX cleanup evidence")
            pcap = directory / "sip-rtp.pcap"
            results[ua] = check_ua(trace_rows(pcap), ua) | {"pcap_sha256": file_sha256(pcap)}
        except EvidenceError as error:
            raise EvidenceError(f"{ua}: {error}") from error
    for field in ("call_id_sha256", "pcap_sha256"):
        require(len({result[field] for result in results.values()}) == len(UAS), f"reused {field} across UAs")
    return {
        "evidence_class": "media_only_deterministic",
        "verification": "rtp_loss_comparison",
        "candidate_sha": candidate_sha,
        "rule": "both directions, RTP sequence & 15 == 5",
        "uas": results,
        "delay_jitter_reorder": "not_run",
        "live_d2_passes": 0,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("evidence", type=Path)
    parser.add_argument("--candidate-sha", required=True)
    args = parser.parse_args()
    try:
        report = build_report(args.evidence, args.candidate_sha)
    except EvidenceError as error:
        parser.exit(1, f"Loss report failed: {error}\n")
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        parser.exit(1, f"Loss report failed ({type(error).__name__})\n")
    print(json.dumps(report, sort_keys=True))


if __name__ == "__main__":
    main()
