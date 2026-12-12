"""Synthetic PCM16LE WAV and G.711 μ-law helpers for the media spike."""

import hashlib
import math
import struct
import wave
from pathlib import Path

RATE = 8000
SAMPLES = 160
FRAME_BYTES = SAMPLES * 2
FIRST_HZ = 450
INTERRUPT_HZ = 700
RETURN_HZ = 950
CALLER_FRAMES = 30
MIN_MARKERS = 6
SILENCE = bytes(FRAME_BYTES)


def tone(hz):
    return struct.pack(
        "<160h",
        *(round(10000 * math.sin(2 * math.pi * hz * i / RATE)) for i in range(SAMPLES)),
    )


def write_wav(path, pcm):
    with Path(path).open("xb") as file, wave.open(file, "wb") as output:
        output.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        output.writeframes(pcm)


def read_wav(path):
    with wave.open(str(path), "rb") as source:
        if (source.getnchannels(), source.getsampwidth(), source.getframerate()) != (1, 2, RATE):
            raise ValueError("expected mono PCM16 WAV at 8000 Hz")
        pcm = source.readframes(source.getnframes())
    if not pcm or len(pcm) % FRAME_BYTES:
        raise ValueError("WAV must contain complete 20 ms frames")
    return pcm


def frames(pcm, size=FRAME_BYTES):
    return (pcm[offset : offset + size] for offset in range(0, len(pcm), size))


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def file_sha256(path):
    with Path(path).open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def ulaw_to_pcm(payload):
    # G.711 μ-law sign, exponent and mantissa. The inverse maps both zero codes to 0.
    samples = []
    for byte in payload:
        code = byte ^ 0xFF
        magnitude = (((code & 15) << 3) + 132) << ((code >> 4) & 7)
        samples.append(132 - magnitude if code & 128 else magnitude - 132)
    return struct.pack(f"<{len(samples)}h", *samples)


def pcm_to_ulaw(pcm):
    result = bytearray()
    for (sample,) in struct.iter_unpack("<h", pcm):
        biased = min(abs(sample), 32635) + 132
        exponent = biased.bit_length() - 8
        mantissa = (biased >> (exponent + 3)) & 15
        sign = 128 if sample < 0 else 0
        result.append((sign | (exponent << 4) | mantissa) ^ 0xFF)
    return bytes(result)


BASIS = {
    hz: tuple(
        (math.cos(2 * math.pi * hz * i / RATE), math.sin(2 * math.pi * hz * i / RATE))
        for i in range(SAMPLES)
    )
    for hz in (FIRST_HZ, INTERRUPT_HZ, RETURN_HZ)
}


def has_tone(pcm, hz):
    if len(pcm) != FRAME_BYTES:
        return False
    samples = struct.unpack("<160h", pcm)
    energy = sum(sample * sample for sample in samples)
    if energy <= SAMPLES * 500**2 or max(map(abs, samples)) >= 32000:
        return False
    real = sum(sample * cos for sample, (cos, _) in zip(samples, BASIS[hz]))
    imag = sum(sample * sin for sample, (_, sin) in zip(samples, BASIS[hz]))
    return real**2 + imag**2 >= 0.35 * SAMPLES * energy


def count_tone(pcm, hz):
    return sum(has_tone(frame, hz) for frame in frames(pcm))


def verify_ingress(pcm, *, suppress_return=False):
    if count_tone(pcm, FIRST_HZ) < MIN_MARKERS:
        raise ValueError("first caller WAV missing from PBX ExternalMedia capture")
    interrupt_markers = count_tone(pcm, INTERRUPT_HZ)
    if suppress_return:
        if interrupt_markers:
            raise ValueError("unexpected second caller WAV during no-return control")
    elif interrupt_markers < MIN_MARKERS:
        raise ValueError("second caller WAV missing from PBX ExternalMedia capture")


def make_inputs(directory):
    for name, hz in (("caller-first.wav", FIRST_HZ), ("caller-interrupt.wav", INTERRUPT_HZ)):
        write_wav(directory / name, tone(hz) * CALLER_FRAMES)
