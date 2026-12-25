"""Offline Mandarin recognition of one returned RTP turn. Private pipe only."""
import audioop
import json
import sys
from pathlib import Path

from vosk import KaldiRecognizer, Model, SetLogLevel

SetLogLevel(-1)
recognizer = KaldiRecognizer(Model(str(Path(sys.prefix).parent / "mandarin")), 16000)
state = None
while chunk := sys.stdin.buffer.read(4000):
    samples, state = audioop.ratecv(chunk, 2, 1, 8000, 16000, state)
    if recognizer.AcceptWaveform(samples):
        print(json.loads(recognizer.Result())["text"])
print(json.loads(recognizer.FinalResult())["text"])
