"""An echo canceller between the line and the worker, for handoff.test.ts.

usage: canceller.py TAIL_MS REQUESTS RESPONSES

Reads one request per 20 ms from the pipe REQUESTS: a byte (1 starts a new
call), then 160 samples as played to the line and 160 as received from it.
Writes the 160 cleaned samples to RESPONSES. The canceller is the unmodified
speexdsp of the test image with its residual echo suppression.

spandsp's `echo_can` is in the same image but no use here: with speech it
diverges, and its non-linear processor silences the caller. See the README.
"""

import ctypes
import sys

FRAME = 160
RATE = 8000
tail_ms, requests, responses = sys.argv[1:]
tail = int(tail_ms) * RATE // 1000
Samples = ctypes.c_int16 * FRAME

lib = ctypes.CDLL("libspeexdsp.so.1")
lib.speex_echo_state_init.restype = ctypes.c_void_p
lib.speex_preprocess_state_init.restype = ctypes.c_void_p


def new_call():
    echo = ctypes.c_void_p(lib.speex_echo_state_init(FRAME, tail))
    rate = ctypes.c_int(RATE)
    lib.speex_echo_ctl(echo, 24, ctypes.byref(rate))  # SET_SAMPLING_RATE
    residual = ctypes.c_void_p(lib.speex_preprocess_state_init(FRAME, RATE))
    lib.speex_preprocess_ctl(residual, 24, echo)  # SET_ECHO_STATE
    return echo, residual


call = None
with open(requests, "rb") as source, open(responses, "wb", buffering=0) as sink:
    while request := source.read(1 + 4 * FRAME):
        if request[0]:
            if call:
                lib.speex_echo_state_destroy(call[0])
                lib.speex_preprocess_state_destroy(call[1])
            call = new_call()
        played = Samples.from_buffer_copy(request, 1)
        received = Samples.from_buffer_copy(request, 1 + 2 * FRAME)
        clean = Samples()
        lib.speex_echo_cancellation(call[0], received, played, clean)
        lib.speex_preprocess_run(call[1], clean)
        sink.write(clean)
