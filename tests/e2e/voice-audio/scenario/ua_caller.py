"""Hold one call with the selected PJSUA2 UA.

Commands arrive as JSON lines on stdin and observations leave as JSON lines on stdout. Every
observation carries CLOCK_MONOTONIC microseconds. The caller only knows clips, silence and
hangup: there is no command that carries text, a tool or a result.
"""

import json
import math
import os
import queue
import struct
import sys
import threading
import time
from collections import deque
from pathlib import Path

import pjsua2 as pj

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "sip-ua-spike"))
from audio import FRAME_BYTES, SAMPLES, SILENCE, frames, sha256, ulaw_to_pcm, write_wav  # noqa: E402
from caller import TARGET, UA_VERSION, Call, caller_ports, configure, hang_up, wait  # noqa: E402

ULAW_SILENCE = b"\xff"
# 20 ms frames. Three loud frames start assistant speech, 700 ms of quiet end it.
LOUD_RMS = 300
ONSET_FRAMES = 3
QUIET_FRAMES = 35
SNAPSHOT_FRAMES = 25
DTMF_DIGITS = frozenset("0123456789#*")
DEFAULT_DTMF_DURATION_MS = 160
MIN_DTMF_DURATION_MS = 40
MAX_DTMF_DURATION_MS = 2000


def validate_dtmf(command):
    digit = command.get("digit")
    if not isinstance(digit, str) or len(digit) != 1 or digit not in DTMF_DIGITS:
        raise ValueError("invalid dtmf digit")
    duration_ms = command.get("duration_ms", DEFAULT_DTMF_DURATION_MS)
    if (
        isinstance(duration_ms, bool)
        or not isinstance(duration_ms, int)
        or duration_ms < MIN_DTMF_DURATION_MS
        or duration_ms > MAX_DTMF_DURATION_MS
    ):
        raise ValueError("invalid dtmf duration_ms")
    after_speech_id = command.get("after_speech_id")
    if after_speech_id is not None and (
        isinstance(after_speech_id, bool)
        or not isinstance(after_speech_id, int)
        or after_speech_id < 1
    ):
        raise ValueError("invalid after_speech_id")
    return digit, duration_ms, after_speech_id


def send_dtmf(call, digit, duration_ms):
    param = pj.CallSendDtmfParam()
    param.method = pj.PJSUA_DTMF_METHOD_RFC2833
    param.digits = digit
    param.duration = duration_ms
    call.sendDtmf(param)


def now_us():
    return time.monotonic_ns() // 1000


# Build the two byte lookup tables from the canonical G.711 decoder.
# A Python loop over the whole clip can hold up PJSUA2's 20 ms callbacks
# even on the separate command thread.
_PCM = ulaw_to_pcm(bytes(range(256)))
_LOW, _HIGH = _PCM[::2], _PCM[1::2]


def decode_ulaw(data):
    pcm = bytearray(2 * len(data))
    pcm[::2] = data.translate(_LOW)
    pcm[1::2] = data.translate(_HIGH)
    return bytes(pcm)


def load_clip(item):
    data = Path(item["path"]).read_bytes()
    if sha256(data) != item["sha256"]:
        raise ValueError("clip does not match its SHA-256")
    data += ULAW_SILENCE * (-len(data) % SAMPLES)
    return decode_ulaw(data)


def mix(speech, overlays):
    """Add each overlay from the first sample, looping it for the length of the speech."""
    if not overlays:
        return speech
    total = [sample for (sample,) in struct.iter_unpack("<h", speech)]
    for overlay in overlays:
        noise = [sample for (sample,) in struct.iter_unpack("<h", overlay)]
        total = [value + noise[index % len(noise)] for index, value in enumerate(total)]
    return struct.pack(f"<{len(total)}h", *(max(-32768, min(32767, value)) for value in total))


def rms(pcm):
    return math.sqrt(sum(sample * sample for (sample,) in struct.iter_unpack("<h", pcm)) / SAMPLES)


class SpeechDetector:
    """Split what the caller hears into stretches of speech.

    With snapshots, also report all that was heard so far every 500 ms while it is audible.
    """

    def __init__(self, report, snapshots):
        self.report = report
        self.snapshots = snapshots
        self.count = 0
        self.speech = None
        self.loud = []
        self.quiet = 0
        self.unreported = 0
        self.completed_ids = set()

    def frame(self, pcm, at_us):
        loud = rms(pcm) >= LOUD_RMS
        if self.speech is None:
            self.loud = [*self.loud, (pcm, at_us)] if loud else []
            if len(self.loud) == ONSET_FRAMES:
                self.count += 1
                self.speech = [heard for heard, _ in self.loud]
                self.report("speech_started", self.loud[0][1], id=self.count)
                self.loud, self.quiet, self.unreported = [], 0, ONSET_FRAMES
            return
        self.speech.append(pcm)
        self.quiet = 0 if loud else self.quiet + 1
        self.unreported += 1
        if self.quiet == QUIET_FRAMES:
            self.finish(at_us)
        elif self.snapshots and loud and self.unreported >= SNAPSHOT_FRAMES:
            self.unreported = 0
            self.report("speech_heard", at_us, id=self.count, pcm=b"".join(self.speech))

    def finish(self, at_us):
        if self.speech is None:
            return
        spoken = self.speech[: len(self.speech) - self.quiet]
        self.speech = None
        self.completed_ids.add(self.count)
        self.report("speech_ended", at_us, id=self.count, pcm=b"".join(spoken))


class CallerPort(pj.AudioMediaPort):
    def __init__(self, report, snapshots):
        super().__init__()
        self.report = report
        self.clips = deque()
        self.playing = None
        self.detector = SpeechDetector(report, snapshots)
        self.invalid_frame = False
        profile = pj.MediaFormatAudio()
        profile.init(pj.PJMEDIA_FORMAT_L16, 8000, 1, 20000, 16)
        self.createPort("scenario-caller", profile)

    def onFrameRequested(self, frame):
        if frame.size != FRAME_BYTES:
            self.invalid_frame = True
            return
        if self.playing is None and self.clips:
            digest, pcm = self.clips.popleft()
            self.playing = digest, now_us(), deque(frames(pcm))
        pcm = SILENCE
        if self.playing:
            digest, started_us, left = self.playing
            pcm = left.popleft()
            if not left:
                self.playing = None
                self.report("played", now_us(), sha256=digest, started_us=started_us)
        frame.type = pj.PJMEDIA_FRAME_TYPE_AUDIO
        frame.buf.assign_from_bytes(pcm)
        frame.size = FRAME_BYTES

    def onFrameReceived(self, frame):
        if frame.type != pj.PJMEDIA_FRAME_TYPE_AUDIO:
            return
        if frame.size != FRAME_BYTES:
            self.invalid_frame = True
            return
        pcm = bytearray(FRAME_BYTES)
        frame.buf.copy_to_bytearray(pcm)
        self.detector.frame(bytes(pcm), now_us())


def run(directory, call_id, output, snapshots, paired_clock=False, *, slot=0, numbered=False):
    sip_port, rtp_port = caller_ports(slot)
    if numbered and slot == 0:
        raise ValueError("invalid numbered extension")
    # Only the fixed dialplan in our isolated Asterisk is reachable.
    target = TARGET.replace("media-spike@", f"media-spike-{slot}@") if numbered else TARGET
    reports = queue.SimpleQueue()
    commands = queue.SimpleQueue()

    def report(kind, at_us, **fields):
        reports.put({"type": kind, "at_us": at_us, **fields})

    def flush():
        while not reports.empty():
            item = reports.get()
            pcm = item.pop("pcm", None)
            if pcm is not None:
                duration_ms = len(pcm) // 16
                part = f"-{duration_ms}ms" if item["type"] == "speech_heard" else ""
                path = directory / f"heard-{item['id']}{part}.wav"
                write_wav(path, pcm)
                item["audio"] = {
                    "path": str(path), "sha256": sha256(path.read_bytes()), "duration_ms": duration_ms,
                }
            print(json.dumps(item), file=output, flush=True)

    class PairedEndpoint(pj.Endpoint):
        def libInit(self, cfg):
            # Hold five actual packets before playout so the adaptive
            # buffer does not discard parts of an already approved notice.
            # Verification still requires all active frames of the notice.
            cfg.medConfig.jbMinPre = 100
            cfg.medConfig.jbInit = 100
            cfg.medConfig.jbMaxPre = 100
            cfg.medConfig.jbMax = 240
            cfg.medConfig.jbDiscardAlgo = pj.PJMEDIA_JB_DISCARD_NONE
            return super().libInit(cfg)

        def libStart(self):
            result = super().libStart()
            # configure() starts a continuous 20 ms null audio clock immediately
            # after libStart. Start early within the PBX UTC mixing interval.
            # There are no calls or media yet. Never delay an audio callback.
            period_ns = 20_000_000
            wait_ns = (period_ns // 4 - time.time_ns()) % period_ns
            time.sleep(wait_ns / 1e9)
            return result

    endpoint = PairedEndpoint() if paired_clock else pj.Endpoint()
    account = call = port = media = None

    def read_commands():
        # Loading here keeps the media clock free. No PJSUA2 call is made from this thread.
        try:
            for line in sys.stdin:
                command = json.loads(line)
                if command["type"] == "play":
                    pcm = mix(load_clip(command), [load_clip(item) for item in command["overlays"]])
                    port.clips.append((command["sha256"], pcm))
                elif command["type"] == "dtmf":
                    commands.put(("dtmf", *validate_dtmf(command)))
                elif command["type"] == "hangup":
                    break
                else:
                    raise ValueError("unknown command")
        except (KeyError, OSError, ValueError) as error:
            commands.put(error)
            return
        # The harness closing our input ends the call as well.
        commands.put("hangup")

    try:
        transport_id = configure(endpoint, slot=slot)
        config = pj.AccountConfig()
        config.idUri = f"sip:synthetic-caller@127.0.0.1:{sip_port}"
        config.sipConfig.transportId = transport_id
        config.regConfig.registerOnAdd = False
        config.mediaConfig.transportConfig.port = rtp_port
        config.mediaConfig.transportConfig.boundAddress = "127.0.0.1"
        config.mediaConfig.transportConfig.publicAddress = "127.0.0.1"
        config.mediaConfig.srtpUse = pj.PJMEDIA_SRTP_DISABLED
        account = pj.Account()
        account.create(config)
        call = Call(account)
        port = CallerPort(report, snapshots)
        options = pj.CallOpParam(True)
        options.opt.audioCount = 1
        options.opt.videoCount = 0
        options.opt.textCount = 0
        options.opt.customCallId = call_id
        calling_us = now_us()
        call.makeCall(target, options)
        active_call_id = call.getInfo().callIdString
        report("calling", calling_us, call_id=active_call_id, ua_version=UA_VERSION)
        flush()
        wait(endpoint, lambda: call.ended or call.answered and call.audio_ready, "answer and audio", 20)
        silent = set()
        if call.answered:
            report("answered", now_us(), status=call.status)
            media = call.getAudioMedia(-1)
            port.startTransmit(media)
            media.startTransmit(port)
            silent = {"ua_to_pbx_rtp", "pbx_to_ua_rtp"}
            threading.Thread(target=read_commands, daemon=True).start()
        dtmf_until_us = 0
        hangup_pending = False
        while not call.ended:
            endpoint.libHandleEvents(10)
            if silent and not call.ended:
                stats = call.getStreamStat(0).rtcp
                packets = {"ua_to_pbx_rtp": stats.txStat.pkt, "pbx_to_ua_rtp": stats.rxStat.pkt}
                for direction in sorted(silent):
                    if packets[direction]:
                        silent.discard(direction)
                        report("rtp", now_us(), direction=direction)
            flush()
            if port.invalid_frame:
                raise ValueError("unexpected PCM callback frame size")
            while not commands.empty():
                command = commands.get()
                if isinstance(command, Exception):
                    raise command
                if isinstance(command, tuple) and command[0] == "dtmf":
                    _, digit, duration_ms, after_speech_id = command
                    if call.ended or not call.isActive():
                        raise ValueError("dtmf requested on inactive call")
                    if after_speech_id is not None and (
                        after_speech_id not in port.detector.completed_ids
                        or (port.detector.speech is not None and port.detector.count == after_speech_id)
                    ):
                        raise ValueError("dtmf requested before notice speech completed")
                    started_us = now_us()
                    send_dtmf(call, digit, duration_ms)
                    dtmf_until_us = max(dtmf_until_us, started_us + duration_ms * 1000)
                    fields = {
                        "call_id": active_call_id,
                        "digit": digit,
                        "duration_ms": duration_ms,
                        "started_us": started_us,
                    }
                    if after_speech_id is not None:
                        fields["after_speech_id"] = after_speech_id
                    report("dtmf_sent", now_us(), **fields)
                    flush()
                elif command == "hangup":
                    hangup_pending = True
            if hangup_pending and now_us() >= dtmf_until_us:
                hang_up(endpoint, call)
                wait(endpoint, lambda: call.ended, "disconnect", 4)
        ended_us = now_us()
        port.detector.finish(ended_us)
        report("ended", ended_us, status=call.status)
        flush()
    except Exception as error:
        # The traceback's frames hold the call and port. A Call that outlives libDestroy aborts.
        raise error.with_traceback(None)
    finally:
        try:
            if call is not None and call.isActive():
                hang_up(endpoint, call)
                wait(endpoint, lambda: call.ended, "cleanup", 2)
        finally:
            media = port = call = account = None
            endpoint.libDestroy()


if __name__ == "__main__":
    # PJSIP can still write to stdout while it shuts down. Keep observations on their own stream.
    observations = os.fdopen(os.dup(1), "w")
    os.dup2(2, 1)
    try:
        flags = sys.argv[3:]
        slots = [f for f in flags if f not in ("--snapshots", "--paired-clock", "--numbered")]
        if slots not in ([], ["--slot=1"], ["--slot=2"]) or len(set(flags)) != len(flags):
            raise ValueError("invalid local caller options")
        run(
            Path(sys.argv[1]), sys.argv[2], observations, "--snapshots" in flags,
            "--paired-clock" in flags, slot=int(slots[0][-1]) if slots else 0,
            numbered="--numbered" in flags,
        )
    except ValueError as error:
        sys.exit(str(error))
    except pj.Error:
        sys.exit("PJSUA2 call or media operation failed")
