"""What two unrelated recognizers write down for one clip of the caller. Neither
gets a grammar or the expected words. One request per line, private pipe only."""
import audioop
import base64
import json
import sys
from pathlib import Path

import numpy
import sherpa_onnx as onnx
from vosk import KaldiRecognizer, Model, SetLogLevel

SetLogLevel(-1)
models = Path(sys.prefix).parent
vosk = Model(str(models / "mandarin"))
sense = onnx.OfflineRecognizer.from_sense_voice(
    model=str(models / "sense-voice" / "model.int8.onnx"),
    tokens=str(models / "sense-voice" / "tokens.txt"),
    language="zh", use_itn=False, num_threads=2,
)


# In the same steps as listen.py takes the model's own speech.
def by_vosk(pcm):
    recognizer = KaldiRecognizer(vosk, 16000)
    heard = [json.loads(recognizer.Result())["text"]
             for start in range(0, len(pcm), 8000)
             if recognizer.AcceptWaveform(pcm[start:start + 8000])]
    return "\n".join([*heard, json.loads(recognizer.FinalResult())["text"]])


def by_sense_voice(pcm):
    stream = sense.create_stream()
    stream.accept_waveform(16000, numpy.frombuffer(pcm, "<i2").astype("f4") / 32768)
    sense.decode_stream(stream)
    return stream.result.text


for line in sys.stdin:
    request = json.loads(line)
    audio = base64.b64decode(request["pcm"])
    if request["rate"] != 16000:
        audio, _ = audioop.ratecv(audio, 2, 1, request["rate"], 16000, None)
    vosk_text = "" if request.get("only") == "sense" else by_vosk(audio)
    print(json.dumps([vosk_text, by_sense_voice(audio)]), flush=True)
