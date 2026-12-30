"""Be the isolated agent seat that the PBX calls, with the selected PJSUA2 UA.

It rings when it is called. The line "answer" on stdin picks up, "answer HZ MS" also says a tone
at once, "play HZ MS" says one later, and "hangup" or the end of stdin hangs up. After one call
has ended the PBX can call it again. It has one line only: a second call at the same time gets a
486. With a directory it keeps all that it heard, from the start of its audio to the end of the
call, as seat-heard.wav, or as seat-heard-2.wav for its second call. Observations leave as JSON
lines on stdout with CLOCK_MONOTONIC microseconds and the number of the call. It is a test
endpoint, never a person.
"""

import json
import os
import queue
import sys
import threading
import time
from collections import deque
from pathlib import Path

import pjsua2 as pj

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "sip-ua-spike"))
from audio import FRAME_BYTES, RATE, SILENCE, sha256, tone, write_wav  # noqa: E402
from caller import UA_VERSION, Call, hang_up, wait  # noqa: E402

# run-isolated.sh gives the PBX this contact. The caller UA has its own ports.
HOST, SIP_PORT, RTP_PORT = "127.0.0.1", 15071, 16004


def now_us():
    return time.monotonic_ns() // 1000


class SeatPort(pj.AudioMediaPort):
    """The seat's ear and mouth. PJSUA2 calls it every 20 ms from the media clock's thread."""

    def __init__(self, report):
        super().__init__()
        self.report = report
        self.heard = []
        self.started_us = None
        self.tones = deque()
        self.playing = None
        self.invalid_frame = False
        profile = pj.MediaFormatAudio()
        profile.init(pj.PJMEDIA_FORMAT_L16, RATE, 1, 20000, 16)
        self.createPort("scenario-seat", profile)

    def onFrameRequested(self, frame):
        if frame.size != FRAME_BYTES:
            self.invalid_frame = True
            return
        if self.playing is None and self.tones:
            hz, ms = self.tones.popleft()
            self.playing = [hz, now_us(), tone(hz), ms // 20]
        pcm = SILENCE
        if self.playing:
            hz, started_us, pcm, left = self.playing
            self.playing[3] = left = left - 1
            if left == 0:
                self.playing = None
                self.report("played", now_us(), hz=hz, started_us=started_us)
        frame.type = pj.PJMEDIA_FRAME_TYPE_AUDIO
        frame.buf.assign_from_bytes(pcm)
        frame.size = FRAME_BYTES

    def onFrameReceived(self, frame):
        self.started_us = self.started_us or now_us()
        if frame.type != pj.PJMEDIA_FRAME_TYPE_AUDIO:
            self.heard.append(SILENCE)  # Nothing arrived. Keep the time.
            return
        if frame.size != FRAME_BYTES:
            self.invalid_frame = True
            return
        pcm = bytearray(FRAME_BYTES)
        frame.buf.copy_to_bytearray(pcm)
        self.heard.append(bytes(pcm))


def run(output, directory):
    reports = queue.SimpleQueue()

    def report(kind, at_us=None, **fields):
        reports.put({"type": kind, "at_us": at_us or now_us(), **fields})

    def flush():
        while not reports.empty():
            print(json.dumps(reports.get()), file=output, flush=True)

    def keep(port, number):
        pcm = b"".join(list(port.heard))
        path = directory / ("seat-heard.wav" if number == 1 else f"seat-heard-{number}.wav")
        write_wav(path, pcm)
        report(
            "recorded", call=number, started_us=port.started_us, path=str(path),
            sha256=sha256(path.read_bytes()), duration_ms=len(pcm) // 16,
        )

    class Seat(pj.Account):
        call = None
        calls = 0

        def onIncomingCall(self, incoming):
            self.calls += 1
            self.call = Call(self, incoming.callId)
            ringing = pj.CallOpParam()
            ringing.statusCode = pj.PJSIP_SC_RINGING
            self.call.answer(ringing)
            report("ringing", call=self.calls)

    commands = queue.SimpleQueue()

    def read_commands():
        for line in sys.stdin:
            commands.put(line.strip())
        commands.put("close")

    endpoint = pj.Endpoint()
    seat = call = port = media = None
    ports = []  # The media clock can still use a port, so each one lives until the end.
    try:
        endpoint.libCreate()
        if endpoint.libVersion().full != UA_VERSION:
            raise ValueError(f"expected PJSUA2 {UA_VERSION}")
        config = pj.EpConfig()
        config.uaConfig.threadCnt = 0
        config.uaConfig.mainThreadOnly = True
        config.uaConfig.maxCalls = 1
        config.logConfig.level = config.logConfig.consoleLevel = config.logConfig.msgLogging = 0
        config.medConfig.clockRate = config.medConfig.sndClockRate = RATE
        config.medConfig.channelCount = 1
        config.medConfig.audioFramePtime = config.medConfig.ptime = 20
        config.medConfig.noVad = True
        config.medConfig.sndAutoCloseTime = -1
        endpoint.libInit(config)
        transport = pj.TransportConfig()
        transport.boundAddress = transport.publicAddress = HOST
        transport.port = SIP_PORT
        transport_id = endpoint.transportCreate(pj.PJSIP_TRANSPORT_UDP, transport)
        endpoint.libStart()
        endpoint.audDevManager().setNullDev()
        for codec in endpoint.codecEnum2():
            endpoint.codecSetPriority(codec.codecId, 255 if codec.codecId == "PCMU/8000/1" else 0)
        config = pj.AccountConfig()
        config.idUri = f"sip:seat@{HOST}:{SIP_PORT}"
        config.sipConfig.transportId = transport_id
        config.regConfig.registerOnAdd = False
        config.mediaConfig.transportConfig.port = RTP_PORT
        # Without a range PJSUA takes the next port for a second call, and the capture
        # would not tell that this is the seat.
        config.mediaConfig.transportConfig.portRange = 1
        config.mediaConfig.transportConfig.boundAddress = HOST
        config.mediaConfig.transportConfig.publicAddress = HOST
        config.mediaConfig.srtpUse = pj.PJMEDIA_SRTP_DISABLED
        seat = Seat()
        seat.create(config)
        threading.Thread(target=read_commands, daemon=True).start()
        report("listening")
        answered = False
        greeting = []  # What to say as soon as there is audio.
        while True:
            endpoint.libHandleEvents(10)
            call = seat.call
            if call and call.answered and not answered:
                answered = True
                report("answered", call=seat.calls)
            if directory and call and call.audio_ready and not port and not call.ended:
                port = SeatPort(report)
                ports.append(port)
                port.tones.extend(greeting)
                media = call.getAudioMedia(-1)
                port.startTransmit(media)
                media.startTransmit(port)
            if port and port.invalid_frame:
                raise ValueError("unexpected PCM callback frame size")
            if call and call.ended:
                if port:
                    keep(port, seat.calls)
                report("ended", call=seat.calls, status=call.status)
                # The next call gets the same id. A Call object that is let go later would end it.
                answered = False
                media = port = call = seat.call = None
            flush()
            if commands.empty():
                continue
            command, *values = commands.get().split()
            values = tuple(int(value) for value in values)
            if command == "close":
                break
            if command == "answer":
                if call:  # Otherwise it has just stopped ringing.
                    greeting = [values] if values else []
                    picked_up = pj.CallOpParam()
                    picked_up.statusCode = pj.PJSIP_SC_OK
                    call.answer(picked_up)
            elif command == "play" and port:
                port.tones.append(values)
            elif command == "hangup" and call and call.isActive():
                hang_up(endpoint, call)
            else:
                raise ValueError(f"cannot {command} now")
    except Exception as error:
        # The traceback's frames hold the call. A Call that outlives libDestroy aborts.
        raise error.with_traceback(None)
    finally:
        try:
            if call is not None and call.isActive():
                hang_up(endpoint, call)
                wait(endpoint, lambda: call.ended, "cleanup", 2)
        finally:
            media = port = call = None
            ports.clear()
            if seat is not None:
                seat.call = None
                seat.shutdown()
            seat = None
            endpoint.libDestroy()


if __name__ == "__main__":
    # PJSIP can still write to stdout while it shuts down. Keep observations on their own stream.
    observations = os.fdopen(os.dup(1), "w")
    os.dup2(2, 1)
    try:
        run(observations, Path(sys.argv[1]) if len(sys.argv) > 1 else None)
    except ValueError as error:
        sys.exit(str(error))
    except pj.Error:
        sys.exit("PJSUA2 seat operation failed")
