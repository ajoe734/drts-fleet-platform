import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import {
  callerScript,
  readsNumbers,
  synthesisInput,
  ttsSeeds,
} from "../../../fixtures/voice-audio-e2e/sources.mjs";
import {
  sha256,
  validateCorpus,
} from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { transcodeWavToPcmu } from "../../../fixtures/voice-audio-e2e/wav.mjs";
import { compileAllCases, indexPlaybackAssets } from "./timeline.mjs";
import {
  describeAttempt,
  judgeRecord,
  readCriteria,
} from "./speech-eligibility.mjs";

const casesFile = new URL(
  "../../../fixtures/voice-customer-service/cases-86.json",
  import.meta.url,
);
const fixtures = JSON.parse(readFileSync(casesFile)).cases;
const manifestFile = new URL(
  "../../../fixtures/voice-audio-e2e/manifest.json",
  import.meta.url,
);
const manifestBytes = readFileSync(manifestFile);
const manifest = JSON.parse(manifestBytes);
const schema = JSON.parse(
  readFileSync(new URL("manifest.schema.json", manifestFile)),
);
const supportedCommand = new RegExp(
  schema.$defs.kokoro_synthesis.properties.command.pattern,
  "u",
);
const owner = "VCS-LANGGEOQA-001";
const scope = [
  "utt_m01_01",
  "utt_m02_01",
  "utt_m02_02",
  "utt_m03_01",
  "utt_m03_02",
  "utt_m04_01",
  "utt_m04_02",
  "utt_m06_01",
  "utt_m07_01",
  "utt_m07_02",
  "utt_m07_03",
  "utt_m08_01",
  "utt_m08_02",
  "utt_g02_01",
  "utt_g02_02",
  "utt_g06_01",
  "utt_g07_01",
  "utt_g09_01",
  "utt_g10_01",
];

// DEV-3 worker-criterion, spans/speech M02 and DEV-5 G09, verbatim.
// null means the whole sentence, never an empty list of required terms.
const required = {
  utt_m02_01: ["預約", "明天早上九點", "從示例火車站出發"],
  utt_g02_01: [
    "示例市中正路",
    "民生路口",
    "便當店前面",
    "不知道門牌幾號",
    "不知道東西南北",
  ],
  utt_g02_02: null,
  utt_g06_01: ["已經關門十年", "老阿嬤古早味冰店前面", "直接派車來"],
  utt_g07_01: [
    "家裡市話",
    "沒有智慧型手機",
    "不能傳定位",
    "示例農會超市對面郵局門口",
  ],
  utt_g09_01: ["示例文華路58號", "巷口路邊", "叫一般計程車"],
};

export function sourceRows(cases = fixtures) {
  const rows = [];
  const contexts = [];
  for (const item of cases) {
    const {
      case_id,
      reproducible_inputs,
      stratification,
      required_evidence_levels,
    } = item;
    for (const step of reproducible_inputs.turns_or_steps) {
      const turn_id = step.source_utterance_ref;
      if (!scope.includes(turn_id)) continue;
      assert.equal(item.full_acceptance_owner, owner);
      assert.equal(case_id, "VA-" + turn_id.slice(4, 7).toUpperCase());
      assert.equal(step.actor_or_layer, "caller");
      assert.equal(step.modality, "audio_speech");
      if (!contexts.includes(item)) contexts.push(item);
      const script = callerScript(case_id, turn_id, { sources: cases });
      assert.equal(
        script,
        synthesisInput("cases_86", case_id, turn_id),
        turn_id,
      );
      assert.equal(Boolean(script), Object.hasOwn(required, turn_id), turn_id);
      rows.push({
        case_id,
        turn_id,
        step: step.step,
        actor: step.actor_or_layer,
        original: step.content_or_event,
        original_sha256: sha256(step.content_or_event),
        stratification,
        required_evidence_levels,
        script: script ?? null,
        input_sha256: script ? sha256(script) : null,
      });
    }
  }
  assert.deepEqual(
    rows.map((row) => row.turn_id),
    scope,
    "scope_missing_duplicate_or_reordered",
  );
  // Includes other steps, branches, call setup, roles, evidence and strata.
  assert.equal(
    sha256(JSON.stringify(contexts)),
    "cdfdf64d36e2283907835ab663ba563df3cbc4c50c883a29909b7c5f5c7e1f56",
    "case_context_changed",
  );
  return rows;
}

const rows = sourceRows();
const criteria = readCriteria();
// Local extension of the default voice settings. The shared corpus only
// approves its own G09 lexicon, so keep this one out of the seed registry.
criteria.recipes.tongyice = criteria.recipes.registered;
const lexiconName = "zh-tw-tongyice.txt";
const lexiconText = "同一側 ㄊ 中 2 ㄧ 2 ㄘ ㄜ 4\n";
const lexiconHash =
  "77fa687c5cde8a480ed7deb01895f82e900bb6bc41d306503ab3f6cbcf62f6cd";
// normalize() caches by rules identity while readCriteria checks its own
// scripts. Use a fresh key for the additional OpenCC t2s character pairs.
criteria.rules = {
  ...criteria.rules,
  traditional_to_simplified:
    criteria.rules.traditional_to_simplified +
    "來来側侧傳传嬤嬷幾几會会東东發发經经華华計计話话農农郵邮關关別别無无",
};
criteria.turns = rows
  .filter((row) => row.script)
  .map(({ case_id, turn_id, input_sha256 }) => ({
    case_id,
    turn_id,
    input_sha256,
    required_terms: required[turn_id],
    ...(turn_id === "utt_g09_01" ? { house_number: "58" } : {}),
  }));

export function planAttempt(attempt) {
  const [turn_id, recipe, sid, count] = attempt.split(":");
  const turn = criteria.turns.find((turn) => turn.turn_id === turn_id);
  assert.ok(turn, "no_verified_mandarin_line");
  const voice = Number(sid),
    take = Number(count);
  assert.ok(
    Number.isSafeInteger(take) &&
      take > 0 &&
      attempt === `${turn_id}:${recipe}:${voice}:${take}`,
    "attempt_invalid",
  );
  const spec = describeAttempt(criteria, turn_id, recipe, voice);
  if (recipe === "tongyice") {
    assert.ok(turn_id === "utt_g02_02" && voice === 68, "lexicon_not_approved");
    assert.equal(sha256(lexiconText), lexiconHash, "lexicon_mismatch");
    const base = "--kokoro-lexicon=lexicon-us-en.txt,lexicon-zh.txt";
    assert.ok(spec.synthesis.command.includes(base + " "), "lexicon_order");
    spec.synthesis.command = spec.synthesis.command.replace(
      base,
      base + "," + lexiconName,
    );
    spec.synthesis.lexicon_files = { [lexiconName]: lexiconHash };
  }
  const { script, original_sha256, step } = rows.find(
    (row) => row.turn_id === turn_id,
  );
  assert.ok(
    readsNumbers(script, spec.synthesis.command),
    "number_rules_required",
  );
  return {
    turn: structuredClone(turn),
    ...(recipe === "tongyice" ? { lexicon: lexiconText } : {}),
    script,
    original_sha256,
    step,
    rules: structuredClone(criteria.rules),
    record: {
      attempt_id: `${turn_id}.${recipe}.v${voice}.${take}`,
      evidence_kind: "offline_two_recognizers",
      origin: "candidate",
      turn_id,
      ...spec,
      recipe,
      voice,
      take,
      stopped_early: false,
    },
  };
}

// Judge raw observations, never a submitted verdict. Keep the shared term
// score and the stricter full-line check distinct so omissions remain visible.
export function scoreTake(record) {
  const { turn_id, recipe, voice, take } = record;
  assert.equal(typeof recipe, "string", "recipe_invalid");
  assert.ok(Number.isSafeInteger(take), "take_invalid");
  const plan = planAttempt([turn_id, recipe, voice, take].join(":"));
  // Verify the entire extended command and digest before asking the shared
  // judge to check the base settings and the unchanged observations.
  let input = record;
  if (plan.lexicon) {
    assert.deepEqual(
      record.synthesis,
      plan.record.synthesis,
      "synthesis_mismatch",
    );
    const { synthesis } = describeAttempt(criteria, turn_id, recipe, voice);
    input = { ...record, synthesis };
  }
  const result = judgeRecord(criteria, input);
  assert.equal(record.attempt_id, plan.record.attempt_id, "attempt_mismatch");
  assert.ok(result.complete, "incomplete_measurement");
  const faithful = Object.values(result.engines).every(
    (engine) => engine.exact >= criteria.rules.minimum_positions,
  );
  const { eligible, ...details } = result;
  return {
    ...details,
    synthesis: record.synthesis,
    meets_term_threshold: eligible,
    faithful: eligible && faithful,
    command_supported: supportedCommand.test(record.synthesis.command),
  };
}

export function verifyAudio(record, wav, pcmu) {
  assert.equal(sha256(wav), record.wav_sha256, "wav_mismatch");
  assert.equal(sha256(pcmu), record.pcmu_sha256, "pcmu_mismatch");
  const { bytes, originalFormat, transcodedFormat } = transcodeWavToPcmu(wav);
  assert.ok(bytes.equals(pcmu), "transcode_mismatch");
  assert.ok(
    !ttsSeeds.some(
      (seed) =>
        (seed.wavSha256 === record.wav_sha256 ||
          seed.pcmuSha256 === record.pcmu_sha256) &&
        (seed.turnId !== record.turn_id || seed.caseId !== record.case_id),
    ),
    "other_turn_audio",
  );
  return { originalFormat, transcodedFormat };
}

function readTakes(dir) {
  const files = readdirSync(dir).sort();
  const attempts = files
    .filter((f) => f.endsWith(".json"))
    .map((file) => {
      const raw = readFileSync(join(dir, file));
      const record = JSON.parse(raw);
      const score = scoreTake(record);
      const stem = score.attempt_id;
      assert.equal(file, stem + ".json", "wrong_filename");
      const audio = verifyAudio(
        record,
        readFileSync(join(dir, stem + ".wav")),
        readFileSync(join(dir, stem + ".ulaw")),
      );
      return { ...score, ...audio, record_sha256: sha256(raw) };
    });
  assert.deepEqual(
    files,
    attempts
      .flatMap(({ attempt_id: id }) => [
        id + ".json",
        id + ".wav",
        id + ".ulaw",
      ])
      .sort(),
    "unpaired_recording",
  );
  for (const key of ["wav_sha256", "pcmu_sha256"]) {
    assert.equal(
      new Set(attempts.map((a) => a[key])).size,
      attempts.length,
      "duplicate_audio",
    );
  }
  for (const { turn_id } of criteria.turns) {
    assert.ok(
      attempts.some((a) => a.turn_id === turn_id),
      "missing_measurement:" + turn_id,
    );
  }
  return attempts;
}

// Optional VM evidence. These two files describe the same pre-dispatch run.
function previousReasons(directory) {
  const read = (file, digest) => {
    const raw = readFileSync(join(directory, file));
    assert.equal(sha256(raw), digest, "previous_report_changed:" + file);
    return JSON.parse(raw);
  };
  const prior = read(
    "latest-inventory.json",
    "4664e8418cf002b2e7dc0d60fa75a7af15956f4344e2dbe14ac5543349110e8d",
  );
  const groups = read(
    "by-owner.json",
    "098716fe81947c56c940600f31913edc193772beaaee8d8f0a610d15d3474e6d",
  );
  assert.equal(groups.sha, prior.sha);
  const reasons = {};
  for (const { turn_id, case_id, required_evidence_levels } of rows) {
    const old = prior.rows.find((row) => row.id === case_id);
    assert.equal(old.owner, owner);
    assert.deepEqual(old.requirements, required_evidence_levels);
    assert.ok(old.missing.includes(turn_id));
    const reason = groups.owners[owner].rows.find((row) => row.case === case_id)
      .missingCallerInputs[turn_id];
    assert.ok(
      reason &&
        prior.reasons.some(
          (r) => r.reason === reason && r.missing.includes(turn_id),
        ),
    );
    reasons[turn_id] = reason;
  }
  return { sha: prior.sha, reasons };
}

// Offline boundary check for two executeCase play commands. No media is sent.
// The shared compiler currently schedules the two steps on one call.
export function checkG09Calls(commands) {
  assert.equal(commands.length, 2, "two_g09_calls_required");
  const [a, b] = commands;
  for (const field of ["original_sha256", "transcoded_sha256"]) {
    assert.match(a.media[field], /^[0-9a-f]{64}$/u);
    assert.notEqual(a.media[field], b.media[field], "reused_g09_media");
  }
  for (const [index, command] of commands.entries()) {
    assert.equal(command.type, "play");
    assert.equal(command.case_id, "VA-G09");
    assert.equal(
      command.media.turn_id,
      index === 0 ? "utt_g09_01" : "utt_g09_02",
    );
    assert.equal(command.media.step, index + 1);
    // Validate the identity when the command references existing corpus media.
    const seed = ttsSeeds.find((seed) => seed.turnId === command.media.turn_id);
    if (seed) {
      assert.equal(
        command.media.original_sha256,
        seed.wavSha256,
        "g09_original",
      );
      assert.equal(
        command.media.transcoded_sha256,
        seed.pcmuSha256,
        "g09_transcoded",
      );
    }
    for (const key of ["callIdHash", "sessionIdHash"]) {
      assert.ok(
        typeof command[key] === "string" &&
          command[key].trim() === command[key] &&
          command[key],
      );
      assert.notEqual(a[key], b[key], "shared_g09_" + key);
    }
  }
}

export async function inventory({ previous, records, expected } = {}) {
  const { playbackAssets, sourceCounts, humanHoldout } =
    await validateCorpus(manifest);
  const plans = compileAllCases(indexPlaybackAssets(playbackAssets));
  const prior = previous ? previousReasons(previous) : null;
  const takes = records ? readTakes(records) : [];
  const fingerprint = records
    ? sha256(JSON.stringify(takes.map((a) => a.record_sha256)))
    : null;
  if (expected !== undefined)
    assert.equal(fingerprint, expected, "measurements_changed");
  const turns = rows.map((row) => {
    const { case_id, turn_id, script } = row;
    const plan = plans.find((p) => p.case_id === case_id);
    const registered =
      plan.media_plan.find((m) => m.turn_id === turn_id) ?? null;
    const missing = plan.gaps.some((g) => g.turn_id === turn_id);
    assert.equal(missing, !registered);
    const attempts = takes.filter((t) => t.turn_id === turn_id);
    const faithful = attempts.some((a) => a.faithful);
    let reason;
    if (registered) reason = "registered_recheck_original";
    else if (turn_id === "utt_m08_02") reason = "no_caller_line";
    else if (!script) reason = "consented_language_source_required";
    else if (!attempts.length) reason = "measurement_required";
    else if (!faithful) reason = "speech_rejected";
    else if (!attempts.some((a) => a.faithful && a.command_supported))
      reason = "unsupported_recipe";
    else reason = "unregistered_candidate";
    return {
      ...row,
      previous_reason: prior?.reasons[turn_id] ?? null,
      registered,
      missing,
      reason,
      attempts,
      ...(turn_id === "utt_g09_01" ? { separate_call_from: "utt_g09_02" } : {}),
      ...(!script
        ? {
            capture: {
              line_review:
                turn_id === "utt_m08_02"
                  ? "script_required"
                  : /[（）→]/u.test(row.original)
                    ? "verify_spoken_span"
                    : "verbatim",
              authorization: "human_consented",
              language_stratum: row.stratification.language_stratum,
            },
          }
        : {}),
      formal_status: "not_run",
      required_terms: script ? required[turn_id] : undefined,
      // Expose already registered adjacent turns for the writer, never splice them in.
      adjacent: plan.media_plan.filter((m) => m.turn_id !== turn_id),
    };
  });
  return {
    scope: owner,
    environment: "offline_synthetic_dev_tuning",
    counts_as_d2_or_d3: false,
    cases_sha256: sha256(readFileSync(casesFile)),
    manifest_sha256: sha256(manifestBytes),
    previous_sha: prior?.sha ?? null,
    records_sha256: fingerprint,
    sourceCounts,
    humanHoldout,
    cases: plans.length,
    missing_total: plans.flatMap((p) => p.gaps).length,
    missing_in_scope: turns.filter((t) => t.missing).length,
    turns,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { values, positionals } = parseArgs({
    options: {
      plan: { type: "boolean" },
      previous: { type: "string" },
      records: { type: "string" },
      expected: { type: "string" },
    },
    allowPositionals: true,
  });
  let output;
  if (values.plan) {
    assert.ok(
      positionals.length && Object.keys(values).length === 1,
      "expected_attempts",
    );
    const { engines, recognizer_runtime } = criteria;
    const plans = positionals.map(planAttempt);
    for (const { turn } of plans) {
      assert.ok(
        !manifest.utterances.some(
          (u) =>
            u.turn_id === turn.turn_id && u.source_type !== "noise_overlay",
        ),
        "use_registered_original",
      );
    }
    output = { engines, recognizer_runtime, plans };
  } else {
    assert.equal(positionals.length, 0);
    output = await inventory(values);
  }
  console.log(JSON.stringify(output, null, 2));
}
