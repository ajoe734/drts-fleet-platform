"""One call to the isolated PBX from a caller whose line returns an echo.

Usage: echo_caller.py RATIO DELAY_MS SECONDS

The phone answers nothing itself. Every 20 ms packet it receives goes back DELAY_MS later at RATIO
of its level, on top of a little noise. Its own jitter buffer and the PBX add to that delay, as a
real line would. The call setup comes from ``tests/e2e/voice-audio/sip-ua-spike/caller.py``.
Prints one JSON line when the call is up and one when it has ended.
"""

import json
import random
import struct
import sys
from collections import deque
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT / "tests/e2e/voice-audio/sip-ua-spike"))

import pjsua2 as pj  # noqa: E402
from audio import FRAME_BYTES, RATE, SAMPLES, SILENCE  # noqa: E402
from caller import TARGET, Call, configure, hang_up, wait  # noqa: E402

NOISE = 6


class EchoingLine(pj.AudioMediaPort):
    def __init__(self, ratio, delay_ms):
        super().__init__()
        self.ratio = ratio
        self.queue = deque([SILENCE] * (delay_ms // 20))
        self.random = random.Random(1)
        self.invalid_frame = False
        self.audible = 0
        profile = pj.MediaFormatAudio()
        profile.init(pj.PJMEDIA_FORMAT_L16, RATE, 1, 20000, 16)
        self.createPort("echoing-line", profile)

    def onFrameReceived(self, frame):
        pcm = SILENCE
        if frame.type == pj.PJMEDIA_FRAME_TYPE_AUDIO:
            if frame.size != FRAME_BYTES:
                self.invalid_frame = True
                return
            pcm = bytearray(FRAME_BYTES)
            frame.buf.copy_to_bytearray(pcm)
            self.audible += any(pcm)
        self.queue.append(pcm)

    def onFrameRequested(self, frame):
        heard = struct.unpack(f"<{SAMPLES}h", self.queue.popleft() if self.queue else SILENCE)
        samples = (
            max(-32768, min(32767, round(s * self.ratio + self.random.gauss(0, NOISE)))) for s in heard
        )
        frame.type = pj.PJMEDIA_FRAME_TYPE_AUDIO
        frame.buf.assign_from_bytes(struct.pack(f"<{SAMPLES}h", *samples))
        frame.size = FRAME_BYTES


def main(ratio, delay_ms, seconds):
    endpoint = pj.Endpoint()
    account = call = line = media = None
    try:
        transport_id = configure(endpoint)
        config = pj.AccountConfig()
        config.idUri = "sip:synthetic-caller@127.0.0.1:15061"
        config.sipConfig.transportId = transport_id
        config.regConfig.registerOnAdd = False
        config.mediaConfig.transportConfig.port = 16000
        config.mediaConfig.transportConfig.boundAddress = "127.0.0.1"
        config.mediaConfig.transportConfig.publicAddress = "127.0.0.1"
        config.mediaConfig.srtpUse = pj.PJMEDIA_SRTP_DISABLED
        account = pj.Account()
        account.create(config)
        call = Call(account)
        line = EchoingLine(ratio, delay_ms)
        options = pj.CallOpParam(True)
        options.opt.audioCount = 1
        options.opt.videoCount = 0
        options.opt.textCount = 0
        call.makeCall(TARGET, options)
        wait(endpoint, lambda: call.answered and call.audio_ready, "answer and audio", 8, call)
        media = call.getAudioMedia(-1)
        line.startTransmit(media)
        media.startTransmit(line)
        print(json.dumps({"event": "answered"}), flush=True)
        # The PBX side hangs up.
        wait(endpoint, lambda: call.ended, "disconnect", seconds, None, line)
        print(json.dumps({"event": "ended", "audible_packets": line.audible}), flush=True)
    except Exception as error:
        # The traceback's frames hold the call and port. A Call that outlives libDestroy aborts.
        raise error.with_traceback(None)
    finally:
        try:
            if call is not None and call.isActive():
                hang_up(endpoint, call)
                wait(endpoint, lambda: call.ended, "cleanup", 2)
        finally:
            media = line = call = account = None
            endpoint.libDestroy()


if __name__ == "__main__":
    main(float(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]))
