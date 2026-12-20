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
playback only requires the caller's two segments to stay in order, the return leg to
start no earlier than the caller's first segment, and the return leg to sustain duplex
overlap during the interruption, not that the return leg precede the interruption (the
PJSUA2 return-triggered ordering `verify_capture.summarize_run` keeps unchanged). SIPp
and baresip are independent calls, so their captures must carry distinct Call-IDs and
distinct PCAPs; a reused capture across UA keys is rejected.

Each UA's post-run ``run report`` must also self-declare the ``candidate_sha``,
``call_id_sha256``, and ``pcap_sha256`` this module is asked to cross-check it
against (the comparison's candidate SHA and the capture's actual Call-ID hash and
PCAP SHA-256, supplied alongside the report in ``captures[ua_key]``). Without this,
nothing ties a given report to the particular call and candidate it is combined
with at comparison time: ``rows``/``call_id_sha256``/``pcap_sha256`` could be
swapped between the ``sipp`` and ``baresip`` keys (or a validated capture replayed
under an unrelated ``candidate_sha``) while each report, read in isolation, still
looks internally consistent. ``validate_run_report`` rejects any such mismatch;
the Call-ID bound into the actual SIP signaling (via ``verify_capture.dialog``) is
unaffected and continues to reject a capture whose rows simply disagree with the
declared Call-ID.

This module never starts a UA, PBX, socket, capture, or call; ``caller.py``/
``run-hosted.sh``/``verify_capture.py`` remain the official spike driver and keep
their own strict PJSUA2 return-triggered-interruption determination unchanged.
"""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from typing import Any

from audio import FIRST_HZ, INTERRUPT_HZ, RATE, file_sha256, sha256
from comparison_inputs import (
    BARESIP_NETWORK_ISOLATION_PREMISE,
    BARESIP_VERSION,
    CAPTURE_FILTER,
    EXPECTED_RECONSTRUCTED_WAVS,
    PJSUA2_VERSION,
    SIPP_VERSION,
    TIMED_PLAYBACK_NOT_RETURN_TRIGGER_NOTICE,
    ComparisonInputError,
    ComparisonTarget,
    _check_ulaw_matches_wav,
    _check_wav_segment,
    _expected_cleanup_list,
    _expected_media_schedule,
    _parse_baresip_main_config,
    _render_baresip_files,
    _strict_equal_json,
    _validate_baresip_module_path,
    _validate_sipp_command,
    parse_and_validate_sipp_xml,
)
from verify_capture import EvidenceError, trace_rows, validate_trace, write_reconstructed_tracks

UA_KEYS = ("sipp", "baresip")
PINNED_UA_VERSIONS = {"sipp": SIPP_VERSION, "baresip": BARESIP_VERSION}
# Identity fields: self-declared by the post-run report and cross-checked against the
# actual candidate_sha/call_id_sha256/pcap_sha256 supplied alongside it in
# captures[ua_key], rather than against the pre-run comparison-manifest.json (which is
# written before any call happens and so cannot know these values in advance).
RUN_REPORT_IDENTITY_FIELDS = ("candidate_sha", "call_id_sha256", "pcap_sha256")
# Capability/version fields: cross-checked against the pinned comparison-manifest.json
# section for this UA (see _load_manifest).
RUN_REPORT_MANIFEST_FIELDS = (
    "version",
    "return_triggered_interruption",
    "scheduled_playback_only",
    "dynamic_barge_in_status",
    "fault_injection_status",
)
RUN_REPORT_FIELDS = RUN_REPORT_IDENTITY_FIELDS + RUN_REPORT_MANIFEST_FIELDS
CANDIDATE_SHA_RE = re.compile(r"[a-f0-9]{40}")
# Call-ID and PCAP identifiers must already be in the same (lowercase hex SHA-256) form
# every producer in this module emits (``audio.sha256``/``audio.file_sha256``), so a
# same-digest-different-case pair (e.g. one upper-cased) is rejected outright here rather
# than silently surviving the reused-capture ``!=`` comparison below.
HEX_SHA256_RE = re.compile(r"[0-9a-f]{64}")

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

# comparison_inputs.py's own pinned manifest schema (its ``_validate_manifest``); re-checked
# here against the same fixed key sets and offline-evidence values so a manifest rewritten
# post-run (evidence_class/runtime_status flipped, cleanup/network_isolation_premise
# cleared, or an undefined field added at the top level or inside a UA section) cannot pass
# just because this module's field-by-field checks below only read the fields they expect.
OFFLINE_EVIDENCE_CLASS = "sip_ua_comparison_inputs_offline"
OFFLINE_RUNTIME_STATUS = "not_run"
EXPECTED_MANIFEST_TOP_KEYS = {
    "evidence_class", "runtime_status", "official_spike_driver", "fixture_profile",
    "files", "sipp", "baresip", "limitations",
}
EXPECTED_UA_SECTION_KEYS = {
    "sipp": {
        "version", "runtime_status", "command", "media_schedule",
        "return_triggered_interruption", "scheduled_playback_only",
        "dynamic_barge_in_status", "fault_injection_status", "return_capture", "cleanup",
    },
    "baresip": {
        "version", "runtime_status", "command", "module_path", "modules", "module_apps",
        "network_isolation_premise", "return_triggered_interruption", "scheduled_playback_only",
        "dynamic_barge_in_status", "fault_injection_status", "return_capture", "cleanup",
    },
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


def _require_identity_hash(value: Any, label: str) -> str:
    """Require ``value`` to be a well-formed lowercase hex SHA-256 digest, reusing one
    canonical (lowercase) representation so a same-digest-different-case pair cannot be
    treated as two distinct identifiers, and so ``None``/malformed values cannot stand in
    as a vacuously-matching "identifier" for an uncaptured PCAP or Call-ID.
    """
    require(
        isinstance(value, str) and HEX_SHA256_RE.fullmatch(value) is not None,
        f"{label} must be a 64-character lowercase hex SHA-256 digest, got {value!r}",
    )
    return value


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
        set(manifest.keys()) == EXPECTED_MANIFEST_TOP_KEYS,
        "comparison-manifest.json top-level keys do not match the pinned isolated bundle schema",
    )
    require(
        manifest.get("evidence_class") == OFFLINE_EVIDENCE_CLASS,
        "comparison-manifest.json evidence_class does not match the pinned offline comparison-inputs class",
    )
    require(
        manifest.get("runtime_status") == OFFLINE_RUNTIME_STATUS,
        "comparison-manifest.json runtime_status must stay not_run (it is written before any call happens)",
    )
    target = ComparisonTarget()

    require(
        manifest.get("official_spike_driver") == EXPECTED_OFFICIAL_SPIKE_DRIVER,
        "comparison-manifest.json official_spike_driver does not match the pinned spike driver",
    )

    profile = manifest.get("fixture_profile")
    expected_profile = _expected_fixture_profile()
    require(
        _strict_equal_json(profile, expected_profile),
        "comparison-manifest.json fixture_profile does not match the pinned isolated loopback profile",
    )

    # Re-checked here too: a manifest rewritten to flip timed-playback's prohibition
    # notice into an affirmative return-trigger claim, or to clear untested_capabilities,
    # must still be rejected post-run, not just by comparison_inputs.py's pre-run gate.
    limitations = manifest.get("limitations")
    require(isinstance(limitations, dict), "comparison-manifest.json missing limitations")
    require(
        set(limitations.keys()) == {"runtime_tested", "untested_capabilities", "timed_playback_not_return_trigger"},
        "comparison-manifest.json limitations keys mismatch",
    )
    require(
        limitations.get("runtime_tested") is False,
        "comparison-manifest.json limitations.runtime_tested must be false",
    )
    require(
        limitations.get("timed_playback_not_return_trigger") == TIMED_PLAYBACK_NOT_RETURN_TRIGGER_NOTICE,
        "comparison-manifest.json limitations.timed_playback_not_return_trigger must match the pinned prohibition notice",
    )
    require(
        _strict_equal_json(
            limitations.get("untested_capabilities"),
            ["dynamic_barge_in", "fault_injection_netem", "hosted_sip_rtp_trace"],
        ),
        "comparison-manifest.json limitations.untested_capabilities must list dynamic_barge_in, "
        "fault_injection_netem, and hosted_sip_rtp_trace",
    )

    files = manifest.get("files")
    require(
        isinstance(files, dict) and set(files.keys()) == set(EXPECTED_MANIFEST_FILE_PATHS),
        "comparison-manifest.json files map does not match the pinned bundle layout",
    )
    resolved_root = bundle_dir.resolve()
    resolved_files: dict[str, Path] = {}
    for key, expected_rel in EXPECTED_MANIFEST_FILE_PATHS.items():
        entry = files[key]
        require(
            isinstance(entry, dict) and set(entry.keys()) == {"path", "bytes", "sha256"}
            and entry.get("path") == expected_rel and type(entry.get("bytes")) is int
            and entry["bytes"] > 0 and isinstance(entry.get("sha256"), str),
            f"comparison-manifest.json files.{key} does not match the pinned bundle layout",
        )
        file_path = resolved_root / entry["path"]
        require(
            not file_path.is_symlink() and file_path.is_file()
            and file_path.resolve().is_relative_to(resolved_root),
            f"comparison-manifest.json files.{key} target missing or escapes the bundle: {file_path}",
        )
        require(
            file_path.stat().st_size == entry["bytes"] and file_sha256(file_path) == entry["sha256"],
            f"comparison-manifest.json files.{key} size or SHA-256 does not match the on-disk input",
        )
        resolved_files[key] = file_path

    # A manifest's self-reported hash only proves the manifest and the on-disk bytes agree
    # with *each other*; it does not prove those bytes are the correct shared caller audio.
    # A file swapped for a different pinned input (e.g. caller-first.wav's bytes replaced by
    # caller-interrupt.wav's, with files.first_wav's bytes/sha256 rewritten to match) would
    # still pass the checks above. Re-derive the actual tone content and the SIPp mu-law/WAV
    # correspondence the same way comparison_inputs.py's pre-run validator does.
    try:
        _check_wav_segment(resolved_files["first_wav"], FIRST_HZ, INTERRUPT_HZ, "shared caller-first")
        _check_wav_segment(resolved_files["interrupt_wav"], INTERRUPT_HZ, FIRST_HZ, "shared caller-interrupt")
        _check_ulaw_matches_wav(resolved_files["first_ulaw"], resolved_files["first_wav"], "first")
        _check_ulaw_matches_wav(resolved_files["interrupt_ulaw"], resolved_files["interrupt_wav"], "interrupt")
    except ComparisonInputError as error:
        # Re-raise as this module's own error type: comparison_inputs.py's checks are
        # reused for their logic, but callers of this module should only need to catch
        # ComparisonResultError, not comparison_inputs.py's internal exception type too.
        raise ComparisonResultError(str(error)) from error

    for ua_key in UA_KEYS:
        section = manifest.get(ua_key)
        require(isinstance(section, dict), f"comparison-manifest.json missing {ua_key} section")
        require(
            set(section.keys()) == EXPECTED_UA_SECTION_KEYS[ua_key],
            f"comparison-manifest.json {ua_key} section keys do not match the pinned isolated bundle schema",
        )
        require(
            section.get("runtime_status") == OFFLINE_RUNTIME_STATUS,
            f"comparison-manifest.json {ua_key}.runtime_status must stay not_run (it is written before any call happens)",
        )
        require(
            section.get("cleanup") == _expected_cleanup_list(ua_key),
            f"comparison-manifest.json {ua_key}.cleanup does not match the pinned cleanup specification",
        )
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
            # ``_strict_equal_json`` (not ``list(x) == list(expected)``) matters here: if
            # reconstructed_wavs were rewritten as an object keyed by the same two
            # filenames (e.g. mapping each to a tampered or null value), ``list()`` on a
            # dict yields only its keys, so a shallow list-cast comparison would silently
            # pass on the filenames while ignoring that the value is no longer the pinned
            # list structure at all.
            and _strict_equal_json(capture.get("reconstructed_wavs"), list(EXPECTED_RECONSTRUCTED_WAVS)),
            f"comparison-manifest.json {ua_key}.return_capture does not match the pinned loopback capture contract",
        )

    # sipp's return_capture keys (above) do not cover the timed-playback schedule itself;
    # re-derive and compare it so a tampered scheduled_playback_only/timing cannot pass by
    # simply being absent from the narrower return_capture check.
    require(
        _strict_equal_json(manifest["sipp"].get("media_schedule"), _expected_media_schedule()),
        "comparison-manifest.json sipp.media_schedule does not match the pinned contiguous timed-playback schedule",
    )
    # return_capture's key-set check (above) only confirms baresip.return_capture.ua_rx_dump
    # is present, not that it still points at the pinned capture path.
    expected_rx_dump = str(resolved_root / "baresip" / "capture" / "ua-return.wav")
    require(
        manifest["baresip"]["return_capture"].get("ua_rx_dump") == expected_rx_dump,
        f"comparison-manifest.json baresip.return_capture.ua_rx_dump must equal {expected_rx_dump}",
    )
    require(
        manifest["baresip"].get("network_isolation_premise") == BARESIP_NETWORK_ISOLATION_PREMISE,
        "comparison-manifest.json baresip.network_isolation_premise does not match the pinned lo-only premise",
    )

    # The checks above only confirm each pinned file's own bytes/hash are internally
    # consistent with the manifest and that the two shared caller WAV/mu-law pairs carry
    # the right tones; they never confirm sipp_xml/baresip's config, accounts, contacts,
    # and control-sequence files actually *reference* those pinned files, or that the
    # scheduled pacing embedded in sipp_xml is the pinned one. A rewritten sipp_xml or
    # baresip config/control file (with only that one files[] entry's bytes/sha256
    # recomputed to match) would otherwise pass every check above. Reuse
    # comparison_inputs.py's own canonical parse (SIPp) and canonical re-render (baresip)
    # to catch this, without invoking comparison_inputs.py's pre-run gates (which require
    # an empty baresip capture dir / absent sipp-messages.log that no longer hold post-run).
    try:
        sipp_report = parse_and_validate_sipp_xml(
            resolved_files["sipp_xml"],
            expected_first_ulaw=resolved_files["first_ulaw"],
            expected_interrupt_ulaw=resolved_files["interrupt_ulaw"],
        )
    except ComparisonInputError as error:
        raise ComparisonResultError(str(error)) from error
    require(
        _strict_equal_json(manifest["sipp"].get("media_schedule"), sipp_report["media_schedule"]),
        "comparison-manifest.json sipp.media_schedule disagrees with the pinned SIPp XML's actual pacing/source",
    )
    # The checks above only confirm the pinned sipp_xml's own bytes are present and its
    # pacing/source references are correct; they never confirm the manifest's self-reported
    # ``command`` argv actually invokes SIPp against *this* pinned XML rather than some
    # other, unverified scenario file pointed to by a rewritten ``-sf`` argument.
    sipp_dir = resolved_root / "sipp"
    try:
        _validate_sipp_command(manifest["sipp"].get("command"), sipp_dir, resolved_files["sipp_xml"], target)
    except ComparisonInputError as error:
        raise ComparisonResultError(str(error)) from error

    baresip_dir = resolved_root / "baresip"
    baresip_capture_dir = baresip_dir / "capture"
    try:
        settings, modules, module_apps = _parse_baresip_main_config(resolved_files["baresip_config"])
        # module_path is the one host-specific value a legitimate run may pin to something
        # other than the generator's default; everything else must match the canonical
        # render byte-for-byte, so the actual config is re-rendered with the *reported*
        # module_path rather than a hardcoded one.
        module_path = _validate_baresip_module_path(settings.get("module_path", ""))
        rendered_baresip = _render_baresip_files(
            resolved_files["first_wav"], resolved_files["interrupt_wav"], baresip_capture_dir,
            target, module_path,
        )
    except ComparisonInputError as error:
        raise ComparisonResultError(str(error)) from error
    # The byte-for-byte config render check below re-derives module_path/modules/
    # module_apps from the actual on-disk config and proves *that file* is internally
    # self-consistent; it never confirms the manifest's own self-reported command/
    # module_path/modules/module_apps (the receipt's claims about how baresip was
    # actually invoked) agree with that same actual config, so a manifest rewritten to
    # claim a different ``-f`` config dir, a different module_path, or a shrunk modules
    # list (e.g. dropping ``g711.so``) would otherwise go undetected.
    require(
        manifest["baresip"].get("command") == ["baresip", "-f", str(baresip_dir)],
        "comparison-manifest.json baresip.command does not match the pinned isolated config dir invocation",
    )
    require(
        manifest["baresip"].get("module_path") == module_path,
        "comparison-manifest.json baresip.module_path disagrees with the actual baresip/config module_path",
    )
    require(
        _strict_equal_json(manifest["baresip"].get("modules"), modules),
        "comparison-manifest.json baresip.modules disagrees with the actual baresip/config module directives",
    )
    require(
        _strict_equal_json(manifest["baresip"].get("module_apps"), module_apps),
        "comparison-manifest.json baresip.module_apps disagrees with the actual baresip/config module_app directives",
    )
    for key, rendered_key in (
        ("baresip_config", "config"),
        ("baresip_accounts", "accounts"),
        ("baresip_contacts", "contacts"),
        ("baresip_control_sequence", "control_sequence"),
    ):
        # Compared as raw bytes against the canonical render's UTF-8 encoding, not via
        # ``Path.read_text()``: text-mode reads apply universal-newline translation, so a
        # file whose LF separators were rewritten to lone CRs (collapsing every line but
        # the first into the trailing comment) would decode right back into the original
        # canonical string and silently pass a ``str == str`` comparison.
        actual_bytes = resolved_files[key].read_bytes()
        require(
            actual_bytes == rendered_baresip[rendered_key].encode("utf-8"),
            f"comparison-manifest.json files.{key} target deviates from the canonical isolated "
            "baresip configuration (module_path aside); the UA is not actually wired to the "
            "pinned audio sources, return capture path, or isolation settings",
        )
    return manifest


def validate_run_report(
    ua_key: str,
    manifest_section: dict[str, Any],
    report: Any,
    *,
    candidate_sha: str,
    call_id_sha256: str,
    pcap_sha256: str,
) -> dict[str, Any]:
    """Validate a UA-agnostic post-run capability report against the pinned comparison manifest.

    ``candidate_sha``/``call_id_sha256``/``pcap_sha256`` are the comparison's candidate SHA
    and this capture's actual Call-ID hash and PCAP SHA-256 (as supplied in
    ``captures[ua_key]``, not read from the manifest). The report must self-declare the
    same three values: this is what lets ``compare_results`` reject a report combined with
    the wrong capture (rows/call_id_sha256/pcap_sha256 swapped between the ``sipp`` and
    ``baresip`` keys) or replayed under an unrelated candidate, even though the report, read
    on its own, would still look internally well-formed.

    Scheduled playback must never be recorded as return-triggered interruption, dynamic
    barge-in, or netem fault injection, regardless of what the report claims.
    """
    require(ua_key in UA_KEYS, f"unexpected UA key: {ua_key!r}")
    require(isinstance(report, dict), f"{ua_key} run report must be a JSON object")
    require(set(report.keys()) == set(RUN_REPORT_FIELDS), f"{ua_key} run report keys mismatch")
    require(
        report["candidate_sha"] == candidate_sha,
        f"{ua_key} run report candidate_sha disagrees with this comparison's candidate_sha "
        f"(expected {candidate_sha!r}, got {report['candidate_sha']!r}); stale or cross-candidate evidence",
    )
    require(
        report["call_id_sha256"] == call_id_sha256,
        f"{ua_key} run report call_id_sha256 disagrees with this capture's Call-ID "
        f"(expected {call_id_sha256!r}, got {report['call_id_sha256']!r}); mismatched or reused capture",
    )
    require(
        report["pcap_sha256"] == pcap_sha256,
        f"{ua_key} run report pcap_sha256 disagrees with this capture's PCAP "
        f"(expected {pcap_sha256!r}, got {report['pcap_sha256']!r}); mismatched or reused capture",
    )
    for field in RUN_REPORT_MANIFEST_FIELDS:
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


def _validate_ua_capture(
    ua_key: str,
    rows: list[dict[str, str]],
    call_id_sha256: str,
    pcap_sha256: str,
    candidate_sha: str,
    manifest_section: dict[str, Any],
    report: Any,
) -> tuple[dict[str, Any], bytes, bytes, dict[str, Any]]:
    """Validate one UA's run report and SIP dialog/duplex RTP without writing any evidence files.

    SIPp's ``<pause>`` schedule and baresip's fixed-delay ``/ausrc`` switch the caller's
    segment on a timer, not in response to the return leg, so this calls the shared
    ``validate_trace`` with ``require_return_triggered=False``; the two-segment caller
    ordering and the sustained duplex-overlap requirement still apply unchanged. Kept
    write-free so ``compare_results`` can validate both UAs' captures before either one's
    reconstructed WAV tracks are written to disk.
    """
    validated_report = validate_run_report(
        ua_key, manifest_section, report,
        candidate_sha=candidate_sha, call_id_sha256=call_id_sha256, pcap_sha256=pcap_sha256,
    )
    sent, received, trace = validate_trace(rows, call_id_sha256, require_return_triggered=False)
    return validated_report, sent, received, trace


def compare_results(
    bundle_dir: Path,
    *,
    candidate_sha: str,
    captures: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """Validate SIPp and baresip post-run evidence against one offline comparison bundle.

    ``captures`` maps each UA key to a dict with ``directory``, ``rows``,
    ``call_id_sha256``, ``pcap_sha256``, and ``report`` entries. SIPp and baresip are two
    independent calls against the PBX, so their captures must come from two distinct
    dialogs and distinct PCAPs: this rejects a reused capture (the same Call-ID or the same
    PCAP bound to both UA keys) rather than cross-checking the reconstructed WAV digests,
    since two distinct synthetic captures may legitimately hash identically. Each report is
    further cross-checked (in ``_validate_ua_capture``/``validate_run_report``) against the
    specific ``call_id_sha256``/``pcap_sha256``/``candidate_sha`` it is paired with here, so
    a report cannot be silently combined with a different UA's rows/call_id_sha256/
    pcap_sha256, or replayed unchanged under a different ``candidate_sha``.
    """
    require(CANDIDATE_SHA_RE.fullmatch(candidate_sha) is not None, "candidate_sha must be the full 40-character hex commit SHA")
    require(set(captures.keys()) == set(UA_KEYS), "comparison results require both sipp and baresip captures")
    call_id_sha256 = {}
    pcap_sha256 = {}
    for ua_key in UA_KEYS:
        call_id_sha256[ua_key] = _require_identity_hash(
            captures[ua_key]["call_id_sha256"], f"{ua_key} capture call_id_sha256",
        ).lower()
        pcap_sha256[ua_key] = _require_identity_hash(
            captures[ua_key]["pcap_sha256"], f"{ua_key} capture pcap_sha256",
        ).lower()
    require(
        call_id_sha256["sipp"] != call_id_sha256["baresip"],
        "sipp and baresip captures must not share the same Call-ID (reused capture)",
    )
    require(
        pcap_sha256["sipp"] != pcap_sha256["baresip"],
        "sipp and baresip captures must not share the same PCAP (reused capture)",
    )
    manifest = _load_manifest(bundle_dir)
    # Validate both UAs' run reports and SIP/RTP traces before writing either one's
    # reconstructed WAV tracks: a UA whose own capture validates fine must not already have
    # its tracks written to disk by the time an invalid sibling capture is fixed and the
    # same bundle directories are retried, since write_reconstructed_tracks refuses to
    # overwrite an existing file.
    validated = {
        ua_key: _validate_ua_capture(
            ua_key,
            data["rows"],
            data["call_id_sha256"],
            data["pcap_sha256"],
            candidate_sha,
            manifest[ua_key],
            data["report"],
        )
        for ua_key, data in captures.items()
    }
    summaries = {}
    for ua_key, data in captures.items():
        validated_report, sent, received, trace = validated[ua_key]
        reconstructed_wav_sha256 = write_reconstructed_tracks(Path(data["directory"]), sent, received)
        summaries[ua_key] = {
            "ua": ua_key,
            "trace": trace,
            "reconstructed_wav_sha256": reconstructed_wav_sha256,
            **validated_report,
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
                "pcap_sha256": file_sha256(pcap),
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
