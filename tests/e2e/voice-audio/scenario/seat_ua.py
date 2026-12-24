"""Be the isolated agent seat that the PBX calls, with the selected PJSUA2 UA.

It rings when it is called. The line "answer" on stdin picks up and the end of stdin hangs up.
Observations leave as JSON lines on stdout with CLOCK_MONOTONIC microseconds. It is a test
endpoint, never a person.
"""

import json
import os
import queue
import sys
import threading
import time
from pathlib import Path

import pjsua2 as pj

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "sip-ua-spike"))
from audio import RATE  # noqa: E402
from caller import UA_VERSION, Call, hang_up, wait  # noqa: E402

# run-isolated.sh gives the PBX this contact. The caller UA has its own ports.
HOST, SIP_PORT, RTP_PORT = "127.0.0.1", 15071, 16004


def run(output):
    def report(kind, **fields):
        at_us = time.monotonic_ns() // 1000
        print(json.dumps({"type": kind, "at_us": at_us, **fields}), file=output, flush=True)

    class Seat(pj.Account):
        call = None

        def onIncomingCall(self, incoming):
            self.call = Call(self, incoming.callId)
            ringing = pj.CallOpParam()
            ringing.statusCode = pj.PJSIP_SC_RINGING
            self.call.answer(ringing)
            report("ringing")

    commands = queue.SimpleQueue()

    def read_commands():
        for line in sys.stdin:
            commands.put(line.strip())
        commands.put("close")

    endpoint = pj.Endpoint()
    seat = call = None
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
        config.mediaConfig.transportConfig.boundAddress = HOST
        config.mediaConfig.transportConfig.publicAddress = HOST
        config.mediaConfig.srtpUse = pj.PJMEDIA_SRTP_DISABLED
        seat = Seat()
        seat.create(config)
        threading.Thread(target=read_commands, daemon=True).start()
        report("listening")
        answered = ended = False
        while True:
            endpoint.libHandleEvents(10)
            call = seat.call
            if call and call.answered and not answered:
                answered = True
                report("answered")
            if call and call.ended and not ended:
                ended = True
                report("ended", status=call.status)
            if commands.empty():
                continue
            if commands.get() == "close":
                break
            picked_up = pj.CallOpParam()
            picked_up.statusCode = pj.PJSIP_SC_OK
            call.answer(picked_up)
    except Exception as error:
        # The traceback's frames hold the call. A Call that outlives libDestroy aborts.
        raise error.with_traceback(None)
    finally:
        try:
            if call is not None and call.isActive():
                hang_up(endpoint, call)
                wait(endpoint, lambda: call.ended, "cleanup", 2)
        finally:
            call = None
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
        run(observations)
    except ValueError as error:
        sys.exit(str(error))
    except pj.Error:
        sys.exit("PJSUA2 seat operation failed")
