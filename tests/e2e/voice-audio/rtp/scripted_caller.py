"""Send a scripted caller track through one call to the isolated PBX.

The call setup, endpoint profile and hangup come from the selected UA contract in
``../sip-ua-spike/caller.py``. This file adds a script of WAV files, silence and waits, a send log,
the received audio and PJSUA2's own RTP counters.

Usage: scripted_caller.py SCRIPT.json RUN_DIRECTORY

Each script step is ``{"wav": path, "label": name}``, ``{"silence": frames}`` or
``{"until_return": frames, "timeout": frames}``. The last one sends silence until that many audible
return frames arrived. Progress goes to stdout as JSON lines. ``stop`` on stdin ends the caller's
RTP, and ``hangup`` sends the BYE.
"""

import json
import select
import struct
import sys
import time
from collections import deque
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "sip-ua-spike"))

from audio import FRAME_BYTES, RATE, SAMPLES, SILENCE, frames, read_wav, write_wav  # noqa: E402

AUDIBLE_RMS = 400


def audible(pcm):
    samples = struct.unpack(f"<{SAMPLES}h", pcm)
    return sum(sample * sample for sample in samples) >= SAMPLES * AUDIBLE_RMS**2


def now_us():
    return time.time_ns() // 1000


class Script:
    """Yield one labelled 20 ms PCM frame per request, then silence for ever."""

    def __init__(self, steps):
        self.steps = deque()
        for step in steps:
            if "wav" in step:
                # read_wav refuses anything but mono PCM16 at 8 kHz in whole 20 ms frames.
                self.steps.append((step["label"], deque(frames(read_wav(step["wav"])))))
            elif "silence" in step:
                self.steps.append(("silence", deque([SILENCE] * step["silence"])))
            else:
                self.steps.append(("wait", [step["until_return"], step["timeout"]]))
        self.timed_out = False

    @property
    def done(self):
        return not self.steps

    def heard(self):
        if self.steps and self.steps[0][0] == "wait":
            self.steps[0][1][0] -= 1

    def next(self):
        while self.steps:
            label, state = self.steps[0]
            if label == "wait":
                if state[0] > 0 and state[1] > 0:
                    state[1] -= 1
                    return label, SILENCE
                self.timed_out |= state[0] > 0
            elif state:
                return label, state.popleft()
            self.steps.popleft()
        return "end", SILENCE


def place_call(script, directory):
    import pjsua2 as pj

    from caller import TARGET, UA_VERSION, Call, configure, hang_up, wait

    class Port(pj.AudioMediaPort):
        def __init__(self):
            super().__init__()
            self.sent = []
            self.received = []
            self.invalid_frame = False
            profile = pj.MediaFormatAudio()
            profile.init(pj.PJMEDIA_FORMAT_L16, RATE, 1, 20000, 16)
            self.createPort("scripted-caller", profile)

        def onFrameRequested(self, frame):
            if frame.size != FRAME_BYTES:
                self.invalid_frame = True
                return
            label, pcm = script.next()
            self.sent.append((now_us(), label))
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
            self.received.append(pcm)
            if audible(pcm):
                script.heard()

    def report(event, **values):
        print(json.dumps({"event": event, "at_us": now_us(), **values}), flush=True)

    def commanded(word):
        return bool(select.select([sys.stdin], [], [], 0)[0]) and sys.stdin.readline().strip() == word

    def counters(call):
        info = call.getInfo()
        index = next(i for i, media in enumerate(info.media) if media.type == pj.PJMEDIA_TYPE_AUDIO)
        rtcp = call.getStreamStat(index).rtcp

        def side(stat):
            return {
                "packets": stat.pkt, "bytes": stat.bytes, "lost": stat.loss,
                "reordered": stat.reorder, "duplicates": stat.dup,
                "jitter_us": {"last": stat.jitterUsec.last, "mean": stat.jitterUsec.mean,
                              "max": stat.jitterUsec.max},
            }

        return {"sent": side(rtcp.txStat), "received": side(rtcp.rxStat)}

    endpoint = pj.Endpoint()
    account = call = port = media = None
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
        port = Port()
        options = pj.CallOpParam(True)
        options.opt.audioCount = 1
        options.opt.videoCount = 0
        options.opt.textCount = 0
        call.makeCall(TARGET, options)
        wait(endpoint, lambda: call.answered and call.audio_ready, "answer and audio", 8, call)
        media = call.getAudioMedia(-1)
        port.startTransmit(media)
        media.startTransmit(port)
        report("answered")
        wait(endpoint, lambda: script.done, "script", 20, call, port)
        report("script_done", timed_out=script.timed_out)
        wait(endpoint, lambda: commanded("stop"), "stop command", 20, call, port)
        # Ends the caller's RTP before the counters are read, as hang_up does before a BYE.
        endpoint.audDevManager().setNoDev()
        stopped_us = now_us()
        until = time.monotonic() + 0.2
        wait(endpoint, lambda: time.monotonic() >= until, "drain", 1, call)
        before_us = now_us()
        stats = counters(call)
        result = {
            "ua_version": UA_VERSION, "call_id": call.call_id, "stopped_us": stopped_us,
            "script_timed_out": script.timed_out,
            "counters": {"before_us": before_us, "after_us": now_us(), **stats},
            "sent": port.sent,
        }
        write_wav(directory / "ua-received.wav", b"".join(port.received) or SILENCE)
        with (directory / "caller.json").open("x") as output:
            json.dump(result, output)
        report("stopped")
        wait(endpoint, lambda: commanded("hangup"), "hangup command", 10, call)
        hang_up(endpoint, call)
        wait(endpoint, lambda: call.ended, "disconnect", 4)
        report("ended", status=call.status)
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
    try:
        # Reads every WAV first, so a wrong sample rate never reaches the network.
        script = Script(json.loads(Path(sys.argv[1]).read_text()))
        place_call(script, Path(sys.argv[2]))
    except ValueError as error:
        sys.exit(str(error))
