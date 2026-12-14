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
from pathlib import Path, PurePosixPath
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
SIPP_CONTROL_PORT = 15062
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
SEGMENT_DURATION_MS = CALLER_FRAMES * PTIME_MS
SIPP_FIRST_PAUSE_MS = SEGMENT_DURATION_MS
SIPP_BYE_DRAIN_MIN_MS = 160
SIPP_BYE_DRAIN_MS = 200
SIPP_MAX_AFTER_PAUSE_MS = 2000
SIPP_INTERRUPT_PAUSE_MS = SEGMENT_DURATION_MS + SIPP_BYE_DRAIN_MS
EXPECTED_ULAW_BYTES = CALLER_FRAMES * SAMPLES

DEFAULT_BARESIP_MODULE_PATH = "/usr/local/lib/baresip/modules"
# baresip v4.14.0 struct config_audio (src_dev[128], play_dev[128]) and menu /ausrc command buffer
# reserve 1 byte for NUL, leaving 127 bytes maximum for module parameter / device path strings.
BARESIP_AUDIO_DEV_MAX_BYTES = 127
BARESIP_PATH_MAX_BYTES = 255

REQUIRED_BARESIP_MODULES = ("stdio.so", "g711.so", "aufile.so", "sndfile.so")
REQUIRED_BARESIP_APP_MODULES = ("account.so", "menu.so")
ALLOWED_BARESIP_DIRECTIVES = frozenset({
    "poll_method",
    "sip_listen",
    "sip_transports",
    "sip_trans_def",
    "net_interface",
    "call_local_timeout",
    "call_max_calls",
    "audio_source",
    "audio_player",
    "ausrc_format",
    "auplay_format",
    "rtp_ports",
    "rtcp_mux",
    "module_path",
    "module",
    "module_app",
    "snd_path",
})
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
ALLOWED_BARESIP_ACCOUNT_PARAMS = frozenset({
    "regint",
    "audio_codecs",
    "ptime",
    "answermode",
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
EXPECTED_RECONSTRUCTED_WAVS = ("caller-rtp.wav", "return-rtp.wav")
_ALLOWED_SIP_HEADERS_BY_METHOD = {
    "INVITE": frozenset({
        "via",
        "from",
        "to",
        "call-id",
        "cseq",
        "contact",
        "max-forwards",
        "subject",
        "content-type",
        "content-length",
    }),
    "ACK": frozenset({
        "via",
        "from",
        "to",
        "call-id",
        "cseq",
        "contact",
        "max-forwards",
        "content-length",
    }),
    "BYE": frozenset({
        "via",
        "from",
        "to",
        "call-id",
        "cseq",
        "contact",
        "max-forwards",
        "content-length",
    }),
}

_SIP_URI_RE = re.compile(
    r"^sip:([A-Za-z0-9._-]+)@([0-9.]+):([0-9]+)(;transport=udp)?$"
)
_SAFE_PATH_RE = re.compile(r"^[A-Za-z0-9/._+-]+$")
_CLEANUP_COMMON_HEAD = (
    "stop tcpdump capture on lo and verify 0 kernel drops",
)
_CLEANUP_COMMON_TAIL = (
    "verify Asterisk ARI channel, bridge, and ExternalMedia cleanup",
    "remove any per-run tc-netem qdisc if fault injection was applied",
    "archive hashes and remove or retain private run directory per runner policy",
)
BARESIP_NETWORK_ISOLATION_PREMISE = (
    "Requires an isolated network namespace with only loopback (lo) up: "
    "baresip v4.14.0 binds RTP/RTCP ports 16000-16001 on wildcard interfaces (src/stream.c)."
)
TIMED_PLAYBACK_NOT_RETURN_TRIGGER_NOTICE = (
    "Timed SIPp <pause> playback or fixed-delay baresip /ausrc switching "
    "MUST NOT be counted as return-audio-triggered interruption."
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
    sipp_control_port: int = SIPP_CONTROL_PORT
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
        "sipp_control_port",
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
    require(target.sipp_control_port == SIPP_CONTROL_PORT, "SIPp control port must be 15062")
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


def _validate_safe_path_string(path: Path | str) -> str:
    """Restrict paths to characters read verbatim by both SIPp 3.8.0 and baresip 4.14.0."""
    text = path if isinstance(path, str) else str(path)
    require(bool(text), "path must be non-empty")
    _validate_no_whitespace(text, "path")
    require(
        ".." not in PurePosixPath(text).parts,
        f"path must not contain '..' traversal segments: {text}",
    )
    require(
        _SAFE_PATH_RE.fullmatch(text) is not None,
        (
            "path contains unsafe delimiter, SIPp/XML/baresip metacharacters, "
            f"or control characters: {text}"
        ),
    )
    return text


def _validate_no_whitespace(text: str, label: str) -> str:
    """Reject whitespace in config token or path strings."""
    require(not any(ch.isspace() for ch in text), f"{label} must not contain whitespace: {text!r}")
    return text


def _validate_canonical_abs_path_raw(
    raw: Any,
    label: str,
    *,
    max_bytes: int | None = None,
    limit_desc: str = "",
) -> str:
    """Validate raw path string before Path() normalization (verbatim chars, length, canonical form)."""
    require(isinstance(raw, str) and bool(raw), f"{label} must be a non-empty path")
    _validate_no_whitespace(raw, label)
    require(raw.startswith("/"), f"{label} must be an absolute path: {raw!r}")
    require(
        ".." not in raw.split("/"),
        f"{label} must not contain '..' traversal segments: {raw!r}",
    )
    require(
        _SAFE_PATH_RE.fullmatch(raw) is not None,
        (
            f"{label} contains unsafe delimiter, SIPp/XML/baresip metacharacters, "
            f"or control characters: {raw!r}"
        ),
    )
    if max_bytes is not None:
        encoded_len = len(raw.encode("utf-8"))
        require(
            encoded_len <= max_bytes,
            f"{label} exceeds {limit_desc} ({encoded_len} bytes); use a shorter temp directory: {raw}",
        )
    require(
        not raw.endswith("/")
        and "//" not in raw
        and "." not in raw.split("/")
        and os.path.normpath(raw) == raw,
        f"{label} must be a canonical path without trailing '/', '//', or '.' segments: {raw!r}",
    )
    return raw


def _validate_baresip_audio_dev_path(path: Path | str, label: str) -> str:
    """Validate raw path string against baresip v4.14.0 128-byte (127 + NUL) audio device buffer."""
    raw = path if isinstance(path, str) else str(path)
    return _validate_canonical_abs_path_raw(
        raw,
        label,
        max_bytes=BARESIP_AUDIO_DEV_MAX_BYTES,
        limit_desc="baresip 128-byte (127-byte + NUL) audio device field limit",
    )


def _validate_baresip_dir_path_len(text: str, label: str) -> str:
    """Validate path string against baresip 256-byte (255 + NUL) path buffer."""
    encoded_len = len(text.encode("utf-8"))
    require(
        encoded_len <= BARESIP_PATH_MAX_BYTES,
        f"{label} exceeds baresip 256-byte (255-byte + NUL) path limit ({encoded_len} bytes): {text}",
    )
    return text


def _validate_baresip_module_path(raw: Any) -> str:
    """Validate baresip ``module_path`` is a clean, absolute directory path without traversal."""
    require(isinstance(raw, (str, Path)), "baresip module_path must be a string or Path")
    text = raw if isinstance(raw, str) else str(raw)
    require(bool(text), "baresip config missing module_path")
    _validate_no_whitespace(text, "baresip module_path")
    require(
        text.startswith("/"),
        f"baresip module_path must be an absolute directory path (not relative '.'): {text}",
    )
    require(
        ".." not in text.split("/"),
        f"baresip module_path must not contain '..' traversal segments: {text}",
    )
    require(
        _SAFE_PATH_RE.fullmatch(text) is not None,
        (
            "baresip module_path contains unsafe delimiter, SIPp/XML/baresip metacharacters, "
            f"or control characters: {text}"
        ),
    )
    _validate_baresip_dir_path_len(text, "baresip module_path")
    require(
        not text.endswith("/")
        and "//" not in text
        and "." not in text.split("/")
        and os.path.normpath(text) == text,
        f"baresip module_path must be a canonical path without trailing '/', '//', or '.' segments: {text!r}",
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
        "-ci",
        target.host,
        "-cp",
        str(target.sipp_control_port),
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


def _validate_sipp_command(cmd: Any, sipp_dir: Path, xml_path: Path, target: ComparisonTarget) -> None:
    """Validate SIPp command argv binds control socket (-ci/-cp) to loopback and matches profile."""
    require(isinstance(cmd, list) and all(isinstance(arg, str) for arg in cmd),
            "SIPp command must be a list of strings")

    def flag_value(flag: str, missing_msg: str) -> str:
        require(flag in cmd, missing_msg)
        idx = cmd.index(flag)
        require(idx + 1 < len(cmd), missing_msg)
        return cmd[idx + 1]

    require(
        flag_value("-ci", "SIPp command must bind control interface to loopback (-ci 127.0.0.1)") == target.host,
        "SIPp command must bind control interface (-ci) to loopback 127.0.0.1",
    )
    require(
        flag_value("-cp", "SIPp command must pin loopback control port (-cp 15062)") == str(target.sipp_control_port),
        "SIPp command must pin control port (-cp) to 15062",
    )
    require(
        flag_value("-m", "SIPp command does not match isolated single-call loopback flags") == str(target.max_calls)
        and flag_value("-l", "SIPp command does not match isolated single-call loopback flags") == str(target.max_calls),
        "SIPp command does not match isolated single-call loopback flags",
    )
    require(
        flag_value("-t", "SIPp command does not match isolated single-call loopback flags") == "u1"
        and "-nostdin" in cmd,
        "SIPp command does not match isolated single-call loopback flags",
    )
    expected = _sipp_command(sipp_dir, xml_path, target)
    require(cmd == expected, "SIPp command does not match isolated single-call loopback flags")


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
        "  Single call (-m 1 -l 1 -ci 127.0.0.1 -cp 15062), no REGISTER, PCMU PT 0 8000 Hz 20 ms.\n"
        f"  Contiguous {SIPP_FIRST_PAUSE_MS} ms first segment + {SIPP_FIRST_PAUSE_MS} ms interrupt segment "
        f"+ {SIPP_BYE_DRAIN_MS} ms pre-BYE drain.\n"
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


def _render_baresip_account_line(target: ComparisonTarget) -> str:
    """Render the canonical isolated baresip account line."""
    return (
        f"<sip:{target.caller_user}@{target.host}:{target.caller_sip_port};transport=udp>;"
        f"regint={target.register_interval};"
        f"audio_codecs={target.codec}/{RATE}/1;"
        f"ptime={target.ptime_ms};"
        "answermode=manual"
    )


def _render_baresip_files(
    first_wav: Path,
    interrupt_wav: Path,
    baresip_capture_dir: Path,
    target: ComparisonTarget,
    baresip_module_path: str,
) -> dict[str, str]:
    """Render isolated baresip 4.14.0 config, accounts, contacts, and control sequence."""
    first_safe = _validate_baresip_audio_dev_path(first_wav, "baresip audio_source")
    interrupt_safe = _validate_baresip_audio_dev_path(interrupt_wav, "baresip control /ausrc")
    capture_safe = _validate_baresip_dir_path_len(
        _validate_no_whitespace(_validate_safe_path_string(baresip_capture_dir), "baresip snd_path"),
        "baresip snd_path",
    )
    return_wav_safe = _validate_baresip_audio_dev_path(
        baresip_capture_dir / "ua-return.wav", "baresip audio_player"
    )
    mod_path_safe = _validate_baresip_module_path(baresip_module_path)

    config_text = "\n".join([
        f"# Isolated loopback baresip {BARESIP_VERSION} comparison configuration (offline-generated).",
        "# Single call (call_max_calls 1), UDP-only SIP transport, registration disabled (regint=0).",
        "# Requires an isolated loopback-only network namespace (only lo up): baresip RTP binds wildcard (src/stream.c).",
        "# Dynamic barge-in and netem fault injection are not_run.",
        "# Scheduled /ausrc switching MUST NOT be counted as return-triggered interruption.",
        f"# Official spike driver remains caller.py (PJSUA2 {PJSUA2_VERSION}).",
        "poll_method epoll",
        f"sip_listen {target.host}:{target.caller_sip_port}",
        "sip_transports udp",
        "sip_trans_def udp",
        f"net_interface {target.host}",
        "call_local_timeout 15",
        f"call_max_calls {target.max_calls}",
        f"audio_source aufile,{first_safe}",
        f"audio_player aufile,{return_wav_safe}",
        "ausrc_format s16",
        "auplay_format s16",
        f"rtp_ports {target.caller_rtp_port}-{target.caller_rtcp_port}",
        "rtcp_mux no",
        f"module_path {mod_path_safe}",
        *[f"module {mod}" for mod in REQUIRED_BARESIP_MODULES],
        *[f"module_app {mod}" for mod in REQUIRED_BARESIP_APP_MODULES],
        f"snd_path {capture_safe}",
        "",
    ])
    accounts_text = "\n".join([
        f"# Isolated loopback account for baresip {BARESIP_VERSION} (registration disabled).",
        _render_baresip_account_line(target),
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


def _check_ulaw_segment(ulaw_path: Path, expected_hz: int, forbidden_hz: int, label: str) -> int:
    """Verify a raw G.711 mu-law segment decodes cleanly and return its duration in ms."""
    require(not ulaw_path.is_symlink() and ulaw_path.is_file(), f"missing {label} ulaw file: {ulaw_path}")
    raw = ulaw_path.read_bytes()
    require(len(raw) == EXPECTED_ULAW_BYTES, f"{label} ulaw byte count differs from {EXPECTED_ULAW_BYTES}")
    pcm = ulaw_to_pcm(raw)
    require(count_tone(pcm, expected_hz) == CALLER_FRAMES, f"{label} ulaw missing {expected_hz} Hz frames")
    require(count_tone(pcm, forbidden_hz) == 0, f"{label} ulaw contains unexpected {forbidden_hz} Hz frames")
    return (len(raw) // SAMPLES) * PTIME_MS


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


def _check_ulaw_matches_wav(ulaw_path: Path, wav_path: Path, label: str) -> None:
    """Verify a SIPp raw mu-law segment is byte-identical to pcm_to_ulaw(read_wav(wav))."""
    expected_ulaw = pcm_to_ulaw(read_wav(wav_path))
    actual_ulaw = ulaw_path.read_bytes()
    require(
        actual_ulaw == expected_ulaw,
        f"{label} ulaw bytes do not match pcm_to_ulaw(read_wav({wav_path.name}))",
    )


def _extract_send_cdata_blocks(raw_xml: str) -> list[str]:
    """Extract the strict single <![CDATA[...]]> payload from each <send> in SIPp XML."""
    blocks: list[str] = []
    pos = 0
    length = len(raw_xml)
    while pos < length:
        if raw_xml.startswith("<!--", pos):
            end_comment = raw_xml.find("-->", pos + 4)
            require(end_comment != -1, "unterminated XML comment in SIPp scenario")
            pos = end_comment + 3
            continue
        if raw_xml.startswith("<![CDATA[", pos):
            end_cdata = raw_xml.find("]]>", pos + 9)
            require(end_cdata != -1, "unterminated CDATA block in SIPp scenario")
            pos = end_cdata + 3
            continue
        if raw_xml.startswith("<send", pos) and (
            pos + 5 == length or raw_xml[pos + 5] in " \t\r\n>/"
        ):
            gt = raw_xml.find(">", pos + 5)
            require(gt != -1, "unterminated <send> start tag in SIPp XML")
            require(
                not raw_xml[pos + 5 : gt].rstrip().endswith("/"),
                "<send> element must enclose SIP message in a single <![CDATA[...]]> block",
            )
            cursor = gt + 1
            while cursor < length and raw_xml[cursor] in " \t\r\n":
                cursor += 1
            require(
                raw_xml.startswith("<![CDATA[", cursor),
                "<send> element must enclose SIP message in a single <![CDATA[...]]> block",
            )
            cdata_start = cursor + 9
            cdata_end = raw_xml.find("]]>", cdata_start)
            require(cdata_end != -1, "unterminated <![CDATA[...]]> block in <send>")
            payload = raw_xml[cdata_start:cdata_end]
            after = cdata_end + 3
            while after < length and raw_xml[after] in " \t\r\n":
                after += 1
            require(
                raw_xml.startswith("</send>", after),
                "<send> element must contain strictly one <![CDATA[...]]> block and no extra text or elements",
            )
            blocks.append(payload)
            pos = after + len("</send>")
            continue
        pos += 1
    return blocks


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
        lower_name = name.strip().lower()
        require(lower_name not in headers, f"duplicate SIP header in SIPp XML: {lower_name}")
        headers[lower_name] = value.strip()
    return request_line, headers, sdp_lines


def _validate_sipp_sdp(sdp_lines: list[str]) -> None:
    """Verify INVITE SDP stays on loopback IPv4 with PCMU/8000 PT 0 at ptime 20 and no extra lines."""
    require(bool(sdp_lines), "INVITE missing SDP body")
    expected_fixed = {
        "v=0",
        "s=-",
        f"c=IN IP4 {LOOPBACK_HOST}",
        "t=0 0",
        f"m=audio [media_port] RTP/AVP {PCMU_PAYLOAD_TYPE}",
        f"a=rtpmap:{PCMU_PAYLOAD_TYPE} {CODEC_NAME}/{RATE}",
        f"a=ptime:{PTIME_MS}",
        "a=sendrecv",
    }
    origin_lines = [line for line in sdp_lines if line.startswith("o=")]
    conn_lines = [line for line in sdp_lines if line.startswith("c=")]
    media_lines = [line for line in sdp_lines if line.startswith("m=")]
    rtpmap_lines = [line for line in sdp_lines if line.startswith("a=rtpmap:")]
    require(len(origin_lines) == 1 and origin_lines[0].endswith(f"IN IP4 {LOOPBACK_HOST}"),
            "SDP origin must stay on loopback 127.0.0.1")
    require(
        re.fullmatch(
            rf"o={re.escape(CALLER_USER)} [0-9]+ [0-9]+ IN IP4 {re.escape(LOOPBACK_HOST)}",
            origin_lines[0],
        ) is not None,
        f"unexpected SDP origin line in SIPp INVITE: {origin_lines[0]!r}",
    )
    require(conn_lines == [f"c=IN IP4 {LOOPBACK_HOST}"], "SDP connection must stay on loopback 127.0.0.1")
    require(media_lines == [f"m=audio [media_port] RTP/AVP {PCMU_PAYLOAD_TYPE}"],
            "SDP media line must offer only PCMU (PT 0) audio")
    require(rtpmap_lines == [f"a=rtpmap:{PCMU_PAYLOAD_TYPE} {CODEC_NAME}/{RATE}"],
            "SDP rtpmap must declare only PCMU/8000")
    require(f"a=ptime:{PTIME_MS}" in sdp_lines, "SDP must declare a=ptime:20")
    require("a=sendrecv" in sdp_lines, "SDP must declare a=sendrecv")
    for line in sdp_lines:
        if line.startswith("o="):
            continue
        require(line in expected_fixed, f"unexpected SDP line in SIPp INVITE: {line!r}")
    require(len(sdp_lines) == len(set(sdp_lines)), "INVITE SDP contains duplicate lines")
    non_origin = {line for line in sdp_lines if not line.startswith("o=")}
    missing_sdp = sorted(expected_fixed - non_origin)
    require(not missing_sdp, f"INVITE SDP missing required line(s): {', '.join(missing_sdp)}")
    require(len(sdp_lines) == len(expected_fixed) + 1, "INVITE SDP contains duplicate or missing lines")
    expected_order = [
        "v=0",
        origin_lines[0],
        "s=-",
        f"c=IN IP4 {LOOPBACK_HOST}",
        "t=0 0",
        f"m=audio [media_port] RTP/AVP {PCMU_PAYLOAD_TYPE}",
        f"a=rtpmap:{PCMU_PAYLOAD_TYPE} {CODEC_NAME}/{RATE}",
        f"a=ptime:{PTIME_MS}",
        "a=sendrecv",
    ]
    require(sdp_lines == expected_order, "INVITE SDP lines must appear in canonical RFC 4566 order")


def _validate_sipp_sip_headers(
    method: str,
    request_line: str,
    headers: dict[str, str],
    raw_cdata: str,
    sdp_lines: list[str],
) -> dict[str, Any]:
    """Verify SIP request line, complete dialog headers, tags, Content-Length, and return CSeq/Call-ID info."""
    parts = request_line.split()
    require(len(parts) == 3 and parts[0] == method and parts[2] == "SIP/2.0",
            f"unexpected SIP request line for {method}: {request_line!r}")
    validate_sip_uri(parts[1], expected_user=TARGET_USER, expected_port=TARGET_SIP_PORT)

    allowed_headers = _ALLOWED_SIP_HEADERS_BY_METHOD[method]
    for hdr_name in headers:
        require(hdr_name in allowed_headers, f"unexpected SIP header {hdr_name!r} in {method}")
    missing_headers = sorted(allowed_headers - set(headers.keys()))
    require(
        not missing_headers,
        f"missing required SIP header(s) in {method}: {', '.join(missing_headers)}",
    )

    via = headers["via"]
    require(via.startswith(f"SIP/2.0/UDP {LOOPBACK_HOST}:{CALLER_SIP_PORT};"),
            f"{method} Via must bind loopback UDP caller port {CALLER_SIP_PORT}")
    require(
        via == f"SIP/2.0/UDP {LOOPBACK_HOST}:{CALLER_SIP_PORT};branch=[branch]",
        f"{method} Via must pin ;branch=[branch], got {via!r}",
    )
    from_hdr = headers["from"]
    to_hdr = headers["to"]
    contact_hdr = headers["contact"]
    require(from_hdr.startswith(f"<{CALLER_URI}>"), f"{method} From must use {CALLER_URI}")
    require(
        from_hdr == f"<{CALLER_URI}>;tag=[pid]SIPpTag00[call_number]",
        f"{method} From tag must match [pid]SIPpTag00[call_number], got {from_hdr!r}",
    )
    require(contact_hdr == f"<{CALLER_URI}>", f"{method} Contact must use {CALLER_URI}")
    require(to_hdr.startswith(f"<{TARGET_URI}>"), f"{method} To must use {TARGET_URI}")
    if method == "INVITE":
        require(to_hdr == f"<{TARGET_URI}>", f"INVITE To must not pre-set remote tag, got {to_hdr!r}")
    else:
        require(
            to_hdr == f"<{TARGET_URI}>[peer_tag_param]",
            f"{method} To must preserve [peer_tag_param] for in-dialog routing, got {to_hdr!r}",
        )
    call_id = headers["call-id"]
    require(
        call_id == "[call_id]",
        f"{method} Call-ID must use [call_id] for same-dialog correlation, got {call_id!r}",
    )
    require(headers["max-forwards"] == "70", f"{method} Max-Forwards must be 70, got {headers['max-forwards']!r}")

    cseq_parts = headers["cseq"].split()
    require(len(cseq_parts) == 2 and cseq_parts[1] == method, f"{method} CSeq mismatch: {headers['cseq']!r}")
    try:
        seq = int(cseq_parts[0])
    except ValueError as error:
        raise ComparisonInputError(f"non-numeric {method} CSeq: {cseq_parts[0]!r}") from error
    require(seq >= 1, f"{method} CSeq must be >= 1")

    if method == "INVITE":
        require(
            headers["subject"] == "drts-voice-sip-ua-spike-comparison",
            f"INVITE Subject mismatch: {headers['subject']!r}",
        )
        require(
            headers["content-type"] == "application/sdp",
            f"INVITE Content-Type must be application/sdp, got {headers['content-type']!r}",
        )
        require(
            headers["content-length"] == "[len]",
            f"INVITE Content-Length must be [len] to match SDP body, got {headers['content-length']!r}",
        )
    else:
        require(
            headers["content-length"] == "0",
            f"{method} Content-Length must be 0, got {headers['content-length']!r}",
        )
        require(not sdp_lines, f"{method} must not carry a message body")
        require(
            raw_cdata.replace("\r\n", "\n").endswith("\n\n"),
            f"{method} SIP block must end with a blank header-terminating line",
        )
    return {
        "method": method,
        "seq": seq,
        "call_id": call_id,
        "from": from_hdr,
        "to": to_hdr,
    }


def _validate_bool_attr(elem: ET.Element, attr: str, tag: str) -> None:
    if attr in elem.attrib:
        require(elem.attrib[attr] in {"true", "false"}, f"invalid {attr} attribute on <{tag}>: {elem.attrib[attr]!r}")


def parse_and_validate_sipp_xml(
    xml_path: Path,
    *,
    expected_first_ulaw: Path | None = None,
    expected_interrupt_ulaw: Path | None = None,
) -> dict[str, Any]:
    """Parse a SIPp UAC XML file offline and enforce loopback, strict XML structure, PCMU, and pacing."""
    xml_path = Path(xml_path)
    require(not xml_path.is_symlink() and xml_path.is_file(), f"missing SIPp XML: {xml_path}")
    raw_xml = xml_path.read_text(encoding="utf-8")
    require("<!ENTITY" not in raw_xml.upper(), "SIPp XML must not declare XML entities")
    try:
        root = ET.fromstring(raw_xml)
    except ET.ParseError as error:
        raise ComparisonInputError(f"invalid SIPp XML: {error}") from error
    require(root.tag == "scenario", f"expected <scenario> root tag, got <{root.tag}>")
    require(set(root.attrib.keys()) <= {"name"}, f"unexpected attributes on <scenario>: {sorted(root.attrib)}")
    if "name" in root.attrib:
        require(bool(root.attrib["name"].strip()), "<scenario name> must be non-empty")

    cdata_blocks = _extract_send_cdata_blocks(raw_xml)
    send_count = sum(1 for child in root if child.tag == "send")
    require(
        len(cdata_blocks) == send_count,
        f"expected {send_count} <send> CDATA blocks in SIPp XML, found {len(cdata_blocks)}",
    )

    events: list[tuple[str, Any]] = []
    send_idx = 0
    for child in root:
        if child.tag == "send":
            require(len(child) == 0, "<send> must not contain nested elements or actions")
            require(set(child.attrib.keys()) <= {"retrans"},
                    f"unexpected attributes on <send>: {sorted(child.attrib)}")
            if "retrans" in child.attrib:
                try:
                    retrans_ms = int(child.attrib["retrans"])
                except ValueError as error:
                    raise ComparisonInputError(f"invalid <send retrans>: {child.attrib['retrans']!r}") from error
                require(retrans_ms > 0, "<send retrans> must be positive")
            raw_cdata = cdata_blocks[send_idx]
            send_idx += 1
            require(
                raw_cdata.replace("\r\n", "\n") == (child.text or ""),
                "<send> CDATA payload mismatch",
            )
            request_line, headers, sdp_lines = _parse_sip_message_block(child.text or "")
            method = request_line.split()[0]
            require(method != "REGISTER", "SIPp scenario must not send REGISTER")
            require(method in {"INVITE", "ACK", "BYE"}, f"unexpected SIP method in SIPp scenario: {method}")
            send_info = _validate_sipp_sip_headers(method, request_line, headers, raw_cdata, sdp_lines)
            if method == "INVITE":
                _validate_sipp_sdp(sdp_lines)
            events.append(("send", send_info))
        elif child.tag == "recv":
            require(len(child) == 0, "<recv> must not contain nested elements or actions")
            require(
                set(child.attrib.keys()) <= {"response", "optional", "rtd", "crlf"},
                f"unexpected attributes on <recv>: {sorted(child.attrib)}",
            )
            response = child.attrib.get("response", "")
            require(response in {"100", "180", "183", "200"}, f"unexpected <recv response>: {response!r}")
            _validate_bool_attr(child, "optional", "recv")
            _validate_bool_attr(child, "rtd", "recv")
            _validate_bool_attr(child, "crlf", "recv")
            optional = child.attrib.get("optional", "").lower() == "true"
            if response in {"100", "180", "183"}:
                require(optional, f"provisional <recv response={response!r}> must set optional='true'")
            if response == "200":
                require(not optional, "<recv response='200'> must not be optional")
                events.append(("recv", response))
        elif child.tag == "nop":
            require(not child.attrib, f"<nop> must not carry flow-control attributes: {sorted(child.attrib)}")
            require(len(child) == 1 and child[0].tag == "action",
                    "<nop> must contain strictly one <action> child element")
            action = child[0]
            require(not action.attrib, f"<action> must not carry attributes: {sorted(action.attrib)}")
            require(len(action) == 1 and action[0].tag == "exec",
                    "<action> must contain strictly one <exec> element (rejecting setdest or other actions)")
            exec_elem = action[0]
            require(len(exec_elem) == 0, "<exec> must not contain child elements")
            require(
                set(exec_elem.attrib.keys()) == {"rtp_stream"},
                f"unsupported <exec> attributes in SIPp scenario: {sorted(exec_elem.attrib)}",
            )
            events.append(("rtp_stream", exec_elem.attrib["rtp_stream"]))
        elif child.tag == "pause":
            require(len(child) == 0, "<pause> must not contain nested elements")
            require(
                set(child.attrib.keys()) == {"milliseconds"},
                f"<pause> may only specify milliseconds, got {sorted(child.attrib)}",
            )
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
        and dialog_seq[0][0] == "send" and dialog_seq[0][1]["method"] == "INVITE"
        and dialog_seq[1] == ("recv", "200")
        and dialog_seq[2][0] == "send" and dialog_seq[2][1]["method"] == "ACK"
        and dialog_seq[3][0] == "send" and dialog_seq[3][1]["method"] == "BYE"
        and dialog_seq[4] == ("recv", "200"),
        "SIPp scenario must execute INVITE -> 200 -> ACK -> media -> BYE -> 200",
    )
    invite_info = dialog_seq[0][1]
    ack_info = dialog_seq[2][1]
    bye_info = dialog_seq[3][1]
    require(
        {invite_info["call_id"], ack_info["call_id"], bye_info["call_id"]} == {"[call_id]"},
        "SIPp dialog Call-ID mismatch",
    )
    require(
        len({invite_info["from"], ack_info["from"], bye_info["from"]}) == 1,
        "SIPp dialog From tag mismatch",
    )
    invite_seq = invite_info["seq"]
    ack_seq = ack_info["seq"]
    bye_seq = bye_info["seq"]
    require(ack_seq == invite_seq and bye_seq > invite_seq, "SIPp CSeq ordering mismatch")

    ack_idx = next(idx for idx, item in enumerate(events) if item[0] == "send" and item[1]["method"] == "ACK")
    bye_idx = next(idx for idx, item in enumerate(events) if item[0] == "send" and item[1]["method"] == "BYE")
    outside_media = [
        item for idx, item in enumerate(events)
        if item[0] in {"rtp_stream", "pause"} and not (ack_idx < idx < bye_idx)
    ]
    require(not outside_media, "SIPp media playback and pauses must occur strictly between ACK and BYE")

    media_events = events[ack_idx + 1 : bye_idx]
    rtp_indices = [idx for idx, item in enumerate(media_events) if item[0] == "rtp_stream"]
    require(len(rtp_indices) == 2, "SIPp scenario must stream strictly two audio segments")
    require(
        len(media_events) == 4
        and media_events[0][0] == "rtp_stream"
        and media_events[1][0] == "pause"
        and media_events[2][0] == "rtp_stream"
        and media_events[3][0] == "pause",
        "SIPp media schedule must follow strictly [rtp_stream(first), pause, rtp_stream(interrupt), pause]",
    )

    parsed_streams: list[Path] = []
    segment_durations_ms: list[int] = []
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
        _validate_canonical_abs_path_raw(raw_path, f"SIPp {seg_label} rtp_stream path")
        ulaw_path = Path(raw_path)
        segment_durations_ms.append(_check_ulaw_segment(ulaw_path, expected_hz, forbidden_hz, seg_label))
        if expected_path is not None:
            require(raw_path == str(expected_path.resolve()),
                    f"SIPp {seg_label} rtp_stream path mismatch: {raw_path}")
        parsed_streams.append(ulaw_path)

    first_ms, interrupt_ms = segment_durations_ms
    between_ms = media_events[1][1]
    after_ms = media_events[3][1]
    require(
        between_ms == first_ms,
        (
            f"SIPp first <pause> ({between_ms} ms) must equal first segment duration ({first_ms} ms) "
            "to keep 20 ms RTP timestamps contiguous without truncation or inter-segment gap"
        ),
    )
    require(
        interrupt_ms + SIPP_BYE_DRAIN_MIN_MS <= after_ms <= SIPP_MAX_AFTER_PAUSE_MS,
        (
            f"SIPp post-interrupt <pause> ({after_ms} ms) must cover {interrupt_ms} ms segment plus "
            f"{SIPP_BYE_DRAIN_MIN_MS}..{SIPP_MAX_AFTER_PAUSE_MS - interrupt_ms} ms pre-BYE drain"
        ),
    )

    canonical_xml = _render_sipp_xml(parsed_streams[0], parsed_streams[1], ComparisonTarget())
    require(
        raw_xml == canonical_xml,
        "SIPp XML deviates from canonical isolated SIPp 3.8.0 scenario format",
    )

    return {
        "target_uri": TARGET_URI,
        "caller_uri": CALLER_URI,
        "codec": CODEC_NAME,
        "payload_type": PCMU_PAYLOAD_TYPE,
        "dialog": ["INVITE", "200", "ACK", "BYE", "200"],
        "dialog_requests": [
            {"method": info["method"], "cseq": info["seq"], "call_id": info["call_id"]}
            for info in (invite_info, ack_info, bye_info)
        ],
        "first_ulaw": str(parsed_streams[0]),
        "interrupt_ulaw": str(parsed_streams[1]),
        "pause_ms_total": between_ms + after_ms,
        "media_schedule": {
            "first_segment_ms": first_ms,
            "between_pause_ms": between_ms,
            "interrupt_segment_ms": interrupt_ms,
            "post_interrupt_pause_ms": after_ms,
            "bye_drain_ms": after_ms - interrupt_ms,
            "scheduled_playback_only": True,
        },
    }


def _read_baresip_active_lines(path: Path, label: str) -> list[str]:
    """Read active lines matching baresip v4.14.0 conf_parse (skip only empty lines or col-0 '#')."""
    require(not path.is_symlink() and path.is_file(), f"missing {label}: {path}")
    raw_bytes = path.read_bytes()
    require(b"\x00" not in raw_bytes, f"{label} must not contain NUL bytes")
    try:
        raw_text = raw_bytes.decode("utf-8")
    except UnicodeDecodeError as error:
        raise ComparisonInputError(f"{label} is not valid UTF-8: {error}") from error
    require("\r" not in raw_text, f"{label} must use LF line endings without CR")
    active: list[str] = []
    for raw_line in raw_text.split("\n"):
        if raw_line == "" or raw_line.startswith("#"):
            continue
        require(
            not any(ord(ch) < 32 or ch in "\u0085\u2028\u2029" for ch in raw_line),
            f"{label} contains control characters or non-LF line breaks: {raw_line!r}",
        )
        active.append(raw_line)
    return active


def _parse_baresip_main_config(config_path: Path) -> tuple[dict[str, str], list[str], list[str]]:
    """Parse baresip ``config`` directives, ``module`` list, and ``module_app`` list."""
    settings: dict[str, str] = {}
    modules: list[str] = []
    module_apps: list[str] = []
    for raw_line in _read_baresip_active_lines(config_path, "baresip config"):
        require(
            raw_line == raw_line.strip(),
            f"baresip config line must not have leading or trailing whitespace: {raw_line!r}",
        )
        parts = raw_line.split(" ", 1)
        require(len(parts) == 2 and bool(parts[0]) and bool(parts[1]), f"malformed baresip config line: {raw_line!r}")
        key, value = parts[0], parts[1]
        _validate_no_whitespace(value, f"baresip config {key}")
        require(key not in FORBIDDEN_BARESIP_DIRECTIVES, f"forbidden external/video directive: {key}")
        require(key in ALLOWED_BARESIP_DIRECTIVES, f"unexpected baresip config directive: {key}")
        if key == "module":
            require(value not in modules, f"duplicate baresip module directive: {value}")
            modules.append(value)
        elif key == "module_app":
            require(value not in module_apps, f"duplicate baresip module_app directive: {value}")
            module_apps.append(value)
        else:
            require(key not in settings, f"duplicate baresip config directive: {key}")
            settings[key] = value
    return settings, modules, module_apps


def _parse_baresip_accounts(accounts_path: Path) -> dict[str, Any]:
    """Parse baresip ``accounts`` file and enforce isolated unregistered single-codec profile."""
    lines = _read_baresip_active_lines(accounts_path, "baresip accounts")
    require(len(lines) == 1, f"expected exactly 1 baresip loopback account, found {len(lines)}")
    line = lines[0]
    require(not any(ch.isspace() for ch in line), f"baresip account line must not contain whitespace: {line!r}")
    require(
        line.startswith("<") and ">" in line and line.count("<") == 1 and line.count(">") == 1,
        f"malformed baresip account line: {line!r}",
    )
    uri, rest = line[1:].split(">", 1)
    validate_sip_uri(uri, expected_user=CALLER_USER, expected_port=CALLER_SIP_PORT, allow_transport_udp=True)
    require(uri.endswith(";transport=udp"), "baresip account URI must pin ;transport=udp")

    require(
        rest.startswith(";"),
        f"baresip account parameters must begin with ';' delimiter after '>': {rest!r}",
    )
    require(
        not rest.endswith(";"),
        f"baresip account parameters must not end with trailing ';': {rest!r}",
    )
    params: dict[str, str] = {}
    for token in rest[1:].split(";"):
        require(bool(token), f"empty baresip account parameter between ';' delimiters: {rest!r}")
        require("=" in token, f"malformed baresip account parameter: {token!r}")
        key, value = token.split("=", 1)
        require(key not in FORBIDDEN_BARESIP_ACCOUNT_PARAMS, f"forbidden baresip account parameter: {key}")
        require(key in ALLOWED_BARESIP_ACCOUNT_PARAMS, f"unexpected baresip account parameter: {key}")
        require(key not in params, f"duplicate baresip account parameter: {key}")
        params[key] = value

    require(params.get("regint") == "0", "baresip account must disable registration (regint=0)")
    require(params.get("audio_codecs") == f"{CODEC_NAME}/{RATE}/1",
            "baresip account must pin audio_codecs=PCMU/8000/1")
    require(params.get("ptime") == str(PTIME_MS), "baresip account must pin ptime=20")
    require(params.get("answermode") == "manual", "baresip account must set answermode=manual")
    expected_line = _render_baresip_account_line(ComparisonTarget())
    require(
        line == expected_line,
        f"baresip account line deviates from canonical isolated format: {line!r}",
    )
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

    settings, modules, module_apps = _parse_baresip_main_config(config_dir / "config")
    require(settings.get("poll_method") == "epoll", "baresip poll_method must be epoll")
    require(settings.get("sip_listen") == f"{LOOPBACK_HOST}:{CALLER_SIP_PORT}",
            "baresip sip_listen must stay on 127.0.0.1:15061")
    require(settings.get("sip_transports") == "udp", "baresip sip_transports must be udp")
    require(settings.get("sip_trans_def") == "udp", "baresip sip_trans_def must be udp")
    require(
        settings.get("net_interface") == LOOPBACK_HOST,
        (
            f"baresip net_interface must be explicit loopback IP {LOOPBACK_HOST} "
            "(interface name 'lo' is excluded by baresip net_ifaddr_filter/sa_is_loopback)"
        ),
    )
    require(settings.get("call_max_calls") == str(MAX_CALLS),
            "baresip call_max_calls must be 1")
    require(settings.get("rtp_ports") == f"{CALLER_RTP_PORT}-{CALLER_RTCP_PORT}",
            "baresip rtp_ports must stay on 16000-16001")
    require(settings.get("rtcp_mux") == "no", "baresip rtcp_mux must be no")
    require(settings.get("ausrc_format") == "s16", "baresip ausrc_format must be s16")
    require(settings.get("auplay_format") == "s16", "baresip auplay_format must be s16")

    timeout_raw = settings.get("call_local_timeout", "")
    require(timeout_raw.isdigit(), "baresip call_local_timeout must be an integer")
    timeout_s = int(timeout_raw)
    require(1 <= timeout_s <= 60, "baresip call_local_timeout must be within 1..60 seconds")

    module_path = _validate_baresip_module_path(settings.get("module_path", ""))
    require(
        len(modules) == len(REQUIRED_BARESIP_MODULES) and set(modules) == set(REQUIRED_BARESIP_MODULES),
        f"baresip modules must match {REQUIRED_BARESIP_MODULES}, got {tuple(modules)}",
    )
    require(
        len(module_apps) == len(REQUIRED_BARESIP_APP_MODULES) and set(module_apps) == set(REQUIRED_BARESIP_APP_MODULES),
        f"baresip module_app entries must match {REQUIRED_BARESIP_APP_MODULES}, got {tuple(module_apps)}",
    )

    snd_path_raw = settings.get("snd_path", "")
    require(bool(snd_path_raw), "baresip config missing snd_path")
    _validate_canonical_abs_path_raw(
        snd_path_raw,
        "baresip snd_path",
        max_bytes=BARESIP_PATH_MAX_BYTES,
        limit_desc="baresip 256-byte (255-byte + NUL) path limit",
    )
    snd_path = Path(snd_path_raw)
    _ensure_private_dir(snd_path, "baresip snd_path")
    resolved_snd = snd_path.resolve()
    require(resolved_snd.is_relative_to(resolved_dir),
            f"baresip snd_path escapes private config directory: {snd_path}")
    require(
        snd_path_raw == str(resolved_dir / "capture"),
        f"baresip snd_path must match {resolved_dir / 'capture'}: {snd_path_raw!r}",
    )

    audio_source = settings.get("audio_source", "")
    require(audio_source.startswith("aufile,"), "baresip audio_source must use aufile,PATH")
    first_wav_raw = audio_source.split(",", 1)[1]
    _validate_baresip_audio_dev_path(first_wav_raw, "baresip audio_source")
    require(first_wav_raw.endswith(".wav"), f"baresip audio_source target must be a .wav file: {first_wav_raw!r}")
    first_wav = Path(first_wav_raw)
    require(not first_wav.parent.is_symlink(), f"baresip audio_source parent must not be a symlink: {first_wav}")
    _check_wav_segment(first_wav, FIRST_HZ, INTERRUPT_HZ, "baresip audio_source")
    if expected_first_wav is not None:
        require(first_wav_raw == str(expected_first_wav.resolve()),
                f"baresip audio_source WAV mismatch: {first_wav_raw}")

    audio_player = settings.get("audio_player", "")
    require(audio_player.startswith("aufile,"), "baresip audio_player must use aufile,PATH")
    return_wav_raw = audio_player.split(",", 1)[1]
    _validate_baresip_audio_dev_path(return_wav_raw, "baresip audio_player")
    require(return_wav_raw.endswith(".wav"), "baresip audio_player target must be a .wav file")
    return_wav = Path(return_wav_raw)
    require(not return_wav.parent.is_symlink(), f"baresip audio_player parent must not be a symlink: {return_wav}")
    require(return_wav.parent.resolve().is_relative_to(resolved_snd),
            f"baresip audio_player escapes private snd_path: {return_wav}")
    expected_return_wav = str(resolved_snd / "ua-return.wav")
    require(
        return_wav_raw == expected_return_wav,
        f"baresip audio_player must target exact path {expected_return_wav}: {return_wav_raw!r}",
    )
    require(
        not (return_wav.exists() or return_wav.is_symlink()),
        f"baresip audio_player target already exists or is a symlink: {return_wav}",
    )
    require(
        list(snd_path.iterdir()) == [],
        f"baresip snd_path must be empty before run: {snd_path}",
    )

    account = _parse_baresip_accounts(config_dir / "accounts")

    contact_lines = _read_baresip_active_lines(config_dir / "contacts", "baresip contacts")
    require(not contact_lines, "baresip contacts must remain empty for isolated loopback comparison")

    cmds = _read_baresip_active_lines(config_dir / "control-sequence.txt", "baresip control-sequence.txt")
    require(
        all(cmd == cmd.strip() for cmd in cmds),
        "baresip control-sequence.txt lines must not have leading or trailing whitespace",
    )
    require(len(cmds) == 4, "baresip control-sequence.txt must contain 4 commands (/dial, /ausrc, /hangup, /quit)")
    require(cmds[0].startswith("/dial "), "first baresip control command must be /dial")
    validate_sip_uri(cmds[0][len("/dial ") :], expected_user=TARGET_USER, expected_port=TARGET_SIP_PORT)
    require(cmds[1].startswith("/ausrc aufile,"), "second baresip control command must switch /ausrc aufile,PATH")
    interrupt_wav_raw = cmds[1].split(",", 1)[1]
    _validate_baresip_audio_dev_path(interrupt_wav_raw, "baresip control /ausrc")
    require(interrupt_wav_raw.endswith(".wav"), f"baresip control /ausrc target must be a .wav file: {interrupt_wav_raw!r}")
    interrupt_wav = Path(interrupt_wav_raw)
    require(not interrupt_wav.parent.is_symlink(), f"baresip control /ausrc parent must not be a symlink: {interrupt_wav}")
    _check_wav_segment(interrupt_wav, INTERRUPT_HZ, FIRST_HZ, "baresip control /ausrc")
    if expected_interrupt_wav is not None:
        require(interrupt_wav_raw == str(expected_interrupt_wav.resolve()),
                f"baresip control /ausrc WAV mismatch: {interrupt_wav_raw}")
    require(cmds[2] == "/hangup", "third baresip control command must be /hangup")
    require(cmds[3] == "/quit", "fourth baresip control command must be /quit")

    return {
        "sip_listen": settings["sip_listen"],
        "net_interface": settings["net_interface"],
        "sip_transports": settings["sip_transports"],
        "rtp_ports": settings["rtp_ports"],
        "module_path": module_path,
        "modules": list(modules),
        "module_apps": list(module_apps),
        "account_uri": account["uri"],
        "regint": account["params"]["regint"],
        "audio_codecs": account["params"]["audio_codecs"],
        "first_wav": first_wav_raw,
        "interrupt_wav": interrupt_wav_raw,
        "return_capture_wav": return_wav_raw,
    }


def _expected_cleanup_list(ua: str) -> list[str]:
    if ua == "sipp":
        ua_socket_step = (
            f"terminate SIPp process and confirm no lingering UDP sockets on "
            f"{LOOPBACK_HOST}:{CALLER_SIP_PORT}/{CALLER_RTP_PORT}-{CALLER_RTCP_PORT} "
            f"or loopback control socket {LOOPBACK_HOST}:{SIPP_CONTROL_PORT}"
        )
    elif ua == "baresip":
        ua_socket_step = (
            f"terminate baresip process and confirm no lingering UDP sockets on "
            f"{LOOPBACK_HOST}:{CALLER_SIP_PORT} or loopback/wildcard (0.0.0.0/::) "
            f"RTP/RTCP ports {CALLER_RTP_PORT}-{CALLER_RTCP_PORT}"
        )
    else:
        raise ComparisonInputError(f"unexpected UA key for cleanup list: {ua!r}")
    return [
        *_CLEANUP_COMMON_HEAD,
        ua_socket_step,
        *_CLEANUP_COMMON_TAIL,
    ]


def _expected_fixture_profile(target: ComparisonTarget) -> dict[str, Any]:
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


def _expected_media_schedule() -> dict[str, Any]:
    return {
        "first_segment_ms": SEGMENT_DURATION_MS,
        "between_pause_ms": SIPP_FIRST_PAUSE_MS,
        "interrupt_segment_ms": SEGMENT_DURATION_MS,
        "post_interrupt_pause_ms": SIPP_INTERRUPT_PAUSE_MS,
        "bye_drain_ms": SIPP_BYE_DRAIN_MS,
        "scheduled_playback_only": True,
    }


def _strict_equal_json(actual: Any, expected: Any) -> bool:
    if type(actual) is not type(expected):
        return False
    if isinstance(expected, dict):
        return set(actual.keys()) == set(expected.keys()) and all(
            _strict_equal_json(actual[key], expected[key]) for key in expected
        )
    if isinstance(expected, list):
        return len(actual) == len(expected) and all(
            _strict_equal_json(a, e) for a, e in zip(actual, expected)
        )
    return actual == expected


def _validate_manifest(manifest: Any, root: Path) -> dict[str, Path]:
    """Validate comparison-manifest.json metadata, profile, commands, and file SHA-256 digests."""
    require(isinstance(manifest, dict), "comparison-manifest.json must be a JSON object")
    expected_top_keys = {
        "evidence_class",
        "runtime_status",
        "official_spike_driver",
        "fixture_profile",
        "files",
        "sipp",
        "baresip",
        "limitations",
    }
    require(
        set(manifest.keys()) == expected_top_keys,
        "comparison-manifest.json top-level keys do not match isolated bundle schema",
    )
    require(manifest.get("evidence_class") == "sip_ua_comparison_inputs_offline",
            "unexpected comparison manifest evidence_class")
    require(manifest.get("runtime_status") == "not_run",
            "offline comparison inputs must record runtime_status='not_run'")

    driver = manifest.get("official_spike_driver")
    require(isinstance(driver, dict), "manifest missing official_spike_driver")
    require(
        set(driver.keys()) == {"entrypoint", "ua", "version", "runner", "verifier"},
        "manifest official_spike_driver keys mismatch",
    )
    require(driver.get("entrypoint") == "tests/e2e/voice-audio/sip-ua-spike/caller.py",
            "official_spike_driver.entrypoint must stay caller.py")
    require(driver.get("ua") == "PJSUA2", "official_spike_driver.ua must stay PJSUA2")
    require(driver.get("version") == PJSUA2_VERSION, "official_spike_driver.version must stay 2.17")
    require(driver.get("runner") == "tests/e2e/voice-audio/sip-ua-spike/run-hosted.sh",
            "official_spike_driver.runner must stay run-hosted.sh")
    require(driver.get("verifier") == "tests/e2e/voice-audio/sip-ua-spike/verify_capture.py",
            "official_spike_driver.verifier must stay verify_capture.py")

    target = ComparisonTarget()
    expected_profile = _expected_fixture_profile(target)
    profile = manifest.get("fixture_profile")
    require(isinstance(profile, dict), "manifest missing fixture_profile")
    require(
        set(profile.keys()) == set(expected_profile.keys()),
        "manifest fixture_profile keys do not match isolated loopback profile",
    )
    for key, expected_val in expected_profile.items():
        require(
            _strict_equal_json(profile[key], expected_val),
            f"manifest fixture_profile.{key} mismatch: expected {expected_val!r}, got {profile[key]!r}",
        )

    limitations = manifest.get("limitations")
    require(isinstance(limitations, dict), "manifest missing limitations")
    require(
        set(limitations.keys()) == {"runtime_tested", "untested_capabilities", "timed_playback_not_return_trigger"},
        "manifest limitations keys mismatch",
    )
    require(limitations.get("runtime_tested") is False, "limitations.runtime_tested must be false")
    require(
        limitations.get("timed_playback_not_return_trigger") == TIMED_PLAYBACK_NOT_RETURN_TRIGGER_NOTICE,
        "limitations.timed_playback_not_return_trigger must match the pinned prohibition notice",
    )
    untested = limitations.get("untested_capabilities")
    require(
        _strict_equal_json(untested, ["dynamic_barge_in", "fault_injection_netem", "hosted_sip_rtp_trace"]),
        "limitations.untested_capabilities must list dynamic_barge_in, fault_injection_netem, and hosted_sip_rtp_trace",
    )

    files = manifest.get("files")
    require(isinstance(files, dict), "manifest missing files map")
    expected_rel_paths = {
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
    require(set(files.keys()) == set(expected_rel_paths.keys()),
            "manifest files map keys do not match isolated bundle layout")
    resolved_files: dict[str, Path] = {}
    resolved_root = root.resolve()
    for key, expected_rel in expected_rel_paths.items():
        entry = files.get(key)
        require(isinstance(entry, dict) and set(entry.keys()) == {"path", "bytes", "sha256"},
                f"malformed manifest file entry: {key}")
        rel_path = entry["path"]
        expected_bytes = entry["bytes"]
        expected_sha = entry["sha256"]
        require(rel_path == expected_rel, f"unexpected manifest path for {key}: {rel_path!r}")
        require(type(expected_bytes) is int and expected_bytes > 0,
                f"invalid manifest byte count for {key}: {expected_bytes!r}")
        require(isinstance(expected_sha, str), f"malformed manifest sha256 for {key}")
        file_path = root / rel_path
        require(not file_path.is_symlink() and file_path.is_file(), f"missing manifest file: {file_path}")
        require(file_path.resolve().is_relative_to(resolved_root), f"manifest file escapes bundle: {file_path}")
        require(file_path.stat().st_size == expected_bytes, f"manifest byte count mismatch for {key}")
        require(file_sha256(file_path) == expected_sha, f"manifest SHA-256 mismatch for {key}")
        resolved_files[key] = file_path

    expected_capture_wavs = list(EXPECTED_RECONSTRUCTED_WAVS)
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
        require(
            _strict_equal_json(capture.get("reconstructed_wavs"), expected_capture_wavs),
            f"{ua_key} return_capture.reconstructed_wavs must equal {expected_capture_wavs}",
        )
        cleanup = ua.get("cleanup")
        require(cleanup == _expected_cleanup_list(ua_key), f"{ua_key} cleanup specification mismatch")

    sipp_section = manifest["sipp"]
    require(
        set(sipp_section.keys()) == {
            "version",
            "runtime_status",
            "command",
            "media_schedule",
            "return_triggered_interruption",
            "scheduled_playback_only",
            "dynamic_barge_in_status",
            "fault_injection_status",
            "return_capture",
            "cleanup",
        },
        "sipp manifest section keys mismatch",
    )
    require(
        set(sipp_section["return_capture"].keys()) == {"interface", "capture_filter", "reconstructed_wavs"},
        "sipp return_capture keys mismatch",
    )
    require(
        _strict_equal_json(sipp_section.get("media_schedule"), _expected_media_schedule()),
        "sipp media_schedule does not match contiguous 600 ms + 800 ms schedule",
    )

    sipp_dir = root / "sipp"
    sipp_log = sipp_dir / "sipp-messages.log"
    require(
        not (sipp_log.exists() or sipp_log.is_symlink()),
        f"SIPp log output target already exists or is a symlink: {sipp_log}",
    )
    _validate_sipp_command(sipp_section.get("command"), sipp_dir, resolved_files["sipp_xml"], target)

    baresip_section = manifest["baresip"]
    require(
        set(baresip_section.keys()) == {
            "version",
            "runtime_status",
            "command",
            "module_path",
            "modules",
            "module_apps",
            "network_isolation_premise",
            "return_triggered_interruption",
            "scheduled_playback_only",
            "dynamic_barge_in_status",
            "fault_injection_status",
            "return_capture",
            "cleanup",
        },
        "baresip manifest section keys mismatch",
    )
    require(
        baresip_section.get("network_isolation_premise") == BARESIP_NETWORK_ISOLATION_PREMISE,
        "baresip network_isolation_premise mismatch",
    )
    baresip_dir = root / "baresip"
    require(baresip_section.get("command") == ["baresip", "-f", str(baresip_dir)],
            "baresip command does not match isolated config dir invocation")
    _validate_baresip_module_path(baresip_section.get("module_path"))
    require(
        _strict_equal_json(baresip_section.get("modules"), list(REQUIRED_BARESIP_MODULES)),
        f"baresip manifest modules must match {list(REQUIRED_BARESIP_MODULES)}",
    )
    require(
        _strict_equal_json(baresip_section.get("module_apps"), list(REQUIRED_BARESIP_APP_MODULES)),
        f"baresip manifest module_apps must match {list(REQUIRED_BARESIP_APP_MODULES)}",
    )
    baresip_capture = baresip_section["return_capture"]
    require(
        set(baresip_capture.keys()) == {"interface", "capture_filter", "reconstructed_wavs", "ua_rx_dump"},
        "baresip return_capture keys mismatch",
    )
    expected_rx_dump = str(baresip_dir / "capture" / "ua-return.wav")
    require(
        baresip_capture.get("ua_rx_dump") == expected_rx_dump,
        f"baresip return_capture.ua_rx_dump must equal {expected_rx_dump}",
    )
    return resolved_files


def validate_comparison_bundle(output_dir: Path) -> dict[str, Any]:
    """Validate an offline-generated comparison bundle and both UA configuration sets."""
    root = _ensure_private_dir(Path(output_dir), "comparison output").resolve()
    _validate_safe_path_string(root)
    for rel_dir, label in (
        ("audio", "comparison audio"),
        ("sipp", "comparison sipp"),
        ("baresip", "comparison baresip"),
        ("baresip/capture", "baresip capture"),
    ):
        _ensure_private_dir(root / rel_dir, label)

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
    _check_ulaw_matches_wav(resolved_files["first_ulaw"], resolved_files["first_wav"], "first")
    _check_ulaw_matches_wav(resolved_files["interrupt_ulaw"], resolved_files["interrupt_wav"], "interrupt")
    baresip_report = parse_and_validate_baresip_config(
        root / "baresip",
        expected_first_wav=resolved_files["first_wav"],
        expected_interrupt_wav=resolved_files["interrupt_wav"],
    )

    require(
        _strict_equal_json(manifest["sipp"]["media_schedule"], sipp_report["media_schedule"]),
        "manifest sipp.media_schedule disagrees with parsed SIPp XML",
    )
    require(
        manifest["baresip"]["module_path"] == baresip_report["module_path"],
        "manifest baresip.module_path disagrees with baresip/config",
    )
    require(
        manifest["baresip"]["modules"] == baresip_report["modules"],
        "manifest baresip.modules disagrees with baresip/config",
    )
    require(
        manifest["baresip"]["module_apps"] == baresip_report["module_apps"],
        "manifest baresip.module_apps disagrees with baresip/config",
    )
    require(
        manifest["baresip"]["return_capture"]["ua_rx_dump"] == baresip_report["return_capture_wav"],
        "manifest baresip.return_capture.ua_rx_dump disagrees with baresip/config",
    )

    return {
        "evidence_class": manifest["evidence_class"],
        "runtime_status": manifest["runtime_status"],
        "fixture_profile": _copy_profile(manifest["fixture_profile"]),
        "sipp": sipp_report,
        "baresip": baresip_report,
    }


def _copy_profile(profile: dict[str, Any]) -> dict[str, Any]:
    return {
        key: list(value) if isinstance(value, list) else value
        for key, value in profile.items()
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
    baresip_module_path: str = DEFAULT_BARESIP_MODULE_PATH,
) -> dict[str, Any]:
    """Generate isolated SIPp 3.8.0 and baresip 4.14.0 comparison files in a new private dir."""
    validate_target(target)
    mod_path_safe = _validate_baresip_module_path(baresip_module_path)
    raw_root = Path(output_dir)
    require(not (raw_root.exists() or raw_root.is_symlink()), f"refusing to overwrite existing output path: {raw_root}")
    require(raw_root.name not in {"", ".", ".."}, f"invalid output directory name: {raw_root}")
    require(raw_root.parent.exists() and raw_root.parent.is_dir(),
            f"parent directory does not exist: {raw_root.parent}")
    root = raw_root.parent.resolve() / raw_root.name
    _validate_safe_path_string(root)

    # Pre-validate final child paths before creating any directory so invalid or over-limit
    # output directories never leave partial state on disk.
    audio_dir = root / "audio"
    first_wav = audio_dir / "caller-first.wav"
    interrupt_wav = audio_dir / "caller-interrupt.wav"
    sipp_dir = root / "sipp"
    first_ulaw = sipp_dir / "caller-first.ulaw"
    interrupt_ulaw = sipp_dir / "caller-interrupt.ulaw"
    sipp_xml = sipp_dir / "uac-media-spike.xml"
    sipp_log = sipp_dir / "sipp-messages.log"
    baresip_dir = root / "baresip"
    baresip_capture_dir = baresip_dir / "capture"
    for path in (audio_dir, sipp_dir, first_ulaw, interrupt_ulaw, sipp_xml, sipp_log, baresip_dir):
        _validate_safe_path_string(path)
    _validate_baresip_audio_dev_path(first_wav, "baresip audio_source")
    _validate_baresip_audio_dev_path(interrupt_wav, "baresip control /ausrc")
    _validate_baresip_dir_path_len(
        _validate_no_whitespace(_validate_safe_path_string(baresip_capture_dir), "baresip snd_path"),
        "baresip snd_path",
    )
    _validate_baresip_audio_dev_path(baresip_capture_dir / "ua-return.wav", "baresip audio_player")

    _mkdir_private(root)
    _mkdir_private(audio_dir)
    _mkdir_private(sipp_dir)
    _mkdir_private(baresip_dir)
    _mkdir_private(baresip_capture_dir)

    make_inputs(audio_dir)
    os.chmod(first_wav, 0o600)
    os.chmod(interrupt_wav, 0o600)

    _write_private_bytes(first_ulaw, pcm_to_ulaw(read_wav(first_wav)))
    _write_private_bytes(interrupt_ulaw, pcm_to_ulaw(read_wav(interrupt_wav)))

    _write_private_text(sipp_xml, _render_sipp_xml(first_ulaw, interrupt_ulaw, target))

    baresip_texts = _render_baresip_files(
        first_wav, interrupt_wav, baresip_capture_dir, target, mod_path_safe
    )
    baresip_config = baresip_dir / "config"
    baresip_accounts = baresip_dir / "accounts"
    baresip_contacts = baresip_dir / "contacts"
    baresip_control = baresip_dir / "control-sequence.txt"
    _write_private_text(baresip_config, baresip_texts["config"])
    _write_private_text(baresip_accounts, baresip_texts["accounts"])
    _write_private_text(baresip_contacts, baresip_texts["contacts"])
    _write_private_text(baresip_control, baresip_texts["control_sequence"])

    return_capture = {
        "interface": "lo",
        "capture_filter": CAPTURE_FILTER,
        "reconstructed_wavs": list(EXPECTED_RECONSTRUCTED_WAVS),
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
        "fixture_profile": _expected_fixture_profile(target),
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
            "media_schedule": _expected_media_schedule(),
            "return_triggered_interruption": False,
            "scheduled_playback_only": True,
            "dynamic_barge_in_status": "not_run",
            "fault_injection_status": "not_run",
            "return_capture": return_capture,
            "cleanup": _expected_cleanup_list("sipp"),
        },
        "baresip": {
            "version": BARESIP_VERSION,
            "runtime_status": "not_run",
            "command": ["baresip", "-f", str(baresip_dir)],
            "module_path": mod_path_safe,
            "modules": list(REQUIRED_BARESIP_MODULES),
            "module_apps": list(REQUIRED_BARESIP_APP_MODULES),
            "network_isolation_premise": BARESIP_NETWORK_ISOLATION_PREMISE,
            "return_triggered_interruption": False,
            "scheduled_playback_only": True,
            "dynamic_barge_in_status": "not_run",
            "fault_injection_status": "not_run",
            "return_capture": {
                **return_capture,
                "ua_rx_dump": str(baresip_capture_dir / "ua-return.wav"),
            },
            "cleanup": _expected_cleanup_list("baresip"),
        },
        "limitations": {
            "runtime_tested": False,
            "untested_capabilities": [
                "dynamic_barge_in",
                "fault_injection_netem",
                "hosted_sip_rtp_trace",
            ],
            "timed_playback_not_return_trigger": TIMED_PLAYBACK_NOT_RETURN_TRIGGER_NOTICE,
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
    gen_parser.add_argument(
        "--baresip-module-path",
        default=DEFAULT_BARESIP_MODULE_PATH,
        help=f"Absolute path to baresip {BARESIP_VERSION} dynamic modules (default: {DEFAULT_BARESIP_MODULE_PATH})",
    )
    val_parser = subparsers.add_parser("validate", help="Validate an offline comparison input bundle")
    val_parser.add_argument("output_dir", type=Path)
    args = parser.parse_args()
    try:
        if args.subcommand == "generate":
            generate_comparison_inputs(args.output_dir, baresip_module_path=args.baresip_module_path)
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
