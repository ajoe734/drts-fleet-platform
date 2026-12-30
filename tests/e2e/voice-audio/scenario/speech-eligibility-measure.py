"""Records what two offline recognisers hear in the 13 turns of
speech-eligibility-criteria.json. It gives no verdict: speech-eligibility.mjs
judges the raw text. No network, call, provider or corpus write.

Attempts are <turn>:clip for the registered recording, or
<turn>:<recipe>:<voice>:<take> to synthesise a new one. With --replay they are
finished record files: the kept audio is measured again and has to give the same
text at every position. See speech-eligibility.md for the files it needs.
"""
import argparse
import ctypes
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import warnings
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
CORPUS = REPO / "tests/fixtures/voice-audio-e2e"
PINS = {
    "bin/sherpa-onnx-offline-tts": "f00dd0dbf42773de2f275d719853a91cc274a4ba37bc1f2c6c5078f60003308f",
    "lib/libonnxruntime.so": "4b3607aebd1784b26b6f9b20e4bd974c7ab8287043e4d095cb7d2cb40b5e566e",
    "model.onnx": "99db0bc8fd0c5033d249fe922db16768b71b4a6b26cfd93d206fbf66c76efb5f",
    "voices.bin": "e64a5a581d8c2a350d848f51c3121657cd83aa07ed6109172177345874a7244c",
    "tokens.txt": "931ab2df2400cd65d580a22402024c2347ced8ae9ea300e545144b1aacc48e14",
    "lexicon-us-en.txt": "7daaab53a181be9885b853a8582bf1838186317e5dadacbcef9c426d6fa0da14",
    "lexicon-zh.txt": "fea060803db3e59193987f1a3436f56917bda09f3b3595b6588e46ae60cebf93",
}


def digest(path):
    with open(path, "rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def pin(path, expected):
    if digest(path) != expected:
        raise SystemExit(f"file_sha256_mismatch: {path}")


def describe(turn, *attempt):
    script = HERE / "speech-eligibility.mjs"
    output = subprocess.run(
        ["node", script, "--describe", turn, *attempt],
        check=True, capture_output=True, text=True, timeout=60,
    ).stdout
    return json.loads(output)


def load_recognisers(options, engines, work):
    with zipfile.ZipFile(options.wheel) as wheel:
        for name in wheel.namelist():
            if name.startswith(("sherpa_onnx/", "sherpa_onnx.libs/")):
                wheel.extract(name, work)
    sys.path.insert(0, str(work))
    # The wheel links against this library and does not ship it.
    ctypes.CDLL(str(options.cli / "lib/libonnxruntime.so"), ctypes.RTLD_GLOBAL)
    import sherpa_onnx

    paraformer = options.paraformer / "model.int8.onnx"
    packed = paraformer.with_suffix(".onnx.zst")
    if packed.exists():
        paraformer = work / "paraformer.onnx"
        with open(paraformer, "xb") as target:
            subprocess.run(["zstd", "-qdc", packed], stdout=target, check=True, timeout=60)
    sense = options.sense_voice / "model.int8.onnx"
    for name, model, folder in (
        ("SenseVoice", sense, options.sense_voice),
        ("Paraformer", paraformer, options.paraformer),
    ):
        pin(model, engines[name]["model_sha256"])
        pin(folder / "tokens.txt", engines[name]["tokens_sha256"])
    recogniser = sherpa_onnx.OfflineRecognizer
    return {
        # Paraformer is faster, so a hopeless clip is dropped there first.
        "Paraformer": recogniser.from_paraformer(
            paraformer=str(paraformer),
            tokens=str(options.paraformer / "tokens.txt"), num_threads=1,
        ),
        "SenseVoice": recogniser.from_sense_voice(
            model=str(sense), tokens=str(options.sense_voice / "tokens.txt"),
            language="zh", use_itn=False, num_threads=1,
        ),
    }


def synthesise(options, plan, wav):
    command = plan["synthesis"]["command"].split()
    assert command[0] == "sherpa-onnx-offline-tts"
    assert command[-2:] == ["--output-filename=<output.wav>", "<script>"]
    subprocess.run(
        [options.cli / "bin/sherpa-onnx-offline-tts", *command[1:-2],
         f"--output-filename={wav}", plan["script"]],
        cwd=options.kokoro, check=True, capture_output=True, timeout=300,
        env={**os.environ, "LD_LIBRARY_PATH": str(options.cli / "lib")},
    )


def hear(recogniser, pcm, position):
    import numpy

    silence = bytes(32 * position)
    stream = recogniser.create_stream()
    samples = numpy.frombuffer(silence + pcm + silence, "<i2").astype("f4") / 32768
    stream.accept_waveform(16000, samples)
    recogniser.decode_stream(stream)
    return stream.result.text


def measure(recognisers, ulaw, plan, full):
    import audioop
    from opencc import OpenCC

    simplify = OpenCC("t2s").convert
    clean = lambda text: re.sub(r"\W", "", simplify(text))
    script, terms = clean(plan["script"]), plan["turn"]["required_terms"]
    positions = plan["rules"]["positions_ms"]
    allowed = len(positions) - plan["rules"]["minimum_positions"]
    pcm, _ = audioop.ratecv(audioop.ulaw2lin(ulaw, 2), 2, 1, 8000, 16000, None)
    heard = {name: [] for name in recognisers}
    for name, recogniser in recognisers.items():
        failed = 0
        for position in positions:
            text = hear(recogniser, pcm, position)
            heard[name].append({"position_ms": position, "text": text})
            text = clean(text)
            # Only decides when to stop. The judge has more ways to refuse.
            failed += (
                text != script if terms is None
                else not all(clean(term) in text for term in terms)
            )
            if failed > allowed and not full:
                return heard, name == list(recognisers)[-1] and position == positions[-1]
    return heard, True


def replay(recognisers, manifest, record_file, work):
    """True when the recording behind a record still sounds the same."""
    record = json.loads(Path(record_file).read_text(encoding="utf-8"))
    plan = describe(record["turn_id"])
    if record["criterion_sha256"] != plan["criterion_sha256"]:
        raise SystemExit(f"criterion_mismatch: {record_file}")
    wav = Path(record_file).with_suffix(".wav")
    if record["origin"] == "corpus":
        wav = next((CORPUS / entry["original"]["location"] for entry in manifest
                    if entry["transcoded"]["sha256"] == record["pcmu_sha256"]), wav)
    if not wav.exists():
        raise SystemExit(f"audio_not_kept: {record_file}")
    pin(wav, record["wav_sha256"])
    ulaw = work / "replay.ulaw"
    ulaw.unlink(missing_ok=True)
    subprocess.run(["node", CORPUS / "wav.mjs", wav, ulaw], check=True, timeout=60)
    pin(ulaw, record["pcmu_sha256"])
    heard, _ = measure(recognisers, ulaw.read_bytes(), plan, True)
    same = heard == record["measurements"]
    print(record["attempt_id"], "same" if same else "DIFFERENT", flush=True)
    return same


def main():
    cache = Path.home() / ".cache/drts-voice-001"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("attempts", nargs="+")
    parser.add_argument("--out", type=Path, help="directory for new records")
    parser.add_argument("--replay", action="store_true")
    parser.add_argument("--full", action="store_true", help="measure every position")
    parser.add_argument("--cli", type=Path, required=True, help="unpacked sherpa-onnx 2.0.4")
    parser.add_argument("--wheel", type=Path, required=True, help="sherpa-onnx 2.0.4 wheel")
    parser.add_argument("--paraformer", type=Path, required=True)
    parser.add_argument("--kokoro", type=Path, default=cache / "kokoro-multi-lang-v1_1")
    parser.add_argument("--sense-voice", type=Path, default=cache / "sense-voice")
    options = parser.parse_args()
    if options.replay == (options.out is not None):
        parser.error("give either --out or --replay")
    options.out = options.out or Path.cwd()
    for name in ("out", "cli", "wheel", "paraformer", "kokoro", "sense_voice"):
        setattr(options, name, getattr(options, name).resolve())
    warnings.simplefilter("ignore", DeprecationWarning)
    if shutil.disk_usage(options.out).free < 20 * 1024**3:
        raise SystemExit("less than 20 GiB free")
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO, text=True).strip()
    manifest = json.loads((CORPUS / "manifest.json").read_text())["utterances"]

    # A stopped run must not leave the unpacked model behind.
    signal.signal(signal.SIGTERM, lambda number, _: sys.exit(128 + number))
    with tempfile.TemporaryDirectory(prefix="speech-eligibility-") as folder:
        work = Path(folder)
        first = describe("utt_b01_01")
        pin(options.wheel, first["runtime"].rsplit(" ", 1)[1])
        for name, expected in PINS.items():
            pin((options.cli if "/" in name else options.kokoro) / name, expected)
        recognisers = load_recognisers(options, first["engines"], work)
        if options.replay:
            same = [replay(recognisers, manifest, file, work) for file in options.attempts]
            raise SystemExit(0 if all(same) else 1)
        for number, attempt in enumerate(options.attempts):
            turn, recipe, *rest = attempt.split(":")
            clip = recipe == "clip"
            voice, take = (None, None) if clip else (int(rest[0]), int(rest[1]))
            name = f"{turn}.clip" if clip else f"{turn}.{recipe}.v{voice}.{take}"
            plan = describe(turn) if clip else describe(turn, recipe, str(voice))
            wav, ulaw = work / f"{number}.wav", work / f"{number}.ulaw"
            if clip:
                seed = next(entry for entry in manifest
                            if entry["turn_id"] == turn and entry["source_type"] == "synthetic_tts")
                shutil.copyfile(CORPUS / seed["original"]["location"], wav)
                name += "." + seed["transcoded"]["sha256"][:8]
            else:
                for file, expected in plan["synthesis"].get("rule_files", {}).items():
                    pin(options.kokoro / file, expected)
                synthesise(options, plan, wav)
            subprocess.run(["node", CORPUS / "wav.mjs", wav, ulaw], check=True, timeout=60)
            if clip:
                pin(ulaw, seed["transcoded"]["sha256"])
            heard, complete = measure(recognisers, ulaw.read_bytes(), plan, options.full or clip)
            record = {
                "attempt_id": name,
                "evidence_kind": "offline_two_recognizers",
                "origin": "corpus" if clip else "candidate",
                "turn_id": turn,
                "case_id": plan["case_id"],
                "input_sha256": plan["input_sha256"],
                "criterion_sha256": plan["criterion_sha256"],
                "source_commit": commit,
                "recipe": None if clip else recipe,
                "voice": voice,
                "take": take,
                "synthesis": plan["synthesis"],
                "wav_sha256": digest(wav),
                "pcmu_sha256": digest(ulaw),
                "stopped_early": not complete,
                "measurements": heard,
            }
            # Kokoro never renders the same clip twice, so keep a full one.
            if complete and not clip:
                shutil.copyfile(wav, options.out / f"{name}.wav")
                shutil.copyfile(ulaw, options.out / f"{name}.ulaw")
            with open(options.out / f"{name}.json", "x", encoding="utf-8") as file:
                json.dump(record, file, ensure_ascii=False, indent=2)
                file.write("\n")
            print(name, {key: len(runs) for key, runs in heard.items()}, flush=True)


if __name__ == "__main__":
    main()
