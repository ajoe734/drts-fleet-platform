"""Records what two offline recognisers (Paraformer and SenseVoice) hear for
the synthesizable telephony caller turns managed by
telephony-caller-material.mjs.

It writes raw transcripts only and gives NO verdict: telephony-caller-material.mjs
judges every record from scratch. Blocked turns (utt_h01_02, utt_h12_01, and
non-diagnostic utt_h10_02) are refused by calling --describe.

No network, no outbound call, no cloud provider, no human voice, no corpus write.
"""
import argparse
import atexit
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


def existing_ancestor(path):
    current = Path(path).resolve()
    while not current.exists():
        parent = current.parent
        if parent == current:
            break
        current = parent
    return current


def require_disk(path, min_gib=20):
    if shutil.disk_usage(existing_ancestor(path)).free < min_gib * 1024**3:
        raise SystemExit(f"less_than_{min_gib}_gib_free")


def write_exclusive_copy(src, dst):
    with open(src, "rb") as reader, open(dst, "xb") as writer:
        shutil.copyfileobj(reader, writer)


def write_attempt_outputs(out_dir, name, record, wav, ulaw, keep_audio):
    if record.get("origin") in ("candidate", "diagnostic_probe"):
        take = record.get("take")
        if isinstance(take, bool) or not isinstance(take, int) or take < 1:
            raise SystemExit(f"take_invalid: {name}")
    json_path = out_dir / f"{name}.json"
    wav_path = out_dir / f"{name}.wav"
    ulaw_path = out_dir / f"{name}.ulaw"
    existing = [p for p in (json_path, wav_path, ulaw_path) if p.exists()]
    if existing:
        raise SystemExit(f"output_already_exists: {', '.join(str(p) for p in existing)}")
    created = []
    try:
        if keep_audio:
            write_exclusive_copy(wav, wav_path)
            created.append(wav_path)
            write_exclusive_copy(ulaw, ulaw_path)
            created.append(ulaw_path)
        with open(json_path, "x", encoding="utf-8") as file:
            json.dump(record, file, ensure_ascii=False, indent=2)
            file.write("\n")
        created.append(json_path)
    except BaseException:
        for p in reversed(created):
            p.unlink(missing_ok=True)
        raise


def describe(turn, *rest, diagnostic=False):
    script = HERE / "telephony-caller-material.mjs"
    cmd = ["node", str(script), "--describe", turn, *rest]
    if diagnostic:
        cmd.append("--diagnostic")
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    if proc.returncode != 0:
        raise SystemExit(proc.stderr.strip() or f"describe_failed:{turn}")
    return json.loads(proc.stdout)


def check_audio_attribution(record):
    script = HERE / "telephony-caller-material.mjs"
    payload = json.dumps(
        {
            "attempt_id": record.get("attempt_id"),
            "case_id": record.get("case_id"),
            "turn_id": record.get("turn_id"),
            "wav_sha256": record.get("wav_sha256"),
            "pcmu_sha256": record.get("pcmu_sha256"),
            "input_sha256": record.get("input_sha256"),
        },
        ensure_ascii=False,
    )
    proc = subprocess.run(
        ["node", str(script), "--check-audio-attribution"],
        input=payload,
        capture_output=True,
        text=True,
        timeout=60,
    )
    if proc.returncode != 0:
        raise SystemExit(
            proc.stderr.strip()
            or f"audio_attribution_check_failed:{record.get('attempt_id')}"
        )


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


def synthesise(options, plan, wav):
    command = plan["synthesis"]["command"].split()
    assert command[0] == "sherpa-onnx-offline-tts"
    assert command[-2:] == ["--output-filename=<output.wav>", "<script>"]
    subprocess.run(
        [
            str(options.cli / "bin/sherpa-onnx-offline-tts"),
            *command[1:-2],
            f"--output-filename={wav}",
            plan["script"],
        ],
        cwd=options.kokoro,
        check=True,
        capture_output=True,
        timeout=300,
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


_JUDGE_PROC = None


def _close_judge_proc():
    global _JUDGE_PROC
    proc = _JUDGE_PROC
    _JUDGE_PROC = None
    if proc is None:
        return
    try:
        if proc.stdin:
            proc.stdin.close()
    except OSError:
        pass
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


atexit.register(_close_judge_proc)


def judge_text(turn, text, diagnostic=False):
    global _JUDGE_PROC
    if _JUDGE_PROC is None or _JUDGE_PROC.poll() is not None:
        script = HERE / "telephony-caller-material.mjs"
        _JUDGE_PROC = subprocess.Popen(
            ["node", str(script), "--judge-text", "--stdio"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            bufsize=1,
        )
    payload = json.dumps(
        {"turn_id": turn, "text": text, "diagnostic": bool(diagnostic)},
        ensure_ascii=False,
    )
    _JUDGE_PROC.stdin.write(payload + "\n")
    _JUDGE_PROC.stdin.flush()
    line = _JUDGE_PROC.stdout.readline()
    if not line:
        rc = _JUDGE_PROC.poll()
        _close_judge_proc()
        raise SystemExit(f"judge_text_eof:{turn}:exit={rc}")
    return json.loads(line)


def measure(recognisers, ulaw, plan, full):
    import audioop

    is_diag = bool(plan.get("diagnostic_only"))
    numbers_ok = plan.get("numbers_read_by_recipe") is not False
    positions = plan["rules"]["positions_ms"]
    allowed = len(positions) - plan["rules"]["minimum_positions"]
    pcm, _ = audioop.ratecv(audioop.ulaw2lin(ulaw, 2), 2, 1, 8000, 16000, None)
    heard = {name: [] for name in recognisers}
    engine_passed = {name: 0 for name in recognisers}

    for name, recogniser in recognisers.items():
        failed = 0
        for position in positions:
            text = hear(recogniser, pcm, position)
            heard[name].append({"position_ms": position, "text": text})
            verdict = judge_text(plan["turn_id"], text, diagnostic=is_diag)
            ok = bool(verdict["ok"]) and numbers_ok
            if ok:
                engine_passed[name] += 1
            else:
                failed += 1
            if failed > allowed and not full:
                complete = name == list(recognisers)[-1] and position == positions[-1]
                return heard, complete, False
    passed_both = (
        not is_diag
        and numbers_ok
        and all(count >= plan["rules"]["minimum_positions"] for count in engine_passed.values())
    )
    return heard, True, passed_both


def replay_early_stopped(recognisers, ulaw, plan, recorded_measurements):
    import audioop

    is_diag = bool(plan.get("diagnostic_only"))
    numbers_ok = plan.get("numbers_read_by_recipe") is not False
    positions = plan["rules"]["positions_ms"]
    allowed = len(positions) - plan["rules"]["minimum_positions"]
    pcm, _ = audioop.ratecv(audioop.ulaw2lin(ulaw, 2), 2, 1, 8000, 16000, None)
    heard = {name: [] for name in recognisers}
    certain_fail = False

    for name, recogniser in recognisers.items():
        failed = 0
        for entry in recorded_measurements[name]:
            position = entry["position_ms"]
            text = hear(recogniser, pcm, position)
            heard[name].append({"position_ms": position, "text": text})
            verdict = judge_text(plan["turn_id"], text, diagnostic=is_diag)
            if not (bool(verdict["ok"]) and numbers_ok):
                failed += 1
        if failed > allowed:
            certain_fail = True
    return heard, certain_fail


def validate_replay_measurements(record, recognisers, positions, record_file):
    if not isinstance(record.get("stopped_early"), bool):
        raise SystemExit(f"stopped_early_invalid: {record_file}")
    measurements = record.get("measurements")
    if not isinstance(measurements, dict) or set(measurements.keys()) != set(recognisers.keys()):
        raise SystemExit(f"recognizers_invalid: {record_file}")
    for name in recognisers:
        runs = measurements[name]
        if (
            not isinstance(runs, list)
            or [entry.get("position_ms") if isinstance(entry, dict) else None for entry in runs]
            != positions[: len(runs)]
            or not all(isinstance(entry.get("text"), str) for entry in runs)
        ):
            raise SystemExit(f"positions_invalid: {record_file}:{name}")
    is_complete = all(len(measurements[name]) == len(positions) for name in recognisers)
    if record["stopped_early"] != (not is_complete):
        raise SystemExit(f"positions_incomplete: {record_file}")
    return is_complete


EVIDENCE_KIND = "offline_two_recognizers"
SHA256_RE = re.compile(r"[0-9a-f]{64}")
SHA1_RE = re.compile(r"[0-9a-f]{40}")
INT_STR_RE = re.compile(r"-?[0-9]+")
POSITIVE_INT_STR_RE = re.compile(r"[1-9][0-9]*")
RECORD_KEYS = (
    "actor_or_layer",
    "attempt_id",
    "case_id",
    "criterion_sha256",
    "evidence_kind",
    "input_sha256",
    "measurements",
    "modality",
    "origin",
    "pcmu_sha256",
    "recipe",
    "session_slot",
    "source_commit",
    "stopped_early",
    "synthesis",
    "take",
    "turn_id",
    "voice",
    "wav_sha256",
)


def validate_replay_identity(record, plan, record_file):
    if not isinstance(record, dict) or tuple(sorted(record.keys())) != RECORD_KEYS:
        raise SystemExit(f"record_fields_invalid: {record_file}")
    if record.get("evidence_kind") != EVIDENCE_KIND:
        raise SystemExit(f"evidence_kind_invalid: {record_file}")
    attempt_id = record.get("attempt_id")
    if not isinstance(attempt_id, str) or not attempt_id or Path(record_file).name != f"{attempt_id}.json":
        raise SystemExit(f"record_name_invalid: {record_file}")
    wav_sha = record.get("wav_sha256")
    pcmu_sha = record.get("pcmu_sha256")
    source_commit = record.get("source_commit")
    if (
        not isinstance(wav_sha, str)
        or not SHA256_RE.fullmatch(wav_sha)
        or not isinstance(pcmu_sha, str)
        or not SHA256_RE.fullmatch(pcmu_sha)
        or not isinstance(source_commit, str)
        or not SHA1_RE.fullmatch(source_commit)
    ):
        raise SystemExit(f"record_hash_invalid: {record_file}")
    if record.get("turn_id") != plan["turn_id"]:
        raise SystemExit(f"wrong_turn: {record_file}: {record.get('turn_id')}")
    if record.get("case_id") != plan["case_id"]:
        raise SystemExit(f"wrong_case: {record_file}: {record.get('case_id')}")
    if (
        record.get("actor_or_layer") != plan["actor_or_layer"]
        or record.get("modality") != plan["modality"]
    ):
        raise SystemExit(f"wrong_role_or_modality: {record_file}")
    if record.get("session_slot") != plan["session_slot"]:
        raise SystemExit(f"cross_session_mismatch: {record_file}: {record.get('session_slot')}")
    check_audio_attribution(record)
    if record.get("input_sha256") != plan["input_sha256"]:
        raise SystemExit(f"input_sha256_mismatch: {record_file}")
    origin = record.get("origin")
    plan_is_diag = bool(plan.get("diagnostic_only"))
    if origin == "diagnostic_probe":
        if not plan_is_diag:
            raise SystemExit(f"diagnostic_probe_not_allowed: {record_file}")
    elif origin in ("candidate", "corpus"):
        if plan_is_diag:
            raise SystemExit(f"origin_invalid: {record_file}")
    else:
        raise SystemExit(f"origin_invalid: {record_file}")
    if origin in ("candidate", "diagnostic_probe"):
        recipe = record.get("recipe")
        voice = record.get("voice")
        take = record.get("take")
        if not isinstance(recipe, str) or not recipe:
            raise SystemExit(f"recipe_invalid: {record_file}")
        if isinstance(voice, bool) or not isinstance(voice, int) or voice < 0:
            raise SystemExit(f"voice_invalid: {record_file}")
        if isinstance(take, bool) or not isinstance(take, int) or take < 1:
            raise SystemExit(f"take_invalid: {record_file}")
        suffix = ".diag" if plan_is_diag else ""
        expected_id = f"{record['turn_id']}.{recipe}.v{voice}.{take}{suffix}"
    elif origin == "corpus":
        if (
            record.get("recipe") is not None
            or record.get("voice") is not None
            or record.get("take") is not None
            or record.get("synthesis") is not None
        ):
            raise SystemExit(f"origin_invalid: {record_file}")
        expected_id = f"{record['turn_id']}.corpus.{pcmu_sha[:8]}"
    else:
        raise SystemExit(f"origin_invalid: {record_file}")
    if attempt_id != expected_id:
        raise SystemExit(
            f"attempt_id_mismatch: {record_file}: expected {expected_id}, got {attempt_id}"
        )


def replay(recognisers, manifest, record_file, work):
    record = json.loads(Path(record_file).read_text(encoding="utf-8"))
    if not isinstance(record, dict) or tuple(sorted(record.keys())) != RECORD_KEYS:
        raise SystemExit(f"record_fields_invalid: {record_file}")
    if record.get("evidence_kind") != EVIDENCE_KIND:
        raise SystemExit(f"evidence_kind_invalid: {record_file}")
    origin = record.get("origin")
    if origin not in ("candidate", "diagnostic_probe", "corpus"):
        raise SystemExit(f"origin_invalid: {record_file}")
    turn_id = record.get("turn_id")
    if not isinstance(turn_id, str) or not turn_id:
        raise SystemExit(f"wrong_turn: {record_file}")
    is_diag = origin == "diagnostic_probe"
    if origin in ("candidate", "diagnostic_probe"):
        recipe = record.get("recipe")
        voice = record.get("voice")
        take = record.get("take")
        if not isinstance(recipe, str) or not recipe:
            raise SystemExit(f"recipe_invalid: {record_file}")
        if isinstance(voice, bool) or not isinstance(voice, int) or voice < 0:
            raise SystemExit(f"voice_invalid: {record_file}")
        if isinstance(take, bool) or not isinstance(take, int) or take < 1:
            raise SystemExit(f"take_invalid: {record_file}")
        plan = describe(turn_id, recipe, str(voice), diagnostic=is_diag)
        validate_replay_identity(record, plan, record_file)
        if record.get("synthesis") != plan["synthesis"]:
            raise SystemExit(f"synthesis_mismatch: {record_file}")
    elif origin == "corpus":
        plan = describe(turn_id, diagnostic=False)
        validate_replay_identity(record, plan, record_file)
    else:
        raise SystemExit(f"origin_invalid: {record_file}")
    accepted = plan.get("accepted_criterion_sha256s", [plan["criterion_sha256"]])
    if record["criterion_sha256"] not in accepted:
        raise SystemExit(f"criterion_mismatch: {record_file}")
    borrowed = next(
        (
            e
            for e in manifest
            if (
                (e.get("original") or {}).get("sha256") == record["wav_sha256"]
                or (e.get("transcoded") or {}).get("sha256") == record["pcmu_sha256"]
            )
            and (
                e.get("source_type") == "noise_overlay"
                or e.get("case_id") != record["case_id"]
                or e.get("turn_id") != record["turn_id"]
            )
        ),
        None,
    )
    if borrowed is not None:
        raise SystemExit(
            f"cross_case_audio_borrowed: {record_file}: {borrowed.get('case_id')}/{borrowed.get('turn_id')}"
        )
    is_complete = validate_replay_measurements(
        record, recognisers, plan["rules"]["positions_ms"], record_file
    )
    wav = Path(record_file).with_suffix(".wav")
    kept_ulaw = Path(record_file).with_suffix(".ulaw")
    if origin == "corpus":
        entry = next(
            (
                e
                for e in manifest
                if e["case_id"] == record["case_id"]
                and e["turn_id"] == record["turn_id"]
                and e["original"]["sha256"] == record["wav_sha256"]
                and e["transcoded"]["sha256"] == record["pcmu_sha256"]
            ),
            None,
        )
        if entry is not None:
            wav = CORPUS / entry["original"]["location"]
            kept_ulaw = CORPUS / entry["transcoded"]["location"]
    if not wav.exists() and not kept_ulaw.exists():
        raise SystemExit(f"audio_not_kept: {record_file}")
    if not wav.exists():
        raise SystemExit(f"wav_not_kept: {wav}")
    if not kept_ulaw.exists():
        raise SystemExit(f"pcmu_not_kept: {kept_ulaw}")
    pin(wav, record["wav_sha256"])
    pin(kept_ulaw, record["pcmu_sha256"])
    retranscoded = work / "replay.ulaw"
    retranscoded.unlink(missing_ok=True)
    subprocess.run(["node", str(CORPUS / "wav.mjs"), str(wav), str(retranscoded)], check=True, timeout=60)
    pin(retranscoded, record["pcmu_sha256"])
    kept_bytes = kept_ulaw.read_bytes()
    if retranscoded.read_bytes() != kept_bytes:
        raise SystemExit(f"pcmu_transcode_mismatch: {kept_ulaw}")
    if is_complete:
        heard, complete, _ = measure(recognisers, kept_bytes, plan, True)
        same = complete and (heard == record["measurements"])
        print(record["attempt_id"], "same" if same else "DIFFERENT", flush=True)
        return same
    heard, certain_fail = replay_early_stopped(
        recognisers, kept_bytes, plan, record["measurements"]
    )
    same = heard == record["measurements"]
    if same and not certain_fail:
        raise SystemExit(f"stopped_before_result_was_certain: {record_file}")
    print(
        record["attempt_id"],
        "same" if same else "DIFFERENT",
        "stopped_early=true complete=false adoptable=false",
        flush=True,
    )
    return same


def main():
    cache = Path.home() / ".cache/drts-voice-001"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("attempts", nargs="*")
    parser.add_argument("--out", type=Path, help="directory for new records")
    parser.add_argument("--replay", action="store_true")
    parser.add_argument("--verify-corpus", action="append", default=[])
    parser.add_argument("--diagnostic", action="store_true", help="allow diagnostic probe for utt_h10_02")
    parser.add_argument("--full", action="store_true", help="measure every position")
    parser.add_argument("--keep-audio", action="store_true", help="keep wav/ulaw even when stopped early or failing")
    parser.add_argument("--stop-on-pass", action="store_true", help="skip remaining attempts for a turn once one passes both engines")
    parser.add_argument("--skip-existing", action="store_true", help="skip attempt if its record JSON already exists")
    parser.add_argument("--cli", type=Path, required=True, help="unpacked sherpa-onnx 2.0.4")
    parser.add_argument("--wheel", type=Path, required=True, help="sherpa-onnx 2.0.4 wheel")
    parser.add_argument("--paraformer", type=Path, required=True)
    parser.add_argument("--kokoro", type=Path, default=cache / "kokoro-multi-lang-v1_1")
    parser.add_argument("--sense-voice", type=Path, default=cache / "sense-voice")
    options = parser.parse_args()

    if options.replay == (options.out is not None):
        parser.error("give either --out or --replay")
    if options.replay:
        conflicting = [
            flag
            for flag, active in (
                ("--verify-corpus", bool(options.verify_corpus)),
                ("--diagnostic", options.diagnostic),
                ("--full", options.full),
                ("--keep-audio", options.keep_audio),
                ("--stop-on-pass", options.stop_on_pass),
                ("--skip-existing", options.skip_existing),
            )
            if active
        ]
        if conflicting:
            parser.error(
                f"--replay cannot be combined with {', '.join(conflicting)}"
            )
        if not options.attempts:
            parser.error("--replay requires at least one record JSON file")
    elif not options.attempts and not options.verify_corpus:
        parser.error("provide at least one attempt or --verify-corpus <turn>")
    options.out = options.out or Path.cwd()
    for name in ("out", "cli", "wheel", "paraformer", "kokoro", "sense_voice"):
        setattr(options, name, getattr(options, name).resolve())
    warnings.simplefilter("ignore", DeprecationWarning)
    require_disk(options.out, 20)

    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO, text=True).strip()
    manifest = json.loads((CORPUS / "manifest.json").read_text(encoding="utf-8"))["utterances"]

    # Validate describe() before loading heavy models so refused turns fail immediately.
    planned = []
    if options.replay:
        ref = describe("utt_h02_01")
    else:
        for turn in options.verify_corpus:
            planned.append(("corpus", turn, None, None, None, describe(turn)))
        for attempt in options.attempts:
            parts = attempt.split(":")
            if len(parts) != 4:
                raise SystemExit(f"invalid_attempt_format: {attempt}")
            turn, recipe, voice_s, take_s = parts
            if not INT_STR_RE.fullmatch(voice_s):
                raise SystemExit(f"voice_invalid: {attempt}")
            voice = int(voice_s)
            if voice < 0:
                raise SystemExit(f"voice_invalid: {attempt}")
            if not POSITIVE_INT_STR_RE.fullmatch(take_s):
                raise SystemExit(f"take_invalid: {attempt}")
            take = int(take_s)
            plan = describe(turn, recipe, str(voice), diagnostic=options.diagnostic)
            kind = "diagnostic_probe" if plan.get("diagnostic_only") else "candidate"
            planned.append((kind, turn, recipe, voice, take, plan))
        ref = planned[0][5]

    signal.signal(signal.SIGTERM, lambda number, _: sys.exit(128 + number))
    with tempfile.TemporaryDirectory(prefix="telephony-caller-material-") as folder:
        work = Path(folder)
        pin(options.wheel, ref["runtime"].rsplit(" ", 1)[1])
        for name, expected in PINS.items():
            pin((options.cli if "/" in name else options.kokoro) / name, expected)
        recognisers = load_recognisers(options, ref["engines"], work)

        if options.replay:
            if not options.attempts:
                raise SystemExit("replay_empty_attempts")
            same = [replay(recognisers, manifest, file, work) for file in options.attempts]
            raise SystemExit(0 if (same and all(same)) else 1)

        options.out.mkdir(parents=True, exist_ok=True)
        passed_turns = set()
        for number, (kind, turn, recipe, voice, take, plan) in enumerate(planned):
            if options.stop_on_pass and turn in passed_turns and kind == "candidate":
                print(f"SKIP {turn}.{recipe}.v{voice}.{take} (already passed)", flush=True)
                continue
            require_disk(options.out, 20)
            if kind == "corpus":
                seed = next(
                    (entry for entry in manifest if entry["turn_id"] == turn),
                    None,
                )
                if seed is None:
                    raise SystemExit(f"corpus_clip_not_found: {turn}")
                name = f"{turn}.corpus.{seed['transcoded']['sha256'][:8]}"
            else:
                suffix = ".diag" if kind == "diagnostic_probe" else ""
                name = f"{turn}.{recipe}.v{voice}.{take}{suffix}"

            json_path = options.out / f"{name}.json"
            wav_out = options.out / f"{name}.wav"
            ulaw_out = options.out / f"{name}.ulaw"
            if options.skip_existing and json_path.exists():
                print(f"EXISTS {name}", flush=True)
                continue
            existing = [p for p in (json_path, wav_out, ulaw_out) if p.exists()]
            if existing:
                raise SystemExit(
                    f"output_already_exists: {', '.join(str(p) for p in existing)}"
                )

            wav, ulaw = work / f"{number}.wav", work / f"{number}.ulaw"
            if kind == "corpus":
                shutil.copyfile(CORPUS / seed["original"]["location"], wav)
            else:
                for file, expected in (plan["synthesis"].get("rule_files") or {}).items():
                    pin(options.kokoro / file, expected)
                synthesise(options, plan, wav)

            subprocess.run(["node", str(CORPUS / "wav.mjs"), str(wav), str(ulaw)], check=True, timeout=60)
            if kind == "corpus":
                pin(ulaw, seed["transcoded"]["sha256"])

            full = options.full or kind == "corpus"
            heard, complete, passed_both = measure(recognisers, ulaw.read_bytes(), plan, full)
            record = {
                "attempt_id": name,
                "evidence_kind": "offline_two_recognizers",
                "origin": kind,
                "turn_id": turn,
                "case_id": plan["case_id"],
                "actor_or_layer": plan["actor_or_layer"],
                "modality": plan["modality"],
                "session_slot": plan["session_slot"],
                "input_sha256": plan["input_sha256"],
                "criterion_sha256": plan["criterion_sha256"],
                "source_commit": commit,
                "recipe": None if kind == "corpus" else recipe,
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
                keep_audio=(kind != "corpus" and (complete or options.keep_audio)),
            )
            counts = {k: len(v) for k, v in heard.items()}
            print(f"{name} {counts} complete={complete} passed_hint={passed_both}", flush=True)
            if passed_both and kind == "candidate":
                passed_turns.add(turn)


if __name__ == "__main__":
    main()
