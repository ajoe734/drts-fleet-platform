"""Offline only. Keep every WAV, PCMU and both complete ASR grids, including failures."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("speech", HERE / "speech-eligibility-measure.py")
speech = importlib.util.module_from_spec(spec)
spec.loader.exec_module(speech)


def check_space():
    if shutil.disk_usage("/").free < 20 * 1024**3:
        raise SystemExit("less than 20 GiB free")


def synthesis_options(options, plan, work):
    """Run the recorded relative command without writing to the shared model."""
    if "lexicon" not in plan:
        return options
    record = plan["record"]
    folder = work / record["attempt_id"]
    folder.mkdir()
    for asset in ("model.onnx", "voices.bin", "tokens.txt", "espeak-ng-data",
                  "lexicon-us-en.txt", "lexicon-zh.txt"):
        (folder / asset).symlink_to(options.kokoro / asset)
    [(name, digest)] = record["synthesis"]["lexicon_files"].items()
    path = folder / name
    path.write_bytes(plan["lexicon"].encode("utf-8"))
    speech.pin(path, digest)
    return argparse.Namespace(**{**vars(options), "kokoro": folder})


def render(options, plan, work, engines, commit):
    check_space()
    record = plan["record"]
    name = record["attempt_id"]
    wav = options.directory / (name + ".wav")
    ulaw = options.directory / (name + ".ulaw")
    output = options.directory / (name + ".json")
    if options.replay:
        saved = json.loads(output.read_bytes())
        speech.pin(wav, saved["wav_sha256"])
        speech.pin(ulaw, saved["pcmu_sha256"])
    else:
        if any(os.path.lexists(path) for path in (wav, ulaw, output)):
            raise SystemExit(f"take_already_exists: {name}")
        for file, digest in record["synthesis"].get("rule_files", {}).items():
            speech.pin(options.kokoro / file, digest)
        speech.synthesise(synthesis_options(options, plan, work),
                          {**record, "script": plan["script"]}, work / wav.name)
        # An interrupted attempt must never overwrite an earlier original.
        with wav.open("xb") as target:
            target.write((work / wav.name).read_bytes())
    converted = work / ulaw.name
    subprocess.run(["node", speech.CORPUS / "wav.mjs", wav, converted], check=True, timeout=60)
    if options.replay:
        speech.pin(converted, saved["pcmu_sha256"])
    else:
        with ulaw.open("xb") as target:
            target.write(converted.read_bytes())
    check_space()
    heard, complete = speech.measure(engines, converted.read_bytes(), plan, full=True)
    if not complete:
        raise SystemExit(f"incomplete: {name}")
    result = {
        **record,
        "source_commit": saved["source_commit"] if options.replay else commit,
        "wav_sha256": speech.digest(wav),
        "pcmu_sha256": speech.digest(ulaw),
        "measurements": heard,
    }
    if options.replay:
        if result != saved:
            raise SystemExit(f"replay_differs: {name}")
    else:
        with output.open("x", encoding="utf8") as target:
            json.dump(result, target, ensure_ascii=False, indent=2)
            target.write("\n")
    print(name, "same" if options.replay else "measured", speech.digest(output), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("attempts", nargs="*", help="turn:recipe:sid:take")
    parser.add_argument("--replay", action="store_true", help="recheck every JSON in directory")
    parser.add_argument("--tools", type=Path, required=True, help="sherpa CLI and wheel directory")
    parser.add_argument("--paraformer", type=Path, required=True)
    options = parser.parse_args()
    if bool(options.attempts) == options.replay:
        parser.error("give new attempts or --replay")
    options.directory = options.directory.resolve()
    if options.replay:
        for path in sorted(options.directory.glob("*.json")):
            row = json.loads(path.read_bytes())
            options.attempts.append(":".join(str(row[k]) for k in ("turn_id", "recipe", "voice", "take")))
    if not options.attempts or len(set(options.attempts)) != len(options.attempts):
        parser.error("empty or repeated attempts")
    cache = Path.home() / ".cache/drts-voice-001"
    options.cli = options.tools.resolve() / "cli/sherpa-onnx-v2.0.4-linux-x64-shared"
    options.wheel = options.tools.resolve() / "wheel.whl"
    options.kokoro = cache / "kokoro-multi-lang-v1_1"
    options.sense_voice = cache / "sense-voice"
    plans = json.loads(subprocess.check_output(
        ["node", HERE / "langgeo-caller-material.mjs", "--plan", *options.attempts], timeout=60,
    ))
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=HERE, text=True).strip()
    print("Linux VM offline", commit, sys.version, flush=True)
    os.umask(0o077)
    os.nice(max(0, 19 - os.nice(0)))
    for key in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS", "RAYON_NUM_THREADS"):
        os.environ[key] = "1"
    check_space()
    speech.pin(options.wheel, plans["recognizer_runtime"].split()[-1])
    for name, digest in speech.PINS.items():
        speech.pin((options.cli if "/" in name else options.kokoro) / name, digest)
    signal.signal(signal.SIGTERM, lambda number, _: sys.exit(128 + number))
    options.directory.mkdir(mode=0o700, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=options.directory) as tmp:
        work = Path(tmp)
        engines = speech.load_recognisers(options, plans["engines"], work)
        for plan in plans["plans"]:
            render(options, plan, work, engines, commit)


if __name__ == "__main__":
    main()
