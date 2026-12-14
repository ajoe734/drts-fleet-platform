"""Generate and validate isolated offline SIPp 3.8.0 and baresip 4.14.0 comparison inputs.

Offline-only helper for reproducible, single-call loopback comparison inputs derived from
the pinned synthetic WAVs in ``audio.py``. This module never starts a UA, PBX, socket,
capture, or call; ``caller.py`` (PJSUA2 2.17) and ``run-hosted.sh`` remain the official
spike driver entrypoint.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import stat
from typing import Any
import xml.etree.ElementTree as ET

from audio import (
    CALLER_FRAMES,
    FIRST_HZ,
    INTERRUPT_HZ,
    RATE,
    SAMPLES,
    count_tone,
    file_sha256,
    make_inputs,
    pcm_to_ulaw,
    read_wav,
    ulaw_to_pcm,
)

LOOPBACK_HOST = "127.0.0.1"
TARGET_USER = "media-spike"
TARGET_SIP_PORT = 15060
TARGET_URI = f"sip:{TARGET_USER}@{LOOPBACK_HOST}:{TARGET_SIP_PORT}"
CALLER_USER = "synthetic-caller"
CALLER_SIP_PORT = 15061
CALLER_URI = f"sip:{CALLER_USER}@{LOOPBACK_HOST}:{CALLER_SIP_PORT}"
CALLER_RTP_PORT = 16000
CALLER_RTCP_PORT = 16001
PBX_RTP_PORT_START = 16010
PBX_RTP_PORT_END = 16019
CAPTURE_FILTER = (
    "ip and src host 127.0.0.1 and dst host 127.0.0.1 and udp and "
    "(port 15060 or port 15061 or portrange 16000-16019)"
)

SIPP_VERSION = "3.8.0"
BARESIP_VERSION = "4.14.0"
PJSUA2_VERSION = "2.17"
CODEC_NAME = "PCMU"
PCMU_PAYLOAD_TYPE = 0
PTIME_MS = 20
MAX_CALLS = 1
SIPP_FIRST_PAUSE_MS = 800
SIPP_INTERRUPT_PAUSE_MS = 800
EXPECTED_ULAW_BYTES = CALLER_FRAMES * SAMPLES

REQUIRED_BARESIP_MODULES = ("stdio.so", "g711.so", "aufile.so", "sndfile.so")
FORBIDDEN_BARESIP_DIRECTIVES = frozenset({
    "dns_server",
    "stun_server",
    "sip_cafile",
    "sip_certificate",
    "video_source",
    "video_display",
    "video_size",
    "video_bitrate",
    "video_fps",
})
FORBIDDEN_BARESIP_ACCOUNT_PARAMS = frozenset({
    "outbound",
    "outbound2",
    "auth_user",
    "auth_pass",
    "stunserver",
    "mediaenc",
    "medienc",
    "regq",
    "video_codecs",
    "sipnat",
})

_SIP_URI_RE = re.compile(
    r"^sip:([A-Za-z0-9._-]+)@([0-9.]+):([0-9]+)(;transport=udp)?$"
)
_UNSAFE_PATH_CHARS_RE = re.compile(r'[\x00-\x1f\x7f,"\';<>]')
_CLEANUP_REQUIREMENTS = (
    "stop tcpdump capture on lo and verify 0 kernel drops",
    "terminate UA process and confirm no lingering UDP sockets on 15061/16000-16001",
    "verify Asterisk ARI channel, bridge, and ExternalMedia cleanup",
    "remove any per-run tc-netem qdisc if fault injection was applied",
    "archive hashes and remove or retain private run directory per runner policy",
)


class ComparisonInputError(ValueError):
    """Raised when isolated comparison input generation or validation fails."""


def require(condition: bool, reason: str) -> None:
    """Raise ``ComparisonInputError`` with ``reason`` when ``condition`` is false."""
    if not condition:
        raise ComparisonInputError(reason)


@dataclass(frozen=True)
class ComparisonTarget:
    """Pinned isolated loopback target and media profile for UA comparison."""

    host: str = LOOPBACK_HOST
    target_user: str = TARGET_USER
    target_sip_port: int = TARGET_SIP_PORT
    caller_user: str = CALLER_USER
    caller_sip_port: int = CALLER_SIP_PORT
    caller_rtp_port: int = CALLER_RTP_PORT
    caller_rtcp_port: int = CALLER_RTCP_PORT
    pbx_rtp_port_start: int = PBX_RTP_PORT_START
    pbx_rtp_port_end: int = PBX_RTP_PORT_END
    max_calls: int = MAX_CALLS
    register_interval: int = 0
    codec: str = CODEC_NAME
    payload_type: int = PCMU_PAYLOAD_TYPE
    ptime_ms: int = PTIME_MS


def validate_target(target: ComparisonTarget) -> None:
    """Reject any non-loopback, multi-call, registered, or off-profile target."""
    require(isinstance(target, ComparisonTarget), "expected ComparisonTarget")
    int_fields = (
        "target_sip_port",
        "caller_sip_port",
        "caller_rtp_port",
        "caller_rtcp_port",
        "pbx_rtp_port_start",
        "pbx_rtp_port_end",
        "max_calls",
        "register_interval",
        "payload_type",
        "ptime_ms",
    )
    for field in int_fields:
        require(type(getattr(target, field)) is int, f"{field} must be an integer")
    require(target.host == LOOPBACK_HOST, "target host must stay on loopback 127.0.0.1")
    require(target.target_user == TARGET_USER, "unexpected target SIP user")
    require(target.target_sip_port == TARGET_SIP_PORT, "target SIP port must be 15060")
    require(target.caller_user == CALLER_USER, "unexpected caller SIP user")
    require(target.caller_sip_port == CALLER_SIP_PORT, "caller SIP port must be 15061")
    require(target.caller_rtp_port == CALLER_RTP_PORT, "caller RTP port must be 16000")
    require(target.caller_rtcp_port == CALLER_RTCP_PORT, "caller RTCP port must be 16001")
    require(target.pbx_rtp_port_start == PBX_RTP_PORT_START, "PBX RTP start must be 16010")
    require(target.pbx_rtp_port_end == PBX_RTP_PORT_END, "PBX RTP end must be 16019")
    require(target.max_calls == MAX_CALLS, "comparison runs must stay single-call (max_calls=1)")
    require(target.register_interval == 0, "external SIP registration must be disabled (regint=0)")
    require(target.codec == CODEC_NAME, "codec must be PCMU")
    require(target.payload_type == PCMU_PAYLOAD_TYPE, "PCMU RTP payload type must be 0")
    require(target.ptime_ms == PTIME_MS, "ptime must be 20 ms")


def validate_sip_uri(
    uri: str,
    *,
    expected_user: str,
    expected_port: int,
    allow_transport_udp: bool = False,
) -> None:
    """Validate an isolated loopback SIP URI against the pinned user and port."""
    require(isinstance(uri, str) and bool(uri), "SIP URI must be a non-empty string")
    require(not any(ch.isspace() or ord(ch) < 32 for ch in uri), "SIP URI contains whitespace or control chars")
    match = _SIP_URI_RE.fullmatch(uri)
    require(match is not None, f"SIP URI escapes isolated loopback syntax: {uri}")
    user, host, port_text, transport = match.groups()
    if not allow_transport_udp:
        require(transport is None, f"unexpected URI parameter in {uri}")
    require(user == expected_user, f"unexpected SIP user in URI: {user}")
    require(host == LOOPBACK_HOST, f"non-loopback SIP URI host: {host}")
    require(int(port_text) == expected_port, f"unexpected SIP URI port: {port_text}")


def _validate_safe_path_string(path: Path) -> str:
    """Reject path characters that would break SIPp or baresip argument parsing."""
    text = str(path)
    require(bool(text), "path must be non-empty")
    require(
        _UNSAFE_PATH_CHARS_RE.search(text) is None,
        f"path contains unsafe delimiter or control characters: {text}",
    )
    return text


def _ensure_private_dir(path: Path, label: str) -> Path:
    """Verify ``path`` is a real directory (not a symlink) with 0700-compatible mode."""
    require(not path.is_symlink(), f"{label} must not be a symlink: {path}")
    require(path.is_dir(), f"{label} directory missing: {path}")
    mode = stat.S_IMODE(path.stat().st_mode)
    require((mode & 0o077) == 0, f"{label} permissions too permissive ({oct(mode)}): {path}")
    return path


def _mkdir_private(path: Path) -> Path:
    """Create a private 0700 directory, refusing any pre-existing path or symlink."""
    require(not (path.exists() or path.is_symlink()), f"refusing to overwrite existing path: {path}")
    try:
        path.mkdir(mode=0o700, parents=False, exist_ok=False)
    except FileExistsError as error:
        raise ComparisonInputError(f"refusing to overwrite existing path: {path}") from error
    os.chmod(path, 0o700)
    return path


def _write_private_bytes(path: Path, data: bytes) -> None:
    """Write ``data`` exclusively with mode 0600, refusing to overwrite existing files."""
    require(not (path.exists() or path.is_symlink()), f"refusing to overwrite existing file: {path}")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        fd = os.open(path, flags, 0o600)
    except FileExistsError as error:
        raise ComparisonInputError(f"refusing to overwrite existing file: {path}") from error
    try:
        view = memoryview(data)
        written = 0
        while written < len(view):
            written += os.write(fd, view[written:])
    finally:
        os.close(fd)
    os.chmod(path, 0o600)


def _write_private_text(path: Path, text: str) -> None:
    """Write UTF-8 text exclusively with mode 0600."""
    _write_private_bytes(path, text.encode("utf-8"))


def _sipp_command(sipp_dir: Path, xml_path: Path, target: ComparisonTarget) -> list[str]:
    """Build the isolated single-call loopback SIPp 3.8.0 invocation argv."""
    return [
        "sipp",
        f"{target.host}:{target.target_sip_port}",
        "-sf",
        str(xml_path),
        "-s",
        target.target_user,
        "-i",
        target.host,
        "-p",
        str(target.caller_sip_port),
        "-mi",
        target.host,
        "-min_rtp_port",
        str(target.caller_rtp_port),
        "-max_rtp_port",
        str(target.caller_rtcp_port),
        "-t",
        "u1",
        "-m",
        str(target.max_calls),
        "-l",
        str(target.max_calls),
        "-trace_msg",
        "-message_file",
        str(sipp_dir / "sipp-messages.log"),
        "-nostdin",
    ]


def _render_sipp_xml(first_ulaw: Path, interrupt_ulaw: Path, target: ComparisonTarget) -> str:
    """Render an isolated SIPp 3.8.0 single-call UAC XML scenario."""
    first_safe = _validate_safe_path_string(first_ulaw)
    interrupt_safe = _validate_safe_path_string(interrupt_ulaw)
    local_addr = f"{target.host}:{target.caller_sip_port}"
    remote_addr = f"{target.host}:{target.target_sip_port}"
    target_uri = f"sip:{target.target_user}@{remote_addr}"
    caller_uri = f"sip:{target.caller_user}@{local_addr}"

    invite_payload = "\n".join([
        f"INVITE {target_uri} SIP/2.0",
        f"Via: SIP/2.0/UDP {local_addr};branch=[branch]",
        f"From: <{caller_uri}>;tag=[pid]SIPpTag00[call_number]",
        f"To: <{target_uri}>",
        "Call-ID: [call_id]",
        "CSeq: 1 INVITE",
        f"Contact: <{caller_uri}>",
        "Max-Forwards: 70",
        "Subject: drts-voice-sip-ua-spike-comparison",
        "Content-Type: application/sdp",
        "Content-Length: [len]",
        "",
        "v=0",
        f"o={target.caller_user} 53655765 2353687637 IN IP4 {target.host}",
        "s=-",
        f"c=IN IP4 {target.host}",
        "t=0 0",
        f"m=audio [media_port] RTP/AVP {target.payload_type}",
        f"a=rtpmap:{target.payload_type} {target.codec}/{RATE}",
        f"a=ptime:{target.ptime_ms}",
        "a=sendrecv",
    ])
    ack_payload = "\n".join([
        f"ACK {target_uri} SIP/2.0",
        f"Via: SIP/2.0/UDP {local_addr};branch=[branch]",
        f"From: <{caller_uri}>;tag=[pid]SIPpTag00[call_number]",
        f"To: <{target_uri}>[peer_tag_param]",
        "Call-ID: [call_id]",
        "CSeq: 1 ACK",
        f"Contact: <{caller_uri}>",
        "Max-Forwards: 70",
        "Content-Length: 0",
    ])
    bye_payload = "\n".join([
        f"BYE {target_uri} SIP/2.0",
        f"Via: SIP/2.0/UDP {local_addr};branch=[branch]",
        f"From: <{caller_uri}>;tag=[pid]SIPpTag00[call_number]",
        f"To: <{target_uri}>[peer_tag_param]",
        "Call-ID: [call_id]",
        "CSeq: 2 BYE",
        f"Contact: <{caller_uri}>",
        "Max-Forwards: 70",
        "Content-Length: 0",
    ])

    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<!DOCTYPE scenario SYSTEM "sipp.dtd">\n'
        "<!--\n"
        f"  Isolated loopback SIPp {SIPP_VERSION} comparison UAC scenario (offline-generated).\n"
        "  Single call (-m 1 -l 1), no REGISTER, PCMU PT 0 8000 Hz 20 ms.\n"
        "  IMPORTANT: <pause> stages are scheduled playback only and MUST NOT be\n"
        "  counted as return-audio-triggered interruption. Dynamic barge-in and\n"
        "  netem fault injection are not_run. Official spike driver remains\n"
        f"  caller.py (PJSUA2 {PJSUA2_VERSION}).\n"
        "-->\n"
        '<scenario name="drts_sip_ua_spike_sipp_uac_comparison">\n'
        '  <send retrans="500"><![CDATA[\n'
        f"{invite_payload}\n"
        "]]></send>\n"
        '  <recv response="100" optional="true"/>\n'
        '  <recv response="180" optional="true"/>\n'
        '  <recv response="183" optional="true"/>\n'
        '  <recv response="200" rtd="true" crlf="true"/>\n'
        "  <send><![CDATA[\n"
        f"{ack_payload}\n\n"
        "]]></send>\n"
        "  <nop>\n"
        "    <action>\n"
        f'      <exec rtp_stream="{first_safe},1,{target.payload_type}"/>\n'
        "    </action>\n"
        "  </nop>\n"
        f'  <pause milliseconds="{SIPP_FIRST_PAUSE_MS}"/>\n'
        "  <nop>\n"
        "    <action>\n"
        f'      <exec rtp_stream="{interrupt_safe},1,{target.payload_type}"/>\n'
        "    </action>\n"
        "  </nop>\n"
        f'  <pause milliseconds="{SIPP_INTERRUPT_PAUSE_MS}"/>\n'
        '  <send retrans="500"><![CDATA[\n'
        f"{bye_payload}\n\n"
        "]]></send>\n"
        '  <recv response="200" crlf="true"/>\n'
        "</scenario>\n"
    )


def _render_baresip_files(
    first_wav: Path,
    interrupt_wav: Path,
    baresip_capture_dir: Path,
    target: ComparisonTarget,
) -> dict[str, str]:
    """Render isolated baresip 4.14.0 config, accounts, contacts, and control sequence."""
    first_safe = _validate_safe_path_string(first_wav)
    interrupt_safe = _validate_safe_path_string(interrupt_wav)
    capture_safe = _validate_safe_path_string(baresip_capture_dir)
    return_wav_safe = _validate_safe_path_string(baresip_capture_dir / "ua-return.wav")

    config_text = "\n".join([
        f"# Isolated loopback baresip {BARESIP_VERSION} comparison configuration (offline-generated).",
        "# Single call (call_max_calls 1), registration disabled (regint=0).",
        "# Dynamic barge-in and netem fault injection are not_run.",
        "# Scheduled /ausrc switching MUST NOT be counted as return-triggered interruption.",
        f"# Official spike driver remains caller.py (PJSUA2 {PJSUA2_VERSION}).",
        "poll_method epoll",
        f"sip_listen {target.host}:{target.caller_sip_port}",
        "sip_trans_def udp",
        "net_interface lo",
        "call_local_timeout 15",
        f"call_max_calls {target.max_calls}",
        f"audio_source aufile,{first_safe}",
        f"audio_player aufile,{return_wav_safe}",
        "ausrc_format s16",
        "auplay_format s16",
        f"rtp_ports {target.caller_rtp_port}-{target.caller_rtcp_port}",
        "rtcp_mux no",
        "module stdio.so",
        "module g711.so",
        "module aufile.so",
        "module sndfile.so",
        f"snd_path {capture_safe}",
        "",
    ])
    accounts_text = "\n".join([
        f"# Isolated loopback account for baresip {BARESIP_VERSION} (registration disabled).",
        (
            f"<sip:{target.caller_user}@{target.host}:{target.caller_sip_port};transport=udp>;"
            f"regint={target.register_interval};"
            f"audio_codecs={target.codec}/{RATE}/1;"
            f"ptime={target.ptime_ms};"
            "answermode=manual"
        ),
        "",
    ])
    contacts_text = "# Intentionally empty for isolated loopback comparison.\n"
    control_text = "\n".join([
        f"# Hosted manual/stdio control sequence for baresip {BARESIP_VERSION} comparison.",
        "# Commands are not auto-executed; timed /ausrc switching is NOT return-triggered interruption.",
        f"/dial sip:{target.target_user}@{target.host}:{target.target_sip_port}",
        f"/ausrc aufile,{interrupt_safe}",
        "/hangup",
        "/quit",
        "",
    ])
    return {
        "config": config_text,
        "accounts": accounts_text,
        "contacts": contacts_text,
        "control_sequence": control_text,
    }


def _check_ulaw_segment(ulaw_path: Path, expected_hz: int, forbidden_hz: int, label: str) -> None:
    """Verify a raw G.711 mu-law segment decodes cleanly to the expected tone frames."""
    require(not ulaw_path.is_symlink() and ulaw_path.is_file(), f"missing {label} ulaw file: {ulaw_path}")
    raw = ulaw_path.read_bytes()
    require(len(raw) == EXPECTED_ULAW_BYTES, f"{label} ulaw byte count differs from {EXPECTED_ULAW_BYTES}")
    pcm = ulaw_to_pcm(raw)
    require(count_tone(pcm, expected_hz) == CALLER_FRAMES, f"{label} ulaw missing {expected_hz} Hz frames")
    require(count_tone(pcm, forbidden_hz) == 0, f"{label} ulaw contains unexpected {forbidden_hz} Hz frames")


def _check_wav_segment(wav_path: Path, expected_hz: int, forbidden_hz: int, label: str) -> None:
    """Verify a synthetic 8 kHz mono PCM16 WAV matches the expected tone segment."""
    require(not wav_path.is_symlink() and wav_path.is_file(), f"missing {label} WAV file: {wav_path}")
    try:
        pcm = read_wav(wav_path)
    except Exception as error:
        raise ComparisonInputError(f"invalid {label} WAV ({wav_path}): {error}") from error
    require(len(pcm) == CALLER_FRAMES * SAMPLES * 2, f"{label} WAV frame count differs from {CALLER_FRAMES}")
    require(count_tone(pcm, expected_hz) == CALLER_FRAMES, f"{label} WAV missing {expected_hz} Hz frames")
    require(count_tone(pcm, forbidden_hz) == 0, f"{label} WAV contains unexpected {forbidden_hz} Hz frames")


def _parse_sip_message_block(raw_text: str) -> tuple[str, dict[str, str], list[str]]:
    """Parse raw SIP header lines and SDP body lines from a SIPp CDATA block."""
    lines = [line.rstrip("\r") for line in raw_text.strip("\r\n").split("\n")]
    require(bool(lines) and bool(lines[0].strip()), "empty SIP message block in SIPp XML")
    for line in lines:
        require(line == line.lstrip(" \t"), f"unexpected leading whitespace in SIP/SDP line: {line!r}")
    if "" in lines:
        sep = lines.index("")
        header_lines, sdp_lines = lines[:sep], lines[sep + 1 :]
    else:
        header_lines, sdp_lines = lines, []
    request_line = header_lines[0]
    headers: dict[str, str] = {}
    for header in header_lines[1:]:
        require(":" in header, f"malformed SIP header line: {header!r}")
        name, value = header.split(":", 1)
        headers[name.strip().lower()] = value.strip()
    return request_line, headers, sdp_lines


def _validate_sipp_sdp(sdp_lines: list[str]) -> None:
    """Verify INVITE SDP stays on loopback IPv4 with PCMU/8000 PT 0 at ptime 20."""
    require(bool(sdp_lines), "INVITE missing SDP body")
    origin_lines = [line for line in sdp_lines if line.startswith("o=")]
    conn_lines = [line for line in sdp_lines if line.startswith("c=")]
    media_lines = [line for line in sdp_lines if line.startswith("m=")]
    rtpmap_lines = [line for line in sdp_lines if line.startswith("a=rtpmap:")]
    require(len(origin_lines) == 1 and origin_lines[0].endswith(f"IN IP4 {LOOPBACK_HOST}"),
            "SDP origin must stay on loopback 127.0.0.1")
    require(conn_lines == [f"c=IN IP4 {LOOPBACK_HOST}"], "SDP connection must stay on loopback 127.0.0.1")
    require(media_lines == [f"m=audio [media_port] RTP/AVP {PCMU_PAYLOAD_TYPE}"],
            "SDP media line must offer only PCMU (PT 0) audio")
    require(rtpmap_lines == [f"a=rtpmap:{PCMU_PAYLOAD_TYPE} {CODEC_NAME}/{RATE}"],
            "SDP rtpmap must declare only PCMU/8000")
    require(f"a=ptime:{PTIME_MS}" in sdp_lines, "SDP must declare a=ptime:20")
    require("a=sendrecv" in sdp_lines, "SDP must declare a=sendrecv")


def _validate_sipp_sip_headers(
    method: str,
    request_line: str,
    headers: dict[str, str],
) -> int:
    """Verify SIP request line, loopback headers, and return integer CSeq."""
    parts = request_line.split()
    require(len(parts) == 3 and parts[0] == method and parts[2] == "SIP/2.0",
            f"unexpected SIP request line for {method}: {request_line!r}")
    validate_sip_uri(parts[1], expected_user=TARGET_USER, expected_port=TARGET_SIP_PORT)

    via = headers.get("via", "")
    require(via.startswith(f"SIP/2.0/UDP {LOOPBACK_HOST}:{CALLER_SIP_PORT};"),
            f"{method} Via must bind loopback UDP caller port {CALLER_SIP_PORT}")
    from_hdr = headers.get("from", "")
    to_hdr = headers.get("to", "")
    contact_hdr = headers.get("contact", "")
    require(from_hdr.startswith(f"<{CALLER_URI}>"), f"{method} From must use {CALLER_URI}")
    require(contact_hdr == f"<{CALLER_URI}>", f"{method} Contact must use {CALLER_URI}")
    require(to_hdr.startswith(f"<{TARGET_URI}>"), f"{method} To must use {TARGET_URI}")

    cseq_parts = headers.get("cseq", "").split()
    require(len(cseq_parts) == 2 and cseq_parts[1] == method, f"{method} CSeq mismatch: {headers.get('cseq')!r}")
    try:
        seq = int(cseq_parts[0])
    except ValueError as error:
        raise ComparisonInputError(f"non-numeric {method} CSeq: {cseq_parts[0]!r}") from error
    require(seq >= 1, f"{method} CSeq must be >= 1")
    return seq


def parse_and_validate_sipp_xml(
    xml_path: Path,
    *,
    expected_first_ulaw: Path | None = None,
    expected_interrupt_ulaw: Path | None = None,
) -> dict[str, Any]:
    """Parse a SIPp UAC XML file offline and enforce loopback, PCMU, and segment invariants."""
    xml_path = Path(xml_path)
    require(not xml_path.is_symlink() and xml_path.is_file(), f"missing SIPp XML: {xml_path}")
    try:
        root = ET.fromstring(xml_path.read_text(encoding="utf-8"))
    except ET.ParseError as error:
        raise ComparisonInputError(f"invalid SIPp XML: {error}") from error
    require(root.tag == "scenario", f"expected <scenario> root tag, got <{root.tag}>")

    events: list[tuple[str, Any]] = []
    for child in root:
        if child.tag == "send":
            request_line, headers, sdp_lines = _parse_sip_message_block(child.text or "")
            method = request_line.split()[0]
            require(method != "REGISTER", "SIPp scenario must not send REGISTER")
            require(method in {"INVITE", "ACK", "BYE"}, f"unexpected SIP method in SIPp scenario: {method}")
            seq = _validate_sipp_sip_headers(method, request_line, headers)
            if method == "INVITE":
                _validate_sipp_sdp(sdp_lines)
            events.append(("send", (method, seq)))
        elif child.tag == "recv":
            response = child.attrib.get("response", "")
            optional = child.attrib.get("optional", "").lower() == "true"
            if not optional:
                events.append(("recv", response))
        elif child.tag == "nop":
            for exec_elem in child.findall("./action/exec"):
                if "rtp_stream" in exec_elem.attrib:
                    events.append(("rtp_stream", exec_elem.attrib["rtp_stream"]))
                else:
                    raise ComparisonInputError("unsupported <exec> action in SIPp scenario")
        elif child.tag == "pause":
            ms_text = child.attrib.get("milliseconds", "")
            try:
                ms = int(ms_text)
            except ValueError as error:
                raise ComparisonInputError(f"invalid <pause> milliseconds: {ms_text!r}") from error
            require(ms > 0, "<pause> milliseconds must be positive")
            events.append(("pause", ms))
        else:
            raise ComparisonInputError(f"unexpected SIPp scenario element <{child.tag}>")

    dialog_seq = [(kind, val) for kind, val in events if kind in {"send", "recv"}]
    require(
        len(dialog_seq) == 5
        and dialog_seq[0][0] == "send" and dialog_seq[0][1][0] == "INVITE"
        and dialog_seq[1] == ("recv", "200")
        and dialog_seq[2][0] == "send" and dialog_seq[2][1][0] == "ACK"
        and dialog_seq[3][0] == "send" and dialog_seq[3][1][0] == "BYE"
        and dialog_seq[4] == ("recv", "200"),
        "SIPp scenario must execute INVITE -> 200 -> ACK -> media -> BYE -> 200",
    )
    invite_seq = dialog_seq[0][1][1]
    ack_seq = dialog_seq[2][1][1]
    bye_seq = dialog_seq[3][1][1]
    require(ack_seq == invite_seq and bye_seq > invite_seq, "SIPp CSeq ordering mismatch")

    ack_idx = next(idx for idx, item in enumerate(events) if item[0] == "send" and item[1][0] == "ACK")
    bye_idx = next(idx for idx, item in enumerate(events) if item[0] == "send" and item[1][0] == "BYE")
    outside_media = [
        item for idx, item in enumerate(events)
        if item[0] in {"rtp_stream", "pause"} and not (ack_idx < idx < bye_idx)
    ]
    require(not outside_media, "SIPp media playback and pauses must occur strictly between ACK and BYE")

    media_events = events[ack_idx + 1 : bye_idx]
    rtp_indices = [idx for idx, item in enumerate(media_events) if item[0] == "rtp_stream"]
    require(len(rtp_indices) == 2, "SIPp scenario must stream strictly two audio segments")
    between_pauses = [item for item in media_events[rtp_indices[0] + 1 : rtp_indices[1]] if item[0] == "pause"]
    after_pauses = [item for item in media_events[rtp_indices[1] + 1 :] if item[0] == "pause"]
    require(bool(between_pauses), "SIPp scenario requires a pause separating first and interrupt segments")
    require(bool(after_pauses), "SIPp scenario requires a pause before BYE to finish streaming")

    parsed_streams: list[Path] = []
    for seg_label, expected_hz, forbidden_hz, expected_path, idx in (
        ("first", FIRST_HZ, INTERRUPT_HZ, expected_first_ulaw, rtp_indices[0]),
        ("interrupt", INTERRUPT_HZ, FIRST_HZ, expected_interrupt_ulaw, rtp_indices[1]),
    ):
        spec = media_events[idx][1]
        parts = spec.split(",")
        require(len(parts) == 3, f"expected rtp_stream=PATH,1,0 for {seg_label}, got {spec!r}")
        raw_path, loop_count, payload_type = parts
        require(loop_count == "1", f"SIPp {seg_label} rtp_stream loop count must be 1, got {loop_count!r}")
        require(payload_type == str(PCMU_PAYLOAD_TYPE),
                f"SIPp {seg_label} rtp_stream payload type must be 0 (PCMU), got {payload_type!r}")
        ulaw_path = Path(raw_path)
        _check_ulaw_segment(ulaw_path, expected_hz, forbidden_hz, seg_label)
        if expected_path is not None:
            require(ulaw_path.resolve() == expected_path.resolve(),
                    f"SIPp {seg_label} rtp_stream path mismatch: {ulaw_path}")
        parsed_streams.append(ulaw_path)

    return {
        "target_uri": TARGET_URI,
        "caller_uri": CALLER_URI,
        "codec": CODEC_NAME,
        "payload_type": PCMU_PAYLOAD_TYPE,
        "dialog": ["INVITE", "200", "ACK", "BYE", "200"],
        "first_ulaw": str(parsed_streams[0]),
        "interrupt_ulaw": str(parsed_streams[1]),
        "pause_ms_total": sum(item[1] for item in media_events if item[0] == "pause"),
    }


def _parse_baresip_main_config(config_path: Path) -> tuple[dict[str, str], list[str]]:
    """Parse baresip ``config`` directives and module list, rejecting duplicate non-module keys."""
    require(not config_path.is_symlink() and config_path.is_file(), f"missing baresip config: {config_path}")
    settings: dict[str, str] = {}
    modules: list[str] = []
    for raw_line in config_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split(None, 1)
        require(len(parts) == 2, f"malformed baresip config line: {raw_line!r}")
        key, value = parts[0], parts[1].strip()
        require(key not in FORBIDDEN_BARESIP_DIRECTIVES, f"forbidden external/video directive: {key}")
        if key == "module":
            modules.append(value)
        else:
            require(key not in settings, f"duplicate baresip config directive: {key}")
            settings[key] = value
    return settings, modules


def _parse_baresip_accounts(accounts_path: Path) -> dict[str, Any]:
    """Parse baresip ``accounts`` file and enforce isolated unregistered single-codec profile."""
    require(not accounts_path.is_symlink() and accounts_path.is_file(), f"missing baresip accounts: {accounts_path}")
    lines = [
        line.strip()
        for line in accounts_path.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]
    require(len(lines) == 1, f"expected exactly 1 baresip loopback account, found {len(lines)}")
    line = lines[0]
    require(line.startswith("<") and ">" in line, f"malformed baresip account line: {line!r}")
    uri, rest = line[1:].split(">", 1)
    validate_sip_uri(uri, expected_user=CALLER_USER, expected_port=CALLER_SIP_PORT, allow_transport_udp=True)
    require(uri.endswith(";transport=udp"), "baresip account URI must pin ;transport=udp")

    params: dict[str, str] = {}
    for token in rest.split(";"):
        token = token.strip()
        if not token:
            continue
        require("=" in token, f"malformed baresip account parameter: {token!r}")
        key, value = token.split("=", 1)
        require(key not in FORBIDDEN_BARESIP_ACCOUNT_PARAMS, f"forbidden baresip account parameter: {key}")
        require(key not in params, f"duplicate baresip account parameter: {key}")
        params[key] = value

    require(params.get("regint") == "0", "baresip account must disable registration (regint=0)")
    require(params.get("audio_codecs") == f"{CODEC_NAME}/{RATE}/1",
            "baresip account must pin audio_codecs=PCMU/8000/1")
    require(params.get("ptime") == str(PTIME_MS), "baresip account must pin ptime=20")
    require(params.get("answermode") == "manual", "baresip account must set answermode=manual")
    return {"uri": uri, "params": params}


def parse_and_validate_baresip_config(
    config_dir: Path,
    *,
    expected_first_wav: Path | None = None,
    expected_interrupt_wav: Path | None = None,
) -> dict[str, Any]:
    """Parse a private baresip 4.14.0 config directory and validate isolation & PCMU constraints."""
    config_dir = _ensure_private_dir(Path(config_dir), "baresip config")
    resolved_dir = config_dir.resolve()

    settings, modules = _parse_baresip_main_config(config_dir / "config")
    require(settings.get("sip_listen") == f"{LOOPBACK_HOST}:{CALLER_SIP_PORT}",
            "baresip sip_listen must stay on 127.0.0.1:15061")
    require(settings.get("sip_trans_def") == "udp", "baresip sip_trans_def must be udp")
    require(settings.get("net_interface") == "lo", "baresip net_interface must be lo")
    require(settings.get("call_max_calls") == str(MAX_CALLS),
            "baresip call_max_calls must be 1")
    require(settings.get("rtp_ports") == f"{CALLER_RTP_PORT}-{CALLER_RTCP_PORT}",
            "baresip rtp_ports must stay on 16000-16001")
    require(settings.get("rtcp_mux") == "no", "baresip rtcp_mux must be no")
    require(settings.get("ausrc_format") == "s16", "baresip ausrc_format must be s16")
    require(settings.get("auplay_format") == "s16", "baresip auplay_format must be s16")

    try:
        timeout_s = int(settings.get("call_local_timeout", ""))
    except ValueError as error:
        raise ComparisonInputError("baresip call_local_timeout must be an integer") from error
    require(1 <= timeout_s <= 60, "baresip call_local_timeout must be within 1..60 seconds")

    require(
        len(modules) == len(REQUIRED_BARESIP_MODULES) and set(modules) == set(REQUIRED_BARESIP_MODULES),
        f"baresip modules must match {REQUIRED_BARESIP_MODULES}, got {tuple(modules)}",
    )

    snd_path_raw = settings.get("snd_path", "")
    require(bool(snd_path_raw), "baresip config missing snd_path")
    snd_path = Path(snd_path_raw)
    _ensure_private_dir(snd_path, "baresip snd_path")
    resolved_snd = snd_path.resolve()
    require(resolved_snd.is_relative_to(resolved_dir),
            f"baresip snd_path escapes private config directory: {snd_path}")

    audio_source = settings.get("audio_source", "")
    require(audio_source.startswith("aufile,"), "baresip audio_source must use aufile,PATH")
    first_wav = Path(audio_source.split(",", 1)[1])
    _check_wav_segment(first_wav, FIRST_HZ, INTERRUPT_HZ, "baresip audio_source")
    if expected_first_wav is not None:
        require(first_wav.resolve() == expected_first_wav.resolve(),
                f"baresip audio_source WAV mismatch: {first_wav}")

    audio_player = settings.get("audio_player", "")
    require(audio_player.startswith("aufile,"), "baresip audio_player must use aufile,PATH")
    return_wav = Path(audio_player.split(",", 1)[1])
    require(return_wav.suffix == ".wav", "baresip audio_player target must be a .wav file")
    require(return_wav.parent.resolve().is_relative_to(resolved_snd),
            f"baresip audio_player escapes private snd_path: {return_wav}")

    account = _parse_baresip_accounts(config_dir / "accounts")

    control_path = config_dir / "control-sequence.txt"
    require(not control_path.is_symlink() and control_path.is_file(),
            f"missing baresip control-sequence.txt: {control_path}")
    cmds = [
        line.strip()
        for line in control_path.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]
    require(len(cmds) == 4, "baresip control-sequence.txt must contain 4 commands (/dial, /ausrc, /hangup, /quit)")
    require(cmds[0].startswith("/dial "), "first baresip control command must be /dial")
    validate_sip_uri(cmds[0][len("/dial ") :].strip(), expected_user=TARGET_USER, expected_port=TARGET_SIP_PORT)
    require(cmds[1].startswith("/ausrc aufile,"), "second baresip control command must switch /ausrc aufile,PATH")
    interrupt_wav = Path(cmds[1].split(",", 1)[1])
    _check_wav_segment(interrupt_wav, INTERRUPT_HZ, FIRST_HZ, "baresip control /ausrc")
    if expected_interrupt_wav is not None:
        require(interrupt_wav.resolve() == expected_interrupt_wav.resolve(),
                f"baresip control /ausrc WAV mismatch: {interrupt_wav}")
    require(cmds[2] == "/hangup", "third baresip control command must be /hangup")
    require(cmds[3] == "/quit", "fourth baresip control command must be /quit")

    return {
        "sip_listen": settings["sip_listen"],
        "rtp_ports": settings["rtp_ports"],
        "modules": list(modules),
        "account_uri": account["uri"],
        "regint": account["params"]["regint"],
        "audio_codecs": account["params"]["audio_codecs"],
        "first_wav": str(first_wav),
        "interrupt_wav": str(interrupt_wav),
        "return_capture_wav": str(return_wav),
    }


def _expected_cleanup_list() -> list[str]:
    return list(_CLEANUP_REQUIREMENTS)


def _validate_manifest(manifest: Any, root: Path) -> dict[str, Path]:
    """Validate comparison-manifest.json metadata, commands, and file SHA-256 digests."""
    require(isinstance(manifest, dict), "comparison-manifest.json must be a JSON object")
    require(manifest.get("evidence_class") == "sip_ua_comparison_inputs_offline",
            "unexpected comparison manifest evidence_class")
    require(manifest.get("runtime_status") == "not_run",
            "offline comparison inputs must record runtime_status='not_run'")

    driver = manifest.get("official_spike_driver")
    require(isinstance(driver, dict), "manifest missing official_spike_driver")
    require(driver.get("entrypoint") == "tests/e2e/voice-audio/sip-ua-spike/caller.py",
            "official_spike_driver.entrypoint must stay caller.py")
    require(driver.get("ua") == "PJSUA2", "official_spike_driver.ua must stay PJSUA2")
    require(driver.get("version") == PJSUA2_VERSION, "official_spike_driver.version must stay 2.17")
    require(driver.get("runner") == "tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh",
            "official_spike_driver.runner must stay run-hosted.sh")
    require(driver.get("verifier") == "tests/e2e/voice-audio/sip-ua-spike/verify_capture.py",
            "official_spike_driver.verifier must stay verify_capture.py")

    limitations = manifest.get("limitations")
    require(isinstance(limitations, dict), "manifest missing limitations")
    require(limitations.get("runtime_tested") is False, "limitations.runtime_tested must be false")
    require(
        isinstance(limitations.get("timed_playback_not_return_trigger"), str)
        and bool(limitations["timed_playback_not_return_trigger"].strip()),
        "limitations must explicitly prohibit counting timed playback as return-triggered",
    )
    untested = limitations.get("untested_capabilities")
    require(isinstance(untested, list) and "dynamic_barge_in" in untested and "fault_injection_netem" in untested,
            "limitations.untested_capabilities must list dynamic_barge_in and fault_injection_netem")

    files = manifest.get("files")
    require(isinstance(files, dict), "manifest missing files map")
    required_file_keys = (
        "first_wav",
        "interrupt_wav",
        "first_ulaw",
        "interrupt_ulaw",
        "sipp_xml",
        "baresip_config",
        "baresip_accounts",
        "baresip_contacts",
        "baresip_control_sequence",
    )
    resolved_files: dict[str, Path] = {}
    resolved_root = root.resolve()
    for key in required_file_keys:
        entry = files.get(key)
        require(isinstance(entry, dict), f"manifest missing file entry: {key}")
        rel_path = entry.get("path")
        expected_sha = entry.get("sha256")
        require(isinstance(rel_path, str) and isinstance(expected_sha, str),
                f"malformed manifest file entry: {key}")
        file_path = root / rel_path
        require(not file_path.is_symlink() and file_path.is_file(), f"missing manifest file: {file_path}")
        require(file_path.resolve().is_relative_to(resolved_root), f"manifest file escapes bundle: {file_path}")
        require(file_sha256(file_path) == expected_sha, f"manifest SHA-256 mismatch for {key}")
        resolved_files[key] = file_path

    for ua_key, expected_ver in (("sipp", SIPP_VERSION), ("baresip", BARESIP_VERSION)):
        ua = manifest.get(ua_key)
        require(isinstance(ua, dict), f"manifest missing {ua_key} section")
        require(ua.get("version") == expected_ver, f"{ua_key} version mismatch")
        require(ua.get("runtime_status") == "not_run", f"{ua_key} runtime_status must be not_run")
        require(ua.get("return_triggered_interruption") is False,
                f"{ua_key} must record return_triggered_interruption=false")
        require(ua.get("scheduled_playback_only") is True,
                f"{ua_key} must record scheduled_playback_only=true")
        require(ua.get("dynamic_barge_in_status") == "not_run",
                f"{ua_key} dynamic_barge_in_status must be not_run")
        require(ua.get("fault_injection_status") == "not_run",
                f"{ua_key} fault_injection_status must be not_run")
        capture = ua.get("return_capture")
        require(isinstance(capture, dict) and capture.get("interface") == "lo"
                and capture.get("capture_filter") == CAPTURE_FILTER,
                f"{ua_key} return_capture must match isolated loopback filter on lo")
        cleanup = ua.get("cleanup")
        require(cleanup == _expected_cleanup_list(), f"{ua_key} cleanup specification mismatch")

    sipp_dir = root / "sipp"
    expected_sipp_cmd = _sipp_command(sipp_dir, resolved_files["sipp_xml"], ComparisonTarget())
    require(manifest["sipp"].get("command") == expected_sipp_cmd,
            "SIPp command does not match isolated single-call loopback flags")
    baresip_dir = root / "baresip"
    require(manifest["baresip"].get("command") == ["baresip", "-f", str(baresip_dir)],
            "baresip command does not match isolated config dir invocation")
    return resolved_files


def validate_comparison_bundle(output_dir: Path) -> dict[str, Any]:
    """Validate an offline-generated comparison bundle and both UA configuration sets."""
    root = _ensure_private_dir(Path(output_dir), "comparison output").resolve()
    manifest_path = root / "comparison-manifest.json"
    require(not manifest_path.is_symlink() and manifest_path.is_file(),
            f"missing comparison-manifest.json in {root}")
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ComparisonInputError(f"invalid comparison-manifest.json: {error}") from error

    resolved_files = _validate_manifest(manifest, root)
    _check_wav_segment(resolved_files["first_wav"], FIRST_HZ, INTERRUPT_HZ, "shared caller-first")
    _check_wav_segment(resolved_files["interrupt_wav"], INTERRUPT_HZ, FIRST_HZ, "shared caller-interrupt")

    sipp_report = parse_and_validate_sipp_xml(
        resolved_files["sipp_xml"],
        expected_first_ulaw=resolved_files["first_ulaw"],
        expected_interrupt_ulaw=resolved_files["interrupt_ulaw"],
    )
    baresip_report = parse_and_validate_baresip_config(
        root / "baresip",
        expected_first_wav=resolved_files["first_wav"],
        expected_interrupt_wav=resolved_files["interrupt_wav"],
    )
    return {
        "evidence_class": manifest["evidence_class"],
        "runtime_status": manifest["runtime_status"],
        "sipp": sipp_report,
        "baresip": baresip_report,
    }


def _file_record(root: Path, path: Path) -> dict[str, Any]:
    return {
        "path": str(path.relative_to(root)),
        "bytes": path.stat().st_size,
        "sha256": file_sha256(path),
    }


def generate_comparison_inputs(
    output_dir: Path,
    *,
    target: ComparisonTarget = ComparisonTarget(),
) -> dict[str, Any]:
    """Generate isolated SIPp 3.8.0 and baresip 4.14.0 comparison files in a new private dir."""
    validate_target(target)
    raw_root = Path(output_dir)
    require(not (raw_root.exists() or raw_root.is_symlink()), f"refusing to overwrite existing output path: {raw_root}")
    require(raw_root.parent.exists() and raw_root.parent.is_dir(),
            f"parent directory does not exist: {raw_root.parent}")
    root = raw_root.parent.resolve() / raw_root.name
    _validate_safe_path_string(root)

    _mkdir_private(root)
    audio_dir = _mkdir_private(root / "audio")
    sipp_dir = _mkdir_private(root / "sipp")
    baresip_dir = _mkdir_private(root / "baresip")
    baresip_capture_dir = _mkdir_private(baresip_dir / "capture")

    make_inputs(audio_dir)
    first_wav = audio_dir / "caller-first.wav"
    interrupt_wav = audio_dir / "caller-interrupt.wav"
    os.chmod(first_wav, 0o600)
    os.chmod(interrupt_wav, 0o600)

    first_ulaw = sipp_dir / "caller-first.ulaw"
    interrupt_ulaw = sipp_dir / "caller-interrupt.ulaw"
    _write_private_bytes(first_ulaw, pcm_to_ulaw(read_wav(first_wav)))
    _write_private_bytes(interrupt_ulaw, pcm_to_ulaw(read_wav(interrupt_wav)))

    sipp_xml = sipp_dir / "uac-media-spike.xml"
    _write_private_text(sipp_xml, _render_sipp_xml(first_ulaw, interrupt_ulaw, target))

    baresip_texts = _render_baresip_files(first_wav, interrupt_wav, baresip_capture_dir, target)
    baresip_config = baresip_dir / "config"
    baresip_accounts = baresip_dir / "accounts"
    baresip_contacts = baresip_dir / "contacts"
    baresip_control = baresip_dir / "control-sequence.txt"
    _write_private_text(baresip_config, baresip_texts["config"])
    _write_private_text(baresip_accounts, baresip_texts["accounts"])
    _write_private_text(baresip_contacts, baresip_texts["contacts"])
    _write_private_text(baresip_control, baresip_texts["control_sequence"])

    cleanup_list = _expected_cleanup_list()
    return_capture = {
        "interface": "lo",
        "capture_filter": CAPTURE_FILTER,
        "reconstructed_wavs": ["caller-rtp.wav", "return-rtp.wav"],
    }
    manifest = {
        "evidence_class": "sip_ua_comparison_inputs_offline",
        "runtime_status": "not_run",
        "official_spike_driver": {
            "entrypoint": "tests/e2e/voice-audio/sip-ua-spike/caller.py",
            "ua": "PJSUA2",
            "version": PJSUA2_VERSION,
            "runner": "tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh",
            "verifier": "tests/e2e/voice-audio/sip-ua-spike/verify_capture.py",
        },
        "fixture_profile": {
            "target_uri": TARGET_URI,
            "caller_uri": CALLER_URI,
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
        },
        "files": {
            "first_wav": _file_record(root, first_wav),
            "interrupt_wav": _file_record(root, interrupt_wav),
            "first_ulaw": _file_record(root, first_ulaw),
            "interrupt_ulaw": _file_record(root, interrupt_ulaw),
            "sipp_xml": _file_record(root, sipp_xml),
            "baresip_config": _file_record(root, baresip_config),
            "baresip_accounts": _file_record(root, baresip_accounts),
            "baresip_contacts": _file_record(root, baresip_contacts),
            "baresip_control_sequence": _file_record(root, baresip_control),
        },
        "sipp": {
            "version": SIPP_VERSION,
            "runtime_status": "not_run",
            "command": _sipp_command(sipp_dir, sipp_xml, target),
            "return_triggered_interruption": False,
            "scheduled_playback_only": True,
            "dynamic_barge_in_status": "not_run",
            "fault_injection_status": "not_run",
            "return_capture": return_capture,
            "cleanup": cleanup_list,
        },
        "baresip": {
            "version": BARESIP_VERSION,
            "runtime_status": "not_run",
            "command": ["baresip", "-f", str(baresip_dir)],
            "return_triggered_interruption": False,
            "scheduled_playback_only": True,
            "dynamic_barge_in_status": "not_run",
            "fault_injection_status": "not_run",
            "return_capture": {
                **return_capture,
                "ua_rx_dump": str(baresip_capture_dir / "ua-return.wav"),
            },
            "cleanup": cleanup_list,
        },
        "limitations": {
            "runtime_tested": False,
            "untested_capabilities": [
                "dynamic_barge_in",
                "fault_injection_netem",
                "hosted_sip_rtp_trace",
            ],
            "timed_playback_not_return_trigger": (
                "Timed SIPp <pause> playback or fixed-delay baresip /ausrc switching "
                "MUST NOT be counted as return-audio-triggered interruption."
            ),
        },
    }
    manifest_path = root / "comparison-manifest.json"
    _write_private_text(manifest_path, json.dumps(manifest, indent=2, sort_keys=True) + "\n")
    validate_comparison_bundle(root)
    return manifest


def main() -> None:
    """CLI entrypoint for offline comparison input generation and validation."""
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="subcommand", required=True)
    gen_parser = subparsers.add_parser("generate", help="Generate isolated SIPp and baresip inputs")
    gen_parser.add_argument("output_dir", type=Path)
    val_parser = subparsers.add_parser("validate", help="Validate an offline comparison input bundle")
    val_parser.add_argument("output_dir", type=Path)
    args = parser.parse_args()
    try:
        if args.subcommand == "generate":
            generate_comparison_inputs(args.output_dir)
            manifest_path = args.output_dir / "comparison-manifest.json"
            print(
                f"Generated isolated SIPp {SIPP_VERSION} and baresip {BARESIP_VERSION} "
                f"comparison inputs ({manifest_path}, sha256={file_sha256(manifest_path)})"
            )
            return
        validate_comparison_bundle(args.output_dir)
        print(
            f"SIPp {SIPP_VERSION} and baresip {BARESIP_VERSION} isolated comparison inputs "
            "verified (offline only, runtime not_run)"
        )
    except (ComparisonInputError, OSError, ValueError, KeyError, TypeError) as error:
        parser.exit(1, f"Comparison inputs failed: {error}\n")


if __name__ == "__main__":
    main()
