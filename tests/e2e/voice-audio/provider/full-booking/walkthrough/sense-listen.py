"""Offline SenseVoice recognition for the walkthrough stand-in. Private pipe only."""
import base64
import json
import sys
from pathlib import Path

import numpy
import sherpa_onnx as onnx

models = Path(sys.prefix).parent
sense = onnx.OfflineRecognizer.from_sense_voice(
    model=str(models / "sense-voice" / "model.int8.onnx"),
    tokens=str(models / "sense-voice" / "tokens.txt"),
    language="zh",
    use_itn=False,
    num_threads=2,
)

for line in sys.stdin:
    request = json.loads(line)
    pcm = base64.b64decode(request["pcm"])
    stream = sense.create_stream()
    stream.accept_waveform(16000, numpy.frombuffer(pcm, "<i2").astype("f4") / 32768)
    sense.decode_stream(stream)
    print(json.dumps(stream.result.text), flush=True)
