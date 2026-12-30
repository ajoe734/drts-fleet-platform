"""Records what two offline recognisers hear for the 3 scoped trigger roles of
VCS-INTEGRATION-001-DEV-12: VA-R03/main, VA-R06/requestFirst, and
VA-R06/requestSecond. It gives no verdict: integration-trigger-material.mjs
judges the raw text. No network, call, provider, or shared manifest write.

Attempts are <role_key>:<recipe>:<voice>:<take>.
With --replay they are finished record files: the kept WAV is re-transcoded to
PCMU and measured again at all 22 positions, and every position text must match.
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
MIN_FREE_MEM_MIB = 4096
MIN_FREE_DISK_BYTES = 20 * 1024**3


def nearest_existing_ancestor(path):
    current = Path(path).resolve()
    while not current.exists():
        parent = current.parent
        if parent == current:
            break
        current = parent
    return current


def check_disk_space(path):
    if shutil.disk_usage(nearest_existing_ancestor(path)).free < MIN_FREE_DISK_BYTES:
        raise SystemExit("less than 20 GiB free")


def ensure_no_existing_outputs(out_dir, name):
    out_path = Path(out_dir)
    for ext in ("json", "wav", "ulaw"):
        candidate = out_path / f"{name}.{ext}"
        if candidate.exists() or candidate.is_symlink():
            raise SystemExit(f"output_already_exists: {candidate}")


def write_attempt_outputs(out_dir, name, record, wav, ulaw, keep_audio):
    out_path = Path(out_dir)
    ensure_no_existing_outputs(out_path, name)
    created = []
    try:
        if keep_audio:
            for src, ext in ((wav, "wav"), (ulaw, "ulaw")):
                dest = out_path / f"{name}.{ext}"
                with open(src, "rb") as source, open(dest, "xb") as target:
                    created.append(dest)
                    shutil.copyfileobj(source, target)
        json_path = out_path / f"{name}.json"
        with open(json_path, "x", encoding="utf-8") as file:
            created.append(json_path)
            json.dump(record, file, ensure_ascii=False, indent=2)
            file.write("\n")
    except FileExistsError as error:
        for path in created:
            path.unlink(missing_ok=True)
        raise SystemExit(f"output_already_exists: {error.filename}") from error
    except BaseException:
        for path in created:
            path.unlink(missing_ok=True)
        raise


def check_mem_available():
    meminfo = Path("/proc/meminfo").read_text(encoding="utf-8")
    match = re.search(r"MemAvailable:\s+(\d+)", meminfo)
    if match:
        free_mem_mib = int(match.group(1)) // 1024
        if free_mem_mib < MIN_FREE_MEM_MIB:
            raise SystemExit(f"insufficient_mem_available_mib: {free_mem_mib}")


def default_cache_root():
    home_cache = Path.home() / ".cache/drts-voice-001"
    if home_cache.exists():
        return home_cache
    return Path("/home/lupin/.cache/drts-voice-001")


def digest(path):
    with open(path, "rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def sha256_text(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def pin(path, expected):
    if digest(path) != expected:
        raise SystemExit(f"file_sha256_mismatch: {path}")


def describe(role_key, recipe, voice):
    script = HERE / "integration-trigger-material.mjs"
    output = subprocess.run(
        ["node", script, "--describe", role_key, recipe, str(voice)],
        check=True,
        capture_output=True,
        text=True,
        timeout=60,
    ).stdout
    return json.loads(output)


def load_recognisers(options, engines, work):
    with zipfile.ZipFile(options.wheel) as wheel:
        for name in wheel.namelist():
            if name.startswith(("sherpa_onnx/", "sherpa_onnx.libs/")):
                wheel.extract(name, work)
    sys.path.insert(0, str(work))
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
        "Paraformer": recogniser.from_paraformer(
            paraformer=str(paraformer),
            tokens=str(options.paraformer / "tokens.txt"),
            num_threads=1,
        ),
        "SenseVoice": recogniser.from_sense_voice(
            model=str(sense),
            tokens=str(options.sense_voice / "tokens.txt"),
            language="zh",
            use_itn=False,
            num_threads=1,
        ),
    }


def parse_tts_params(synthesis):
    length_scale = 1.0
    silence_scale = 0.2
    for arg in synthesis["extra_args"]:
        if arg.startswith("--kokoro-length-scale="):
            length_scale = float(arg.split("=", 1)[1])
        elif arg.startswith("--tts-silence-scale="):
            silence_scale = float(arg.split("=", 1)[1])
        else:
            raise SystemExit(f"unsupported_extra_arg: {arg}")
    return length_scale, silence_scale


def load_tts(options, synthesis, work):
    import sherpa_onnx

    lexicon_paths = [
        str(options.kokoro / "lexicon-us-en.txt"),
        str(options.kokoro / "lexicon-zh.txt"),
    ]
    if synthesis["lexicon_file"]:
        content = synthesis["lexicon_content"]
        if sha256_text(content) != synthesis["lexicon_sha256"]:
            raise SystemExit(f"lexicon_sha256_mismatch: {synthesis['lexicon_file']}")
        lex_path = work / synthesis["lexicon_file"]
        lex_path.write_text(content, encoding="utf-8")
        pin(lex_path, synthesis["lexicon_sha256"])
        lexicon_paths.append(str(lex_path))
    length_scale, silence_scale = parse_tts_params(synthesis)
    config = sherpa_onnx.OfflineTtsConfig(
        model=sherpa_onnx.OfflineTtsModelConfig(
            num_threads=1,
            kokoro=sherpa_onnx.OfflineTtsKokoroModelConfig(
                model=str(options.kokoro / "model.onnx"),
                voices=str(options.kokoro / "voices.bin"),
                tokens=str(options.kokoro / "tokens.txt"),
                data_dir=str(options.kokoro / "espeak-ng-data"),
                lexicon=",".join(lexicon_paths),
                length_scale=length_scale,
            ),
        ),
        silence_scale=silence_scale,
    )
    return sherpa_onnx.OfflineTts(config)


def synthesise_python(tts_model, plan, wav):
    import wave
    import numpy as np

    audio = tts_model.generate(
        plan["synthesis_text"], sid=plan["synthesis"]["voice"], speed=1.0
    )
    pcm = (np.clip(np.asarray(audio.samples), -0.9999, 0.9999) * 32767).astype("<i2")
    with wave.open(str(wav), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(audio.sample_rate)
        handle.writeframes(pcm.tobytes())


def synthesise(options, plan, wav, work):
    synthesis = plan["synthesis"]
    lexicon_paths = [
        str(options.kokoro / "lexicon-us-en.txt"),
        str(options.kokoro / "lexicon-zh.txt"),
    ]
    if synthesis["lexicon_file"]:
        content = synthesis["lexicon_content"]
        if sha256_text(content) != synthesis["lexicon_sha256"]:
            raise SystemExit(f"lexicon_sha256_mismatch: {synthesis['lexicon_file']}")
        lex_path = work / synthesis["lexicon_file"]
        lex_path.write_text(content, encoding="utf-8")
        pin(lex_path, synthesis["lexicon_sha256"])
        lexicon_paths.append(str(lex_path))

    cmd = [
        str(options.cli / "bin/sherpa-onnx-offline-tts"),
        "--kokoro-model=model.onnx",
        "--kokoro-voices=voices.bin",
        "--kokoro-tokens=tokens.txt",
        "--kokoro-data-dir=espeak-ng-data",
        f"--kokoro-lexicon={','.join(lexicon_paths)}",
        *synthesis["extra_args"],
        "--num-threads=1",
        f"--sid={synthesis['voice']}",
        f"--output-filename={wav}",
        plan["synthesis_text"],
    ]
    subprocess.run(
        cmd,
        cwd=options.kokoro,
        check=True,
        capture_output=True,
        timeout=180,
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
    terms = [clean(term) for term in plan["required_terms"]]
    positions = plan["rules"]["positions_ms"]
    allowed = len(positions) - plan["rules"]["minimum_positions"]
    pcm, _ = audioop.ratecv(audioop.ulaw2lin(ulaw, 2), 2, 1, 8000, 16000, None)
    last_recogniser = list(recognisers)[-1]
    last_position = positions[-1]
    heard = {name: [] for name in recognisers}
    for name, recogniser in recognisers.items():
        failed = 0
        for position in positions:
            text = hear(recogniser, pcm, position)
            heard[name].append({"position_ms": position, "text": text})
            norm = clean(text)
            idx = 0
            ok = True
            for term in terms:
                found = norm.find(term, idx)
                if found < 0:
                    ok = False
                    break
                idx = found + len(term)
            # Only decides when to stop early. The JS judge enforces full rules.
            failed += 0 if ok else 1
            if failed > allowed and not full:
                return heard, name == last_recogniser and position == last_position
    return heard, True


def replay(recognisers, record_file, work):
    record = json.loads(Path(record_file).read_text(encoding="utf-8"))
    plan = describe(record["role_key"], record["recipe"], record["voice"])
    if record["criterion_sha256"] != plan["criterion_sha256"]:
        raise SystemExit(f"criterion_mismatch: {record_file}")
    if record["synthesis"] != plan["synthesis"]:
        raise SystemExit(f"synthesis_mismatch: {record_file}")
    wav = Path(record_file).with_suffix(".wav")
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


def safe_attempt_name(role_key, recipe, voice, take):
    return f"{role_key.replace('/', '-')}.{recipe}.v{voice}.{take}"


def main():
    cache = default_cache_root()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("attempts", nargs="+")
    parser.add_argument("--out", type=Path, help="directory for new records")
    parser.add_argument("--replay", action="store_true")
    parser.add_argument("--full", action="store_true", help="measure every position")
    parser.add_argument(
        "--keep-audio",
        action="store_true",
        help="keep WAV and PCMU even if early-stopped",
    )
    parser.add_argument(
        "--tts-mode",
        choices=("python", "cli"),
        default="python",
        help="reuse in-process sherpa_onnx.OfflineTts grouped by config (default) or spawn CLI",
    )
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
    check_disk_space(options.out)
    check_mem_available()
    if not options.replay:
        options.out.mkdir(parents=True, exist_ok=True)
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO, text=True).strip()

    signal.signal(signal.SIGTERM, lambda number, _: sys.exit(128 + number))
    with tempfile.TemporaryDirectory(prefix="integration-trigger-material-") as folder:
        work = Path(folder)
        sample_plan = describe("VA-R03/main", "simplified", 68)
        pin(options.wheel, sample_plan["runtime"].rsplit(" ", 1)[1])
        for name, expected in PINS.items():
            pin((options.cli if "/" in name else options.kokoro) / name, expected)
        recognisers = load_recognisers(options, sample_plan["engines"], work)
        if options.replay:
            same = [replay(recognisers, file, work) for file in options.attempts]
            raise SystemExit(0 if all(same) else 1)

        # Describe all attempts upfront, reject duplicates/existing outputs, and group by TTS config.
        planned = []
        seen_names = set()
        for number, attempt in enumerate(options.attempts):
            role_key, recipe, voice_s, take_s = attempt.split(":")
            voice, take = int(voice_s), int(take_s)
            name = safe_attempt_name(role_key, recipe, voice, take)
            if name in seen_names:
                raise SystemExit(f"duplicate_attempt_name: {name}")
            seen_names.add(name)
            ensure_no_existing_outputs(options.out, name)
            plan = describe(role_key, recipe, voice)
            group_key = (
                plan["synthesis"]["lexicon_file"],
                tuple(plan["synthesis"]["extra_args"]),
            )
            planned.append((number, role_key, recipe, voice, take, name, plan, group_key))

        groups = {}
        for item in planned:
            groups.setdefault(item[7], []).append(item)

        for group_key, items in groups.items():
            tts_model = None
            if options.tts_mode == "python":
                print(f"[load-tts] {group_key}", flush=True)
                tts_model = load_tts(options, items[0][6]["synthesis"], work)
            for number, role_key, recipe, voice, take, name, plan, _ in items:
                check_disk_space(options.out)
                ensure_no_existing_outputs(options.out, name)
                wav, ulaw = work / f"{number}.wav", work / f"{number}.ulaw"
                if options.tts_mode == "python":
                    synthesise_python(tts_model, plan, wav)
                else:
                    synthesise(options, plan, wav, work)
                subprocess.run(["node", CORPUS / "wav.mjs", wav, ulaw], check=True, timeout=60)
                size = ulaw.stat().st_size
                if size == 0 or size % 160 != 0:
                    raise SystemExit(f"pcmu_size_invalid: {name} ({size})")
                heard, complete = measure(recognisers, ulaw.read_bytes(), plan, options.full)
                record = {
                    "attempt_id": name,
                    "evidence_kind": "offline_two_recognizers",
                    "origin": "candidate",
                    "role_key": plan["role_key"],
                    "case_id": plan["case_id"],
                    "role": plan["role"],
                    "purpose": plan["purpose"],
                    "stage": plan["stage"],
                    "text_sha256": plan["text_sha256"],
                    "criterion_sha256": plan["criterion_sha256"],
                    "source_commit": commit,
                    "recipe": recipe,
                    "voice": voice,
                    "take": take,
                    "synthesis": plan["synthesis"],
                    "wav_sha256": digest(wav),
                    "pcmu_sha256": digest(ulaw),
                    "stopped_early": not complete,
                    "measurements": heard,
                }
                write_attempt_outputs(
                    options.out,
                    name,
                    record,
                    wav,
                    ulaw,
                    complete or options.keep_audio,
                )
                print(
                    name,
                    {key: len(runs) for key, runs in heard.items()},
                    "full" if complete else "stopped",
                    flush=True,
                )
            del tts_model


if __name__ == "__main__":
    main()
