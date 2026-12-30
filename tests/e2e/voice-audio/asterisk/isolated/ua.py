"""One controllable PJSUA2 call. The runner sends `hangup` or `abort` on stdin.

Reuses the selected UA from ../../sip-ua-spike unchanged. JSON lines on stdout report progress. The
raw Call-ID goes only to the runner's memory, never to a file.
"""

import json
import os
import select
import struct
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "sip-ua-spike"))

import pjsua2 as pj  # noqa: E402

from audio import CALLER_FRAMES, FIRST_HZ, RETURN_HZ, has_tone, tone, write_wav  # noqa: E402
from caller import TARGET, UA_VERSION, AudioPort, Call, caller_ports, configure, hang_up, wait  # noqa: E402

CALL_SECONDS = 40


class OneClipPort(AudioPort):
    """Plays the first clip, then silence, and counts every return marker."""

    def __init__(self, clip):
        super().__init__(clip, clip)
        self.interrupt.clear()
        self.heard = 0

    def onFrameReceived(self, frame):
        super().onFrameReceived(frame)
        if self.received and has_tone(bytes(self.received[-1]), RETURN_HZ):
            self.heard += 1


def report(**event):
    print(json.dumps(event), flush=True)


def command():
    if select.select([sys.stdin], [], [], 0)[0]:
        return os.read(sys.stdin.fileno(), 64).decode().strip() or "abort"
    return None


def run(directory, caller, role="single"):
    # Only fixed loopback destinations. The rejected attempt has its own
    # transport and never shares A's dialog, account or RTP ports.
    slot = {"single": 0, "primary": 0, "standby": 1, "reject": 2}[role]
    sip, rtp = caller_ports(slot)
    target = "sip:media-spike@127.0.0.1:15080" if role == "standby" else TARGET
    clip = directory / "caller-first.wav"
    write_wav(clip, tone(FIRST_HZ) * CALLER_FRAMES)
    endpoint = pj.Endpoint()
    account = call = port = media = None
    try:
        # AccountConfig copies its defaults, session timers included, from an initialized endpoint.
        transport_id = configure(endpoint, slot=slot)
        config = pj.AccountConfig()
        config.sipConfig.transportId = transport_id
        config.idUri = f"sip:{caller}@127.0.0.1:{sip}"
        config.regConfig.registerOnAdd = False
        config.mediaConfig.transportConfig.port = rtp
        config.mediaConfig.transportConfig.boundAddress = "127.0.0.1"
        config.mediaConfig.transportConfig.publicAddress = "127.0.0.1"
        config.mediaConfig.srtpUse = pj.PJMEDIA_SRTP_DISABLED
        account = pj.Account()
        account.create(config)
        call = Call(account)
        port = OneClipPort(clip)
        options = pj.CallOpParam(True)
        options.opt.audioCount = 1
        options.opt.videoCount = options.opt.textCount = 0
        call.makeCall(target, options)
        if role == "reject":
            wait(endpoint, lambda: call.ended or call.answered, "refusal", 8)
            if call.answered or not (400 <= call.status < 700):
                raise ValueError(f"expected SIP refusal, got {call.status}")
            report(event="refused", status=call.status, call_id=call.call_id)
            return
        wait(endpoint, lambda: call.answered and call.audio_ready, "answer and audio", 15, call)
        media = call.getAudioMedia(-1)
        port.startTransmit(media)
        media.startTransmit(port)
        report(event="answered", call_id=call.call_id, ua_version=UA_VERSION)
        deadline = time.monotonic() + CALL_SECONDS
        reported = 0
        order = None
        while order is None:
            endpoint.libHandleEvents(20)
            if call.ended:
                raise ValueError(f"the PBX ended the call with status {call.status}")
            if port.invalid_frame:
                raise ValueError("unexpected PCM callback frame size")
            if port.heard != reported:
                reported = port.heard
                report(event="return", frames=reported)
            order = command() or ("abort" if time.monotonic() > deadline else None)
            if order == "overlap" and role in ("primary", "standby"):
                # Audible in PCMU but below the provider double's speech threshold.
                hz = 700 if role == "primary" else 800
                marker = struct.pack("<160h", *(n // 9 for n in struct.unpack("<160h", tone(hz))))
                port.first.extend([marker] * 25)
                order = None
            if order == "say-after-ack":
                # The initial 450 Hz clip ends while AI still owns the call.
                # This 700 Hz marker is only released after the committed transfer.
                port.first.extend([tone(700)] * 75)
                order = None
        hang_up(endpoint, call)
        wait(endpoint, lambda: call.ended, "disconnect", 5)
        write_wav(directory / "ua-return.wav", b"".join(port.received))
        report(event="ended", order=order, status=call.status, frames=port.heard)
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
        run(Path(sys.argv[1]), *sys.argv[2:])
    except ValueError as error:
        sys.exit(str(error))
    except pj.Error:
        sys.exit("PJSUA2 call or media operation failed")
