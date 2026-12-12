"""Offline evidence checks. Packet rows are synthetic fixtures, without SIP or RTP sockets."""

import io
import json
import tarfile
import tempfile
import unittest
from pathlib import Path

from audio import (
    FIRST_HZ, INTERRUPT_HZ, RETURN_HZ, SILENCE, count_tone, make_inputs,
    pcm_to_ulaw, read_wav, sha256, tone, ulaw_to_pcm, verify_ingress, write_wav,
)
from verify_capture import FIELDS, inspect_package, summarize_run, validate_trace

CALL_ID = sha256(b"test-dialog")


def row(time, src, dst, **fields):
    return dict.fromkeys(FIELDS, "") | {
        "frame.time_relative": str(time), "ip.src": "127.0.0.1", "ip.dst": "127.0.0.1",
        "udp.srcport": str(src), "udp.dstport": str(dst),
    } | fields


def sip(time, method, seq, status="", sdp=""):
    src, dst = (15060, 15061) if status else (15061, 15060)
    return row(time, src, dst, **{
        "sip.Call-ID": "test-dialog", "sip.CSeq.method": method, "sip.CSeq.seq": seq,
        "sip.Status-Code": status, "sdp.media.port": sdp,
        "sip.r-uri.user": "media-spike" if method == "INVITE" and not status else "",
    })


def stream(start, src, dst, tones):
    return [
        row(start + 0.02 * number, src, dst, **{
            "rtp.ssrc": hex(src), "rtp.seq": str((65530 + number) % 65536),
            "rtp.timestamp": str((2**32 - 640 + number * 160) % 2**32),
            "rtp.p_type": "0",
            "rtp.payload": pcm_to_ulaw(tone(hz) if hz else SILENCE).hex(),
        })
        for number, hz in enumerate(tones)
    ]


def trace():
    rows = [
        sip(0, "INVITE", "12", sdp="16000"), sip(0.04, "INVITE", "12", "200", "16012"),
        sip(0.05, "ACK", "12"), sip(1.9, "BYE", "13"), sip(1.91, "BYE", "13", "200"),
    ]
    rows += stream(0.10, 16000, 16012, [FIRST_HZ] * 25 + [0] * 10 + [INTERRUPT_HZ] * 20)
    rows += stream(0.22, 16012, 16000, [RETURN_HZ] * 55)
    return sorted(rows, key=lambda record: float(record["frame.time_relative"]))


def make_package_fixture(path, *, with_timer):
    with tarfile.open(path, "w:gz") as archive:
        raw = b'{"asteriskVersion":"22.12.0"}'
        manifest = tarfile.TarInfo("opt/drts-pbx/share/drts-build.json")
        manifest.size = len(raw)
        archive.addfile(manifest, io.BytesIO(raw))
        if with_timer:
            archive.addfile(tarfile.TarInfo("opt/drts-pbx/lib/asterisk/modules/res_timing_timerfd.so"))


class AudioTests(unittest.TestCase):
    def test_g711_reference_octets(self):
        self.assertEqual(ulaw_to_pcm(bytes.fromhex("ff7f8000")), bytes.fromhex("000000007c7d8482"))
        self.assertEqual(pcm_to_ulaw(bytes.fromhex("0000ff7f0080")), bytes.fromhex("ff8000"))

    def test_pcm_markers_survive_g711_and_reject_silence_and_wrong_frequency(self):
        pcm = ulaw_to_pcm(pcm_to_ulaw(tone(FIRST_HZ)))
        self.assertEqual(count_tone(pcm, FIRST_HZ), 1)
        self.assertEqual(count_tone(pcm, RETURN_HZ), 0)
        self.assertEqual(count_tone(SILENCE, FIRST_HZ), 0)

    def test_no_return_requires_first_clip_and_rejects_interruption(self):
        first = tone(FIRST_HZ) * 7
        verify_ingress(first + SILENCE, suppress_return=True)
        with self.assertRaisesRegex(ValueError, "first caller WAV missing"):
            verify_ingress(SILENCE * 7, suppress_return=True)
        with self.assertRaisesRegex(ValueError, "unexpected second caller WAV"):
            verify_ingress(first + tone(INTERRUPT_HZ), suppress_return=True)


class PackageTests(unittest.TestCase):
    def test_pkg_version_alone_cannot_supply_duplex_timing(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as directory:
            path = Path(directory) / "pbx.tar.gz"
            make_package_fixture(path, with_timer=False)
            with self.assertRaisesRegex(ValueError, "missing an Asterisk timing module"):
                inspect_package(path)
            make_package_fixture(path, with_timer=True)
            self.assertEqual(json.loads(inspect_package(path))["asteriskVersion"], "22.12.0")


class TraceTests(unittest.TestCase):
    def test_duplex_trace_preserves_both_tracks_and_sequence_wrap(self):
        sent, returned, report = validate_trace(trace(), CALL_ID)
        self.assertEqual(report["caller_to_pbx"]["packets"], 55)
        self.assertEqual(report["pbx_to_caller"]["packets"], 55)
        self.assertGreater(report["overlapping_return_packets"], 6)
        self.assertEqual(count_tone(sent, INTERRUPT_HZ), 20)
        self.assertEqual(count_tone(returned, RETURN_HZ), 55)

    def test_missing_bye_response(self):
        with self.assertRaisesRegex(ValueError, "BYE 200"):
            validate_trace(trace()[:-1], CALL_ID)

    def test_wrong_call_and_sip_sequence(self):
        with self.assertRaisesRegex(ValueError, "Call-ID"):
            validate_trace(trace(), "unrelated hash")
        rows = trace()
        rows[-1]["sip.CSeq.seq"] = "12"
        with self.assertRaisesRegex(ValueError, "CSeq"):
            validate_trace(rows, CALL_ID)

    def test_off_profile_rtp(self):
        for field, value, message in (
            ("rtp.p_type", "8", "expected 160-byte PCMU"),
            ("rtp.timestamp", "9", "timestamp step"),
            ("rtp.seq", "999", "loss, reorder or duplicate"),
            ("udp.srcport", "19999", "unexpected RTP flow"),
        ):
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, message):
                rows = trace()
                next(row for row in rows if row["rtp.seq"] == "65531")[field] = value
                validate_trace(rows, CALL_ID)

    def test_missing_or_silent_return_is_rejected(self):
        rows = [row for row in trace() if row["udp.srcport"] != "16012"]
        with self.assertRaisesRegex(ValueError, "missing directional RTP"):
            validate_trace(rows, CALL_ID)
        for row in trace():
            if row["udp.srcport"] == "16012":
                rows.append(row | {"rtp.payload": pcm_to_ulaw(SILENCE).hex()})
        with self.assertRaisesRegex(ValueError, "missing synthetic WAV marker"):
            validate_trace(sorted(rows, key=lambda row: float(row["frame.time_relative"])), CALL_ID)

    def test_sequential_media_is_not_duplex(self):
        rows = [row for row in trace() if row["udp.srcport"] != "16012"]
        rows += stream(0.22, 16012, 16000, [RETURN_HZ] * 10)
        with self.assertRaisesRegex(ValueError, "no sustained duplex"):
            validate_trace(sorted(rows, key=lambda row: float(row["frame.time_relative"])), CALL_ID)

    def test_wire_evidence_also_requires_pbx_ingress_wav(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as directory:
            path = Path(directory)
            make_inputs(path)
            write_wav(path / "ua-return.wav", tone(RETURN_HZ) * 7)
            write_wav(path / "pbx-ingress.wav", tone(FIRST_HZ) * 7)
            (path / "ua.json").write_text(json.dumps({
                "ua_version": "2.17", "interrupt_after_rx_frames": 3, "call_id_sha256": CALL_ID,
                "answer_ms": 2, "media_ms": 3, "bye_ms": 4, "extra": "private.example",
            }))
            (path / "peer.json").write_text(json.dumps({
                "cleanup": "verified", "pbx_channel_sha256": "b" * 64,
                "bridge_sha256": "c" * 64, "external_media_sha256": "d" * 64,
                "extra": "private.example",
            }))
            pcap = path / "sip-rtp.pcap"
            pcap.write_bytes(b"offline fixture, no packets")
            package = path / "pbx.tar.gz"
            make_package_fixture(package, with_timer=True)
            with self.assertRaisesRegex(ValueError, "second caller WAV missing"):
                summarize_run(path, pcap, trace(), "a" * 40, package)
            (path / "pbx-ingress.wav").unlink()
            write_wav(path / "pbx-ingress.wav", tone(FIRST_HZ) * 7 + tone(INTERRUPT_HZ) * 7)
            summary = summarize_run(path, pcap, trace(), "a" * 40, package)
            self.assertEqual(len(summary["wav_sha256"]), 6)
            self.assertNotEqual(summary["wav_sha256"]["caller-rtp.wav"], summary["wav_sha256"]["return-rtp.wav"])
            self.assertNotIn("127.0.0.1", json.dumps(summary))
            self.assertNotIn("test-dialog", json.dumps(summary))
            self.assertNotIn("private.example", json.dumps(summary))
            self.assertEqual(count_tone(read_wav(path / "return-rtp.wav"), RETURN_HZ), 55)
