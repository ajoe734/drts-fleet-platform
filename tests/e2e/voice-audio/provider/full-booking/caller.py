"""The caller's voice. One sentence per line in, one line of base64 PCMU out.
Only the private pipe receives audio."""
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
    root = Path(sys.prefix).parent / "kokoro-multi-lang-v1_1"
    for name, digest in zip(("model.onnx", "voices.bin"), expected, strict=True):
        with (root / name).open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                raise ValueError("model_digest")
    kokoro = onnx.OfflineTtsKokoroModelConfig(
        model=str(root / "model.onnx"), voices=str(root / "voices.bin"),
        tokens=str(root / "tokens.txt"), data_dir=str(root / "espeak-ng-data"),
        lexicon=",".join(map(str, (root / "lexicon-us-en.txt", root / "lexicon-zh.txt",
                                   # Words whose first syllable changes its tone, which
                                   # the model's own list says in the wrong one.
                                   Path(__file__).with_name("caller-lexicon.txt")))),
    )
    model = onnx.OfflineTtsModelConfig(kokoro=kokoro, num_threads=2)
    return onnx.OfflineTts(onnx.OfflineTtsConfig(model=model))


def render(voice, text, speaker, speed, edges):
    audio = voice.generate(text, sid=speaker, speed=speed)
    pcm = numpy.asarray(audio.samples, dtype="<f4")
    if not numpy.isfinite(pcm).all() or not 0 < len(pcm) <= audio.sample_rate * 20:
        raise ValueError("caller_audio")
    data = subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-f", "f32le", "-ar", str(audio.sample_rate),
         "-ac", "1", "-i", "-", "-ar", "8000", "-ac", "1", "-f", "mulaw", "-"],
        input=pcm.tobytes(), capture_output=True, check=True, timeout=10,
    ).stdout
    # Preserve the edges of very short replies for both VAD and the local ASR.
    if edges:
        data = b"\xff" * 960 + data + b"\xff" * 3200
    return base64.b64encode(data).decode("ascii")


if __name__ == "__main__":
    tts = load_voice(sys.argv[1:])
    # Only convert character forms for the model's simplified lexicon.
    convert = OpenCC("t2s").convert
    for line in sys.stdin:
        request = json.loads(line)
        print(json.dumps(render(tts, convert(request["text"]), request["speaker"],
                                request["speed"], request["edges"])), flush=True)
