"""Place one call to the pinned, loopback-only hosted test endpoint."""

import json
import sys
import time
from collections import deque
from pathlib import Path

import pjsua2 as pj

from audio import (
    FRAME_BYTES, RATE, RETURN_HZ, SILENCE,
    frames, has_tone, make_inputs, read_wav, sha256, write_wav,
)

TARGET = "sip:media-spike@127.0.0.1:15060"
UA_VERSION = "2.17"


class Call(pj.Call):
    ended = False
    answered = False
    status = 0
    call_id = ""
    audio_ready = False

    def onCallState(self, _event):
        info = self.getInfo()
        self.status = info.lastStatusCode
        self.call_id = info.callIdString or self.call_id
        if info.state == pj.PJSIP_INV_STATE_CONFIRMED:
            self.answered = True
        if info.state == pj.PJSIP_INV_STATE_DISCONNECTED:
            self.ended = True

    def onCallMediaState(self, _event):
        # info owns the media vector. SWIG does not keep a temporary CallInfo alive for it.
        info = self.getInfo()
        self.audio_ready = any(
            media.type == pj.PJMEDIA_TYPE_AUDIO and media.status == pj.PJSUA_CALL_MEDIA_ACTIVE
            for media in info.media
        )


class AudioPort(pj.AudioMediaPort):
    def __init__(self, first_wav, interrupt_wav):
        super().__init__()
        self.first = deque(frames(read_wav(first_wav)))
        self.interrupt = deque(frames(read_wav(interrupt_wav)))
        self.received = []
        self.return_markers = 0
        self.interrupt_after_rx_frames = None
        self.finished_at_rx_frame = None
        self.invalid_frame = False
        profile = pj.MediaFormatAudio()
        profile.init(pj.PJMEDIA_FORMAT_L16, RATE, 1, 20000, 16)
        self.createPort("synthetic-media-spike", profile)

    def onFrameRequested(self, frame):
        if frame.size != FRAME_BYTES:
            self.invalid_frame = True
            return
        pcm = SILENCE
        if self.first:
            pcm = self.first.popleft()
        elif self.return_markers >= 3 and self.interrupt:
            if self.interrupt_after_rx_frames is None:
                self.interrupt_after_rx_frames = len(self.received)
            pcm = self.interrupt.popleft()
            if not self.interrupt:
                self.finished_at_rx_frame = len(self.received)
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
        if self.return_markers < 3 and has_tone(pcm, RETURN_HZ):
            self.return_markers += 1

    def complete(self):
        return (
            self.finished_at_rx_frame is not None
            and len(self.received) >= self.finished_at_rx_frame + 8
        )


def wait(endpoint, condition, stage, seconds, call=None, port=None):
    start = time.monotonic()
    while not condition():
        if call is not None and call.ended:
            raise ValueError(f"{stage}: SIP dialog ended with status {call.status}")
        if port is not None and port.invalid_frame:
            raise ValueError(f"{stage}: unexpected PCM callback frame size")
        if time.monotonic() - start >= seconds:
            raise ValueError(f"{stage}: timeout")
        endpoint.libHandleEvents(20)
    return round((time.monotonic() - start) * 1000)


def caller_ports(slot):
    # The agent uses 15071 / 16004. The PBX has 16010..16019.
    if type(slot) is not int or slot not in (0, 1, 2):
        raise ValueError("invalid local caller slot")
    return 15061 + slot, (16000, 16002, 16006)[slot]


def configure(endpoint, *, slot=0):
    sip_port, _ = caller_ports(slot)
    endpoint.libCreate()
    if endpoint.libVersion().full != UA_VERSION:
        raise ValueError("expected PJSUA2 2.17")
    config = pj.EpConfig()
    config.uaConfig.threadCnt = 0
    config.uaConfig.mainThreadOnly = True
    config.uaConfig.maxCalls = 1
    config.logConfig.msgLogging = 0
    config.logConfig.level = 0
    config.logConfig.consoleLevel = 0
    config.medConfig.clockRate = RATE
    config.medConfig.sndClockRate = RATE
    config.medConfig.channelCount = 1
    config.medConfig.audioFramePtime = config.medConfig.ptime = 20
    config.medConfig.noVad = True
    config.medConfig.sndAutoCloseTime = -1
    endpoint.libInit(config)
    transport = pj.TransportConfig()
    transport.boundAddress = transport.publicAddress = "127.0.0.1"
    transport.port = sip_port
    transport_id = endpoint.transportCreate(pj.PJSIP_TRANSPORT_UDP, transport)
    endpoint.libStart()
    endpoint.audDevManager().setNullDev()
    codecs = endpoint.codecEnum2()
    if not any(codec.codecId == "PCMU/8000/1" for codec in codecs):
        raise ValueError("missing PCMU/8000/1")
    for codec in codecs:
        endpoint.codecSetPriority(codec.codecId, 255 if codec.codecId == "PCMU/8000/1" else 0)
    return transport_id


def hang_up(endpoint, call):
    # PJSUA2 sends the stream's RTCP BYE before it detaches the stream, so the null device's clock
    # thread could still send one RTP packet after it. setNoDev waits until that thread has ended.
    endpoint.audDevManager().setNoDev()
    call.hangup(pj.CallOpParam())


def run(directory):
    make_inputs(directory)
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
        port = AudioPort(directory / "caller-first.wav", directory / "caller-interrupt.wav")
        options = pj.CallOpParam(True)
        options.opt.audioCount = 1
        options.opt.videoCount = 0
        options.opt.textCount = 0
        call.makeCall(TARGET, options)
        answer_ms = wait(endpoint, lambda: call.answered and call.audio_ready, "answer and audio", 8, call)
        media = call.getAudioMedia(-1)
        port.startTransmit(media)
        media.startTransmit(port)
        media_ms = wait(endpoint, port.complete, "duplex media", 7, call, port)
        hang_up(endpoint, call)
        bye_ms = wait(endpoint, lambda: call.ended, "disconnect", 4)
        write_wav(directory / "ua-return.wav", b"".join(port.received))
        with (directory / "ua.json").open("x") as result:
            json.dump({
                "ua_version": UA_VERSION,
                "call_id_sha256": sha256(call.call_id.encode()),
                "answer_ms": answer_ms,
                "media_ms": media_ms,
                "bye_ms": bye_ms,
                "interrupt_after_rx_frames": port.interrupt_after_rx_frames,
            }, result)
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
        run(Path(sys.argv[1]))
    except ValueError as error:
        sys.exit(str(error))
    except pj.Error:
        sys.exit("PJSUA2 call or media operation failed")
