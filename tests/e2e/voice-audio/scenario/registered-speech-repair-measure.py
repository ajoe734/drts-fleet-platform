"""Measure a clean checkout's fixed caller plan, or re-listen to all retained WAVs.

The judge lives in speech-eligibility.mjs. No grants, provider, network or calls.
Python 3.12 and the pinned offline tools of speech-eligibility-measure.py only.
"""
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
import warnings

HERE = Path(__file__).resolve().parent
REPAIR = HERE / "registered-speech-repair.mjs"
spec = importlib.util.spec_from_file_location("speech", HERE / "speech-eligibility-measure.py")
speech = importlib.util.module_from_spec(spec)
spec.loader.exec_module(speech)


def clean_revision():
    def git(*args):
        return subprocess.check_output(
            ["git", *args], cwd=speech.REPO, text=True, timeout=60
        ).strip()

    revision = git("rev-parse", "HEAD")
    if git("status", "--porcelain"):
        raise SystemExit("dirty_source")
    return revision


def reserve(directory):
    # Includes room for the temporary, uncompressed Paraformer and wheel.
    if min(shutil.disk_usage(path).free for path in (directory, "/")) < 21 * 1024**3:
        raise SystemExit("less than 20 GiB plus scratch space free")


def record_one(options, recognisers, work, plan, item, revision):
    row = item["record"]
    name = row["attempt_id"]
    if row["origin"] == "corpus":
        wav = speech.CORPUS / item["original"]["location"]
        speech.pin(wav, item["original"]["sha256"])
    else:
        wav = options.out / f"{name}.wav"
        for file, expected in row["synthesis"].get("rule_files", {}).items():
            speech.pin(options.kokoro / file, expected)
        speech.synthesise(options, {**row, "script": item["script"]}, wav)
    ulaw = (work if row["origin"] == "corpus" else options.out) / f"{name}.ulaw"
    subprocess.run(
        ["node", speech.CORPUS / "wav.mjs", wav, ulaw], check=True, timeout=60
    )
    if row["origin"] == "corpus":
        speech.pin(ulaw, item["transcoded"]["sha256"])
    heard, complete = speech.measure(
        recognisers, ulaw.read_bytes(), {**item, "rules": plan["rules"]}, full=True
    )
    if not complete:
        raise SystemExit(f"incomplete:{name}")
    record = {
        **row,
        "source_commit": revision,
        "evidence_kind": "offline_two_recognizers",
        "wav_sha256": speech.digest(wav),
        "pcmu_sha256": speech.digest(ulaw),
        "stopped_early": False,
        "measurements": heard,
    }
    with (options.out / f"{name}.json").open("x", encoding="utf-8") as file:
        json.dump(record, file, ensure_ascii=False, indent=2)
        file.write("\n")
    print(name, {k: len(v) for k, v in heard.items()}, flush=True)


def check_originals(directory, plan):
    # Before generating a single take, reproduce the failure with today's clips.
    result = subprocess.run(
        ["node", HERE / "speech-eligibility.mjs", "--records", directory,
         "--require-eligible"], timeout=90, capture_output=True, text=True,
    )
    print(result.stdout, flush=True)
    if result.returncode != 2:
        raise SystemExit(f"unexpected_baseline:{result.returncode}:{result.stderr}")
    gaps = {line.split("\t")[0] for line in result.stdout.splitlines() if "\tgap\t" in line}
    if (gaps != {item["turn"]["turn_id"] for item in plan["candidates"]}
            or "utt_g01_01\tregistered_clip_eligible\t" not in result.stdout):
        raise SystemExit("baseline_changed")


def main():
    cache = Path.home() / ".cache/drts-voice-001"
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--out", type=Path, help="new private evidence directory")
    mode.add_argument("--replay", type=Path, help="existing record directory")
    parser.add_argument("--cli", type=Path, required=True)
    parser.add_argument("--wheel", type=Path, required=True)
    parser.add_argument("--paraformer", type=Path, required=True)
    parser.add_argument("--kokoro", type=Path, default=cache / "kokoro-multi-lang-v1_1")
    parser.add_argument("--sense-voice", type=Path, default=cache / "sense-voice")
    options = parser.parse_args()
    for name, path in vars(options).items():
        if path is not None:
            setattr(options, name, path.resolve())
    os.umask(0o077)
    os.environ.update(OPENBLAS_NUM_THREADS="1", OMP_NUM_THREADS="1")
    warnings.simplefilter("ignore", DeprecationWarning)
    signal.signal(signal.SIGTERM, lambda number, _: sys.exit(128 + number))
    revision = clean_revision()
    directory = options.out or options.replay
    reserve(directory.parent)
    plan = json.loads(subprocess.check_output(["node", REPAIR, "--plan"], timeout=90))
    print("checkout", revision, "plan", speech.digest(REPAIR), flush=True)
    speech.pin(options.wheel, plan["runtime"].split()[-1])
    for file, expected in speech.PINS.items():
        speech.pin((options.cli if "/" in file else options.kokoro) / file, expected)
    if options.out:
        directory.mkdir(mode=0o700)
    manifest = json.loads((speech.CORPUS / "manifest.json").read_bytes())["utterances"]
    with tempfile.TemporaryDirectory(dir=directory.parent, prefix="asr-") as tmp:
        work = Path(tmp)
        recognisers = speech.load_recognisers(options, plan["engines"], work)
        for group in ("originals", "candidates"):
            for item in plan[group]:
                reserve(directory)
                if options.replay:
                    path = directory / (item["record"]["attempt_id"] + ".json")
                    row = json.loads(path.read_bytes())
                    if any(row.get(k) != v for k, v in item["record"].items()):
                        raise SystemExit(f"unexpected_record:{path.name}")
                    if group == "candidates":
                        speech.pin(path.with_suffix(".ulaw"), row["pcmu_sha256"])
                    if not speech.replay(recognisers, manifest, path, work):
                        raise SystemExit("transcript_mismatch")
                else:
                    record_one(options, recognisers, work, plan, item, revision)
            if options.out and group == "originals":
                check_originals(directory, plan)


if __name__ == "__main__":
    main()
