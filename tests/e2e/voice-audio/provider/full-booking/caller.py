"""One batch of synthetic caller PCMU. Only the private pipe receives audio."""
import base64
import hashlib
import json
from pathlib import Path
import subprocess
import sys

import numpy
from opencc import OpenCC
import sherpa_onnx as onnx


def load_voice(expected):
    root = Path(sys.prefix).parent / "vits-melo-tts-zh_en"
    weights = root / "model.onnx"
    with weights.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
            raise ValueError("model_digest")
    # Fixed duration and acoustic noise inputs for repeatable offline trials.
    vits = onnx.OfflineTtsVitsModelConfig(
        model=str(weights), tokens=str(root / "tokens.txt"),
        lexicon=str(root / "lexicon.txt"), noise_scale=0, noise_scale_w=0,
    )
    model = onnx.OfflineTtsModelConfig(vits=vits, num_threads=2)
    return onnx.OfflineTts(onnx.OfflineTtsConfig(model=model))


def render(voice, text, decision):
    audio = voice.generate(text, sid=0, speed=0.85 if decision else 1.0)
    pcm = numpy.asarray(audio.samples, dtype="<f4")
    if not numpy.isfinite(pcm).all() or not 0 < len(pcm) <= audio.sample_rate * 20:
        raise ValueError("caller_audio")
    data = subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-f", "f32le", "-ar", str(audio.sample_rate),
         "-ac", "1", "-i", "-", "-ar", "8000", "-ac", "1", "-f", "mulaw", "-"],
        input=pcm.tobytes(), capture_output=True, check=True, timeout=10,
    ).stdout
    # Preserve the edges of very short replies for both VAD and the local ASR.
    if decision:
        data = b"\xff" * 960 + data + b"\xff" * 3200
    return base64.b64encode(data).decode("ascii")


if __name__ == "__main__":
    phrases = json.load(sys.stdin)
    tts = load_voice(sys.argv[1])
    # Only convert character forms for the model's simplified lexicon.
    convert = OpenCC("t2s").convert
    decisions = ("confirm", "named", "reject", "affirm")
    json.dump({branch: render(tts, convert(text), branch in decisions)
               for branch, text in phrases.items()}, sys.stdout)
