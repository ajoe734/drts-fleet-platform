"""Turn one call's packet capture into SIP times, RTP counters and both WAV tracks.

Decoding and the loss, sequence, timestamp and codec checks are ../../sip-ua-spike/verify_capture.py.
Prints JSON for the runner. It contains the raw Call-ID and SSRCs, so the runner hashes them first.
"""

import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "sip-ua-spike"))

import verify_capture as capture  # noqa: E402
from audio import FIRST_HZ, RETURN_HZ, count_tone, file_sha256, sha256, write_wav  # noqa: E402

capture.FIELDS += ("frame.time_epoch", "sip.Reason")
NORMAL_CLEARING = 16


def epoch_ms(row):
    return round(float(row["frame.time_epoch"]) * 1000)


def direction(packets, track):
    if not packets:
        return {"packets": 0, "payload_bytes": 0, "lost": 0, "jitter_us": 0, "ssrc": None}
    pcm, summary = capture.rtp_stream(packets)
    write_wav(track, pcm)
    return {
        "packets": summary["packets"],
        "payload_bytes": len(pcm) // 2,
        "lost": 0,  # rtp_stream refuses any missing, repeated or reordered packet.
        "jitter_us": round(summary["arrival_jitter_ms"] * 1000),
        "ssrc": packets[0]["rtp.ssrc"],
        "wav_sha256": file_sha256(track),
        "caller_tone_frames": count_tone(pcm, FIRST_HZ),
        "reply_tone_frames": count_tone(pcm, RETURN_HZ),
    }


def main(directory):
    pcap = directory / "sip-rtp.pcap"
    rows = capture.trace_rows(pcap)
    call_ids = {row["sip.Call-ID"] for row in rows if row["sip.Call-ID"]}
    capture.require(len(call_ids) == 1, "expected one SIP dialog")
    (call_id,) = call_ids
    ports, ack, bye = capture.dialog(rows, sha256(call_id.encode()))
    find = lambda method, status: next(  # noqa: E731
        row for row in rows
        if (row["sip.CSeq.method"], row["sip.Status-Code"]) == (method, status)
    )
    answer, end = find("INVITE", "200"), find("BYE", "")
    # RFC 3398 maps a BYE without a Q.850 Reason to normal clearing.
    reason = re.search(r"Q\.850\s*;.*?cause\s*=\s*(\d+)", end["sip.Reason"] or "")
    media = [
        row for row in rows
        if row["rtp.ssrc"] and ack < float(row["frame.time_relative"]) < bye
    ]
    capture.require({capture.ports(row) for row in media} <= {ports, ports[::-1]}, "unexpected RTP flow")
    print(json.dumps({
        "call_id": call_id,
        "pcap_sha256": file_sha256(pcap),
        "invite_epoch_ms": epoch_ms(find("INVITE", "")),
        "answer_epoch_ms": epoch_ms(answer),
        "answer_status": int(answer["sip.Status-Code"]),
        "bye_epoch_ms": epoch_ms(end),
        "hangup_cause": int(reason[1]) if reason else NORMAL_CLEARING,
        "ua_to_pbx": direction([row for row in media if capture.ports(row) == ports],
                               directory / "caller-rtp.wav"),
        "pbx_to_ua": direction([row for row in media if capture.ports(row) == ports[::-1]],
                               directory / "return-rtp.wav"),
    }))


if __name__ == "__main__":
    try:
        main(Path(sys.argv[1]))
    except capture.EvidenceError as error:
        sys.exit(f"Capture rejected: {error}")
