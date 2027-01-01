"""Persistent offline SenseVoiceSmall recognizer for C01 cancel-fee preview.
Loads only SenseVoiceSmall (never Vosk). One JSON request per line, private pipe only."""
import base64
import json
import sys
import warnings
from pathlib import Path

warnings.filterwarnings("ignore", category=DeprecationWarning)
import audioop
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


def by_sense_voice(pcm, rate):
    if not pcm:
        return ""
    if rate != 16000:
        pcm, _ = audioop.ratecv(pcm, 2, 1, rate, 16000, None)
    stream = sense.create_stream()
    stream.accept_waveform(16000, numpy.frombuffer(pcm, "<i2").astype("f4") / 32768)
    sense.decode_stream(stream)
    return stream.result.text


for line in sys.stdin:
    request = json.loads(line)
    if request.get("ready") is True:
        print(json.dumps("ready"), flush=True)
        continue
    audio = base64.b64decode(request["pcm"])
    rate = int(request.get("rate", 8000))
    print(json.dumps(by_sense_voice(audio, rate)), flush=True)
