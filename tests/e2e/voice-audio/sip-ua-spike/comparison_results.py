"""Validate post-run SIPp and baresip bidirectional media comparison evidence.

Offline comparison-results entry point. It reuses ``verify_capture.py``'s formal SIP
dialog, duplex RTP, and WAV reconstruction parsing path (the same path the official
PJSUA2 spike driver's ``summarize_run`` uses) instead of duplicating a second parser,
and it cross-checks every post-run capability claim against the pinned
``comparison-manifest.json`` produced by ``comparison_inputs.py``. SIPp and baresip
never expose PJSUA2-style UA/peer callback evidence (``ua.json``/``peer.json``,
``interrupt_after_rx_frames``, ``answer_ms``/``media_ms``/``bye_ms``); this module
does not assume or read any such field. Scheduled SIPp ``<pause>`` playback and
baresip fixed-delay ``/ausrc`` switching are never recorded as return-triggered
interruption, dynamic barge-in, or netem fault injection. This module never starts a
UA, PBX, socket, capture, or call; ``caller.py``/``run-hosted.sh``/``verify_capture.py``
remain the official spike driver and keep their own strict PJSUA2
return-triggered-interruption determination unchanged.
"""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from typing import Any

from audio import sha256
from comparison_inputs import BARESIP_VERSION, SIPP_VERSION, TIMED_PLAYBACK_NOT_RETURN_TRIGGER_NOTICE
from verify_capture import EvidenceError, trace_rows, validate_trace, write_reconstructed_tracks

UA_KEYS = ("sipp", "baresip")
PINNED_UA_VERSIONS = {"sipp": SIPP_VERSION, "baresip": BARESIP_VERSION}
RUN_REPORT_FIELDS = (
    "version",
    "return_triggered_interruption",
    "scheduled_playback_only",
    "dynamic_barge_in_status",
    "fault_injection_status",
)


class ComparisonResultError(EvidenceError):
    """Raised when post-run SIPp/baresip comparison evidence fails formal validation."""


def require(condition: bool, reason: str) -> None:
    """Raise ``ComparisonResultError`` with ``reason`` when ``condition`` is false."""
    if not condition:
        raise ComparisonResultError(reason)


def _load_manifest(bundle_dir: Path) -> dict[str, Any]:
    """Load comparison-manifest.json and defensively re-check the fields this module trusts."""
    manifest_path = Path(bundle_dir) / "comparison-manifest.json"
    require(
        not manifest_path.is_symlink() and manifest_path.is_file(),
        f"missing comparison-manifest.json: {manifest_path}",
    )
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ComparisonResultError(f"invalid comparison-manifest.json: {error}") from error
    require(isinstance(manifest, dict), "comparison-manifest.json must be a JSON object")
    for ua_key in UA_KEYS:
        section = manifest.get(ua_key)
        require(isinstance(section, dict), f"comparison-manifest.json missing {ua_key} section")
        require(
            section.get("version") == PINNED_UA_VERSIONS[ua_key],
            f"comparison-manifest.json {ua_key}.version does not match pinned {PINNED_UA_VERSIONS[ua_key]}",
        )
        require(
            section.get("return_triggered_interruption") is False,
            f"comparison-manifest.json {ua_key}.return_triggered_interruption must be false",
        )
        require(
            section.get("scheduled_playback_only") is True,
            f"comparison-manifest.json {ua_key}.scheduled_playback_only must be true",
        )
        require(
            section.get("dynamic_barge_in_status") == "not_run",
            f"comparison-manifest.json {ua_key}.dynamic_barge_in_status must be not_run",
        )
        require(
            section.get("fault_injection_status") == "not_run",
            f"comparison-manifest.json {ua_key}.fault_injection_status must be not_run",
        )
    return manifest


def validate_run_report(ua_key: str, manifest_section: dict[str, Any], report: Any) -> dict[str, Any]:
    """Validate a UA-agnostic post-run capability report against the pinned comparison manifest.

    Scheduled playback must never be recorded as return-triggered interruption, dynamic
    barge-in, or netem fault injection, regardless of what the report claims.
    """
    require(ua_key in UA_KEYS, f"unexpected UA key: {ua_key!r}")
    require(isinstance(report, dict), f"{ua_key} run report must be a JSON object")
    require(set(report.keys()) == set(RUN_REPORT_FIELDS), f"{ua_key} run report keys mismatch")
    for field in RUN_REPORT_FIELDS:
        require(
            report[field] == manifest_section[field],
            f"{ua_key} run report {field} disagrees with pinned comparison manifest "
            f"(expected {manifest_section[field]!r}, got {report[field]!r})",
        )
    require(
        report["return_triggered_interruption"] is False,
        f"{ua_key} run report violates pinned capability limit: {TIMED_PLAYBACK_NOT_RETURN_TRIGGER_NOTICE}",
    )
    require(
        report["scheduled_playback_only"] is True,
        f"{ua_key} run report must record scheduled_playback_only=true",
    )
    require(
        report["dynamic_barge_in_status"] == "not_run",
        f"{ua_key} dynamic barge-in remains untested; run report must record not_run",
    )
    require(
        report["fault_injection_status"] == "not_run",
        f"{ua_key} netem fault injection remains untested; run report must record not_run",
    )
    return dict(report)


def summarize_ua_capture(
    ua_key: str,
    directory: Path,
    rows: list[dict[str, str]],
    call_id_sha256: str,
    manifest_section: dict[str, Any],
    report: Any,
) -> dict[str, Any]:
    """Validate one UA's SIP dialog, duplex RTP, and run report via the shared formal parsing path."""
    validated_report = validate_run_report(ua_key, manifest_section, report)
    sent, received, trace = validate_trace(rows, call_id_sha256)
    reconstructed_wav_sha256 = write_reconstructed_tracks(Path(directory), sent, received)
    return {
        "ua": ua_key,
        "trace": trace,
        "reconstructed_wav_sha256": reconstructed_wav_sha256,
        **validated_report,
    }


def compare_results(
    bundle_dir: Path,
    *,
    candidate_sha: str,
    captures: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """Validate SIPp and baresip post-run evidence against one offline comparison bundle.

    ``captures`` maps each UA key to a dict with ``directory``, ``rows``,
    ``call_id_sha256``, and ``report`` entries.
    """
    require(set(captures.keys()) == set(UA_KEYS), "comparison results require both sipp and baresip captures")
    manifest = _load_manifest(bundle_dir)
    summaries = {
        ua_key: summarize_ua_capture(
            ua_key,
            data["directory"],
            data["rows"],
            data["call_id_sha256"],
            manifest[ua_key],
            data["report"],
        )
        for ua_key, data in captures.items()
    }
    return {
        "evidence_class": "sip_ua_comparison_result",
        "candidate_sha": candidate_sha,
        "official_spike_driver": manifest.get("official_spike_driver"),
        "sipp": summaries["sipp"],
        "baresip": summaries["baresip"],
    }


def _load_run_report(path: Path) -> Any:
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ComparisonResultError(f"invalid run report ({path}): {error}") from error


def main() -> None:
    """CLI entrypoint comparing a hosted SIPp and baresip run's captured PCAP/report evidence."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle_dir", type=Path)
    parser.add_argument("--candidate-sha", required=True)
    for ua_key in UA_KEYS:
        parser.add_argument(f"--{ua_key}-directory", required=True, type=Path)
        parser.add_argument(f"--{ua_key}-pcap", required=True, type=Path)
        parser.add_argument(f"--{ua_key}-call-id", required=True)
        parser.add_argument(f"--{ua_key}-report", required=True, type=Path)
    args = parser.parse_args()
    try:
        require(re.fullmatch(r"[a-f0-9]{40}", args.candidate_sha) is not None, "expected the full candidate SHA")
        captures = {}
        for ua_key in UA_KEYS:
            pcap = getattr(args, f"{ua_key}_pcap")
            require(0 < pcap.stat().st_size <= 50 * 1024 * 1024, f"{ua_key} PCAP missing or exceeds 50 MiB")
            captures[ua_key] = {
                "directory": getattr(args, f"{ua_key}_directory"),
                "rows": trace_rows(pcap),
                "call_id_sha256": sha256(getattr(args, f"{ua_key}_call_id").encode()),
                "report": _load_run_report(getattr(args, f"{ua_key}_report")),
            }
        result = compare_results(args.bundle_dir, candidate_sha=args.candidate_sha, captures=captures)
        output_path = Path(args.bundle_dir) / "comparison-results.json"
        with output_path.open("x") as output:
            json.dump(result, output, indent=2, sort_keys=True)
            output.write("\n")
    except ComparisonResultError as error:
        parser.exit(1, f"Comparison result verification failed: {error}\n")
    except (OSError, ValueError, KeyError, TypeError) as error:
        parser.exit(1, f"Comparison result verification failed ({type(error).__name__})\n")
    print("SIPp and baresip comparison SIP dialog, duplex RTP, and WAV evidence verified")


if __name__ == "__main__":
    main()
