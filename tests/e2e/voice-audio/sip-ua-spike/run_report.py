"""Write the run report comparison_results.py needs for one SIPp or baresip run.

``run-hosted.sh`` calls this after the UA, the peer and the capture have all finished cleanly.
Every measured value comes from that run's own files: the UA's version output, the peer's
cleanup record and the PCAP. The UA plays on a timer, so the capability fields are fixed and
never claim return-triggered interruption, dynamic barge-in or fault injection.

The raw Call-ID goes only to the private ``call-id`` file, for ``comparison_results.py``.
"""

import argparse
import json
import re
import subprocess
from pathlib import Path

from audio import file_sha256, sha256
from comparison_inputs import _write_private_text
from comparison_results import CANDIDATE_SHA_RE, PINNED_UA_VERSIONS, UA_KEYS
from evidence_json import EvidenceError, load_evidence
from verify_capture import require, trace_rows, validate_trace

VERSION_LINES = {
    # " SIPp v3.8.0-TLS-PCAP." The suffixes name build options, not a different version.
    "sipp": re.compile(r"^ SIPp v(\S+?)(?:-(?:TLS|SCTP|PCAP|LUA))*\.$", re.MULTILINE),
    "baresip": re.compile(r"^baresip v(\S+) Copyright ", re.MULTILINE),
}


def ua_version(ua, output):
    versions = VERSION_LINES[ua].findall(output)
    require(len(versions) == 1, f"expected one {ua} version line, found {len(versions)}")
    require(versions[0] == PINNED_UA_VERSIONS[ua],
            f"{ua} reported version {versions[0]}, expected {PINNED_UA_VERSIONS[ua]}")
    return versions[0]


def build_report(directory, ua, candidate_sha):
    """Return the raw Call-ID and the run report, or raise without writing anything."""
    require(CANDIDATE_SHA_RE.fullmatch(candidate_sha), "expected the full candidate SHA")
    version = ua_version(ua, (directory / "ua-version.txt").read_text(encoding="utf-8", errors="replace"))
    require(load_evidence(directory / "peer.json")["cleanup"] == "verified", "missing PBX cleanup evidence")
    pcap = directory / "sip-rtp.pcap"
    require(0 < pcap.stat().st_size <= 50 * 1024 * 1024, "PCAP missing or exceeds 50 MiB")
    rows = trace_rows(pcap)
    call_ids = {row["sip.Call-ID"] for row in rows} - {""}
    require(len(call_ids) == 1, f"expected one SIP dialog in the capture, found {len(call_ids)}")
    call_id = call_ids.pop()
    call_id_sha256 = sha256(call_id.encode())
    validate_trace(rows, call_id_sha256, require_return_triggered=False, allow_switch_pause=ua == "baresip")
    return call_id, {
        "candidate_sha": candidate_sha,
        "call_id_sha256": call_id_sha256,
        "pcap_sha256": file_sha256(pcap),
        "version": version,
        "return_triggered_interruption": False,
        "scheduled_playback_only": True,
        "dynamic_barge_in_status": "not_run",
        "fault_injection_status": "not_run",
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--ua", required=True, choices=UA_KEYS)
    parser.add_argument("--candidate-sha", required=True)
    args = parser.parse_args()
    try:
        call_id, report = build_report(args.directory, args.ua, args.candidate_sha)
        _write_private_text(args.directory / "call-id", call_id)
        _write_private_text(args.directory / "run-report.json", json.dumps(report, indent=2, sort_keys=True) + "\n")
    except EvidenceError as error:
        parser.exit(1, f"Run report failed: {error}\n")
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        parser.exit(1, f"Run report failed ({type(error).__name__})\n")
    print(f"{args.ua} {report['version']} run report written (scheduled playback only)")


if __name__ == "__main__":
    main()
