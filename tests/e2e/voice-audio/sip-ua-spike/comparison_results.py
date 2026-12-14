"""Validate post-run SIPp and baresip bidirectional media comparison evidence.

Offline comparison-results entry point. It reuses ``verify_capture.py``'s formal SIP
dialog, duplex RTP, and WAV reconstruction parsing path (the same path the official
PJSUA2 spike driver's ``summarize_run`` uses) instead of duplicating a second parser,
and it cross-checks every post-run capability claim against the pinned
``comparison-manifest.json`` produced by ``comparison_inputs.py``: the manifest's
``official_spike_driver`` identity, isolated ``fixture_profile``, pinned input file
digests, and each UA's ``return_capture`` contract are all re-verified against the
manifest file and bundle contents on disk, since the manifest is rewritable evidence
between bundle generation and this post-run comparison. SIPp and baresip never expose
PJSUA2-style UA/peer callback evidence (``ua.json``/``peer.json``,
``interrupt_after_rx_frames``, ``answer_ms``/``media_ms``/``bye_ms``); this module
does not assume or read any such field. Scheduled SIPp ``<pause>`` playback and
baresip fixed-delay ``/ausrc`` switching are never recorded as return-triggered
interruption, dynamic barge-in, or netem fault injection, and the shared
``verify_capture.validate_trace`` path distinguishes the two: SIPp/baresip's timed
playback only requires the caller's two segments to stay in order and the return leg
to sustain duplex overlap during the interruption, not that the return leg precede the
interruption (the PJSUA2 return-triggered ordering `verify_capture.summarize_run` keeps
unchanged). SIPp and baresip are independent calls, so their captures must carry
distinct Call-IDs; a reused capture across UA keys is rejected. This module never
starts a UA, PBX, socket, capture, or call; ``caller.py``/``run-hosted.sh``/
``verify_capture.py`` remain the official spike driver and keep their own strict PJSUA2
return-triggered-interruption determination unchanged.
"""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from typing import Any

from audio import RATE, file_sha256, sha256
from comparison_inputs import (
    BARESIP_VERSION,
    CAPTURE_FILTER,
    EXPECTED_RECONSTRUCTED_WAVS,
    PJSUA2_VERSION,
    SIPP_VERSION,
    TIMED_PLAYBACK_NOT_RETURN_TRIGGER_NOTICE,
    ComparisonTarget,
)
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
CANDIDATE_SHA_RE = re.compile(r"[a-f0-9]{40}")

# The official_spike_driver block comparison_inputs.py pins into comparison-manifest.json;
# re-checked here (rather than written through unverified) since the manifest file is
# rewritable evidence between bundle generation and this post-run comparison.
EXPECTED_OFFICIAL_SPIKE_DRIVER = {
    "entrypoint": "tests/e2e/voice-audio/sip-ua-spike/caller.py",
    "ua": "PJSUA2",
    "version": PJSUA2_VERSION,
    "runner": "tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh",
    "verifier": "tests/e2e/voice-audio/sip-ua-spike/verify_capture.py",
}

# comparison_inputs.py's isolated bundle layout (stable directory/file names from
# generate_comparison_inputs); re-verified here against the on-disk bytes so a rewritten
# manifest cannot claim a tampered size/hash for an input file untouched by the actual run.
EXPECTED_MANIFEST_FILE_PATHS = {
    "first_wav": "audio/caller-first.wav",
    "interrupt_wav": "audio/caller-interrupt.wav",
    "first_ulaw": "sipp/caller-first.ulaw",
    "interrupt_ulaw": "sipp/caller-interrupt.ulaw",
    "sipp_xml": "sipp/uac-media-spike.xml",
    "baresip_config": "baresip/config",
    "baresip_accounts": "baresip/accounts",
    "baresip_contacts": "baresip/contacts",
    "baresip_control_sequence": "baresip/control-sequence.txt",
}

RETURN_CAPTURE_KEYS = {
    "sipp": {"interface", "capture_filter", "reconstructed_wavs"},
    "baresip": {"interface", "capture_filter", "reconstructed_wavs", "ua_rx_dump"},
}


def _expected_fixture_profile() -> dict[str, Any]:
    """Re-derive comparison_inputs.py's pinned isolated loopback profile for the default target."""
    target = ComparisonTarget()
    return {
        "target_uri": f"sip:{target.target_user}@{target.host}:{target.target_sip_port}",
        "caller_uri": f"sip:{target.caller_user}@{target.host}:{target.caller_sip_port}",
        "caller_rtp_port": target.caller_rtp_port,
        "caller_rtcp_port": target.caller_rtcp_port,
        "pbx_rtp_port_range": [target.pbx_rtp_port_start, target.pbx_rtp_port_end],
        "codec": target.codec,
        "payload_type": target.payload_type,
        "rate_hz": RATE,
        "channels": 1,
        "ptime_ms": target.ptime_ms,
        "max_calls": target.max_calls,
        "register_interval": target.register_interval,
    }


class ComparisonResultError(EvidenceError):
    """Raised when post-run SIPp/baresip comparison evidence fails formal validation."""


def require(condition: bool, reason: str) -> None:
    """Raise ``ComparisonResultError`` with ``reason`` when ``condition`` is false."""
    if not condition:
        raise ComparisonResultError(reason)


def _load_manifest(bundle_dir: Path) -> dict[str, Any]:
    """Load comparison-manifest.json and defensively re-check every field this module trusts.

    This re-checks the post-run-stable parts of comparison_inputs.py's bundle contract
    (official spike driver identity, fixture profile, pinned input file digests, and each
    UA's return-capture contract) directly against the manifest file and the bundle's input
    files on disk. It deliberately does not call comparison_inputs.py's pre-run gates (e.g.
    requiring sipp-messages.log to not yet exist): this module runs after SIPp and baresip
    have already produced their post-run capture output in ``bundle_dir``.
    """
    bundle_dir = Path(bundle_dir)
    manifest_path = bundle_dir / "comparison-manifest.json"
    require(
        not manifest_path.is_symlink() and manifest_path.is_file(),
        f"missing comparison-manifest.json: {manifest_path}",
    )
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ComparisonResultError(f"invalid comparison-manifest.json: {error}") from error
    require(isinstance(manifest, dict), "comparison-manifest.json must be a JSON object")

    require(
        manifest.get("official_spike_driver") == EXPECTED_OFFICIAL_SPIKE_DRIVER,
        "comparison-manifest.json official_spike_driver does not match the pinned spike driver",
    )

    profile = manifest.get("fixture_profile")
    expected_profile = _expected_fixture_profile()
    require(
        isinstance(profile, dict) and set(profile.keys()) == set(expected_profile.keys())
        and all(
            type(profile[key]) is type(expected_profile[key]) and profile[key] == expected_profile[key]
            for key in expected_profile
        ),
        "comparison-manifest.json fixture_profile does not match the pinned isolated loopback profile",
    )

    files = manifest.get("files")
    require(
        isinstance(files, dict) and set(files.keys()) == set(EXPECTED_MANIFEST_FILE_PATHS),
        "comparison-manifest.json files map does not match the pinned bundle layout",
    )
    resolved_root = bundle_dir.resolve()
    for key, expected_rel in EXPECTED_MANIFEST_FILE_PATHS.items():
        entry = files[key]
        require(
            isinstance(entry, dict) and set(entry.keys()) == {"path", "bytes", "sha256"}
            and entry.get("path") == expected_rel and type(entry.get("bytes")) is int
            and entry["bytes"] > 0 and isinstance(entry.get("sha256"), str),
            f"comparison-manifest.json files.{key} does not match the pinned bundle layout",
        )
        file_path = bundle_dir / entry["path"]
        require(
            not file_path.is_symlink() and file_path.is_file()
            and file_path.resolve().is_relative_to(resolved_root),
            f"comparison-manifest.json files.{key} target missing or escapes the bundle: {file_path}",
        )
        require(
            file_path.stat().st_size == entry["bytes"] and file_sha256(file_path) == entry["sha256"],
            f"comparison-manifest.json files.{key} size or SHA-256 does not match the on-disk input",
        )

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
        capture = section.get("return_capture")
        require(
            isinstance(capture, dict) and set(capture.keys()) == RETURN_CAPTURE_KEYS[ua_key]
            and capture.get("interface") == "lo" and capture.get("capture_filter") == CAPTURE_FILTER
            and list(capture.get("reconstructed_wavs", [])) == list(EXPECTED_RECONSTRUCTED_WAVS),
            f"comparison-manifest.json {ua_key}.return_capture does not match the pinned loopback capture contract",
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
    """Validate one UA's SIP dialog, duplex RTP, and run report via the shared formal parsing path.

    SIPp's ``<pause>`` schedule and baresip's fixed-delay ``/ausrc`` switch the caller's
    segment on a timer, not in response to the return leg, so this calls the shared
    ``validate_trace`` with ``require_return_triggered=False``; the two-segment caller
    ordering and the sustained duplex-overlap requirement still apply unchanged.
    """
    validated_report = validate_run_report(ua_key, manifest_section, report)
    sent, received, trace = validate_trace(rows, call_id_sha256, require_return_triggered=False)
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
    ``call_id_sha256``, and ``report`` entries. SIPp and baresip are two independent calls
    against the PBX, so their captures must come from two distinct dialogs: this rejects a
    reused capture (the same Call-ID bound to both UA keys) rather than cross-checking the
    reconstructed WAV digests, since two distinct synthetic captures may legitimately hash
    identically.
    """
    require(CANDIDATE_SHA_RE.fullmatch(candidate_sha) is not None, "candidate_sha must be the full 40-character hex commit SHA")
    require(set(captures.keys()) == set(UA_KEYS), "comparison results require both sipp and baresip captures")
    require(
        captures["sipp"]["call_id_sha256"] != captures["baresip"]["call_id_sha256"],
        "sipp and baresip captures must not share the same Call-ID (reused capture)",
    )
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
