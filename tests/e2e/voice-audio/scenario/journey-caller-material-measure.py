"""Records what two offline recognisers hear in new clips of the 20 journey turns.

It reuses speech-eligibility-measure.py for the pinned tools, the synthesis and
the 11 positions. A record always has all 22 texts. It gives no verdict:
journey-caller-material.mjs judges the raw text. No network, call, provider or
corpus write, and the model folder is never changed.

A plan is a JSON list of {"label", "turn_id", "voice", "args", "lexicon"}. A
label ends with the number of the take, for example "pause.2". Each lexicon
entry is {"word", "from", "phonemes"}. "from" says where the sounds come from,
and the phonemes have to be exactly those: "|" is the model's own pause,
"重复:1" the first syllable of that word in the pinned lexicon, "en:o" an
English entry, and any other text is read from the pinned lexicon.
"""
import argparse
import importlib.util
import json
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import warnings
from pathlib import Path

HERE = Path(__file__).resolve().parent
JUDGE = HERE / "journey-caller-material.mjs"
MODEL_FILES = (
    "model.onnx", "voices.bin", "tokens.txt", "espeak-ng-data",
    "lexicon-us-en.txt", "lexicon-zh.txt",
)


def load_shared():
    spec = importlib.util.spec_from_file_location(
        "speech_eligibility_measure", HERE / "speech-eligibility-measure.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def describe(attempt):
    keys = ("turn_id", "voice", "args", "lexicon")
    return json.loads(subprocess.run(
        ["node", JUDGE, "--describe", json.dumps({key: attempt[key] for key in keys})],
        check=True, capture_output=True, text=True, timeout=60,
    ).stdout)


class Lexicon:
    """The readings of the pinned model files, longest word first."""

    def __init__(self, folder):
        self.words = {}
        self.english = {}
        for name, words in (("lexicon-zh.txt", self.words), ("lexicon-us-en.txt", self.english)):
            with open(folder / name, encoding="utf-8") as file:
                for line in file:
                    word, *phonemes = line.split()
                    words.setdefault(word, " ".join(phonemes))

    def read(self, text):
        phonemes, at = [], 0
        while at < len(text):
            for size in range(min(10, len(text) - at), 0, -1):
                if text[at:at + size] in self.words:
                    phonemes.append(self.words[text[at:at + size]])
                    at += size
                    break
            else:
                raise SystemExit(f"lexicon_word_unknown: {text[at]}")
        return " ".join(phonemes)

    def part(self, source):
        if source == "|":
            return ","
        if source.startswith("en:"):
            return self.english[source[3:]]
        word, _, number = source.partition(":")
        if not number:
            return self.read(word)
        # A Mandarin syllable ends with its tone number.
        return re.findall(r"[^0-9]+[1-5]", self.words[word])[int(number) - 1].strip()

    def check(self, entries):
        for entry in entries:
            built = " ".join(self.part(source) for source in entry["from"])
            if built != entry["phonemes"]:
                raise SystemExit(f"lexicon_phonemes_mismatch: {entry['word']}: {built}")


def model_with(folder, plan, target):
    """The pinned model files with this attempt's extra words next to them."""
    target.mkdir()
    for name in MODEL_FILES + tuple(plan["synthesis"].get("rule_files", {})):
        (target / name).symlink_to(folder / name)
    for name in plan["synthesis"].get("lexicon_files", {}):
        (target / name).write_text(plan["lexicon_text"], encoding="utf-8")
    return target


def transcode(shared, wav, ulaw):
    subprocess.run(["node", shared.CORPUS / "wav.mjs", wav, ulaw], check=True, timeout=60)


def replay(shared, recognisers, file, work):
    """True when the kept WAV still gives the kept PCMU and the same 22 texts."""
    record = json.loads(file.read_text(encoding="utf-8"))
    plan = describe(record)
    if record["criterion_sha256"] != plan["criterion_sha256"]:
        raise SystemExit(f"criterion_mismatch: {file}")
    wav, ulaw = file.with_suffix(".wav"), work / "replay.ulaw"
    shared.pin(wav, record["wav_sha256"])
    shared.pin(file.with_suffix(".ulaw"), record["pcmu_sha256"])
    ulaw.unlink(missing_ok=True)
    transcode(shared, wav, ulaw)
    shared.pin(ulaw, record["pcmu_sha256"])
    heard, _ = shared.measure(recognisers, ulaw.read_bytes(), plan, True)
    same = heard == record["measurements"]
    print(record["attempt_id"], "same" if same else "DIFFERENT", flush=True)
    return same


def main():
    cache = Path.home() / ".cache/drts-voice-001"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("files", nargs="*", type=Path, help="records, with --replay")
    parser.add_argument("--plan", type=Path)
    parser.add_argument("--out", type=Path, help="folder for new records")
    parser.add_argument("--drop-hopeless", action="store_true",
                        help="keep no record once a clip cannot reach the threshold")
    parser.add_argument("--replay", action="store_true")
    parser.add_argument("--cli", type=Path, required=True, help="unpacked sherpa-onnx 2.0.4")
    parser.add_argument("--wheel", type=Path, required=True, help="sherpa-onnx 2.0.4 wheel")
    parser.add_argument("--paraformer", type=Path, required=True)
    parser.add_argument("--kokoro", type=Path, default=cache / "kokoro-multi-lang-v1_1")
    parser.add_argument("--sense-voice", type=Path, default=cache / "sense-voice")
    options = parser.parse_args()
    if options.replay == bool(options.plan and options.out) or options.replay != bool(options.files):
        parser.error("give either --plan with --out, or --replay with records")
    for name in ("cli", "wheel", "paraformer", "kokoro", "sense_voice"):
        setattr(options, name, getattr(options, name).resolve())
    warnings.simplefilter("ignore", DeprecationWarning)
    shared = load_shared()
    if shutil.disk_usage(options.out or HERE).free < 20 * 1024**3:
        raise SystemExit("less than 20 GiB free")
    commit = subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=shared.REPO, text=True
    ).strip()

    # A stopped run must not leave the unpacked model behind.
    signal.signal(signal.SIGTERM, lambda number, _: sys.exit(128 + number))
    with tempfile.TemporaryDirectory(prefix="journey-caller-") as folder:
        work = Path(folder)
        first = shared.describe("utt_b01_01")
        shared.pin(options.wheel, first["runtime"].rsplit(" ", 1)[1])
        for name, expected in shared.PINS.items():
            shared.pin((options.cli if "/" in name else options.kokoro) / name, expected)
        recognisers = shared.load_recognisers(options, first["engines"], work)
        if options.replay:
            same = [replay(shared, recognisers, file, work) for file in options.files]
            raise SystemExit(0 if all(same) else 1)
        lexicon = Lexicon(options.kokoro)
        pinned = options.kokoro
        for number, attempt in enumerate(json.loads(options.plan.read_text(encoding="utf-8"))):
            lexicon.check(attempt["lexicon"])
            plan = describe(attempt)
            name = f"{attempt['turn_id']}.v{attempt['voice']}.{attempt['label']}"
            if (options.out / f"{name}.json").exists():
                print(name, "kept", flush=True)
                continue
            for file, expected in plan["synthesis"].get("rule_files", {}).items():
                shared.pin(pinned / file, expected)
            options.kokoro = model_with(pinned, plan, work / f"model-{number}")
            wav, ulaw = work / f"{number}.wav", work / f"{number}.ulaw"
            shared.synthesise(options, plan, wav)
            transcode(shared, wav, ulaw)
            heard, complete = shared.measure(
                recognisers, ulaw.read_bytes(), plan, not options.drop_hopeless
            )
            if not complete:
                print(name, "dropped", heard["Paraformer"][-1]["text"], flush=True)
                continue
            record = {
                "attempt_id": name,
                "evidence_kind": "offline_two_recognizers",
                **{key: attempt[key] for key in ("turn_id", "voice", "args", "lexicon")},
                "case_id": plan["case_id"],
                "line_approved": plan["line_approved"],
                "input_sha256": plan["input_sha256"],
                "criterion_sha256": plan["criterion_sha256"],
                "source_commit": commit,
                "synthesis": plan["synthesis"],
                "wav_sha256": shared.digest(wav),
                "pcmu_sha256": shared.digest(ulaw),
                "measurements": heard,
            }
            # Kokoro never renders the same clip twice, so the file is the original.
            shutil.copyfile(wav, options.out / f"{name}.wav")
            shutil.copyfile(ulaw, options.out / f"{name}.ulaw")
            with open(options.out / f"{name}.json", "x", encoding="utf-8") as file:
                json.dump(record, file, ensure_ascii=False, indent=2)
                file.write("\n")
            print(name, {key: runs[5]["text"] for key, runs in heard.items()}, flush=True)


if __name__ == "__main__":
    main()
