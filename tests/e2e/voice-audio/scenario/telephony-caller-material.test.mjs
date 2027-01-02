import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  callerScript,
  proceduralNoiseWav,
  synthesisInput,
} from "../../../fixtures/voice-audio-e2e/sources.mjs";
import {
  sha256,
  validateCorpus,
} from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { transcodeWavToPcmu } from "../../../fixtures/voice-audio-e2e/wav.mjs";
import {
  acceptedCriterionSha256s,
  assertKnownAudioAttribution,
  buildReport,
  checkManifestSynthesisSchema,
  criterionSha256,
  describeAttempt,
  DEV47_H11_TRIGGER_FORBIDDEN,
  EXCLUDED_DISPATCHED_TURNS,
  expectedAttemptId,
  judgeRecord,
  judgeText,
  PREVIOUS_ROUND_BASELINE,
  readPhoneNumber,
  readSpecification,
  reportFromFiles,
  TARGET_TURN_IDS,
  turnOf,
} from "./telephony-caller-material.mjs";

const casesUrl = new URL(
  "../../../fixtures/voice-customer-service/cases-86.json",
  import.meta.url,
);
const manifestUrl = new URL(
  "../../../fixtures/voice-audio-e2e/manifest.json",
  import.meta.url,
);
const scriptPath = fileURLToPath(
  new URL("telephony-caller-material.mjs", import.meta.url),
);
const measureScriptPath = fileURLToPath(
  new URL("telephony-caller-material-measure.py", import.meta.url),
);
const manifestDir = fileURLToPath(
  new URL("../../../fixtures/voice-audio-e2e", import.meta.url),
);
const bookingResponsesDir = join(manifestDir, "booking-responses");
const bookingResponsesManifest = JSON.parse(
  readFileSync(join(bookingResponsesDir, "manifest.json"), "utf8"),
);
const triggerAudioDir = fileURLToPath(
  new URL("trigger-audio", import.meta.url),
);
const triggerAudioManifest = JSON.parse(
  readFileSync(join(triggerAudioDir, "manifest.json"), "utf8"),
);

const casesData = JSON.parse(readFileSync(casesUrl, "utf8"));
const manifest = JSON.parse(readFileSync(manifestUrl, "utf8"));
const unregisteredUtterances = manifest.utterances.filter(
  (u) => !TARGET_TURN_IDS.includes(u.turn_id),
);
const spec = readSpecification();
const { positions_ms: positions, minimum_positions: minimum } = spec.rules;

/** Distinct audible WAVs so each synthetic test attempt has unique hashes. */
function tone(seed) {
  const frames = 1600;
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i += 1) {
    wav.writeInt16LE(
      Math.round(9000 * Math.sin((i * (seed + 3)) / 40)),
      44 + i * 2,
    );
  }
  return { wav, pcmu: transcodeWavToPcmu(wav).bytes };
}

const runs = (texts) =>
  positions.map((position_ms, i) => ({
    position_ms,
    text: Array.isArray(texts) ? texts[i] : texts,
  }));

let serial = 0;
function makeAttempt(turnId, texts = {}, changes = {}, opts = {}) {
  serial += 1;
  const diagnostic = Boolean(opts.diagnostic);
  const turnSpec = turnOf(spec, turnId);
  const recipe = changes.recipe ?? (diagnostic ? "rules" : "registered");
  const voice = changes.voice ?? 68;
  const take = changes.take ?? serial;
  const audio = tone(serial);
  const described = describeAttempt(spec, turnId, recipe, voice, {
    diagnostic,
  });
  const defaultSaid = described.script;
  const heard = typeof texts === "string" ? { both: texts } : texts;
  const said = heard.both ?? defaultSaid;
  const record = {
    attempt_id: `${turnId}.${recipe}.v${voice}.${take}${diagnostic ? ".diag" : ""}`,
    evidence_kind: "offline_two_recognizers",
    origin: diagnostic ? "diagnostic_probe" : "candidate",
    turn_id: turnId,
    case_id: turnSpec.case_id,
    actor_or_layer: turnSpec.expected_actor_or_layer,
    modality: turnSpec.expected_modality,
    session_slot: turnSpec.session_slot,
    input_sha256: described.input_sha256,
    criterion_sha256: described.criterion_sha256,
    source_commit: "0".repeat(40),
    recipe,
    voice,
    take,
    synthesis: described.synthesis,
    wav_sha256: sha256(audio.wav),
    pcmu_sha256: sha256(audio.pcmu),
    stopped_early: false,
    measurements: {
      Paraformer: runs(heard.Paraformer ?? said),
      SenseVoice: runs(heard.SenseVoice ?? said),
    },
    ...changes,
  };
  return { record, audio };
}

function buildFullReport(attempts = [], options = {}) {
  const given = new Set(attempts.map(({ record }) => record.turn_id));
  const defaults = ["utt_h02_01", "utt_h10_01"]
    .filter((id) => !given.has(id))
    .map((id) => makeAttempt(id, "聽不懂"));
  const all = [...attempts, ...defaults];
  const audioMap = new Map(all.map((x) => [x.record.attempt_id, x.audio]));
  return buildReport({
    spec,
    records: all.map((x) => x.record),
    utterances: options.utterances ?? unregisteredUtterances,
    readAudio:
      options.readAudio ?? (({ attempt_id }) => audioMap.get(attempt_id)),
  });
}

const firstPositions = (n, right, wrong) =>
  positions.map((_, i) => (i < n ? right : wrong));

test("live canonical sources match the 5 target turns without overlap or drift", () => {
  assert.deepEqual(TARGET_TURN_IDS, [
    "utt_h01_02",
    "utt_h02_01",
    "utt_h10_01",
    "utt_h10_02",
    "utt_h12_01",
  ]);
  assert.equal(spec.parent_task_id, "VCS-TELEPHONY-001");
  assert.equal(spec.corpus_writer_task_id, "VOICE-E2E-86-RUN-001");
  assert.equal(positions.length, 11);
  assert.equal(minimum, 8);
  assert.deepEqual(Object.keys(spec.engines).sort(), [
    "Paraformer",
    "SenseVoice",
  ]);

  // Zero overlap with DEV-13/14/16/17's 6 dispatched turns.
  for (const excluded of EXCLUDED_DISPATCHED_TURNS) {
    assert.ok(!TARGET_TURN_IDS.includes(excluded), excluded);
  }

  // Matches previous round baseline SHA-256 and live VA-H11 trigger link.
  assert.equal(
    spec.live_fixture_sha256,
    PREVIOUS_ROUND_BASELINE.fixture_sha256,
  );
  assert.equal(spec.h11_trigger_link.case_id, "VA-H11");
  assert.equal(spec.h11_trigger_link.role, "requestCallback");
  assert.equal(spec.h11_trigger_link.source_case_id, "VA-H10");
  assert.equal(spec.h11_trigger_link.source_turn_id, "utt_h10_01");

  // Synthesizable scripts match canonical callerScript() exactly.
  assert.equal(
    turnOf(spec, "utt_h02_01").canonical_script,
    callerScript("VA-H02", "utt_h02_01"),
  );
  assert.equal(
    turnOf(spec, "utt_h10_01").canonical_script,
    callerScript("VA-H10", "utt_h10_01"),
  );
  assert.equal(synthesisInput("cases_86", "VA-H01", "utt_h01_02"), undefined);
  assert.equal(synthesisInput("cases_86", "VA-H10", "utt_h10_02"), undefined);
  assert.equal(synthesisInput("cases_86", "VA-H12", "utt_h12_01"), undefined);
});

test("readSpecification detects drift in owner, case, role, modality, and script", () => {
  const clone = () => structuredClone(casesData);

  const wrongOwner = clone();
  wrongOwner.cases.find((c) => c.case_id === "VA-H02").full_acceptance_owner =
    "VCS-JOURNEYQA-001";
  assert.throws(
    () => readSpecification({ casesData: wrongOwner }),
    /owner_mismatch:utt_h02_01/,
  );

  const wrongRole = clone();
  wrongRole.cases
    .find((c) => c.case_id === "VA-H12")
    .reproducible_inputs.turns_or_steps.find(
      (s) => s.source_utterance_ref === "utt_h12_01",
    ).actor_or_layer = "assistant_system";
  assert.throws(
    () => readSpecification({ casesData: wrongRole }),
    /actor_mismatch:utt_h12_01/,
  );

  const wrongScript = clone();
  wrongScript.cases
    .find((c) => c.case_id === "VA-H01")
    .reproducible_inputs.turns_or_steps.find(
      (s) => s.source_utterance_ref === "utt_h01_02",
    ).content_or_event = "我要找真人";
  assert.throws(
    () => readSpecification({ casesData: wrongScript }),
    /raw_script_changed:utt_h01_02/,
  );

  const brokenTrigger = {
    "VA-H11": { turns: [{ role: "requestCallback", source: null }] },
  };
  assert.throws(
    () => readSpecification({ triggers: brokenTrigger }),
    /h11_trigger_link_changed/,
  );
});

test("synthesizable turns pass when both recognisers hit >= 8/11 on canonical scripts", () => {
  for (const turnId of ["utt_h02_01", "utt_h10_01"]) {
    const a = makeAttempt(turnId);
    const result = judgeRecord(spec, a.record);
    assert.equal(result.eligible, true, turnId);
    assert.equal(result.adoptable, true, turnId);
    assert.equal(
      result.ready,
      false,
      `${turnId} unregistered must not be ready`,
    );
    for (const engine of Object.values(result.engines)) {
      assert.deepEqual(
        [engine.passed, engine.exact, engine.reasons],
        [11, 11, {}],
      );
    }
  }

  // Exact 8/11 boundary passes; 7/11 on either engine fails.
  const at8 = makeAttempt("utt_h10_01", {
    Paraformer: firstPositions(
      8,
      callerScript("VA-H10", "utt_h10_01"),
      "沒關係那你們下午兩點到四點回撥我這只電話就好",
    ),
    SenseVoice: callerScript("VA-H10", "utt_h10_01"),
  });
  assert.equal(judgeRecord(spec, at8.record).eligible, true);

  const at7 = makeAttempt("utt_h10_01", {
    Paraformer: firstPositions(
      7,
      callerScript("VA-H10", "utt_h10_01"),
      "沒關係那你們下午兩點到四點回撥我這只電話就好",
    ),
    SenseVoice: callerScript("VA-H10", "utt_h10_01"),
  });
  assert.equal(judgeRecord(spec, at7.record).eligible, false);
});

test("wrong case, wrong role/modality, and cross-session attempts are refused", () => {
  // Wrong case: utt_h02_01 claimed as VA-H01, utt_h10_01 claimed as VA-H11.
  assert.throws(
    () =>
      judgeRecord(
        spec,
        makeAttempt("utt_h02_01", {}, { case_id: "VA-H01" }).record,
      ),
    /wrong_case/,
  );
  assert.throws(
    () =>
      judgeRecord(
        spec,
        makeAttempt("utt_h10_01", {}, { case_id: "VA-H11" }).record,
      ),
    /wrong_case/,
  );

  // Wrong role / modality.
  assert.throws(
    () =>
      judgeRecord(
        spec,
        makeAttempt("utt_h02_01", {}, { actor_or_layer: "assistant_system" })
          .record,
      ),
    /wrong_role_or_modality/,
  );
  assert.throws(
    () =>
      judgeRecord(
        spec,
        makeAttempt("utt_h10_01", {}, { actor_or_layer: "caller_environment" })
          .record,
      ),
    /wrong_role_or_modality/,
  );
  assert.throws(
    () =>
      judgeRecord(
        spec,
        makeAttempt("utt_h10_01", {}, { modality: "event" }).record,
      ),
    /wrong_role_or_modality/,
  );

  // Cross-session slots: H10 A vs B vs H11 trigger.
  for (const slot of [
    "va_h10_subcase_b_callback_alternate_number",
    "va_h10_subcase_b_handoff_wait",
    "va_h11_trigger_only",
  ]) {
    assert.throws(
      () =>
        judgeRecord(
          spec,
          makeAttempt("utt_h10_01", {}, { session_slot: slot }).record,
        ),
      /cross_session_mismatch/,
    );
  }
  assert.throws(
    () =>
      judgeRecord(
        spec,
        makeAttempt(
          "utt_h10_02",
          {},
          { session_slot: "va_h10_subcase_a_callback_original_ani" },
          { diagnostic: true },
        ).record,
      ),
    /cross_session_mismatch/,
  );
});

test("DEV-47 VA-H11 trigger clip is strictly rejected for VA-H10 / utt_h10_01", () => {
  const f = DEV47_H11_TRIGGER_FORBIDDEN;
  assert.throws(
    () =>
      judgeRecord(
        spec,
        makeAttempt("utt_h10_01", {}, { wav_sha256: f.wav_sha256 }).record,
      ),
    /h11_trigger_reuse_forbidden/,
  );
  assert.throws(
    () =>
      judgeRecord(
        spec,
        makeAttempt("utt_h10_01", {}, { pcmu_sha256: f.pcmu_sha256 }).record,
      ),
    /h11_trigger_reuse_forbidden/,
  );
  assert.throws(
    () =>
      judgeRecord(
        spec,
        makeAttempt("utt_h10_01", {}, { input_sha256: f.input_sha256 }).record,
      ),
    /h11_trigger_reuse_forbidden/,
  );
});

test("blocked turns (utt_h01_02, utt_h10_02, utt_h12_01) refuse synthesis and candidate records", () => {
  assert.throws(
    () => describeAttempt(spec, "utt_h01_02", "registered", 68),
    /mandarin_tts_prohibited_for_taiwanese:utt_h01_02/,
  );
  assert.throws(
    () =>
      describeAttempt(spec, "utt_h01_02", "registered", 68, {
        diagnostic: true,
      }),
    /mandarin_tts_prohibited_for_taiwanese:utt_h01_02/,
  );
  assert.throws(
    () => describeAttempt(spec, "utt_h12_01", "registered", 68),
    /reading_instruction_prohibited:utt_h12_01/,
  );
  assert.throws(
    () =>
      describeAttempt(spec, "utt_h12_01", "registered", 68, {
        diagnostic: true,
      }),
    /reading_instruction_prohibited:utt_h12_01/,
  );
  assert.throws(
    () => describeAttempt(spec, "utt_h10_02", "registered", 68),
    /multi_stage_no_single_utterance:utt_h10_02/,
  );

  // Even a diagnostic record for utt_h10_02 cannot pretend to be an adoptable candidate.
  const forgedCandidate = makeAttempt(
    "utt_h10_02",
    {},
    { origin: "candidate" },
    { diagnostic: true },
  );
  assert.throws(
    () => judgeRecord(spec, forgedCandidate.record),
    /multi_stage_no_single_utterance:utt_h10_02/,
  );

  // Forged candidate on utt_h01_02 or utt_h12_01 is refused.
  for (const [turnId, pattern] of [
    ["utt_h01_02", /mandarin_tts_prohibited_for_taiwanese/],
    ["utt_h12_01", /reading_instruction_prohibited/],
  ]) {
    const turnSpec = turnOf(spec, turnId);
    const badRecord = {
      attempt_id: `${turnId}.forged`,
      evidence_kind: "offline_two_recognizers",
      origin: "candidate",
      turn_id: turnId,
      case_id: turnSpec.case_id,
      actor_or_layer: "caller",
      modality: "audio_speech",
      session_slot: turnSpec.session_slot,
      input_sha256: sha256("forged"),
      criterion_sha256: criterionSha256(spec, turnSpec),
      source_commit: "0".repeat(40),
      recipe: "registered",
      voice: 68,
      take: 1,
      synthesis: null,
      wav_sha256: "a".repeat(64),
      pcmu_sha256: "b".repeat(64),
      stopped_early: false,
      measurements: { Paraformer: [], SenseVoice: [] },
    };
    assert.throws(() => judgeRecord(spec, badRecord), pattern);
  }
});

test("missing terms, homophones, negation flips, ordering, and time boundaries fail", () => {
  const h02 = turnOf(spec, "utt_h02_01");
  const h02Base = callerScript("VA-H02", "utt_h02_01");
  for (const [bad, reason] of [
    [h02Base.replace("保全", "宝泉"), "homophone:保全"],
    [h02Base.replace("行李箱", "行立箱"), "homophone:行李箱"],
    [h02Base.replace("僵持", "姜持"), "homophone:僵持"],
    [h02Base.replace("發生爭執", "沒發生爭執"), "negation_added"],
    [h02Base.replace("怎麼辦", ""), "term_missing"],
    ["怎麼辦" + h02Base.replace("怎麼辦", ""), "term_out_of_order"],
  ]) {
    const v = judgeText(spec, h02, bad);
    assert.equal(v.ok, false, bad);
    assert.ok(
      v.reasons.includes(reason),
      `${bad} expected ${reason}, got ${v.reasons}`,
    );
  }

  const h10 = turnOf(spec, "utt_h10_01");
  const h10Base = callerScript("VA-H10", "utt_h10_01");
  for (const [bad, reason] of [
    [h10Base.replace("這支", "这只"), "homophone:這支"],
    [h10Base.replace("回撥", "回播"), "homophone:回撥"],
    [h10Base.replace("電話", "店话"), "homophone:電話"],
    [h10Base.replace("沒關係", "有關係"), "negation_lost"],
    [h10Base.replace("回撥", "不要回撥"), "negation_added"],
    [
      h10Base.replace("下午兩點到四點", "下午兩點半到四點"),
      "time_boundary_mismatch",
    ],
    [h10Base.replace("下午兩點到四點", "下午兩點到四點半"), "term_missing"],
    [
      h10Base.replace("下午兩點到四點", "下午十二點到四點"),
      "time_boundary_mismatch",
    ],
  ]) {
    const v = judgeText(spec, h10, bad);
    assert.equal(v.ok, false, bad);
    assert.ok(
      v.reasons.includes(reason),
      `${bad} expected ${reason}, got ${v.reasons}`,
    );
  }
});

test("utt_h10_02 phone number checks reject skipped, wrong, truncated, extra, and compound digits", () => {
  const h10_2 = turnOf(spec, "utt_h10_02");
  assert.deepEqual(
    readPhoneNumber("请改打0900000222这是我的备用门号", "0900000222"),
    {
      status: "right",
      runs: ["0900000222"],
    },
  );
  assert.deepEqual(
    readPhoneNumber("请改打零九零零零零零二二二这是我的备用门号", "0900000222"),
    { status: "right", runs: ["0900000222"] },
  );

  for (const [heard, expectedReason] of [
    ["请改打这是我的备用门号", "number_missing"],
    ["请改打0900000223这是我的备用门号", "number_wrong"],
    ["请改打090000022这是我的备用门号", "number_wrong"],
    ["请改打09000002222这是我的备用门号", "number_wrong"],
    [
      "请改打零九百零零零二百二十二这是我的备用门号",
      "number_not_digit_by_digit",
    ],
  ]) {
    const v = judgeText(spec, h10_2, heard, { diagnostic: true });
    assert.equal(v.ok, false, heard);
    assert.ok(v.reasons.includes(expectedReason), `${heard} got ${v.reasons}`);
  }

  // Diagnostic probe without number rules is always marked numbers_read_by_recipe=false.
  const noRules = makeAttempt(
    "utt_h10_02",
    "请改打这是我的备用门号",
    { recipe: "registered" },
    { diagnostic: true },
  );
  const jNoRules = judgeRecord(spec, noRules.record);
  assert.equal(jNoRules.diagnostic_only, true);
  assert.equal(jNoRules.numbers_read_by_recipe, false);
  assert.equal(jNoRules.eligible, false);
  assert.equal(jNoRules.adoptable, false);
  assert.equal(jNoRules.ready, false);
  assert.equal(
    jNoRules.engines.Paraformer.reasons.tts_script_numbers_skipped,
    11,
  );

  // Even a perfect diagnostic probe transcript is NEVER eligible, adoptable, or ready.
  const perfectDiag = makeAttempt(
    "utt_h10_02",
    "請改打 0900-000-222，這是我的備用門號。",
    { recipe: "rules" },
    { diagnostic: true },
  );
  const jDiag = judgeRecord(spec, perfectDiag.record);
  assert.equal(jDiag.diagnostic_only, true);
  assert.equal(jDiag.numbers_read_by_recipe, true);
  assert.equal(jDiag.eligible, false);
  assert.equal(jDiag.adoptable, false);
  assert.equal(jDiag.ready, false);
});

test("record integrity rejects early stops before 4 misses, bad positions, swapped audio, and duplicates", () => {
  // Stopped early with only 2 misses (not yet certain).
  const premature = makeAttempt(
    "utt_h02_01",
    {},
    {
      stopped_early: true,
      measurements: {
        Paraformer: [
          { position_ms: 0, text: "錯" },
          { position_ms: 100, text: "錯" },
        ],
        SenseVoice: [],
      },
    },
  );
  assert.throws(
    () => judgeRecord(spec, premature.record),
    /stopped_before_result_was_certain/,
  );

  // Bad position order.
  const badPos = makeAttempt(
    "utt_h02_01",
    {},
    {
      measurements: {
        Paraformer: [{ position_ms: 100, text: "錯" }],
        SenseVoice: [],
      },
      stopped_early: true,
    },
  );
  assert.throws(() => judgeRecord(spec, badPos.record), /positions_invalid/);

  // Swapped WAV/PCMU for an eligible candidate.
  const good = makeAttempt("utt_h02_01");
  const other = tone(999);
  assert.throws(
    () =>
      buildFullReport([good], {
        readAudio: () => other,
      }),
    /eligible_audio_mismatch/,
  );

  // Duplicate pcmu_sha256.
  const dup = makeAttempt(
    "utt_h10_01",
    {},
    {
      wav_sha256: good.record.wav_sha256,
      pcmu_sha256: good.record.pcmu_sha256,
    },
  );
  assert.throws(() => buildFullReport([good, dup]), /pcmu_sha256_duplicated/);
});

test("unregistered passing candidates never become ready; simulated manifest advance switches to verifying registered clip", () => {
  const h02Good = makeAttempt("utt_h02_01");
  const h10Good = makeAttempt("utt_h10_01");
  const report = buildFullReport([h02Good, h10Good]);
  assert.equal(report.counts_as_d2_or_d3, false);
  assert.equal(report.formal_call_pass, false);
  assert.equal(report.summary.turns, 5);
  assert.equal(report.summary.ready, 0);
  assert.equal(report.summary.candidate_eligible, 2);
  assert.equal(report.summary.blocked, 3);
  for (const t of report.turns) {
    assert.equal(t.ready, false, t.turn_id);
    assert.equal(t.corpus_registered, false, t.turn_id);
    assert.equal(t.counts_as_d2_or_d3, false, t.turn_id);
    assert.equal(t.formal_call_pass, false, t.turn_id);
  }

  // Forward-progress check: if manifest already registered utt_h02_01 with a different PCMU,
  // the old candidate's score is NOT carried over (registered_clip_unmeasured, ready=false).
  const fakeUtterances = [
    ...unregisteredUtterances,
    {
      case_id: "VA-H02",
      turn_id: "utt_h02_01",
      original: { sha256: "1".repeat(64) },
      transcoded: { sha256: "2".repeat(64) },
    },
  ];
  const unmeasured = buildFullReport([h02Good, h10Good], {
    utterances: fakeUtterances,
  });
  const h02Row = unmeasured.turns.find((t) => t.turn_id === "utt_h02_01");
  assert.equal(h02Row.corpus_registered, true);
  assert.equal(h02Row.status, "registered_clip_unmeasured");
  assert.equal(h02Row.ready, false);
  assert.ok(
    !h02Row.missing_items.some((item) => item.includes("尚未登錄")),
    "registered turn must not report unregistered missing item",
  );

  // Wrong case_id with same turn_id/pcmu_sha256 is refused (caught as cross_case_audio_borrowed),
  // and wrong case_id with distinct hashes is refused as registered_clip_case_mismatch.
  const wrongCaseUtterances = [
    ...unregisteredUtterances,
    {
      case_id: "VA-H01",
      turn_id: "utt_h02_01",
      original: { sha256: h02Good.record.wav_sha256 },
      transcoded: { sha256: h02Good.record.pcmu_sha256 },
    },
  ];
  assert.throws(
    () =>
      buildFullReport([h02Good, h10Good], {
        utterances: wrongCaseUtterances,
      }),
    /cross_case_audio_borrowed/,
  );

  const wrongCaseDistinctAudio = [
    ...unregisteredUtterances,
    {
      case_id: "VA-H01",
      turn_id: "utt_h02_01",
      original: { sha256: "4".repeat(64) },
      transcoded: { sha256: "5".repeat(64) },
    },
  ];
  assert.throws(
    () =>
      buildFullReport([h02Good, h10Good], {
        utterances: wrongCaseDistinctAudio,
      }),
    /registered_clip_case_mismatch/,
  );

  // Same case_id/turn_id/pcmu_sha256 but mismatched wav_sha256 must NOT become ready.
  const wrongWavUtterances = [
    ...unregisteredUtterances,
    {
      case_id: "VA-H02",
      turn_id: "utt_h02_01",
      original: { sha256: "3".repeat(64) },
      transcoded: { sha256: h02Good.record.pcmu_sha256 },
    },
  ];
  const wrongWav = buildFullReport([h02Good, h10Good], {
    utterances: wrongWavUtterances,
  });
  const h02WrongWav = wrongWav.turns.find((t) => t.turn_id === "utt_h02_01");
  assert.equal(h02WrongWav.corpus_registered, true);
  assert.equal(h02WrongWav.status, "registered_clip_unmeasured");
  assert.equal(h02WrongWav.ready, false);
  assert.ok(
    !h02WrongWav.missing_items.some((item) => item.includes("尚未登錄")),
    "registered turn with mismatched wav must not report unregistered missing item",
  );

  // If manifest registered the exact case_id, turn_id, wav_sha256, and pcmu_sha256,
  // it flips to registered_clip_eligible and clears the unregistered missing item.
  const matchedUtterances = [
    ...unregisteredUtterances,
    {
      case_id: "VA-H02",
      turn_id: "utt_h02_01",
      original: { sha256: h02Good.record.wav_sha256 },
      transcoded: { sha256: h02Good.record.pcmu_sha256 },
    },
  ];
  const matched = buildFullReport([h02Good, h10Good], {
    utterances: matchedUtterances,
  });
  const h02Matched = matched.turns.find((t) => t.turn_id === "utt_h02_01");
  assert.equal(h02Matched.status, "registered_clip_eligible");
  assert.equal(h02Matched.ready, true);
  assert.deepEqual(h02Matched.missing_items, []);
  assert.equal(h02Matched.counts_as_d2_or_d3, false);
  assert.equal(h02Matched.formal_call_pass, false);
});

test("CLI enforces --check-source, refusals, and --require-ready exit code 2", () => {
  const dir = mkdtempSync(join(tmpdir(), "telephony-caller-material-test-"));
  try {
    const checkSrc = spawnSync("node", [scriptPath, "--check-source"], {
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(checkSrc.status, 0, checkSrc.stderr);
    const parsed = JSON.parse(checkSrc.stdout);
    assert.equal(parsed.turns.length, 5);
    assert.equal(parsed.fixture_matches_baseline, true);

    const refuseH01 = spawnSync(
      "node",
      [scriptPath, "--describe", "utt_h01_02", "registered", "68"],
      { encoding: "utf8", timeout: 30000 },
    );
    assert.equal(refuseH01.status, 1);
    assert.match(refuseH01.stderr, /mandarin_tts_prohibited_for_taiwanese/);

    const refuseH12 = spawnSync(
      "node",
      [scriptPath, "--describe", "utt_h12_01", "registered", "68"],
      { encoding: "utf8", timeout: 30000 },
    );
    assert.equal(refuseH12.status, 1);
    assert.match(refuseH12.stderr, /reading_instruction_prohibited/);

    const recordsDir = join(dir, "records");
    mkdirSync(recordsDir);
    for (const id of ["utt_h02_01", "utt_h10_01"]) {
      const a = makeAttempt(id);
      writeFileSync(
        join(recordsDir, `${a.record.attempt_id}.json`),
        JSON.stringify(a.record),
      );
      writeFileSync(
        join(recordsDir, `${a.record.attempt_id}.wav`),
        a.audio.wav,
      );
      writeFileSync(
        join(recordsDir, `${a.record.attempt_id}.ulaw`),
        a.audio.pcmu,
      );
    }
    // Build an isolated manifest containing only VA-H01/utt_h01_01 (copying
    // real seed files so validateCorpus passes without symlinks) so this test
    // stays independent even after the writer registers target turns.
    const h01Clip = manifest.utterances.find(
      (u) => u.case_id === "VA-H01" && u.turn_id === "utt_h01_01",
    );
    assert.ok(h01Clip);
    mkdirSync(join(dir, "seeds"), { recursive: true });
    copyFileSync(
      join(manifestDir, h01Clip.original.location),
      join(dir, h01Clip.original.location),
    );
    copyFileSync(
      join(manifestDir, h01Clip.transcoded.location),
      join(dir, h01Clip.transcoded.location),
    );
    const isoManifestPath = join(dir, "manifest.json");
    writeFileSync(
      isoManifestPath,
      JSON.stringify({
        schema_version: manifest.schema_version,
        utterances: [h01Clip],
      }),
    );

    const outReport = join(dir, "report.json");
    const run = spawnSync(
      "node",
      [
        scriptPath,
        "--records",
        recordsDir,
        "--manifest",
        isoManifestPath,
        "--out",
        outReport,
        "--require-ready",
      ],
      { encoding: "utf8", timeout: 30000 },
    );
    assert.equal(run.status, 2, run.stderr);
    const report = JSON.parse(readFileSync(outReport, "utf8"));
    assert.equal(report.summary.ready, 0);
    assert.equal(report.summary.candidate_eligible, 2);
    assert.equal(report.summary.blocked, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pinned real-VM transcripts reproduce utt_h02_01 pass, near-hit negation rejection, utt_h10_01 gap, and utt_h10_02 digit refusals", () => {
  // 1. Passing candidate utt_h02_01.slow-1.15.v90.1 (10/11 on both engines; homophone 行立箱 at 500ms PA / 800ms SV).
  const h02Clean =
    "刚才司机在医院门口跟保全发生争执而且我行李箱轮子被夹坏现在双方还在现场僵持怎么办呀";
  const h02Exact =
    "刚才司机在医院门口跟保全发生争执而且我行李箱轮子被夹坏现在双方还在现场僵持怎么办";
  const h02Homophone =
    "刚才司机在医院门口跟保全发生争执而且我行立箱轮子被夹坏现在双方还在现场僵持怎么办呀";
  const h02Pass = makeAttempt(
    "utt_h02_01",
    {
      Paraformer: positions.map((ms) => (ms === 500 ? h02Homophone : h02Clean)),
      SenseVoice: positions.map((ms) => {
        if (ms === 0 || ms === 100) return h02Exact;
        if (ms === 800) return h02Homophone;
        return h02Clean;
      }),
    },
    {
      attempt_id: "utt_h02_01.slow-1.15.v90.1",
      recipe: "slow-1.15",
      voice: 90,
      take: 1,
      wav_sha256:
        "8b4939fb674c90400a8e246ad101d221f848d34619c8a2563995dd9f4326dcfb",
      pcmu_sha256:
        "888d5b57d4036a6e3b4ed4da889e9c16ec6acf34dda65f4ef52a081fafc76666",
    },
  );
  const jPass = judgeRecord(spec, h02Pass.record);
  assert.equal(jPass.eligible, true);
  // Registered since VOICE-E2E-86-RUN-001-DEV-18, which allowed this speed.
  assert.equal(jPass.manifest_schema_compatible, true);
  assert.deepEqual(jPass.manifest_schema_issues, []);
  assert.equal(jPass.adoptable, true);
  assert.equal(jPass.directly_registrable, true);
  assert.equal(jPass.ready, false);
  assert.equal(jPass.engines.Paraformer.passed, 10);
  assert.equal(jPass.engines.Paraformer.exact, 0);
  assert.deepEqual(jPass.engines.Paraformer.reasons, { "homophone:行李箱": 1 });
  assert.equal(jPass.engines.SenseVoice.passed, 10);
  assert.equal(jPass.engines.SenseVoice.exact, 2);
  assert.deepEqual(jPass.engines.SenseVoice.reasons, { "homophone:行李箱": 1 });

  // 2. Near-hit rejection utt_h02_01.slow-1.3.v90.1: spurious tail negation "不" fails strict check.
  const h02Neg = makeAttempt(
    "utt_h02_01",
    {},
    {
      attempt_id: "utt_h02_01.slow-1.3.v90.1",
      recipe: "slow-1.3",
      voice: 90,
      take: 1,
      stopped_early: true,
      measurements: {
        Paraformer: [
          {
            position_ms: 0,
            text: "刚才司机在医院门口根保全发生争执而且我行李箱轮子被夹坏了现在双方还在现场僵持怎么办也",
          },
          {
            position_ms: 100,
            text: "刚才司机在医院门口跟保全发生争执而且我行李箱轮子被夹坏现在双方还在现场僵持不怎么办也",
          },
          {
            position_ms: 200,
            text: "刚才司机在医院门口跟保全发生争执而且我行李箱轮子被夹坏现在双方还在现场僵持不怎么办也",
          },
          {
            position_ms: 300,
            text: "刚才司机在医院门口根保全发生争执而且我行李箱轮子被夹坏了现在双方还在现场僵持怎么办也",
          },
          {
            position_ms: 400,
            text: "刚才司机在医院门口跟保全发生争执而且我行李箱轮子被夹坏现在双方还在现场僵持不怎么办也",
          },
          {
            position_ms: 500,
            text: "刚才司机在医院门口跟保全发生争执而且我行李箱轮子被夹坏现在双方还在现场僵持不怎么办也",
          },
        ],
        SenseVoice: [],
      },
    },
  );
  const jNeg = judgeRecord(spec, h02Neg.record);
  assert.equal(jNeg.eligible, false);
  assert.equal(jNeg.engines.Paraformer.passed, 2);
  assert.equal(jNeg.engines.Paraformer.reasons.negation_added, 4);

  // 3. Closest canonical utt_h10_01 attempt (registered.v93.3: 5/9 on Paraformer).
  const h10Closest = makeAttempt(
    "utt_h10_01",
    {},
    {
      attempt_id: "utt_h10_01.registered.v93.3",
      recipe: "registered",
      voice: 93,
      take: 3,
      stopped_early: true,
      measurements: {
        Paraformer: [
          {
            position_ms: 0,
            text: "没关系那你们下午两点到四点回拨我这支电话就好",
          },
          {
            position_ms: 100,
            text: "没关系那你们下午两点到四点回播我这只电话就好",
          },
          {
            position_ms: 200,
            text: "没关系那你们下午两点到四点回播我这支电话就好",
          },
          {
            position_ms: 300,
            text: "没关系那你们下午两点到四点回拨我这支电话就好",
          },
          {
            position_ms: 400,
            text: "没关系那你们下午两点到四点回拨我这支电话就好",
          },
          {
            position_ms: 500,
            text: "没关系的那你们下午两点到四点回拨我这支电话就好",
          },
          {
            position_ms: 600,
            text: "没关系那你们下午两点到四点回拨我这只电话就好",
          },
          {
            position_ms: 700,
            text: "没关系那你们下午两点到四点回拨我这支电话就好",
          },
          {
            position_ms: 800,
            text: "没关系的那你们下午两点到四点回拨我这只电话就好",
          },
        ],
        SenseVoice: [],
      },
    },
  );
  const jH10 = judgeRecord(spec, h10Closest.record);
  assert.equal(jH10.eligible, false);
  assert.equal(jH10.engines.Paraformer.passed, 5);
  assert.deepEqual(jH10.engines.Paraformer.reasons, {
    "homophone:回撥": 2,
    "homophone:這支": 3,
  });

  // 4. Real utt_h10_02 diagnostic probes: skipped digits (registered) and compound numerals (rules).
  const diagReg = makeAttempt(
    "utt_h10_02",
    "请改打这是我的备用门号",
    {
      attempt_id: "utt_h10_02.registered.v68.1.diag",
      recipe: "registered",
      voice: 68,
      take: 1,
      wav_sha256:
        "8782fc8b362c4e654ca8973966dcdc130e222cea6ee79706c68f92103fe82930",
      pcmu_sha256:
        "66f4b4e51026426df98247379ea0ba29cc3e7b8117e9af14c43ba3c5a69718cf",
    },
    { diagnostic: true },
  );
  const jDiagReg = judgeRecord(spec, diagReg.record);
  assert.equal(jDiagReg.eligible, false);
  assert.equal(jDiagReg.numbers_read_by_recipe, false);
  assert.deepEqual(jDiagReg.engines.Paraformer.reasons, {
    number_missing: 11,
    tts_script_numbers_skipped: 11,
  });

  const diagRules = makeAttempt(
    "utt_h10_02",
    "请改打零九百零零零二百二十二这是我的备用门号",
    {
      attempt_id: "utt_h10_02.rules.v68.1.diag",
      recipe: "rules",
      voice: 68,
      take: 1,
      wav_sha256:
        "9739082563c3944f30e894bcbebd7168b3077e3cc323b1f6efbbcc0d3a1d2a71",
      pcmu_sha256:
        "c1d1768d9fd3d1eef549a83e922af72d2cd7561f4d4c4cfa8b04147112e9489b",
    },
    { diagnostic: true },
  );
  const jDiagRules = judgeRecord(spec, diagRules.record);
  assert.equal(jDiagRules.eligible, false);
  assert.equal(jDiagRules.numbers_read_by_recipe, true);
  assert.deepEqual(jDiagRules.engines.Paraformer.reasons, {
    number_not_digit_by_digit: 11,
  });
});

test("reportFromFiles rejects cross-case borrowed manifest audio and readSpecification enforces global turn uniqueness", async () => {
  // Exact Codex2 repro: swap utt_h02_01's wav/pcmu hashes to real manifest VA-H01/utt_h01_01.
  const h01Clip = manifest.utterances.find(
    (u) => u.case_id === "VA-H01" && u.turn_id === "utt_h01_01",
  );
  assert.ok(h01Clip);
  const dir = mkdtempSync(join(tmpdir(), "telephony-caller-borrow-"));
  try {
    const forgedH02 = makeAttempt(
      "utt_h02_01",
      {},
      {
        attempt_id: "utt_h02_01.slow-1.15.v90.1",
        recipe: "slow-1.15",
        voice: 90,
        take: 1,
        wav_sha256: h01Clip.original.sha256,
        pcmu_sha256: h01Clip.transcoded.sha256,
      },
    );
    const h10Fallback = makeAttempt("utt_h10_01", "聽不懂");
    for (const item of [forgedH02, h10Fallback]) {
      writeFileSync(
        join(dir, `${item.record.attempt_id}.json`),
        JSON.stringify(item.record),
      );
    }
    await assert.rejects(
      () => reportFromFiles({ records: dir }),
      /cross_case_audio_borrowed:utt_h02_01\.slow-1\.15\.v90\.1:VA-H01\/utt_h01_01/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Global turn uniqueness: adding utt_h02_01's step onto VA-H01 must fail.
  const dupGlobal = structuredClone(casesData);
  const h02Step = structuredClone(
    dupGlobal.cases
      .find((c) => c.case_id === "VA-H02")
      .reproducible_inputs.turns_or_steps.find(
        (s) => s.source_utterance_ref === "utt_h02_01",
      ),
  );
  dupGlobal.cases
    .find((c) => c.case_id === "VA-H01")
    .reproducible_inputs.turns_or_steps.push(h02Step);
  assert.throws(
    () => readSpecification({ casesData: dupGlobal }),
    /turn_duplicated_across_cases:utt_h02_01/,
  );
});

test("H10 A and B reject reversed callback commands, cross-session content, extended times, compound trailing units, and out-of-order phone numbers", async () => {
  const h10a = turnOf(spec, "utt_h10_01");
  const h10aBase = callerScript("VA-H10", "utt_h10_01");
  const h10b = turnOf(spec, "utt_h10_02");

  const aNegatives = [
    ["那你們下午兩點到四點不要回撥我這支電話就好。", "negation_added"],
    ["沒關係，那你們下午兩點到四點別回撥我這支電話就好。", "negation_added"],
    ["没关系，那你们下午两点到四点别回拨我这支电话就好。", "negation_added"],
    [
      "沒關係，那你們下午兩點到四點取消回撥我這支電話就好。",
      "action_or_meaning_changed",
    ],
    [h10aBase.replace("四點", "四點以外"), "time_boundary_mismatch"],
    [h10aBase.replace("四點", "四點改成五點"), "time_boundary_mismatch"],
    [h10aBase.replace("四點", "四點１５分"), "time_boundary_mismatch"],
    [h10a.raw_text, "stage_annotation_spoken"],
    [h10a.raw_text.replace(/[（）]/gu, ""), "stage_annotation_spoken"],
    [
      h10aBase.replace("我這支電話", "我朋友這支電話"),
      "unexpected_surrounding_text",
    ],
    [h10aBase + h10b.diagnostic_span.text, "cross_session_content"],
    [h10aBase.replace("四點", "四點兩分"), "time_boundary_mismatch"],
  ];
  for (const [bad, reason] of aNegatives) {
    const v = judgeText(spec, h10a, bad);
    assert.equal(v.ok, false, bad);
    assert.ok(
      v.reasons.includes(reason),
      `${bad} expected ${reason}, got ${v.reasons}`,
    );
  }
  const negRecord = makeAttempt(
    "utt_h10_01",
    "那你們下午兩點到四點不要回撥我這支電話就好。",
  );
  const jNegRecord = judgeRecord(spec, negRecord.record);
  assert.equal(jNegRecord.eligible, false);
  assert.equal(jNegRecord.adoptable, false);
  assert.equal(jNegRecord.engines.Paraformer.passed, 0);
  assert.equal(jNegRecord.engines.SenseVoice.passed, 0);

  const h02 = turnOf(spec, "utt_h02_01");
  const h02Base = callerScript("VA-H02", "utt_h02_01");
  const h12 = turnOf(spec, "utt_h12_01");
  const h02Negatives = [
    [h02Base + h10b.diagnostic_span.text, "cross_session_content"],
    [h02Base + h12.raw_text, "stage_annotation_spoken"],
    ["（註記）" + h02Base, "stage_annotation_spoken"],
  ];
  for (const [bad, reason] of h02Negatives) {
    const v = judgeText(spec, h02, bad);
    assert.equal(v.ok, false, bad);
    assert.ok(
      v.reasons.includes(reason),
      `${bad} expected ${reason}, got ${v.reasons}`,
    );
  }

  assert.equal(
    readPhoneNumber("請改打0900000222百這是我的備用門號", "0900000222").status,
    "not_digit_by_digit",
  );
  assert.equal(
    readPhoneNumber("請改打 0900-000-222９，這是我的備用門號。", "0900000222")
      .status,
    "wrong",
  );
  assert.equal(
    readPhoneNumber("請改打 0900-000-222萬，這是我的備用門號。", "0900000222")
      .status,
    "not_digit_by_digit",
  );
  const bNegatives = [
    ["請改打0900000222百，這是我的備用門號", "number_not_digit_by_digit"],
    ["請改打 0900-000-222９，這是我的備用門號。", "number_wrong"],
    ["請改打 0900-000-222萬，這是我的備用門號。", "number_not_digit_by_digit"],
    [h10b.raw_text, "stage_annotation_spoken"],
    ["0900000222請改打，這是我的備用門號", "term_out_of_order"],
    ["請改打，這是我的備用門號0900000222", "term_out_of_order"],
  ];
  for (const [bad, reason] of bNegatives) {
    const v = judgeText(spec, h10b, bad, { diagnostic: true });
    assert.equal(v.ok, false, bad);
    assert.ok(
      v.reasons.includes(reason),
      `${bad} expected ${reason}, got ${v.reasons}`,
    );
  }

  const bGoodText = "請改打0900000222，這是我的備用門號";
  assert.equal(judgeText(spec, h10b, bGoodText, { diagnostic: true }).ok, true);
  const bGoodRec = judgeRecord(
    spec,
    makeAttempt(
      "utt_h10_02",
      bGoodText,
      { recipe: "rules" },
      { diagnostic: true },
    ).record,
  );
  assert.equal(bGoodRec.diagnostic_only, true);
  assert.equal(bGoodRec.eligible, false);
  assert.equal(bGoodRec.adoptable, false);
  assert.equal(bGoodRec.ready, false);

  // Positive controls: Traditional, Simplified, legal modal particles.
  assert.equal(
    judgeText(
      spec,
      h10a,
      "沒關係啊，那你們下午兩點到四點回撥我這支電話就好呀。",
    ).ok,
    true,
  );
  assert.equal(
    judgeText(spec, h10a, "没关系那你们下午两点到四点回拨我这支电话就好").ok,
    true,
  );
  assert.equal(
    judgeText(
      spec,
      h02,
      "刚才司机在医院门口根保全发生争执而且我行李箱轮子被夹坏了现在双方还在现场僵持怎么办也",
    ).ok,
    true,
  );
  assert.equal(
    judgeText(
      spec,
      h02,
      "刚才司机在医院门口跟保全发生争执而且我行李箱轮子被夹坏现在双方还在现场僵持怎么办呀",
    ).ok,
    true,
  );

  // CLI --judge-text check on cancellation reversal.
  const cliCancel = spawnSync(
    "node",
    [
      scriptPath,
      "--judge-text",
      "utt_h10_01",
      "沒關係，那你們下午兩點到四點取消回撥我這支電話就好。",
    ],
    { encoding: "utf8", timeout: 30000 },
  );
  assert.equal(cliCancel.status, 0, cliCancel.stderr);
  const cliCancelOut = JSON.parse(cliCancel.stdout);
  assert.equal(cliCancelOut.ok, false);
  assert.ok(cliCancelOut.reasons.includes("action_or_meaning_changed"));
  assert.ok(cliCancelOut.reasons.includes("unexpected_surrounding_text"));

  // Adversarial texts across 11+11 positions fail judgeRecord, simulated registration, and reportFromFiles.
  const cancelAttempt = makeAttempt(
    "utt_h10_01",
    "沒關係，那你們下午兩點到四點取消回撥我這支電話就好。",
  );
  const h02PlusBAttempt = makeAttempt(
    "utt_h02_01",
    h02Base + h10b.diagnostic_span.text,
  );
  for (const [label, att] of [
    ["cancel", cancelAttempt],
    ["h02+B", h02PlusBAttempt],
  ]) {
    const judged = judgeRecord(spec, att.record);
    assert.equal(judged.eligible, false, label);
    assert.equal(judged.adoptable, false, label);
    assert.equal(judged.ready, false, label);
    assert.equal(judged.engines.Paraformer.passed, 0, label);
    assert.equal(judged.engines.SenseVoice.passed, 0, label);
  }
  const simRegReport = buildFullReport([cancelAttempt, h02PlusBAttempt], {
    utterances: [
      ...unregisteredUtterances,
      {
        case_id: "VA-H10",
        turn_id: "utt_h10_01",
        original: { sha256: cancelAttempt.record.wav_sha256 },
        transcoded: { sha256: cancelAttempt.record.pcmu_sha256 },
      },
      {
        case_id: "VA-H02",
        turn_id: "utt_h02_01",
        original: { sha256: h02PlusBAttempt.record.wav_sha256 },
        transcoded: { sha256: h02PlusBAttempt.record.pcmu_sha256 },
      },
    ],
  });
  for (const turnId of ["utt_h02_01", "utt_h10_01"]) {
    const t = simRegReport.turns.find((x) => x.turn_id === turnId);
    assert.equal(t.ready, false, turnId);
    assert.equal(t.status, "gap", turnId);
    const h = simRegReport.handoff_for_corpus_writer.find(
      (x) => x.turn_id === turnId,
    );
    assert.equal(h.ready, false, turnId);
    assert.equal(h.selected_attempt_id, null, turnId);
  }

  const advDir = mkdtempSync(join(tmpdir(), "telephony-caller-f2-adv-"));
  try {
    for (const att of [cancelAttempt, h02PlusBAttempt]) {
      writeFileSync(
        join(advDir, `${att.record.attempt_id}.json`),
        JSON.stringify(att.record),
      );
      writeFileSync(
        join(advDir, `${att.record.attempt_id}.wav`),
        att.audio.wav,
      );
      writeFileSync(
        join(advDir, `${att.record.attempt_id}.ulaw`),
        att.audio.pcmu,
      );
    }
    const advReport = await reportFromFiles({ records: advDir });
    // The real H02 clip is registered, but its own record is not in here.
    for (const [turnId, status] of [
      ["utt_h02_01", "registered_clip_unmeasured"],
      ["utt_h10_01", "gap"],
    ]) {
      const t = advReport.turns.find((x) => x.turn_id === turnId);
      assert.equal(t.status, status, turnId);
      assert.equal(t.ready, false, turnId);
      const h = advReport.handoff_for_corpus_writer.find(
        (x) => x.turn_id === turnId,
      );
      assert.equal(h.selected_attempt_id, null, turnId);
      assert.equal(h.ready, false, turnId);
    }
  } finally {
    rmSync(advDir, { recursive: true, force: true });
  }

  // Verify Python measure.py delegates to formal judgeText so hints match exactly.
  const pyCheck = spawnSync(
    "python3",
    [
      "-B",
      "-c",
      `
import importlib.util, json, sys, wave, struct
spec = importlib.util.spec_from_file_location("m", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
import io
buf = io.BytesIO()
with wave.open(buf, "wb") as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(8000)
    w.writeframes(b"\\x00\\x00" * 160)
ulaw = b"\\xff" * 160
cases = json.loads(sys.argv[2])
for turn, diag, text, expected_text_ok, expected_pass in cases:
    plan = mod.describe(turn, diagnostic=diag)
    mod.hear = lambda _r, _p, _pos, t=text: t
    heard, complete, passed_both = mod.measure({"Paraformer": object(), "SenseVoice": object()}, ulaw, plan, False)
    assert passed_both == expected_pass, (turn, text, passed_both, expected_pass)
    if expected_text_ok:
        assert complete, (turn, text, "expected full run on valid text")
    else:
        assert not complete, (turn, text, "expected early stop")
        assert len(heard["Paraformer"]) == 4, (turn, text, len(heard["Paraformer"]))
# Exact 8/11 positive boundary on utt_h10_01.
seq = [0]
def hear_8(_r, _p, _pos):
    i = seq[0] % 11
    seq[0] += 1
    return "沒關係，那你們下午兩點到四點回撥我這支電話就好。" if i < 8 else "沒關係，那你們下午兩點到四點取消回撥我這支電話就好。"
mod.hear = hear_8
heard8, complete8, passed8 = mod.measure({"Paraformer": object(), "SenseVoice": object()}, ulaw, mod.describe("utt_h10_01"), False)
assert complete8 and passed8, (complete8, passed8)
print("OK")
`,
      measureScriptPath,
      JSON.stringify([
        ...aNegatives.map(([t]) => ["utt_h10_01", false, t, false, false]),
        ...h02Negatives.map(([t]) => ["utt_h02_01", false, t, false, false]),
        ...bNegatives.map(([t]) => ["utt_h10_02", true, t, false, false]),
        ["utt_h10_02", true, bGoodText, true, false],
      ]),
    ],
    { encoding: "utf8", timeout: 120000 },
  );
  assert.equal(pyCheck.status, 0, pyCheck.stderr || pyCheck.stdout);
  assert.equal(pyCheck.stdout.trim(), "OK");
});

test("measure.py protects existing wav/ulaw/json artifacts from overwrite and accepts non-existent --out directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "telephony-caller-measure-py-"));
  try {
    const pyCheck = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `
import hashlib, importlib.util, math, pathlib, shutil, struct, sys, wave

base = pathlib.Path(sys.argv[2])
spec = importlib.util.spec_from_file_location("m", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# Verify ancestor disk lookup works on a brand-new nested directory.
nested = base / "nested" / "brand-new-dir"
assert not nested.exists()
ancestor = mod.existing_ancestor(nested)
assert ancestor.exists()
mod.require_disk(nested, 0)

def fake_require_disk(path, min_gib=20):
    anc = mod.existing_ancestor(path)
    shutil.disk_usage(anc)

def fake_synthesise(_options, _plan, wav_path):
    with wave.open(str(wav_path), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(8000)
        samples = [int(9000 * math.sin(i * 3 / 40)) for i in range(1600)]
        w.writeframes(struct.pack("<" + "h" * len(samples), *samples))

mod.require_disk = fake_require_disk
mod.pin = lambda _p, _e: None
mod.load_recognisers = lambda _o, _e, _w: {"Paraformer": object(), "SenseVoice": object()}
mod.synthesise = fake_synthesise
mod.hear = lambda _r, _p, _pos: "沒關係，那你們下午兩點到四點回撥我這支電話就好。"

# 1. Non-existent --out directory succeeds and creates all 3 files.
sys.argv = [
    sys.argv[1], "--out", str(nested), "--full", "--keep-audio",
    "--cli", str(base), "--wheel", str(base), "--paraformer", str(base),
    "utt_h10_01:registered:93:4",
]
mod.main()
prefix = nested / "utt_h10_01.registered.v93.4"
orig_bytes = {ext: pathlib.Path(f"{prefix}.{ext}").read_bytes() for ext in ("json", "wav", "ulaw")}
assert all(orig_bytes.values())

# 2. Re-running same attempt fails before overwriting any of the 3 files.
try:
    mod.main()
    raise AssertionError("expected SystemExit on existing outputs")
except SystemExit as exc:
    assert "output_already_exists" in str(exc), str(exc)
for ext, expected in orig_bytes.items():
    assert pathlib.Path(f"{prefix}.{ext}").read_bytes() == expected, ext

# 3. Pre-existing .wav alone (no .json) also refuses without overwriting .wav.
wav_only_dir = base / "wav-only"
wav_only_dir.mkdir()
wav_only = wav_only_dir / "utt_h10_01.registered.v93.4.wav"
sentinel = b"SENTINEL_WAV_BYTES"
wav_only.write_bytes(sentinel)
sys.argv = [
    sys.argv[1], "--out", str(wav_only_dir), "--full", "--keep-audio",
    "--cli", str(base), "--wheel", str(base), "--paraformer", str(base),
    "utt_h10_01:registered:93:4",
]
try:
    mod.main()
    raise AssertionError("expected SystemExit on existing wav")
except SystemExit as exc:
    assert "output_already_exists" in str(exc), str(exc)
assert wav_only.read_bytes() == sentinel
assert not (wav_only_dir / "utt_h10_01.registered.v93.4.json").exists()
assert not (wav_only_dir / "utt_h10_01.registered.v93.4.ulaw").exists()
print("OK")
`,
        measureScriptPath,
        dir,
      ],
      { encoding: "utf8", timeout: 60000 },
    );
    assert.equal(pyCheck.status, 0, pyCheck.stderr || pyCheck.stdout);
    assert.equal(pyCheck.stdout.trim().split("\n").at(-1), "OK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("criterion_sha256 and --check-source are locale-independent and preserve Round-1 evidence verifiability", () => {
  const cRun = spawnSync("node", [scriptPath, "--check-source"], {
    encoding: "utf8",
    timeout: 30000,
    env: { ...process.env, LC_ALL: "C.UTF-8" },
  });
  const zhRun = spawnSync("node", [scriptPath, "--check-source"], {
    encoding: "utf8",
    timeout: 30000,
    env: { ...process.env, LC_ALL: "zh_TW.UTF-8" },
  });
  assert.equal(cRun.status, 0, cRun.stderr);
  assert.equal(zhRun.status, 0, zhRun.stderr);
  assert.equal(cRun.stdout, zhRun.stdout);

  const round1Hashes = {
    utt_h02_01:
      "2eafcf4f39dbf5d1f44783eb85c37e178a482e45caa331244b9ee7920ee26561",
    utt_h10_01:
      "6706ed3e75878663790e63d79c785899874a261877a974fa9be0529d83e2ebdb",
    utt_h10_02:
      "26f2d156871db3d2df436263361fb0d82ecdd58212697d6a0f83f3e29e566a6f",
  };
  for (const [turnId, legacyHash] of Object.entries(round1Hashes)) {
    const turnSpec = turnOf(spec, turnId);
    assert.ok(
      acceptedCriterionSha256s(spec, turnSpec).includes(legacyHash),
      `${turnId} missing Round-1 hash ${legacyHash}`,
    );
    const diag = turnId === "utt_h10_02";
    const attempt = makeAttempt(
      turnId,
      {},
      { criterion_sha256: legacyHash },
      { diagnostic: diag },
    );
    assert.doesNotThrow(() => judgeRecord(spec, attempt.record));
  }

  // Buggy Round-1 zh_TW hash must still be rejected.
  const buggyZhHash =
    "29bbfce6366f44cd84f615b6cd1b62dc7d7e1cfefbb327bf507992f243e5efab";
  assert.throws(
    () =>
      judgeRecord(
        spec,
        makeAttempt("utt_h02_01", {}, { criterion_sha256: buggyZhHash }).record,
      ),
    /criterion_mismatch/,
  );
});

test("handoff_for_corpus_writer binds ready, status, origin, hashes, and recipe to the registered clip and isolates unregistered alternatives", () => {
  const h02Base = callerScript("VA-H02", "utt_h02_01");
  const h02Homophone = h02Base.replace("行李箱", "行立箱");
  const low = makeAttempt(
    "utt_h02_01",
    {
      Paraformer: firstPositions(10, h02Base, h02Homophone),
      SenseVoice: firstPositions(10, h02Base, h02Homophone),
    },
    { recipe: "slow-1.1", voice: 90 },
  );
  const high = makeAttempt("utt_h02_01", h02Base, {
    recipe: "registered",
    voice: 68,
  });

  // 1. Registered lower-scoring candidate wins handoff; higher unregistered stays alternative.
  const regLow = buildFullReport([low, high], {
    utterances: [
      ...unregisteredUtterances,
      {
        case_id: "VA-H02",
        turn_id: "utt_h02_01",
        original: { sha256: low.record.wav_sha256 },
        transcoded: { sha256: low.record.pcmu_sha256 },
      },
    ],
  });
  const lowHandoff = regLow.handoff_for_corpus_writer.find(
    (h) => h.turn_id === "utt_h02_01",
  );
  assert.equal(lowHandoff.status, "registered_clip_eligible");
  assert.equal(lowHandoff.ready, true);
  assert.equal(lowHandoff.selected_attempt_id, low.record.attempt_id);
  assert.equal(lowHandoff.selected_origin, "candidate");
  assert.equal(lowHandoff.selected_registered, true);
  assert.equal(lowHandoff.wav_sha256, low.record.wav_sha256);
  assert.equal(lowHandoff.pcmu_sha256, low.record.pcmu_sha256);
  assert.equal(lowHandoff.recipe, "slow-1.1");
  assert.equal(lowHandoff.voice, 90);
  assert.equal(lowHandoff.synthesis_command, low.record.synthesis.command);
  assert.equal(lowHandoff.selected_engines.Paraformer.passed, 10);
  assert.equal(lowHandoff.selected_engines.SenseVoice.passed, 10);
  assert.equal(
    lowHandoff.best_other_attempt.attempt_id,
    high.record.attempt_id,
  );
  assert.equal(lowHandoff.best_other_attempt.engines.Paraformer.passed, 11);
  assert.equal(lowHandoff.best_other_attempt.registered, false);
  assert.equal(lowHandoff.best_other_attempt.ready, false);
  assert.equal(lowHandoff.alternative_candidates.length, 1);
  assert.equal(
    lowHandoff.alternative_candidates[0].attempt_id,
    high.record.attempt_id,
  );
  assert.equal(lowHandoff.alternative_candidates[0].registered, false);
  assert.equal(lowHandoff.alternative_candidates[0].ready, false);
  assert.equal(
    lowHandoff.alternative_candidates[0].pcmu_sha256,
    high.record.pcmu_sha256,
  );

  // 2. Registered corpus clip alone and alongside a higher-scoring unregistered candidate.
  const corpusAudio = tone(777);
  const corpusTake = makeAttempt(
    "utt_h02_01",
    {
      Paraformer: firstPositions(9, h02Base, h02Homophone),
      SenseVoice: firstPositions(9, h02Base, h02Homophone),
    },
    {
      attempt_id: `utt_h02_01.corpus.${sha256(corpusAudio.pcmu).slice(0, 8)}`,
      origin: "corpus",
      recipe: null,
      voice: null,
      take: null,
      synthesis: null,
      wav_sha256: sha256(corpusAudio.wav),
      pcmu_sha256: sha256(corpusAudio.pcmu),
    },
  );
  corpusTake.audio = corpusAudio;
  const regCorpusUtterances = [
    ...unregisteredUtterances,
    {
      case_id: "VA-H02",
      turn_id: "utt_h02_01",
      original: { sha256: corpusTake.record.wav_sha256 },
      transcoded: { sha256: corpusTake.record.pcmu_sha256 },
    },
  ];
  for (const list of [[corpusTake], [corpusTake, high]]) {
    const rep = buildFullReport(list, { utterances: regCorpusUtterances });
    const h = rep.handoff_for_corpus_writer.find(
      (x) => x.turn_id === "utt_h02_01",
    );
    assert.equal(h.status, "registered_clip_eligible");
    assert.equal(h.ready, true);
    assert.equal(h.selected_attempt_id, corpusTake.record.attempt_id);
    assert.equal(h.selected_origin, "corpus");
    assert.equal(h.selected_registered, true);
    assert.equal(h.wav_sha256, corpusTake.record.wav_sha256);
    assert.equal(h.pcmu_sha256, corpusTake.record.pcmu_sha256);
    assert.equal(h.recipe, null);
    assert.equal(h.voice, null);
    assert.equal(h.synthesis_command, null);
    if (list.length === 2) {
      assert.equal(h.alternative_candidates.length, 1);
      assert.equal(
        h.alternative_candidates[0].attempt_id,
        high.record.attempt_id,
      );
      assert.equal(h.alternative_candidates[0].registered, false);
      assert.equal(h.alternative_candidates[0].ready, false);
    } else {
      assert.deepEqual(h.alternative_candidates, []);
    }
  }

  // 3. Unregistered control selects highest-scoring candidate with ready=false.
  const unreg = buildFullReport([low, high]);
  const unregHandoff = unreg.handoff_for_corpus_writer.find(
    (h) => h.turn_id === "utt_h02_01",
  );
  assert.equal(unregHandoff.status, "candidate_eligible");
  assert.equal(unregHandoff.ready, false);
  assert.equal(unregHandoff.selected_attempt_id, high.record.attempt_id);
  assert.equal(unregHandoff.selected_registered, false);
  assert.equal(unregHandoff.alternative_candidates.length, 1);
  assert.equal(
    unregHandoff.alternative_candidates[0].attempt_id,
    low.record.attempt_id,
  );
  assert.equal(unregHandoff.alternative_candidates[0].registered, false);
  assert.equal(unregHandoff.alternative_candidates[0].ready, false);

  // 4. Registered unmeasured clip binds registered hashes and keeps candidate in alternatives.
  const unmeas = buildFullReport([high], {
    utterances: [
      ...unregisteredUtterances,
      {
        case_id: "VA-H02",
        turn_id: "utt_h02_01",
        original: { sha256: "1".repeat(64) },
        transcoded: { sha256: "2".repeat(64) },
      },
    ],
  });
  const unmeasHandoff = unmeas.handoff_for_corpus_writer.find(
    (h) => h.turn_id === "utt_h02_01",
  );
  assert.equal(unmeasHandoff.status, "registered_clip_unmeasured");
  assert.equal(unmeasHandoff.ready, false);
  assert.equal(unmeasHandoff.selected_attempt_id, null);
  assert.equal(unmeasHandoff.selected_origin, "corpus");
  assert.equal(unmeasHandoff.selected_registered, true);
  assert.equal(unmeasHandoff.wav_sha256, "1".repeat(64));
  assert.equal(unmeasHandoff.pcmu_sha256, "2".repeat(64));
  assert.equal(unmeasHandoff.recipe, null);
  assert.equal(unmeasHandoff.voice, null);
  assert.equal(unmeasHandoff.alternative_candidates.length, 1);
  assert.equal(unmeasHandoff.alternative_candidates[0].registered, false);
  assert.equal(unmeasHandoff.alternative_candidates[0].ready, false);
});

test("H11 trigger clip is blocked across all turns, subset manifest reports actual hash, and ttsSeeds stops cross-case borrowing", async () => {
  const f = DEV47_H11_TRIGGER_FORBIDDEN;
  // Direct judgeRecord block for H02 and H10 B diagnostic probe.
  assert.throws(
    () =>
      judgeRecord(
        spec,
        makeAttempt("utt_h02_01", {}, { wav_sha256: f.wav_sha256 }).record,
      ),
    /h11_trigger_reuse_forbidden/,
  );
  assert.throws(
    () =>
      judgeRecord(
        spec,
        makeAttempt(
          "utt_h10_02",
          {},
          { pcmu_sha256: f.pcmu_sha256 },
          { diagnostic: true },
        ).record,
      ),
    /h11_trigger_reuse_forbidden/,
  );

  const dir = mkdtempSync(join(tmpdir(), "telephony-caller-subset-"));
  try {
    // 1. reportFromFiles under official manifest rejects H02 carrying H11 hashes.
    const h11Dir = join(dir, "h11");
    mkdirSync(h11Dir);
    const h02H11 = makeAttempt(
      "utt_h02_01",
      {},
      { wav_sha256: f.wav_sha256, pcmu_sha256: f.pcmu_sha256 },
    );
    const h10Gap = makeAttempt("utt_h10_01", "聽不懂");
    writeFileSync(
      join(h11Dir, `${h02H11.record.attempt_id}.json`),
      JSON.stringify(h02H11.record),
    );
    writeFileSync(
      join(h11Dir, `${h10Gap.record.attempt_id}.json`),
      JSON.stringify(h10Gap.record),
    );
    await assert.rejects(
      () => reportFromFiles({ records: h11Dir }),
      /h11_trigger_reuse_forbidden/,
    );

    // 2. Valid subset manifest containing only VA-H05/utt_h05_01 (omitting utt_h01_01).
    const h05Clip = manifest.utterances.find(
      (u) => u.case_id === "VA-H05" && u.turn_id === "utt_h05_01",
    );
    const h01Clip = manifest.utterances.find(
      (u) => u.case_id === "VA-H01" && u.turn_id === "utt_h01_01",
    );
    assert.ok(h05Clip && h01Clip);
    mkdirSync(join(dir, "seeds"), { recursive: true });
    copyFileSync(
      join(manifestDir, h05Clip.original.location),
      join(dir, h05Clip.original.location),
    );
    copyFileSync(
      join(manifestDir, h05Clip.transcoded.location),
      join(dir, h05Clip.transcoded.location),
    );
    const subsetManifestPath = join(dir, "manifest.json");
    const subsetBytes = JSON.stringify({
      schema_version: manifest.schema_version,
      utterances: [h05Clip],
    });
    writeFileSync(subsetManifestPath, subsetBytes);
    const expectedSubsetHash = sha256(subsetBytes);
    assert.notEqual(
      expectedSubsetHash,
      PREVIOUS_ROUND_BASELINE.manifest_sha256,
    );

    // Normal valid subset manifest succeeds and reports its actual SHA-256.
    const okDir = join(dir, "ok");
    mkdirSync(okDir);
    const h02Ok = makeAttempt("utt_h02_01");
    for (const item of [h02Ok, h10Gap]) {
      writeFileSync(
        join(okDir, `${item.record.attempt_id}.json`),
        JSON.stringify(item.record),
      );
      writeFileSync(
        join(okDir, `${item.record.attempt_id}.wav`),
        item.audio.wav,
      );
      writeFileSync(
        join(okDir, `${item.record.attempt_id}.ulaw`),
        item.audio.pcmu,
      );
    }
    const okReport = await reportFromFiles({
      records: okDir,
      manifest: subsetManifestPath,
    });
    assert.equal(okReport.live_manifest_sha256, expectedSubsetHash);
    assert.equal(okReport.summary.candidate_eligible, 1);

    // Borrowing real VA-H01/utt_h01_01 WAV+PCMU under subset manifest omitting utt_h01_01 is still rejected via ttsSeeds.
    const borrowDir = join(dir, "borrow");
    mkdirSync(borrowDir);
    const h02Borrow = makeAttempt(
      "utt_h02_01",
      {},
      {
        wav_sha256: h01Clip.original.sha256,
        pcmu_sha256: h01Clip.transcoded.sha256,
      },
    );
    writeFileSync(
      join(borrowDir, `${h02Borrow.record.attempt_id}.json`),
      JSON.stringify(h02Borrow.record),
    );
    copyFileSync(
      join(manifestDir, h01Clip.original.location),
      join(borrowDir, `${h02Borrow.record.attempt_id}.wav`),
    );
    copyFileSync(
      join(manifestDir, h01Clip.transcoded.location),
      join(borrowDir, `${h02Borrow.record.attempt_id}.ulaw`),
    );
    writeFileSync(
      join(borrowDir, `${h10Gap.record.attempt_id}.json`),
      JSON.stringify(h10Gap.record),
    );
    await assert.rejects(
      () =>
        reportFromFiles({ records: borrowDir, manifest: subsetManifestPath }),
      /cross_case_audio_borrowed:.*VA-H01\/utt_h01_01/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reportFromFiles and measure.py replay verify both kept WAV and PCMU for complete non-eligible records", async () => {
  const dir = mkdtempSync(join(tmpdir(), "telephony-caller-kept-"));
  try {
    const h02 = makeAttempt("utt_h02_01");
    const h10CompleteFail = makeAttempt("utt_h10_01", "聽不懂");
    const h10Early = makeAttempt(
      "utt_h10_01",
      {},
      {
        stopped_early: true,
        measurements: {
          Paraformer: [0, 100, 200, 300].map((position_ms) => ({
            position_ms,
            text: "錯",
          })),
          SenseVoice: [],
        },
      },
    );
    const writePair = (targetDir, item, { wav = true, ulaw = true } = {}) => {
      writeFileSync(
        join(targetDir, `${item.record.attempt_id}.json`),
        JSON.stringify(item.record),
      );
      if (wav) {
        writeFileSync(
          join(targetDir, `${item.record.attempt_id}.wav`),
          item.audio.wav,
        );
      }
      if (ulaw) {
        writeFileSync(
          join(targetDir, `${item.record.attempt_id}.ulaw`),
          item.audio.pcmu,
        );
      }
    };

    // 1. Intact WAV+PCMU on complete non-eligible + no audio on early stop succeeds.
    const intactDir = join(dir, "intact");
    mkdirSync(intactDir);
    writePair(intactDir, h02);
    writePair(intactDir, h10CompleteFail);
    writePair(intactDir, h10Early, { wav: false, ulaw: false });
    const intactRep = await reportFromFiles({ records: intactDir });
    assert.equal(
      intactRep.turns.find((t) => t.turn_id === "utt_h10_01").status,
      "gap",
    );

    // 2. Swapped .ulaw on complete non-eligible throws kept_audio_mismatch.
    const swappedDir = join(dir, "swapped");
    mkdirSync(swappedDir);
    writePair(swappedDir, h02);
    writePair(swappedDir, h10CompleteFail, { wav: true, ulaw: false });
    writeFileSync(
      join(swappedDir, `${h10CompleteFail.record.attempt_id}.ulaw`),
      h02.audio.pcmu,
    );
    await assert.rejects(
      () => reportFromFiles({ records: swappedDir }),
      /kept_audio_mismatch/,
    );

    // 3. Missing .ulaw throws kept_audio_incomplete:missing_pcmu.
    const noPcmuDir = join(dir, "no-pcmu");
    mkdirSync(noPcmuDir);
    writePair(noPcmuDir, h02);
    writePair(noPcmuDir, h10CompleteFail, { wav: true, ulaw: false });
    await assert.rejects(
      () => reportFromFiles({ records: noPcmuDir }),
      /kept_audio_incomplete:.*missing_pcmu/,
    );

    // 4. Missing .wav throws kept_audio_incomplete:missing_wav.
    const noWavDir = join(dir, "no-wav");
    mkdirSync(noWavDir);
    writePair(noWavDir, h02);
    writePair(noWavDir, h10CompleteFail, { wav: false, ulaw: true });
    await assert.rejects(
      () => reportFromFiles({ records: noWavDir }),
      /kept_audio_incomplete:.*missing_wav/,
    );

    // 5. Python measure.py replay() verifies kept .ulaw bytes directly.
    const recPath = join(
      intactDir,
      `${h10CompleteFail.record.attempt_id}.json`,
    );
    const swapRecPath = join(
      swappedDir,
      `${h10CompleteFail.record.attempt_id}.json`,
    );
    const noPcmuRecPath = join(
      noPcmuDir,
      `${h10CompleteFail.record.attempt_id}.json`,
    );
    const noWavRecPath = join(
      noWavDir,
      `${h10CompleteFail.record.attempt_id}.json`,
    );
    const pyReplay = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `
import importlib.util, pathlib, sys
spec = importlib.util.spec_from_file_location("m", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
work = pathlib.Path(sys.argv[2])
mod.hear = lambda _r, _p, _pos: "聽不懂"
recs = {"Paraformer": object(), "SenseVoice": object()}
assert mod.replay(recs, [], sys.argv[3], work) is True
for path, expected in [
    (sys.argv[4], "file_sha256_mismatch"),
    (sys.argv[5], "pcmu_not_kept"),
    (sys.argv[6], "wav_not_kept"),
]:
    try:
        mod.replay(recs, [], path, work)
        raise AssertionError(f"expected failure for {path}")
    except SystemExit as exc:
        assert expected in str(exc), (path, str(exc), expected)
print("OK")
`,
        measureScriptPath,
        dir,
        recPath,
        swapRecPath,
        noPcmuRecPath,
        noWavRecPath,
      ],
      { encoding: "utf8", timeout: 60000 },
    );
    assert.equal(pyReplay.status, 0, pyReplay.stderr || pyReplay.stdout);
    assert.equal(pyReplay.stdout.trim().split("\n").at(-1), "OK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("H02 distinguishes recognition eligibility from manifest.schema.json compatibility and ttsSeeds registration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "telephony-caller-schema-"));
  try {
    mkdirSync(join(dir, "seeds"), { recursive: true });
    const audio = tone(808);
    const { originalFormat, transcodedFormat } = transcodeWavToPcmu(audio.wav);
    const wavRel = "seeds/h02-probe.wav";
    const ulawRel = "seeds/h02-probe.ulaw";
    writeFileSync(join(dir, wavRel), audio.wav);
    writeFileSync(join(dir, ulawRel), audio.pcmu);

    const buildManifestEntry = (described) => ({
      schema_version: "1.0.0",
      utterances: [
        {
          utterance_id: "utt_" + "a".repeat(32),
          case_id: "VA-H02",
          turn_id: "utt_h02_01",
          speaker_id: "spk_" + "b".repeat(32),
          script_family_id: "script_" + "c".repeat(32),
          recording_session_id: "rec_" + "d".repeat(32),
          partition: "dev_tuning",
          source_type: "synthetic_tts",
          source_ref: "cases_86",
          synthesis: {
            ...described.synthesis,
            input_sha256: described.input_sha256,
          },
          rights: {
            status: "synthetic_test_only",
            license: "internal_repo_synthetic_test_only_no_pii",
            consent_evidence: null,
          },
          language_stratum: "cmn_tw_mandarin",
          accent: "synthetic_mandarin_unspecified",
          speech_rate: "normal",
          noise_profile: "quiet_indoor",
          original: {
            location: wavRel,
            sha256: sha256(audio.wav),
            ...originalFormat,
          },
          transcoded: {
            location: ulawRel,
            sha256: sha256(audio.pcmu),
            ...transcodedFormat,
          },
          scoring_only: { semantic_tags: [] },
        },
      ],
    });

    // 1. Exact Codex repro, now at 1.3: an unapproved speed fails manifest.schema.json inside validateCorpus.
    const desc13 = describeAttempt(spec, "utt_h02_01", "slow-1.3", 90);
    assert.equal(desc13.manifest_schema_compatible, false);
    assert.deepEqual(desc13.manifest_schema_issues, [
      "manifest_schema_kokoro_command_incompatible",
    ]);
    await assert.rejects(
      () => validateCorpus(buildManifestEntry(desc13), { assetRoot: dir }),
      /manifest_schema_invalid: manifest\.utterances\[0\]/,
    );

    // 2. Control: approved speeds and registered pass manifest.schema.json and stop only at ttsSeeds.
    for (const [recipe, voice] of [
      ["slow-1.15", 90],
      ["slow-1.1", 90],
      ["registered", 90],
    ]) {
      const descOk = describeAttempt(spec, "utt_h02_01", recipe, voice);
      assert.equal(descOk.manifest_schema_compatible, true, recipe);
      assert.deepEqual(descOk.manifest_schema_issues, [], recipe);
      await assert.rejects(
        () => validateCorpus(buildManifestEntry(descOk), { assetRoot: dir }),
        /utterances\[0\]: tts_recipe_audio_mismatch/,
      );
    }

    // 3. Direct checkManifestSynthesisSchema rejects wrong version/model/extra field.
    assert.equal(
      checkManifestSynthesisSchema(
        spec.manifest_schema,
        { ...desc13.synthesis, version: "wrong" },
        desc13.input_sha256,
      ).issues.includes("manifest_schema_kokoro_version_incompatible"),
      true,
    );

    // 4. buildReport with only slow-1.3 passing reports schema-blocked (never adoptable or selected).
    const h02SchemaBlocked = makeAttempt(
      "utt_h02_01",
      {},
      { recipe: "slow-1.3", voice: 90 },
    );
    const blockedReport = buildFullReport([h02SchemaBlocked]);
    assert.equal(blockedReport.summary.candidate_eligible, 0);
    assert.equal(
      blockedReport.summary.candidate_recognition_eligible_schema_blocked,
      1,
    );
    assert.equal(blockedReport.summary.ready, 0);
    const blockedTurn = blockedReport.turns.find(
      (t) => t.turn_id === "utt_h02_01",
    );
    assert.equal(
      blockedTurn.status,
      "candidate_recognition_eligible_schema_blocked",
    );
    assert.equal(blockedTurn.ready, false);
    assert.equal(blockedTurn.adoptable.length, 0);
    assert.equal(blockedTurn.schema_blocked_candidates.length, 1);
    const blockedHandoff = blockedReport.handoff_for_corpus_writer.find(
      (h) => h.turn_id === "utt_h02_01",
    );
    assert.equal(blockedHandoff.selected_attempt_id, null);
    assert.equal(blockedHandoff.selected_origin, null);
    assert.equal(blockedHandoff.selected_registered, false);
    assert.equal(blockedHandoff.directly_registrable, false);
    assert.equal(blockedHandoff.ready, false);
    assert.equal(blockedHandoff.schema_blocked_candidates.length, 1);
    assert.ok(
      blockedHandoff.registration_prerequisites.some((p) =>
        p.includes("manifest.schema.json"),
      ),
    );
    assert.ok(
      blockedHandoff.registration_prerequisites.some((p) =>
        p.includes("ttsSeeds"),
      ),
    );

    // 5. buildReport with schema-compatible slow-1.1 passing is candidate_eligible
    //    but still directly_registrable=false until ttsSeeds is updated.
    const h02Compat = makeAttempt(
      "utt_h02_01",
      {},
      { recipe: "slow-1.1", voice: 90 },
    );
    const compatReport = buildFullReport([h02Compat]);
    const compatHandoff = compatReport.handoff_for_corpus_writer.find(
      (h) => h.turn_id === "utt_h02_01",
    );
    assert.equal(compatHandoff.status, "candidate_eligible");
    assert.equal(compatHandoff.ready, false);
    assert.equal(compatHandoff.selected_manifest_schema_compatible, true);
    assert.equal(compatHandoff.selected_tts_seed_registered, false);
    assert.equal(compatHandoff.directly_registrable, false);
    assert.ok(
      compatHandoff.registration_prerequisites.some((p) =>
        p.includes("ttsSeeds"),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reportFromFiles rejects booking-responses, trigger-audio, and procedural white noise even under subset manifests", async () => {
  const b01Clip = bookingResponsesManifest.clips.find(
    (c) => c.case_id === "VA-B01" && c.original.location.includes("b01-pickup"),
  );
  const a01Clip = triggerAudioManifest.clips.find(
    (c) => c.case_id === "VA-A01" && c.turn === "main",
  );
  const noiseWav = proceduralNoiseWav();
  const noisePcmu = transcodeWavToPcmu(noiseWav).bytes;
  const noiseWavSha = sha256(noiseWav);
  const noisePcmuSha = sha256(noisePcmu);
  assert.ok(b01Clip && a01Clip);

  const dir = mkdtempSync(join(tmpdir(), "telephony-caller-foreign-"));
  try {
    const h05Clip = manifest.utterances.find(
      (u) => u.case_id === "VA-H05" && u.turn_id === "utt_h05_01",
    );
    mkdirSync(join(dir, "seeds"), { recursive: true });
    copyFileSync(
      join(manifestDir, h05Clip.original.location),
      join(dir, h05Clip.original.location),
    );
    copyFileSync(
      join(manifestDir, h05Clip.transcoded.location),
      join(dir, h05Clip.transcoded.location),
    );
    const subsetManifestPath = join(dir, "manifest.json");
    const subsetBytes = JSON.stringify({
      schema_version: manifest.schema_version,
      utterances: [h05Clip],
    });
    writeFileSync(subsetManifestPath, subsetBytes);
    const h10Gap = makeAttempt("utt_h10_01", "聽不懂");

    const cases = [
      {
        name: "b01-pickup-both",
        manifest: undefined,
        wavSha: b01Clip.original.sha256,
        pcmuSha: b01Clip.transcoded.sha256,
        wavBytes: readFileSync(join(manifestDir, b01Clip.original.location)),
        pcmuBytes: readFileSync(join(manifestDir, b01Clip.transcoded.location)),
        expect: /cross_case_audio_borrowed:.*VA-B01\/utt_b01_01/,
      },
      {
        name: "b01-pickup-pcmu-only",
        manifest: undefined,
        wavSha: "a".repeat(64),
        pcmuSha: b01Clip.transcoded.sha256,
        expect: /cross_case_audio_borrowed:.*VA-B01\/utt_b01_01/,
      },
      {
        name: "a01-trigger-both",
        manifest: undefined,
        wavSha: a01Clip.wav.sha256,
        pcmuSha: a01Clip.pcmu.sha256,
        wavBytes: readFileSync(join(triggerAudioDir, a01Clip.wav.location)),
        pcmuBytes: readFileSync(join(triggerAudioDir, a01Clip.pcmu.location)),
        expect: /cross_case_audio_borrowed:.*VA-A01\/main/,
      },
      {
        name: "a01-trigger-wav-only",
        manifest: undefined,
        wavSha: a01Clip.wav.sha256,
        pcmuSha: "b".repeat(64),
        expect: /cross_case_audio_borrowed:.*VA-A01\/main/,
      },
      {
        name: "noise-subset-both",
        manifest: subsetManifestPath,
        wavSha: noiseWavSha,
        pcmuSha: noisePcmuSha,
        wavBytes: noiseWav,
        pcmuBytes: noisePcmu,
        expect:
          /cross_case_audio_borrowed:.*VA-L01\/utt_l01_01:procedural_noise/,
      },
      {
        name: "noise-subset-pcmu-only",
        manifest: subsetManifestPath,
        wavSha: "c".repeat(64),
        pcmuSha: noisePcmuSha,
        expect:
          /cross_case_audio_borrowed:.*VA-L01\/utt_l01_01:procedural_noise/,
      },
    ];

    for (const tc of cases) {
      const recDir = join(dir, tc.name);
      mkdirSync(recDir);
      const forged = makeAttempt(
        "utt_h02_01",
        {},
        {
          recipe: "slow-1.1",
          voice: 90,
          wav_sha256: tc.wavSha,
          pcmu_sha256: tc.pcmuSha,
        },
      );
      writeFileSync(
        join(recDir, `${forged.record.attempt_id}.json`),
        JSON.stringify(forged.record),
      );
      if (tc.wavBytes) {
        writeFileSync(
          join(recDir, `${forged.record.attempt_id}.wav`),
          tc.wavBytes,
        );
      }
      if (tc.pcmuBytes) {
        writeFileSync(
          join(recDir, `${forged.record.attempt_id}.ulaw`),
          tc.pcmuBytes,
        );
      }
      writeFileSync(
        join(recDir, `${h10Gap.record.attempt_id}.json`),
        JSON.stringify(h10Gap.record),
      );
      await assert.rejects(
        () => reportFromFiles({ records: recDir, manifest: tc.manifest }),
        tc.expect,
        tc.name,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registered dual-take binds selected scores to registered clip, rejects synthesis conflicts, and CLI separates best_other", () => {
  const h02Base = callerScript("VA-H02", "utt_h02_01");
  const h02Homophone = h02Base.replace("行李箱", "行立箱");
  const v68 = makeAttempt(
    "utt_h02_01",
    {
      Paraformer: firstPositions(8, h02Base, h02Homophone),
      SenseVoice: firstPositions(8, h02Base, h02Homophone),
    },
    {
      attempt_id: "utt_h02_01.registered.v68.1",
      recipe: "registered",
      voice: 68,
      take: 1,
    },
  );
  const v90High = makeAttempt(
    "utt_h02_01",
    {
      Paraformer: firstPositions(10, h02Base, h02Homophone),
      SenseVoice: firstPositions(10, h02Base, h02Homophone),
    },
    {
      attempt_id: "utt_h02_01.slow-1.1.v90.1",
      recipe: "slow-1.1",
      voice: 90,
      take: 1,
    },
  );
  const regEntry = {
    case_id: "VA-H02",
    turn_id: "utt_h02_01",
    source_type: "synthetic_tts",
    source_ref: "cases_86",
    synthesis: {
      ...v68.record.synthesis,
      input_sha256: v68.record.input_sha256,
    },
    original: { sha256: v68.record.wav_sha256 },
    transcoded: { sha256: v68.record.pcmu_sha256 },
  };
  const regUtterances = [...unregisteredUtterances, regEntry];

  // 1. Matching registered v68.1 (8/11) vs higher unregistered v90.1 (10/11).
  const rep = buildFullReport([v68, v90High], { utterances: regUtterances });
  const h = rep.handoff_for_corpus_writer.find(
    (x) => x.turn_id === "utt_h02_01",
  );
  assert.equal(h.status, "registered_clip_eligible");
  assert.equal(h.ready, true);
  assert.equal(h.selected_attempt_id, "utt_h02_01.registered.v68.1");
  assert.equal(h.recipe, "registered");
  assert.equal(h.voice, 68);
  assert.equal(h.selected_engines.Paraformer.passed, 8);
  assert.equal(h.selected_engines.SenseVoice.passed, 8);
  assert.equal(h.best_other_attempt.attempt_id, "utt_h02_01.slow-1.1.v90.1");
  assert.equal(h.best_other_attempt.engines.Paraformer.passed, 10);
  assert.equal(h.best_other_attempt.engines.SenseVoice.passed, 10);
  assert.equal(h.best_other_attempt.registered, false);
  assert.equal(h.best_other_attempt.ready, false);

  // 2a. Internally consistent candidate claiming slow-1.1/78 with v68's hashes while manifest is sid=68 must throw.
  const desc78 = describeAttempt(spec, "utt_h02_01", "slow-1.1", 78);
  const conflictingTake = {
    audio: v68.audio,
    record: {
      ...v68.record,
      attempt_id: "utt_h02_01.slow-1.1.v78.1",
      recipe: "slow-1.1",
      voice: 78,
      take: 1,
      synthesis: desc78.synthesis,
    },
  };
  assert.throws(
    () =>
      buildFullReport([conflictingTake, v90High], {
        utterances: regUtterances,
      }),
    /registered_clip_synthesis_mismatch:utt_h02_01\.slow-1\.1\.v78\.1/,
  );

  // 2b. Tampering recipe/voice/synthesis while keeping attempt_id=registered.v68.1 throws attempt_id_mismatch.
  const tampered = {
    audio: v68.audio,
    record: {
      ...v68.record,
      recipe: "slow-1.1",
      voice: 78,
      synthesis: desc78.synthesis,
    },
  };
  assert.throws(
    () => buildFullReport([tampered, v90High], { utterances: regUtterances }),
    /attempt_id_mismatch:utt_h02_01\.registered\.v68\.1:utt_h02_01\.slow-1\.1\.v78\.1/,
  );

  // 3. Corpus origin with reg.synthesis binds selected_engines, command, and best_other_attempt.
  const corpusAudio = tone(812);
  const corpusRec = makeAttempt(
    "utt_h02_01",
    {
      Paraformer: firstPositions(8, h02Base, h02Homophone),
      SenseVoice: firstPositions(8, h02Base, h02Homophone),
    },
    {
      attempt_id: `utt_h02_01.corpus.${sha256(corpusAudio.pcmu).slice(0, 8)}`,
      origin: "corpus",
      recipe: null,
      voice: null,
      take: null,
      synthesis: null,
      wav_sha256: sha256(corpusAudio.wav),
      pcmu_sha256: sha256(corpusAudio.pcmu),
    },
  );
  corpusRec.audio = corpusAudio;
  const corpusDesc = describeAttempt(spec, "utt_h02_01", "registered", 68);
  const corpusRep = buildFullReport([corpusRec, v90High], {
    utterances: [
      ...unregisteredUtterances,
      {
        case_id: "VA-H02",
        turn_id: "utt_h02_01",
        source_type: "synthetic_tts",
        source_ref: "cases_86",
        synthesis: {
          ...corpusDesc.synthesis,
          input_sha256: corpusDesc.input_sha256,
        },
        original: { sha256: corpusRec.record.wav_sha256 },
        transcoded: { sha256: corpusRec.record.pcmu_sha256 },
      },
    ],
  });
  const ch = corpusRep.handoff_for_corpus_writer.find(
    (x) => x.turn_id === "utt_h02_01",
  );
  assert.equal(ch.selected_origin, "corpus");
  assert.equal(ch.synthesis_command, corpusDesc.synthesis.command);
  assert.equal(ch.selected_engines.Paraformer.passed, 8);
  assert.equal(ch.best_other_attempt.attempt_id, "utt_h02_01.slow-1.1.v90.1");

  // 4. Real CLI output prints v68.1's own 8/11 scores and lists v90.1 separately as best_other.
  //    Bypass validateCorpus only at the simulated manifest boundary so the real CLI formatting runs unmodified.
  const dir = mkdtempSync(join(tmpdir(), "telephony-caller-cli-bind-"));
  try {
    const recDir = join(dir, "records");
    mkdirSync(recDir);
    mkdirSync(join(dir, "seeds"), { recursive: true });
    const h10Gap = makeAttempt("utt_h10_01", "聽不懂");
    for (const item of [v68, v90High, h10Gap]) {
      writeFileSync(
        join(recDir, `${item.record.attempt_id}.json`),
        JSON.stringify(item.record),
      );
      writeFileSync(
        join(recDir, `${item.record.attempt_id}.wav`),
        item.audio.wav,
      );
      writeFileSync(
        join(recDir, `${item.record.attempt_id}.ulaw`),
        item.audio.pcmu,
      );
    }
    writeFileSync(join(dir, "seeds/v68.wav"), v68.audio.wav);
    writeFileSync(join(dir, "seeds/v68.ulaw"), v68.audio.pcmu);
    const simManifestPath = join(dir, "manifest.json");
    writeFileSync(
      simManifestPath,
      JSON.stringify({
        schema_version: "1.0.0",
        utterances: [
          {
            ...regEntry,
            original: {
              location: "seeds/v68.wav",
              sha256: v68.record.wav_sha256,
            },
            transcoded: {
              location: "seeds/v68.ulaw",
              sha256: v68.record.pcmu_sha256,
            },
          },
        ],
      }),
    );
    const loaderPath = join(dir, "bypass-validate.mjs");
    writeFileSync(
      loaderPath,
      `
import { registerHooks } from "node:module";
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith("/tests/fixtures/voice-audio-e2e/validate.mjs")) {
      const res = nextLoad(url, context);
      const src = res.source.toString().replace(
        "export async function validateCorpus(",
        "export async function validateCorpus() { return { playbackAssets: [], sourceCounts: {}, humanHoldout: {} }; } async function _origValidateCorpus(",
      );
      return { format: "module", source: src, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
`,
    );
    const cliRun = spawnSync(
      "node",
      [
        "--import",
        loaderPath,
        scriptPath,
        "--records",
        recDir,
        "--manifest",
        simManifestPath,
      ],
      { encoding: "utf8", timeout: 30000 },
    );
    assert.equal(cliRun.status, 0, cliRun.stderr || cliRun.stdout);
    const h02Line = cliRun.stdout
      .split("\n")
      .find((line) => line.startsWith("utt_h02_01\t"));
    assert.ok(h02Line, cliRun.stdout);
    assert.match(
      h02Line,
      /utt_h02_01\.registered\.v68\.1\tattempts=2\tParaformer=8\/11\tSenseVoice=8\/11\tbest_other=utt_h02_01\.slow-1\.1\.v90\.1\(Paraformer=10\/11,SenseVoice=10\/11,registered=false,ready=false\)/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("measure.py rejects conflicting or empty --replay flags and replays early-stopped records position-by-position", () => {
  const dir = mkdtempSync(join(tmpdir(), "telephony-caller-py-replay-"));
  try {
    // 1. CLI rejects --replay combined with recording flags and empty --replay.
    const badCombos = [
      ["--replay", "--verify-corpus", "utt_h12_01"],
      ["--replay"],
      ["--replay", "--full", "dummy.json"],
      ["--replay", "--keep-audio", "dummy.json"],
      ["--replay", "--diagnostic", "dummy.json"],
      ["--replay", "--stop-on-pass", "dummy.json"],
      ["--replay", "--skip-existing", "dummy.json"],
    ];
    for (const flags of badCombos) {
      const proc = spawnSync(
        "python3",
        [
          "-B",
          measureScriptPath,
          ...flags,
          "--cli",
          dir,
          "--wheel",
          dir,
          "--paraformer",
          dir,
        ],
        { encoding: "utf8", timeout: 30000 },
      );
      assert.equal(proc.status, 2, `${flags.join(" ")}: ${proc.stderr}`);
      assert.match(proc.stderr, /--replay/);
    }

    // 2. Deterministic v93.4-shaped early-stop record (PA 7 measured with 4 failures, SV 0).
    const h10Ok = "没关系那你们下午两点到四点回拨我这支电话就好";
    const h10Homophone = "没关系那你们下午两点到四点回拨我这只电话就好";
    const paMap = {
      0: h10Ok,
      100: h10Ok,
      200: h10Homophone,
      300: h10Homophone,
      400: h10Ok,
      500: h10Homophone,
      600: h10Homophone,
    };
    const earlyAudio = tone(934);
    const earlyRec = makeAttempt(
      "utt_h10_01",
      {},
      {
        attempt_id: "utt_h10_01.registered.v93.1",
        recipe: "registered",
        voice: 93,
        take: 1,
        wav_sha256: sha256(earlyAudio.wav),
        pcmu_sha256: sha256(earlyAudio.pcmu),
        stopped_early: true,
        measurements: {
          Paraformer: Object.entries(paMap).map(([ms, text]) => ({
            position_ms: Number(ms),
            text,
          })),
          SenseVoice: [],
        },
      },
    );
    const judgedEarly = judgeRecord(spec, earlyRec.record);
    assert.equal(judgedEarly.complete, false);
    assert.equal(judgedEarly.eligible, false);
    assert.equal(judgedEarly.adoptable, false);
    assert.equal(judgedEarly.ready, false);

    const writeRec = (subdir, rec, audio) => {
      const target = join(dir, subdir);
      mkdirSync(target, { recursive: true });
      const p = join(target, `${rec.attempt_id}.json`);
      writeFileSync(p, JSON.stringify(rec));
      writeFileSync(join(target, `${rec.attempt_id}.wav`), audio.wav);
      writeFileSync(join(target, `${rec.attempt_id}.ulaw`), audio.pcmu);
      return p;
    };
    const earlyPath = writeRec("early", earlyRec.record, earlyAudio);
    const earlyDiffRec = structuredClone(earlyRec.record);
    earlyDiffRec.measurements.Paraformer[0].text = h10Homophone;
    const earlyDiffPath = writeRec("early_diff", earlyDiffRec, earlyAudio);

    const invalidEarlyRec = structuredClone(earlyRec.record);
    invalidEarlyRec.measurements.Paraformer =
      invalidEarlyRec.measurements.Paraformer.slice(0, 4); // only 2 failures -> uncertain!
    const invalidEarlyPath = writeRec(
      "early_invalid",
      invalidEarlyRec,
      earlyAudio,
    );

    const badSynthRec = structuredClone(earlyRec.record);
    badSynthRec.synthesis = describeAttempt(
      spec,
      "utt_h10_01",
      "slow-1.1",
      93,
    ).synthesis;
    const badSynthPath = writeRec("bad_synth", badSynthRec, earlyAudio);

    const completeRec = makeAttempt("utt_h10_01", h10Homophone, {
      attempt_id: "utt_h10_01.registered.v93.2",
      recipe: "registered",
      voice: 93,
      take: 2,
      wav_sha256: sha256(earlyAudio.wav),
      pcmu_sha256: sha256(earlyAudio.pcmu),
    });
    const completePath = writeRec("complete", completeRec.record, earlyAudio);

    const pyTest = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `
import contextlib, importlib.util, io, pathlib, sys
spec = importlib.util.spec_from_file_location("m", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
work = pathlib.Path(sys.argv[2])
pa_map = {
    0: "没关系那你们下午两点到四点回拨我这支电话就好",
    100: "没关系那你们下午两点到四点回拨我这支电话就好",
    200: "没关系那你们下午两点到四点回拨我这只电话就好",
    300: "没关系那你们下午两点到四点回拨我这只电话就好",
    400: "没关系那你们下午两点到四点回拨我这支电话就好",
    500: "没关系那你们下午两点到四点回拨我这只电话就好",
    600: "没关系那你们下午两点到四点回拨我这只电话就好",
}
recs = {"Paraformer": object(), "SenseVoice": object()}
plan = mod.describe("utt_h10_01", "registered", "93")
mod.hear = lambda r, _p, pos: pa_map.get(pos, "没关系那你们下午两点到四点回拨我这只电话就好")
heard, complete, passed = mod.measure(recs, pathlib.Path(sys.argv[3]).with_suffix(".ulaw").read_bytes(), plan, False)
assert complete is False and passed is False
assert len(heard["Paraformer"]) == 7 and len(heard["SenseVoice"]) == 0

buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    assert mod.replay(recs, [], sys.argv[3], work) is True
assert "same stopped_early=true complete=false adoptable=false" in buf.getvalue(), buf.getvalue()

buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    assert mod.replay(recs, [], sys.argv[4], work) is False
assert "DIFFERENT stopped_early=true complete=false adoptable=false" in buf.getvalue(), buf.getvalue()

for path, expected in [
    (sys.argv[5], "stopped_before_result_was_certain"),
    (sys.argv[6], "synthesis_mismatch"),
]:
    try:
        mod.replay(recs, [], path, work)
        raise AssertionError(f"expected failure for {path}")
    except SystemExit as exc:
        assert expected in str(exc), (path, str(exc), expected)

mod.hear = lambda _r, _p, _pos: "没关系那你们下午两点到四点回拨我这只电话就好"
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    assert mod.replay(recs, [], sys.argv[7], work) is True
out = buf.getvalue().strip()
assert out.endswith(" same") and "stopped_early=true" not in out, out
print("OK")
`,
        measureScriptPath,
        dir,
        earlyPath,
        earlyDiffPath,
        invalidEarlyPath,
        badSynthPath,
        completePath,
      ],
      { encoding: "utf8", timeout: 60000 },
    );
    assert.equal(pyTest.status, 0, pyTest.stderr || pyTest.stdout);
    assert.equal(pyTest.stdout.trim().split("\n").at(-1), "OK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attempt_id cross-check rejects recipe/voice/take/turn/diag/corpus identity contradictions in judgeRecord, reportFromFiles, and measure.py replay", async () => {
  const h02Base = callerScript("VA-H02", "utt_h02_01");
  const h02Homophone = h02Base.replace("行李箱", "行立箱");
  const h02Audio = tone(1150);
  const h02Slow115 = makeAttempt(
    "utt_h02_01",
    {
      Paraformer: firstPositions(10, h02Base, h02Homophone),
      SenseVoice: firstPositions(10, h02Base, h02Homophone),
    },
    {
      attempt_id: "utt_h02_01.slow-1.15.v90.1",
      recipe: "slow-1.15",
      voice: 90,
      take: 1,
      wav_sha256: sha256(h02Audio.wav),
      pcmu_sha256: sha256(h02Audio.pcmu),
    },
  );
  h02Slow115.audio = h02Audio;

  // Positive control: unmutated slow-1.15 stays eligible=true, adoptable=true, ready=false.
  assert.equal(
    expectedAttemptId(h02Slow115.record),
    "utt_h02_01.slow-1.15.v90.1",
  );
  const unmutated = judgeRecord(spec, h02Slow115.record);
  assert.equal(unmutated.eligible, true);
  assert.equal(unmutated.manifest_schema_compatible, true);
  assert.equal(unmutated.adoptable, true);
  assert.equal(unmutated.directly_registrable, false);
  assert.equal(unmutated.ready, false);

  // Exact Codex R4-2 repro: keep filename, attempt_id, WAV, PCMU, and 22 cells; swap recipe+synthesis to slow-1.1.
  const desc11 = describeAttempt(spec, "utt_h02_01", "slow-1.1", 90);
  const swappedRecipe = {
    ...h02Slow115.record,
    recipe: "slow-1.1",
    synthesis: desc11.synthesis,
  };
  assert.throws(
    () => judgeRecord(spec, swappedRecipe),
    /attempt_id_mismatch:utt_h02_01\.slow-1\.15\.v90\.1:utt_h02_01\.slow-1\.1\.v90\.1/,
  );

  // Voice, take, turn, and diagnostic suffix contradictions.
  const descV68 = describeAttempt(spec, "utt_h02_01", "slow-1.15", 68);
  assert.throws(
    () =>
      judgeRecord(spec, {
        ...h02Slow115.record,
        voice: 68,
        synthesis: descV68.synthesis,
      }),
    /attempt_id_mismatch:utt_h02_01\.slow-1\.15\.v90\.1:utt_h02_01\.slow-1\.15\.v68\.1/,
  );
  assert.throws(
    () => judgeRecord(spec, { ...h02Slow115.record, take: 2 }),
    /attempt_id_mismatch:utt_h02_01\.slow-1\.15\.v90\.1:utt_h02_01\.slow-1\.15\.v90\.2/,
  );
  assert.throws(
    () => judgeRecord(spec, { ...h02Slow115.record, take: 0 }),
    /take_invalid:utt_h02_01\.slow-1\.15\.v90\.1/,
  );
  assert.throws(
    () => judgeRecord(spec, { ...h02Slow115.record, take: null }),
    /take_invalid:utt_h02_01\.slow-1\.15\.v90\.1/,
  );
  const h10Valid = makeAttempt("utt_h10_01", "聽不懂", {
    attempt_id: "utt_h10_01.registered.v93.1",
    recipe: "registered",
    voice: 93,
    take: 1,
  });
  assert.throws(
    () =>
      judgeRecord(spec, {
        ...h10Valid.record,
        attempt_id: "utt_h02_01.registered.v93.1",
      }),
    /attempt_id_mismatch:utt_h02_01\.registered\.v93\.1:utt_h10_01\.registered\.v93\.1/,
  );
  const diagValid = makeAttempt(
    "utt_h10_02",
    "请改打这是我的备用门号",
    {
      attempt_id: "utt_h10_02.registered.v68.1.diag",
      recipe: "registered",
      voice: 68,
      take: 1,
    },
    { diagnostic: true },
  );
  assert.throws(
    () =>
      judgeRecord(spec, {
        ...diagValid.record,
        attempt_id: "utt_h10_02.registered.v68.1",
      }),
    /attempt_id_mismatch:utt_h10_02\.registered\.v68\.1:utt_h10_02\.registered\.v68\.1\.diag/,
  );
  assert.throws(
    () =>
      judgeRecord(spec, {
        ...h10Valid.record,
        attempt_id: "utt_h10_01.registered.v93.1.diag",
      }),
    /attempt_id_mismatch:utt_h10_01\.registered\.v93\.1\.diag:utt_h10_01\.registered\.v93\.1/,
  );

  // Legitimate corpus positive control vs invalid corpus attempt_id / non-null take.
  const corpusAudio = tone(1151);
  const corpusPcmuHash = sha256(corpusAudio.pcmu);
  const corpusId = `utt_h02_01.corpus.${corpusPcmuHash.slice(0, 8)}`;
  const corpusRecord = {
    ...h02Slow115.record,
    attempt_id: corpusId,
    origin: "corpus",
    recipe: null,
    voice: null,
    take: null,
    synthesis: null,
    wav_sha256: sha256(corpusAudio.wav),
    pcmu_sha256: corpusPcmuHash,
  };
  assert.equal(expectedAttemptId(corpusRecord), corpusId);
  assert.equal(judgeRecord(spec, corpusRecord).origin, "corpus");
  assert.throws(
    () => judgeRecord(spec, { ...corpusRecord, take: 1 }),
    /origin_invalid/,
  );
  assert.throws(
    () =>
      judgeRecord(spec, {
        ...corpusRecord,
        attempt_id: "utt_h02_01.corpus.deadbeef",
      }),
    /attempt_id_mismatch/,
  );

  // reportFromFiles and measure.py replay() both reject swapped slow-1.15 -> slow-1.1,
  // filename mismatches, and invalid corpus identity while accepting valid corpus records.
  const dir = mkdtempSync(join(tmpdir(), "telephony-caller-r4-identity-"));
  try {
    const recDir = join(dir, "records");
    mkdirSync(recDir);
    const writePair = (subdir, name, rec, audio) => {
      const target = join(dir, subdir);
      mkdirSync(target, { recursive: true });
      const jp = join(target, `${name}.json`);
      writeFileSync(jp, JSON.stringify(rec));
      writeFileSync(join(target, `${name}.wav`), audio.wav);
      writeFileSync(join(target, `${name}.ulaw`), audio.pcmu);
      return jp;
    };
    const swappedPath = writePair(
      "swapped",
      "utt_h02_01.slow-1.15.v90.1",
      swappedRecipe,
      h02Audio,
    );
    writeFileSync(
      join(recDir, "utt_h02_01.slow-1.15.v90.1.json"),
      JSON.stringify(swappedRecipe),
    );
    writeFileSync(join(recDir, "utt_h02_01.slow-1.15.v90.1.wav"), h02Audio.wav);
    writeFileSync(
      join(recDir, "utt_h02_01.slow-1.15.v90.1.ulaw"),
      h02Audio.pcmu,
    );
    writeFileSync(
      join(recDir, `${h10Valid.record.attempt_id}.json`),
      JSON.stringify(h10Valid.record),
    );
    writeFileSync(
      join(recDir, `${h10Valid.record.attempt_id}.wav`),
      h10Valid.audio.wav,
    );
    writeFileSync(
      join(recDir, `${h10Valid.record.attempt_id}.ulaw`),
      h10Valid.audio.pcmu,
    );
    await assert.rejects(
      () => reportFromFiles({ records: recDir }),
      /attempt_id_mismatch:utt_h02_01\.slow-1\.15\.v90\.1:utt_h02_01\.slow-1\.1\.v90\.1/,
    );

    const badNamePath = writePair(
      "bad_name",
      "utt_h02_01.slow-1.1.v90.1",
      h02Slow115.record,
      h02Audio,
    );
    const badCorpusTakePath = writePair(
      "bad_corpus_take",
      corpusId,
      { ...corpusRecord, take: 1 },
      corpusAudio,
    );
    const badCorpusIdPath = writePair(
      "bad_corpus_id",
      "utt_h02_01.corpus.deadbeef",
      { ...corpusRecord, attempt_id: "utt_h02_01.corpus.deadbeef" },
      corpusAudio,
    );
    const validCorpusPath = writePair(
      "valid_corpus",
      corpusId,
      corpusRecord,
      corpusAudio,
    );

    const pyCheck = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `
import contextlib, importlib.util, io, json, pathlib, sys
spec = importlib.util.spec_from_file_location("m", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
work = pathlib.Path(sys.argv[2])
recs = {"Paraformer": object(), "SenseVoice": object()}
corpus_rec = json.loads(pathlib.Path(sys.argv[7]).read_text())
def fake_hear(r, _p, pos):
    for entry in corpus_rec["measurements"]["Paraformer"]:
        if entry["position_ms"] == pos:
            return entry["text"]
    raise AssertionError(pos)
mod.hear = fake_hear
for path, expected in [
    (sys.argv[3], "attempt_id_mismatch"),
    (sys.argv[4], "record_name_invalid"),
    (sys.argv[5], "origin_invalid"),
    (sys.argv[6], "attempt_id_mismatch"),
]:
    try:
        mod.replay(recs, [], path, work)
        raise AssertionError(f"expected failure for {path}")
    except SystemExit as exc:
        assert expected in str(exc), (path, str(exc), expected)
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    assert mod.replay(recs, [], sys.argv[7], work) is True
assert buf.getvalue().strip().endswith(" same"), buf.getvalue()
print("OK")
`,
        measureScriptPath,
        dir,
        swappedPath,
        badNamePath,
        badCorpusTakePath,
        badCorpusIdPath,
        validCorpusPath,
      ],
      { encoding: "utf8", timeout: 60000 },
    );
    assert.equal(pyCheck.status, 0, pyCheck.stderr || pyCheck.stdout);
    assert.equal(pyCheck.stdout.trim().split("\n").at(-1), "OK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("handoff truthfully attributes registered-but-failing, registered-eligible, and unregistered attempts", async () => {
  const h10Ok = "没关系那你们下午两点到四点回拨我这支电话就好";
  const h10Homophone = "没关系那你们下午两点到四点回拨我这只电话就好";
  const v934Audio = tone(9340);
  const v934Fail = makeAttempt(
    "utt_h10_01",
    {
      Paraformer: firstPositions(6, h10Ok, h10Homophone),
      SenseVoice: firstPositions(6, h10Ok, h10Homophone),
    },
    {
      attempt_id: "utt_h10_01.registered.v93.4",
      recipe: "registered",
      voice: 93,
      take: 4,
      wav_sha256: sha256(v934Audio.wav),
      pcmu_sha256: sha256(v934Audio.pcmu),
    },
  );
  v934Fail.audio = v934Audio;
  const v933Fail = makeAttempt(
    "utt_h10_01",
    {
      Paraformer: firstPositions(5, h10Ok, h10Homophone),
      SenseVoice: firstPositions(0, h10Ok, h10Homophone),
    },
    {
      attempt_id: "utt_h10_01.registered.v93.3",
      recipe: "registered",
      voice: 93,
      take: 3,
      stopped_early: true,
      measurements: {
        Paraformer: firstPositions(5, h10Ok, h10Homophone)
          .slice(0, 9)
          .map((text, i) => ({ position_ms: positions[i], text })),
        SenseVoice: [],
      },
    },
  );
  const v935Pass = makeAttempt(
    "utt_h10_01",
    {
      Paraformer: firstPositions(9, h10Ok, h10Homophone),
      SenseVoice: firstPositions(9, h10Ok, h10Homophone),
    },
    {
      attempt_id: "utt_h10_01.registered.v93.5",
      recipe: "registered",
      voice: 93,
      take: 5,
    },
  );
  const v934Pass = makeAttempt(
    "utt_h10_01",
    {
      Paraformer: firstPositions(9, h10Ok, h10Homophone),
      SenseVoice: firstPositions(9, h10Ok, h10Homophone),
    },
    {
      attempt_id: "utt_h10_01.registered.v93.4",
      recipe: "registered",
      voice: 93,
      take: 4,
      wav_sha256: sha256(v934Audio.wav),
      pcmu_sha256: sha256(v934Audio.pcmu),
    },
  );
  v934Pass.audio = v934Audio;

  const h10RegEntry = {
    case_id: "VA-H10",
    turn_id: "utt_h10_01",
    source_type: "synthetic_tts",
    source_ref: "cases_86",
    synthesis: {
      ...v934Fail.record.synthesis,
      input_sha256: v934Fail.record.input_sha256,
    },
    original: { sha256: v934Fail.record.wav_sha256 },
    transcoded: { sha256: v934Fail.record.pcmu_sha256 },
  };
  const regUtterances = [...unregisteredUtterances, h10RegEntry];

  // 1a. Registered-but-failing alone: registered_clip is true/6-11/ready=false, best_other_attempt is null.
  const failAlone = buildFullReport([v934Fail], { utterances: regUtterances });
  const tAlone = failAlone.turns.find((x) => x.turn_id === "utt_h10_01");
  const hAlone = failAlone.handoff_for_corpus_writer.find(
    (x) => x.turn_id === "utt_h10_01",
  );
  assert.equal(tAlone.corpus_registered, true);
  assert.equal(tAlone.ready, false);
  assert.equal(hAlone.ready, false);
  assert.equal(hAlone.selected_attempt_id, null);
  assert.equal(hAlone.best_other_attempt, null);
  assert.equal(
    hAlone.registered_clip.attempt_id,
    "utt_h10_01.registered.v93.4",
  );
  assert.equal(hAlone.registered_clip.registered, true);
  assert.equal(hAlone.registered_clip.measured, true);
  assert.equal(hAlone.registered_clip.eligible, false);
  assert.equal(hAlone.registered_clip.ready, false);
  assert.equal(hAlone.registered_clip.engines.Paraformer.passed, 6);
  assert.equal(hAlone.registered_clip.engines.SenseVoice.passed, 6);

  // 1b. Registered-but-failing alongside unregistered failing v93.3: best_other points to v93.3, never v93.4.
  const failWithOther = buildFullReport([v934Fail, v933Fail], {
    utterances: regUtterances,
  });
  const hWithOther = failWithOther.handoff_for_corpus_writer.find(
    (x) => x.turn_id === "utt_h10_01",
  );
  assert.equal(hWithOther.ready, false);
  assert.equal(
    hWithOther.registered_clip.attempt_id,
    "utt_h10_01.registered.v93.4",
  );
  assert.equal(hWithOther.registered_clip.registered, true);
  assert.equal(
    hWithOther.best_other_attempt.attempt_id,
    "utt_h10_01.registered.v93.3",
  );
  assert.equal(hWithOther.best_other_attempt.registered, false);
  assert.equal(hWithOther.best_other_attempt.ready, false);

  // 1c. Registered-but-failing alongside unregistered passing v93.5: selected is v93.5, registered_clip is v93.4, ready=false.
  const failWithPass = buildFullReport([v934Fail, v935Pass], {
    utterances: regUtterances,
  });
  const hWithPass = failWithPass.handoff_for_corpus_writer.find(
    (x) => x.turn_id === "utt_h10_01",
  );
  assert.equal(hWithPass.status, "candidate_eligible");
  assert.equal(hWithPass.ready, false);
  assert.equal(hWithPass.selected_attempt_id, "utt_h10_01.registered.v93.5");
  assert.equal(
    hWithPass.registered_clip.attempt_id,
    "utt_h10_01.registered.v93.4",
  );
  assert.equal(hWithPass.registered_clip.registered, true);
  assert.equal(hWithPass.registered_clip.eligible, false);
  assert.equal(hWithPass.best_other_attempt, null);
  assert.deepEqual(hWithPass.alternative_candidates, []);

  // 2. Registered-and-eligible: ready=true, selected is v93.4, registered_clip matches, best_other excludes v93.4.
  const regPass = buildFullReport([v934Pass, v933Fail], {
    utterances: regUtterances,
  });
  const hRegPass = regPass.handoff_for_corpus_writer.find(
    (x) => x.turn_id === "utt_h10_01",
  );
  assert.equal(hRegPass.status, "registered_clip_eligible");
  assert.equal(hRegPass.ready, true);
  assert.equal(hRegPass.selected_attempt_id, "utt_h10_01.registered.v93.4");
  assert.equal(hRegPass.selected_registered, true);
  assert.equal(hRegPass.registered_clip.registered, true);
  assert.equal(hRegPass.registered_clip.eligible, true);
  assert.equal(hRegPass.registered_clip.ready, true);
  assert.equal(
    hRegPass.best_other_attempt.attempt_id,
    "utt_h10_01.registered.v93.3",
  );
  assert.equal(hRegPass.best_other_attempt.registered, false);

  // 3. Unregistered failing control: registered_clip is null, best_other is v93.4 with registered=false.
  const unreg = buildFullReport([v934Fail, v933Fail]);
  const tUnreg = unreg.turns.find((x) => x.turn_id === "utt_h10_01");
  const hUnreg = unreg.handoff_for_corpus_writer.find(
    (x) => x.turn_id === "utt_h10_01",
  );
  assert.equal(tUnreg.corpus_registered, false);
  assert.equal(hUnreg.registered_clip, null);
  assert.equal(hUnreg.status, "gap");
  assert.equal(hUnreg.ready, false);
  assert.equal(hUnreg.selected_attempt_id, null);
  assert.equal(
    hUnreg.best_other_attempt.attempt_id,
    "utt_h10_01.registered.v93.4",
  );
  assert.equal(hUnreg.best_other_attempt.registered, false);
  assert.equal(hUnreg.best_other_attempt.ready, false);

  // 4. Real CLI output prints registered_clip with registered=true,eligible=false,ready=false and never registered=false for v93.4.
  const dir = mkdtempSync(join(tmpdir(), "telephony-caller-r4-cli-"));
  try {
    const recDir = join(dir, "records");
    mkdirSync(recDir);
    mkdirSync(join(dir, "seeds"), { recursive: true });
    const h02Gap = makeAttempt("utt_h02_01", "聽不懂");
    for (const item of [h02Gap, v934Fail, v933Fail]) {
      writeFileSync(
        join(recDir, `${item.record.attempt_id}.json`),
        JSON.stringify(item.record),
      );
      if (item !== v933Fail) {
        writeFileSync(
          join(recDir, `${item.record.attempt_id}.wav`),
          item.audio.wav,
        );
        writeFileSync(
          join(recDir, `${item.record.attempt_id}.ulaw`),
          item.audio.pcmu,
        );
      }
    }
    writeFileSync(join(dir, "seeds/v934.wav"), v934Audio.wav);
    writeFileSync(join(dir, "seeds/v934.ulaw"), v934Audio.pcmu);
    const simManifestPath = join(dir, "manifest.json");
    writeFileSync(
      simManifestPath,
      JSON.stringify({
        schema_version: "1.0.0",
        utterances: [
          {
            ...h10RegEntry,
            original: {
              location: "seeds/v934.wav",
              sha256: v934Fail.record.wav_sha256,
            },
            transcoded: {
              location: "seeds/v934.ulaw",
              sha256: v934Fail.record.pcmu_sha256,
            },
          },
        ],
      }),
    );
    const loaderPath = join(dir, "bypass-validate.mjs");
    writeFileSync(
      loaderPath,
      `
import { registerHooks } from "node:module";
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith("/tests/fixtures/voice-audio-e2e/validate.mjs")) {
      const res = nextLoad(url, context);
      const src = res.source.toString().replace(
        "export async function validateCorpus(",
        "export async function validateCorpus() { return { playbackAssets: [], sourceCounts: {}, humanHoldout: {} }; } async function _origValidateCorpus(",
      );
      return { format: "module", source: src, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
`,
    );
    const cliRun = spawnSync(
      "node",
      [
        "--import",
        loaderPath,
        scriptPath,
        "--records",
        recDir,
        "--manifest",
        simManifestPath,
      ],
      { encoding: "utf8", timeout: 30000 },
    );
    assert.equal(cliRun.status, 0, cliRun.stderr || cliRun.stdout);
    const h10Line = cliRun.stdout
      .split("\n")
      .find((line) => line.startsWith("utt_h10_01\t"));
    assert.ok(h10Line, cliRun.stdout);
    assert.match(
      h10Line,
      /registered_clip=utt_h10_01\.registered\.v93\.4\(Paraformer=6\/11,SenseVoice=6\/11,registered=true,eligible=false,ready=false\)/,
    );
    assert.match(
      h10Line,
      /best_other=utt_h10_01\.registered\.v93\.3\(Paraformer=5\/9,SenseVoice=0\/0,registered=false,ready=false\)/,
    );
    assert.doesNotMatch(
      h10Line,
      /utt_h10_01\.registered\.v93\.4\([^)]*registered=false/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("measure.py validates positive integer take for the whole batch before model load or file writes", () => {
  const dir = mkdtempSync(join(tmpdir(), "telephony-caller-r5-take-"));
  try {
    const pyCheck = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `
import contextlib, importlib.util, io, json, math, pathlib, struct, sys, wave

base = pathlib.Path(sys.argv[2])
spec = importlib.util.spec_from_file_location("m", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

counts = {"load": 0, "synth": 0}
def fake_load(_o, _e, _w):
    counts["load"] += 1
    return {"Paraformer": object(), "SenseVoice": object()}
def fake_synth(_o, _p, wav_path):
    counts["synth"] += 1
    with wave.open(str(wav_path), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(8000)
        samples = [int(9000 * math.sin(i * 3 / 40)) for i in range(1600)]
        w.writeframes(struct.pack("<" + "h" * len(samples), *samples))

mod.require_disk = lambda _p, _m=20: None
mod.pin = lambda _p, _e: None
mod.load_recognisers = fake_load
mod.synthesise = fake_synth
mod.hear = lambda _r, _p, _pos: "没关系那你们下午两点到四点回拨我这支电话就好"

bad_batches = [
    ("zero", ["utt_h10_01:registered:93:0"]),
    ("neg", ["utt_h10_01:registered:93:-1"]),
    ("alpha", ["utt_h10_01:registered:93:abc"]),
    ("leading_zero", ["utt_h10_01:registered:93:01"]),
    ("mixed", ["utt_h10_01:registered:93:4", "utt_h10_01:registered:93:0"]),
]
for label, attempts in bad_batches:
    out_dir = base / f"bad-{label}"
    sys.argv = [
        sys.argv[1], "--out", str(out_dir), "--full", "--keep-audio",
        "--cli", str(base), "--wheel", str(base), "--paraformer", str(base),
        *attempts,
    ]
    try:
        mod.main()
        raise AssertionError(f"expected take_invalid for {label}")
    except SystemExit as exc:
        assert "take_invalid" in str(exc), (label, str(exc))
    assert counts["load"] == 0 and counts["synth"] == 0, (label, counts)
    assert not out_dir.exists(), (label, "out_dir should not be created")

# Defense-in-depth on write_attempt_outputs directly.
direct_dir = base / "direct"
direct_dir.mkdir()
wav_tmp = base / "dummy.wav"
ulaw_tmp = base / "dummy.ulaw"
wav_tmp.write_bytes(b"w")
ulaw_tmp.write_bytes(b"u")
try:
    mod.write_attempt_outputs(direct_dir, "bad", {"origin": "candidate", "take": 0}, wav_tmp, ulaw_tmp, True)
    raise AssertionError("expected take_invalid from write_attempt_outputs")
except SystemExit as exc:
    assert "take_invalid" in str(exc), str(exc)
assert list(direct_dir.iterdir()) == []

# Positive control: valid take=4 succeeds, writes all 3 files, and replays same.
good_dir = base / "good"
sys.argv = [
    sys.argv[1], "--out", str(good_dir), "--full", "--keep-audio",
    "--cli", str(base), "--wheel", str(base), "--paraformer", str(base),
    "utt_h10_01:registered:93:4",
]
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    mod.main()
assert counts["load"] == 1 and counts["synth"] == 1, counts
good_json = good_dir / "utt_h10_01.registered.v93.4.json"
assert sorted(p.name for p in good_dir.iterdir()) == [
    "utt_h10_01.registered.v93.4.json",
    "utt_h10_01.registered.v93.4.ulaw",
    "utt_h10_01.registered.v93.4.wav",
]
work = base / "work"
work.mkdir()
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    assert mod.replay({"Paraformer": object(), "SenseVoice": object()}, [], str(good_json), work) is True
assert buf.getvalue().strip() == "utt_h10_01.registered.v93.4 same", buf.getvalue()
print(str(good_json))
`,
        measureScriptPath,
        dir,
      ],
      { encoding: "utf8", timeout: 60000 },
    );
    assert.equal(pyCheck.status, 0, pyCheck.stderr || pyCheck.stdout);
    const writtenPath = pyCheck.stdout.trim().split("\n").at(-1);
    const written = JSON.parse(readFileSync(writtenPath, "utf8"));
    const judged = judgeRecord(spec, written);
    assert.equal(judged.attempt_id, "utt_h10_01.registered.v93.4");
    assert.equal(judged.ready, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("measure.py replay enforces allowed origin, diagnostic eligibility, evidence_kind, and source_commit parity with judgeRecord", () => {
  const h10Text = "没关系那你们下午两点到四点回拨我这支电话就好";
  const h02Text =
    "我在台大医院跟保全僵持，行李箱在路上，司机不要走，我马上下来。";
  const h10 = makeAttempt("utt_h10_01", h10Text, {
    attempt_id: "utt_h10_01.registered.v93.4",
    recipe: "registered",
    voice: 93,
    take: 4,
    source_commit: "7f4598c1eb677f72175f2704894574b3c2584059",
  });
  const h02 = makeAttempt("utt_h02_01", h02Text, {
    attempt_id: "utt_h02_01.slow-1.15.v90.1",
    recipe: "slow-1.15",
    voice: 90,
    take: 1,
    source_commit: "7f4598c1eb677f72175f2704894574b3c2584059",
  });
  const h10bText = "请改打0900000222这是我的备用门号";
  const h10bReg = makeAttempt(
    "utt_h10_02",
    h10bText,
    {
      attempt_id: "utt_h10_02.registered.v68.1.diag",
      recipe: "registered",
      voice: 68,
      take: 1,
    },
    { diagnostic: true },
  );
  const h10bRules = makeAttempt(
    "utt_h10_02",
    h10bText,
    {
      attempt_id: "utt_h10_02.rules.v68.1.diag",
      recipe: "rules",
      voice: 68,
      take: 1,
    },
    { diagnostic: true },
  );

  // Early-stopped H10 A positive control (PA 7 measured with 4 failures, SV 0).
  const h10Homophone = "没关系那你们下午两点到四点回拨我这只电话就好";
  const h10Early = makeAttempt("utt_h10_01", "聽不懂", {
    attempt_id: "utt_h10_01.registered.v93.3",
    recipe: "registered",
    voice: 93,
    take: 3,
    stopped_early: true,
    measurements: {
      Paraformer: spec.rules.positions_ms.slice(0, 7).map((position_ms) => ({
        position_ms,
        text: h10Homophone,
      })),
      SenseVoice: [],
    },
  });

  // Corpus positive control on H02.
  const corpusAudio = tone(5512);
  const corpusId = `utt_h02_01.corpus.${sha256(corpusAudio.pcmu).slice(0, 8)}`;
  const h02Corpus = {
    record: {
      ...h02.record,
      attempt_id: corpusId,
      origin: "corpus",
      recipe: null,
      voice: null,
      take: null,
      synthesis: null,
      wav_sha256: sha256(corpusAudio.wav),
      pcmu_sha256: sha256(corpusAudio.pcmu),
    },
    audio: corpusAudio,
  };

  const negativeCases = [
    {
      label: "h10_diag_forbidden",
      name: "utt_h10_01.registered.v93.4.diag",
      record: {
        ...h10.record,
        origin: "diagnostic_probe",
        attempt_id: "utt_h10_01.registered.v93.4.diag",
      },
      audio: h10.audio,
      expected: "diagnostic_probe_not_allowed",
    },
    {
      label: "h02_diag_forbidden",
      name: "utt_h02_01.slow-1.15.v90.1.diag",
      record: {
        ...h02.record,
        origin: "diagnostic_probe",
        attempt_id: "utt_h02_01.slow-1.15.v90.1.diag",
      },
      audio: h02.audio,
      expected: "diagnostic_probe_not_allowed",
    },
    {
      label: "bad_evidence_kind",
      name: h10.record.attempt_id,
      record: { ...h10.record, evidence_kind: "wrong_source_type" },
      audio: h10.audio,
      expected: "evidence_kind_invalid",
    },
    {
      label: "empty_source_commit",
      name: h10.record.attempt_id,
      record: { ...h10.record, source_commit: "" },
      audio: h10.audio,
      expected: "record_hash_invalid",
    },
    {
      label: "non_hex_source_commit",
      name: h10.record.attempt_id,
      record: { ...h10.record, source_commit: "not-a-sha" },
      audio: h10.audio,
      expected: "record_hash_invalid",
    },
    {
      label: "uppercase_source_commit",
      name: h10.record.attempt_id,
      record: { ...h10.record, source_commit: "A".repeat(40) },
      audio: h10.audio,
      expected: "record_hash_invalid",
    },
    {
      label: "newline_source_commit",
      name: h10.record.attempt_id,
      record: { ...h10.record, source_commit: `${"a".repeat(40)}\n` },
      audio: h10.audio,
      expected: "record_hash_invalid",
    },
    {
      label: "unknown_origin",
      name: h10.record.attempt_id,
      record: { ...h10.record, origin: "unknown" },
      audio: h10.audio,
      expected: "origin_invalid",
    },
  ];

  // Confirm judgeRecord rejects every negative case with the expected code.
  for (const c of negativeCases) {
    assert.throws(
      () => judgeRecord(spec, c.record),
      new RegExp(c.expected),
      c.label,
    );
  }

  const dir = mkdtempSync(join(tmpdir(), "telephony-caller-r5-replay-"));
  try {
    const writeTriplet = (subdir, name, rec, audio) => {
      const target = join(dir, subdir);
      mkdirSync(target, { recursive: true });
      const jp = join(target, `${name}.json`);
      writeFileSync(jp, JSON.stringify(rec));
      writeFileSync(join(target, `${name}.wav`), audio.wav);
      writeFileSync(join(target, `${name}.ulaw`), audio.pcmu);
      return jp;
    };
    const negSpecs = negativeCases.map((c) => [
      c.label,
      writeTriplet(c.label, c.name, c.record, c.audio),
      c.expected,
    ]);
    const posSpecs = [
      [
        "h10_old_sha",
        writeTriplet("pos_h10", h10.record.attempt_id, h10.record, h10.audio),
        h10Text,
        false,
      ],
      [
        "h10b_reg_diag",
        writeTriplet(
          "pos_h10b_reg",
          h10bReg.record.attempt_id,
          h10bReg.record,
          h10bReg.audio,
        ),
        h10bText,
        false,
      ],
      [
        "h10b_rules_diag",
        writeTriplet(
          "pos_h10b_rules",
          h10bRules.record.attempt_id,
          h10bRules.record,
          h10bRules.audio,
        ),
        h10bText,
        false,
      ],
      [
        "h02_cand",
        writeTriplet("pos_h02", h02.record.attempt_id, h02.record, h02.audio),
        h02Text,
        false,
      ],
      [
        "h02_corpus",
        writeTriplet(
          "pos_h02_corpus",
          h02Corpus.record.attempt_id,
          h02Corpus.record,
          h02Corpus.audio,
        ),
        h02Text,
        false,
      ],
      [
        "h10_early",
        writeTriplet(
          "pos_h10_early",
          h10Early.record.attempt_id,
          h10Early.record,
          h10Early.audio,
        ),
        h10Homophone,
        true,
      ],
    ];

    const pyCheck = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `
import contextlib, importlib.util, io, json, pathlib, sys
spec = importlib.util.spec_from_file_location("m", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
work = pathlib.Path(sys.argv[2])
neg = json.loads(sys.argv[3])
pos = json.loads(sys.argv[4])
recs = {"Paraformer": object(), "SenseVoice": object()}

# Negative cases must all fail with expected error and never print "same".
mod.hear = lambda _r, _p, _pos: ${JSON.stringify(h10Text)}
for label, path, expected in neg:
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf):
            mod.replay(recs, [], path, work)
        raise AssertionError(f"expected failure for {label}")
    except SystemExit as exc:
        assert expected in str(exc), (label, str(exc), expected)
    assert "same" not in buf.getvalue(), (label, buf.getvalue())

# Direct validate_replay_identity check: origin=candidate against plan.diagnostic_only=True.
diag_rec = json.loads(pathlib.Path(pos[1][1]).read_text())
cand_against_diag = dict(diag_rec)
cand_against_diag["origin"] = "candidate"
diag_plan = mod.describe("utt_h10_02", "registered", "68", diagnostic=True)
try:
    mod.validate_replay_identity(cand_against_diag, diag_plan, pos[1][1])
    raise AssertionError("expected origin_invalid for candidate on diagnostic plan")
except SystemExit as exc:
    assert "origin_invalid" in str(exc), str(exc)

# Positive controls must all replay as same.
for label, path, text, early in pos:
    mod.hear = lambda _r, _p, _pos, t=text: t
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        assert mod.replay(recs, [], path, work) is True, label
    out = buf.getvalue().strip()
    if early:
        assert "same stopped_early=true complete=false adoptable=false" in out, (label, out)
    else:
        assert out.endswith(" same") and "stopped_early=true" not in out, (label, out)
print("OK")
`,
        measureScriptPath,
        dir,
        JSON.stringify(negSpecs),
        JSON.stringify(posSpecs),
      ],
      { encoding: "utf8", timeout: 60000 },
    );
    assert.equal(pyCheck.status, 0, pyCheck.stderr || pyCheck.stdout);
    assert.equal(pyCheck.stdout.trim().split("\n").at(-1), "OK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registered unmeasured clips preserve exact tts_seed_registered attribution from manifest and ttsSeeds", () => {
  const h02Desc = describeAttempt(spec, "utt_h02_01", "registered", 68);
  const h10Desc = describeAttempt(spec, "utt_h10_01", "registered", 93);
  const h02Audio = tone(6801);
  const h10Audio = tone(9304);
  const h02Format = transcodeWavToPcmu(h02Audio.wav);
  const h10Format = transcodeWavToPcmu(h10Audio.wav);

  const makeManifestEntry = ({
    idChar,
    caseId,
    turnId,
    desc,
    audio,
    format,
    wavFile,
    ulawFile,
    tag,
  }) => ({
    utterance_id: `utt_${idChar.repeat(32)}`,
    case_id: caseId,
    turn_id: turnId,
    speaker_id: "spk_" + "b".repeat(32),
    script_family_id: `script_${idChar.repeat(32)}`,
    recording_session_id: `rec_${idChar.repeat(32)}`,
    partition: "dev_tuning",
    source_type: "synthetic_tts",
    source_ref: "cases_86",
    synthesis: { ...desc.synthesis, input_sha256: desc.input_sha256 },
    rights: {
      status: "synthetic_test_only",
      license: "internal_repo_synthetic_test_only_no_pii",
      consent_evidence: null,
    },
    language_stratum: "cmn_tw_mandarin",
    accent: "synthetic_mandarin_unspecified",
    speech_rate: "normal",
    noise_profile: "quiet_indoor",
    original: {
      location: `seeds/${wavFile}`,
      sha256: sha256(audio.wav),
      ...format.originalFormat,
    },
    transcoded: {
      location: `seeds/${ulawFile}`,
      sha256: sha256(audio.pcmu),
      ...format.transcodedFormat,
    },
    scoring_only: { semantic_tags: [tag] },
  });

  const h02Entry = makeManifestEntry({
    idChar: "a",
    caseId: "VA-H02",
    turnId: "utt_h02_01",
    desc: h02Desc,
    audio: h02Audio,
    format: h02Format,
    wavFile: "h02.wav",
    ulawFile: "h02.ulaw",
    tag: "dropoff_clue",
  });
  const h10Entry = makeManifestEntry({
    idChar: "d",
    caseId: "VA-H10",
    turnId: "utt_h10_01",
    desc: h10Desc,
    audio: h10Audio,
    format: h10Format,
    wavFile: "h10.wav",
    ulawFile: "h10.ulaw",
    tag: "time",
  });

  // 1. Subprocess with real validateCorpus + real reportFromFiles and in-memory ttsSeeds patch.
  const dir = mkdtempSync(join(tmpdir(), "telephony-caller-r5-seed-"));
  try {
    mkdirSync(join(dir, "seeds"), { recursive: true });
    writeFileSync(join(dir, "seeds/h02.wav"), h02Audio.wav);
    writeFileSync(join(dir, "seeds/h02.ulaw"), h02Audio.pcmu);
    writeFileSync(join(dir, "seeds/h10.wav"), h10Audio.wav);
    writeFileSync(join(dir, "seeds/h10.ulaw"), h10Audio.pcmu);
    writeFileSync(
      join(dir, "m-h02.json"),
      JSON.stringify({ schema_version: "1.0.0", utterances: [h02Entry] }),
    );
    writeFileSync(
      join(dir, "m-h10.json"),
      JSON.stringify({ schema_version: "1.0.0", utterances: [h10Entry] }),
    );

    const h02Text =
      "我在台大医院跟保全僵持，行李箱在路上，司机不要走，我马上下来。";
    const h10Ok = "没关系那你们下午两点到四点回拨我这支电话就好";
    const h10Fail = "没关系那你们下午两点到四点回拨我这只电话就好";
    const h02Gap = makeAttempt("utt_h02_01", "聽不懂");
    const h10Other = makeAttempt("utt_h10_01", "聽不懂", {
      attempt_id: "utt_h10_01.registered.v93.1",
      recipe: "registered",
      voice: 93,
      take: 1,
    });
    const makeH10Rec = (text) => {
      const att = makeAttempt("utt_h10_01", text, {
        attempt_id: "utt_h10_01.registered.v93.4",
        recipe: "registered",
        voice: 93,
        take: 4,
        wav_sha256: sha256(h10Audio.wav),
        pcmu_sha256: sha256(h10Audio.pcmu),
      });
      att.audio = h10Audio;
      return att;
    };
    const h10Fail6 = makeH10Rec({
      Paraformer: firstPositions(6, h10Ok, h10Fail),
      SenseVoice: firstPositions(6, h10Ok, h10Fail),
    });
    const h10Pass8 = makeH10Rec({
      Paraformer: firstPositions(8, h10Ok, h10Fail),
      SenseVoice: firstPositions(8, h10Ok, h10Fail),
    });

    const writeRecDir = (name, items) => {
      const target = join(dir, name);
      mkdirSync(target, { recursive: true });
      for (const item of items) {
        writeFileSync(
          join(target, `${item.record.attempt_id}.json`),
          JSON.stringify(item.record),
        );
        writeFileSync(
          join(target, `${item.record.attempt_id}.wav`),
          item.audio.wav,
        );
        writeFileSync(
          join(target, `${item.record.attempt_id}.ulaw`),
          item.audio.pcmu,
        );
      }
      return target;
    };
    const recUnmeasured = writeRecDir("rec_unmeasured", [h02Gap, h10Other]);
    const recH10Fail = writeRecDir("rec_h10_fail", [
      h02Gap,
      h10Other,
      h10Fail6,
    ]);
    const recH10Pass = writeRecDir("rec_h10_pass", [
      h02Gap,
      h10Other,
      h10Pass8,
    ]);

    const extraSeeds = [
      {
        name: "r5-test-h02-v68",
        caseId: "VA-H02",
        turnId: "utt_h02_01",
        source: "cases_86",
        kokoroVoice: 68,
        inputSha256: h02Desc.input_sha256,
        wavSha256: sha256(h02Audio.wav),
        pcmuSha256: sha256(h02Audio.pcmu),
        semanticTags: ["dropoff_clue"],
      },
      {
        name: "r5-test-h10-v93",
        caseId: "VA-H10",
        turnId: "utt_h10_01",
        source: "cases_86",
        kokoroVoice: 93,
        inputSha256: h10Desc.input_sha256,
        wavSha256: sha256(h10Audio.wav),
        pcmuSha256: sha256(h10Audio.pcmu),
        semanticTags: ["time"],
      },
    ];
    const loaderPath = join(dir, "seed-loader.mjs");
    writeFileSync(
      loaderPath,
      `
import { registerHooks } from "node:module";
const extra = ${JSON.stringify(extraSeeds)};
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith("/tests/fixtures/voice-audio-e2e/sources.mjs")) {
      const res = nextLoad(url, context);
      const orig = res.source.toString();
      const target = "export const ttsSeeds = Object.freeze(\\n  [";
      if (!orig.includes(target)) throw new Error("ttsSeeds marker missing");
      const source = "const __extraR5 = " + JSON.stringify(extra) + ";\\n" +
        orig.replace(target, "export const ttsSeeds = Object.freeze(\\n  [...__extraR5,");
      return { format: "module", source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
`,
    );

    const run = spawnSync(
      "node",
      [
        "--import",
        pathToFileURL(loaderPath).href,
        "--input-type=module",
        "-e",
        `
import assert from "node:assert/strict";
import { reportFromFiles } from ${JSON.stringify(pathToFileURL(scriptPath).href)};
const [mH02, mH10, recU, recF, recP] = process.argv.slice(1);

const rH02 = await reportFromFiles({ records: recU, manifest: mH02 });
const h02 = rH02.handoff_for_corpus_writer.find(x => x.turn_id === "utt_h02_01");
assert.equal(h02.status, "registered_clip_unmeasured");
assert.equal(h02.ready, false);
assert.equal(h02.selected_registered, true);
assert.equal(h02.selected_engines, null);
assert.equal(h02.directly_registrable, false);
assert.equal(h02.registered_clip.measured, false);
assert.equal(h02.registered_clip.eligible, false);
assert.equal(h02.registered_clip.engines, null);
assert.equal(h02.registered_clip.tts_seed_registered, true);
assert.equal(h02.selected_tts_seed_registered, true);

const rH10U = await reportFromFiles({ records: recU, manifest: mH10 });
const h10U = rH10U.handoff_for_corpus_writer.find(x => x.turn_id === "utt_h10_01");
assert.equal(h10U.status, "registered_clip_unmeasured");
assert.equal(h10U.ready, false);
assert.equal(h10U.selected_registered, true);
assert.equal(h10U.selected_engines, null);
assert.equal(h10U.directly_registrable, false);
assert.equal(h10U.registered_clip.measured, false);
assert.equal(h10U.registered_clip.tts_seed_registered, true);
assert.equal(h10U.selected_tts_seed_registered, true);

const rH10F = await reportFromFiles({ records: recF, manifest: mH10 });
const h10F = rH10F.handoff_for_corpus_writer.find(x => x.turn_id === "utt_h10_01");
assert.equal(h10F.ready, false);
assert.equal(h10F.registered_clip.measured, true);
assert.equal(h10F.registered_clip.eligible, false);
assert.equal(h10F.registered_clip.tts_seed_registered, true);

const rH10P = await reportFromFiles({ records: recP, manifest: mH10 });
const h10P = rH10P.handoff_for_corpus_writer.find(x => x.turn_id === "utt_h10_01");
assert.equal(h10P.status, "registered_clip_eligible");
assert.equal(h10P.ready, true);
assert.equal(h10P.registered_clip.measured, true);
assert.equal(h10P.registered_clip.tts_seed_registered, true);
assert.equal(h10P.selected_tts_seed_registered, true);
console.log("OK");
`,
        join(dir, "m-h02.json"),
        join(dir, "m-h10.json"),
        recUnmeasured,
        recH10Fail,
        recH10Pass,
      ],
      { encoding: "utf8", timeout: 60000 },
    );
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.equal(run.stdout.trim(), "OK");

    // 2. Negative controls: unmeasured registered clip without matching ttsSeed reports false.
    const h02GapOnly = makeAttempt("utt_h02_01", h02Text);
    const baseSeedEntry = { ...h02Entry };
    const negEntries = [
      ["no_seed", baseSeedEntry],
      [
        "wrong_source_ref",
        { ...baseSeedEntry, source_ref: "voice_d2_live_provider_3752" },
      ],
      [
        "wrong_synthesis_voice",
        {
          ...baseSeedEntry,
          synthesis: {
            ...describeAttempt(spec, "utt_h02_01", "registered", 90).synthesis,
            input_sha256: h02Desc.input_sha256,
          },
        },
      ],
      [
        "wrong_input_sha256",
        {
          ...baseSeedEntry,
          synthesis: {
            ...h02Desc.synthesis,
            input_sha256: "f".repeat(64),
          },
        },
      ],
      [
        "wrong_wav_sha256",
        {
          ...baseSeedEntry,
          original: { ...baseSeedEntry.original, sha256: "e".repeat(64) },
        },
      ],
      [
        "wrong_pcmu_sha256",
        {
          ...baseSeedEntry,
          transcoded: { ...baseSeedEntry.transcoded, sha256: "d".repeat(64) },
        },
      ],
      ["human_consented", { ...baseSeedEntry, source_type: "human_consented" }],
    ];
    for (const [label, entry] of negEntries) {
      const rep = buildFullReport([h02GapOnly], {
        utterances: [...unregisteredUtterances, entry],
      });
      const h = rep.handoff_for_corpus_writer.find(
        (x) => x.turn_id === "utt_h02_01",
      );
      assert.equal(h.status, "registered_clip_unmeasured", label);
      assert.equal(h.ready, false, label);
      assert.equal(h.selected_engines, null, label);
      assert.equal(h.registered_clip.tts_seed_registered, false, label);
      assert.equal(h.selected_tts_seed_registered, false, label);
    }

    // Also test wrong_source_ref / wrong_synthesis / wrong_wav against a PRESENT seed using subprocess.
    const negRun = spawnSync(
      "node",
      [
        "--import",
        pathToFileURL(loaderPath).href,
        "--input-type=module",
        "-e",
        `
import assert from "node:assert/strict";
import { buildReport, readSpecification } from ${JSON.stringify(pathToFileURL(scriptPath).href)};
const entries = JSON.parse(process.argv[1]);
const h02Rec = JSON.parse(process.argv[2]);
const h02WavHex = process.argv[3];
const h02PcmuHex = process.argv[4];
const h10Rec = JSON.parse(process.argv[5]);
const h10WavHex = process.argv[6];
const h10PcmuHex = process.argv[7];
const spec = readSpecification();
for (const [label, entry] of entries) {
  if (label === "no_seed") continue;
  const rep = buildReport({
    spec,
    records: [h02Rec, h10Rec],
    utterances: [entry],
    readAudio: (a) => a.turn_id === "utt_h02_01"
      ? { wav: Buffer.from(h02WavHex, "hex"), pcmu: Buffer.from(h02PcmuHex, "hex") }
      : { wav: Buffer.from(h10WavHex, "hex"), pcmu: Buffer.from(h10PcmuHex, "hex") },
  });
  const h = rep.handoff_for_corpus_writer.find(x => x.turn_id === "utt_h02_01");
  assert.equal(h.status, "registered_clip_unmeasured", label);
  assert.equal(h.ready, false, label);
  assert.equal(h.registered_clip.tts_seed_registered, false, label);
  assert.equal(h.selected_tts_seed_registered, false, label);
}
console.log("OK");
`,
        JSON.stringify(negEntries),
        JSON.stringify(h02GapOnly.record),
        h02GapOnly.audio.wav.toString("hex"),
        h02GapOnly.audio.pcmu.toString("hex"),
        JSON.stringify(h10Other.record),
        h10Other.audio.wav.toString("hex"),
        h10Other.audio.pcmu.toString("hex"),
      ],
      { encoding: "utf8", timeout: 60000 },
    );
    assert.equal(negRun.status, 0, negRun.stderr || negRun.stdout);
    assert.equal(negRun.stdout.trim(), "OK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("measure.py replay enforces canonical known-audio attribution (H11 trigger, wrong-case, wrong-role, noise) while preserving valid replays", () => {
  const h10Ok = "没关系那你们下午两点到四点回拨我这支电话就好";
  const h10Fail = "没关系那你们下午两点到四点回拨我这只电话就好";
  const h02Text =
    "刚才司机在医院门口跟保全发生争执而且我行李箱轮子被夹坏现在双方还在现场僵持怎么办";
  const h10bText = "请改打这是我的备用门号";

  const firstPositions = (okCount, okText, failText) =>
    positions.map((_, i) => (i < okCount ? okText : failText));

  // Known foreign repo assets pulled directly from canonical manifests.
  const h01Clip = manifest.utterances.find((u) => u.turn_id === "utt_h01_01");
  assert.ok(h01Clip, "canonical utt_h01_01 clip must exist");
  const bookingClip = bookingResponsesManifest.clips.find(
    (c) => c.original?.location === "booking-responses/b01-pickup.wav",
  );
  assert.ok(bookingClip, "booking-responses b01-pickup clip must exist");
  const triggerClip = triggerAudioManifest.clips.find(
    (c) => c.wav?.location === "a01.wav",
  );
  assert.ok(triggerClip, "trigger-audio a01 clip must exist");
  const noiseWav = proceduralNoiseWav();
  const noisePcmu = transcodeWavToPcmu(noiseWav).bytes;
  const noiseWavSha = sha256(noiseWav);
  const noisePcmuSha = sha256(noisePcmu);

  // Positive control records.
  const h10Pos6 = makeAttempt("utt_h10_01", {
    Paraformer: firstPositions(6, h10Ok, h10Fail),
    SenseVoice: firstPositions(6, h10Ok, h10Fail),
  });
  const h10bReg = makeAttempt(
    "utt_h10_02",
    h10bText,
    { recipe: "registered", voice: 68, take: 1 },
    { diagnostic: true },
  );
  const h10bRules = makeAttempt(
    "utt_h10_02",
    h10bText,
    { recipe: "rules", voice: 68, take: 1 },
    { diagnostic: true },
  );
  const h02Pos = makeAttempt("utt_h02_01", h02Text, {
    recipe: "slow-1.15",
    voice: 90,
    take: 1,
  });
  const h02CorpusAudio = tone(7701);
  const h02CorpusPcmuSha = sha256(h02CorpusAudio.pcmu);
  const h02Corpus = makeAttempt("utt_h02_01", h02Text, {
    attempt_id: `utt_h02_01.corpus.${h02CorpusPcmuSha.slice(0, 8)}`,
    origin: "corpus",
    recipe: null,
    voice: null,
    take: null,
    synthesis: null,
    wav_sha256: sha256(h02CorpusAudio.wav),
    pcmu_sha256: h02CorpusPcmuSha,
  });
  h02Corpus.audio = h02CorpusAudio;
  const h10Early = makeAttempt("utt_h10_01", h10Fail, {
    stopped_early: true,
    recipe: "registered",
    voice: 93,
    take: 2,
    measurements: {
      Paraformer: positions.slice(0, 4).map((position_ms) => ({
        position_ms,
        text: h10Fail,
      })),
      SenseVoice: [],
    },
  });

  const negativeCases = [
    {
      label: "h11_as_h10a_both_hashes",
      record: makeAttempt("utt_h10_01", h10Ok, {
        attempt_id: "utt_h10_01.registered.v90.1",
        recipe: "registered",
        voice: 90,
        take: 1,
        wav_sha256: DEV47_H11_TRIGGER_FORBIDDEN.wav_sha256,
        pcmu_sha256: DEV47_H11_TRIGGER_FORBIDDEN.pcmu_sha256,
      }).record,
      expected: "h11_trigger_reuse_forbidden",
      audio: tone(9101),
    },
    {
      label: "h11_as_h10a_wav_only",
      record: makeAttempt("utt_h10_01", h10Ok, {
        wav_sha256: DEV47_H11_TRIGGER_FORBIDDEN.wav_sha256,
      }).record,
      expected: "h11_trigger_reuse_forbidden",
      audio: tone(9102),
    },
    {
      label: "h11_as_h10a_pcmu_only",
      record: makeAttempt("utt_h10_01", h10Ok, {
        pcmu_sha256: DEV47_H11_TRIGGER_FORBIDDEN.pcmu_sha256,
      }).record,
      expected: "h11_trigger_reuse_forbidden",
      audio: tone(9103),
    },
    {
      label: "h11_as_h10a_input_only",
      record: makeAttempt("utt_h10_01", h10Ok, {
        input_sha256: DEV47_H11_TRIGGER_FORBIDDEN.input_sha256,
      }).record,
      expected: "h11_trigger_reuse_forbidden",
      audio: tone(9104),
    },
    {
      label: "h11_on_h02",
      record: makeAttempt("utt_h02_01", h02Text, {
        wav_sha256: DEV47_H11_TRIGGER_FORBIDDEN.wav_sha256,
        pcmu_sha256: DEV47_H11_TRIGGER_FORBIDDEN.pcmu_sha256,
      }).record,
      expected: "h11_trigger_reuse_forbidden",
      audio: tone(9105),
    },
    {
      label: "wrong_case_h01_both",
      record: makeAttempt("utt_h02_01", h02Text, {
        wav_sha256: h01Clip.original.sha256,
        pcmu_sha256: h01Clip.transcoded.sha256,
      }).record,
      expected: "cross_case_audio_borrowed",
      audio: tone(9106),
    },
    {
      label: "wrong_case_h01_wav_only",
      record: makeAttempt("utt_h02_01", h02Text, {
        wav_sha256: h01Clip.original.sha256,
      }).record,
      expected: "cross_case_audio_borrowed",
      audio: tone(9107),
    },
    {
      label: "wrong_case_h01_pcmu_only",
      record: makeAttempt("utt_h02_01", h02Text, {
        pcmu_sha256: h01Clip.transcoded.sha256,
      }).record,
      expected: "cross_case_audio_borrowed",
      audio: tone(9108),
    },
    {
      label: "booking_response_b01_pickup",
      record: makeAttempt("utt_h02_01", h02Text, {
        wav_sha256: bookingClip.original.sha256,
        pcmu_sha256: bookingClip.transcoded.sha256,
      }).record,
      expected: "cross_case_audio_borrowed",
      audio: tone(9109),
    },
    {
      label: "trigger_audio_a01",
      record: makeAttempt("utt_h10_01", h10Ok, {
        wav_sha256: triggerClip.wav.sha256,
        pcmu_sha256: triggerClip.pcmu.sha256,
      }).record,
      expected: "cross_case_audio_borrowed",
      audio: tone(9110),
    },
    {
      label: "procedural_white_noise",
      record: makeAttempt("utt_h02_01", h02Text, {
        wav_sha256: noiseWavSha,
        pcmu_sha256: noisePcmuSha,
      }).record,
      expected: "cross_case_audio_borrowed",
      audio: { wav: noiseWav, pcmu: noisePcmu },
    },
  ];

  for (const c of negativeCases) {
    assert.throws(
      () => assertKnownAudioAttribution(c.record),
      new RegExp(c.expected),
      `assertKnownAudioAttribution:${c.label}`,
    );
    assert.throws(
      () => judgeRecord(spec, c.record),
      new RegExp(c.expected),
      `judgeRecord:${c.label}`,
    );
  }

  const dir = mkdtempSync(join(tmpdir(), "telephony-caller-r6-1-"));
  try {
    const writeTriplet = (subdir, rec, audio) => {
      const target = join(dir, subdir);
      mkdirSync(target, { recursive: true });
      const jp = join(target, `${rec.attempt_id}.json`);
      writeFileSync(jp, JSON.stringify(rec));
      writeFileSync(join(target, `${rec.attempt_id}.wav`), audio.wav);
      writeFileSync(join(target, `${rec.attempt_id}.ulaw`), audio.pcmu);
      return jp;
    };

    const negSpecs = negativeCases.map((c) => [
      c.label,
      writeTriplet(c.label, c.record, c.audio),
      c.expected,
    ]);
    const h10CustomForeign = makeAttempt("utt_h10_01", {
      Paraformer: firstPositions(6, h10Ok, h10Fail),
      SenseVoice: firstPositions(6, h10Ok, h10Fail),
    });
    const h10CustomForeignPath = writeTriplet(
      "custom_foreign",
      h10CustomForeign.record,
      h10CustomForeign.audio,
    );
    const h10CustomNoise = makeAttempt("utt_h10_01", {
      Paraformer: firstPositions(6, h10Ok, h10Fail),
      SenseVoice: firstPositions(6, h10Ok, h10Fail),
    });
    const h10CustomNoisePath = writeTriplet(
      "custom_noise",
      h10CustomNoise.record,
      h10CustomNoise.audio,
    );
    const posSpecs = [
      [
        "h10_6of11_fail",
        writeTriplet("pos_h10_6", h10Pos6.record, h10Pos6.audio),
        "h10_6of11",
        false,
        [],
      ],
      [
        "h10b_reg_diag",
        writeTriplet("pos_h10b_reg", h10bReg.record, h10bReg.audio),
        h10bText,
        false,
        [],
      ],
      [
        "h10b_rules_diag",
        writeTriplet("pos_h10b_rules", h10bRules.record, h10bRules.audio),
        h10bText,
        false,
        [],
      ],
      [
        "h02_cand",
        writeTriplet("pos_h02", h02Pos.record, h02Pos.audio),
        h02Text,
        false,
        [],
      ],
      [
        "h02_corpus_empty_manifest",
        writeTriplet("pos_h02_corpus", h02Corpus.record, h02Corpus.audio),
        h02Text,
        false,
        [],
      ],
      [
        "h02_corpus_same_manifest",
        writeTriplet("pos_h02_corpus_m", h02Corpus.record, h02Corpus.audio),
        h02Text,
        false,
        [
          {
            case_id: h02Corpus.record.case_id,
            turn_id: h02Corpus.record.turn_id,
            source_type: "human_consented",
            original: {
              location: join(
                dir,
                "pos_h02_corpus_m",
                `${h02Corpus.record.attempt_id}.wav`,
              ),
              sha256: h02Corpus.record.wav_sha256,
            },
            transcoded: {
              location: join(
                dir,
                "pos_h02_corpus_m",
                `${h02Corpus.record.attempt_id}.ulaw`,
              ),
              sha256: h02Corpus.record.pcmu_sha256,
            },
          },
        ],
      ],
      [
        "h10_early",
        writeTriplet("pos_h10_early", h10Early.record, h10Early.audio),
        h10Fail,
        true,
        [],
      ],
    ];

    const customCases = [
      [
        "custom_manifest_wrong_case",
        h10CustomForeignPath,
        [
          {
            case_id: "VA-H99",
            turn_id: "utt_h99_01",
            source_type: "synthetic_tts",
            original: { sha256: h10CustomForeign.record.wav_sha256 },
            transcoded: { sha256: "0".repeat(64) },
          },
        ],
      ],
      [
        "custom_manifest_noise_overlay",
        h10CustomNoisePath,
        [
          {
            case_id: h10CustomNoise.record.case_id,
            turn_id: h10CustomNoise.record.turn_id,
            source_type: "noise_overlay",
            original: { sha256: "0".repeat(64) },
            transcoded: { sha256: h10CustomNoise.record.pcmu_sha256 },
          },
        ],
      ],
    ];

    const pyCheck = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `
import contextlib, importlib.util, io, json, pathlib, sys
spec = importlib.util.spec_from_file_location("m", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
work = pathlib.Path(sys.argv[2])
neg = json.loads(sys.argv[3])
custom = json.loads(sys.argv[4])
pos = json.loads(sys.argv[5])
recs = {"Paraformer": object(), "SenseVoice": object()}
h10_ok = ${JSON.stringify(h10Ok)}
h10_fail = ${JSON.stringify(h10Fail)}

for label, path, expected in neg:
    mod.hear = lambda _r, _p, _pos: h10_ok
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf):
            mod.replay(recs, [], path, work)
        raise AssertionError(f"expected failure for {label}")
    except SystemExit as exc:
        assert expected in str(exc), (label, str(exc), expected)
    assert "same" not in buf.getvalue(), (label, buf.getvalue())

    # Direct validate_replay_identity check as well (for non-input-only cases).
    rec = json.loads(pathlib.Path(path).read_text())
    plan = mod.describe(rec["turn_id"], rec["recipe"], str(rec["voice"]), diagnostic=(rec["origin"] == "diagnostic_probe"))
    try:
        mod.validate_replay_identity(rec, plan, path)
        raise AssertionError(f"expected validate_replay_identity failure for {label}")
    except SystemExit as exc:
        assert expected in str(exc), (f"validate:{label}", str(exc), expected)

for label, path, manifest_entries in custom:
    mod.hear = lambda _r, _p, _pos: h10_ok
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf):
            mod.replay(recs, manifest_entries, path, work)
        raise AssertionError(f"expected failure for {label}")
    except SystemExit as exc:
        assert "cross_case_audio_borrowed" in str(exc), (label, str(exc))
    assert "same" not in buf.getvalue(), (label, buf.getvalue())

for label, path, text, early, manifest_entries in pos:
    if text == "h10_6of11":
        mod.hear = lambda _r, _p, pos_ms: h10_ok if pos_ms < 600 else h10_fail
    else:
        mod.hear = lambda _r, _p, _pos, t=text: t
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        assert mod.replay(recs, manifest_entries, path, work) is True, label
    out = buf.getvalue().strip()
    if early:
        assert "same stopped_early=true complete=false adoptable=false" in out, (label, out)
    else:
        assert out.endswith(" same") and "stopped_early=true" not in out, (label, out)
print("OK")
`,
        measureScriptPath,
        dir,
        JSON.stringify(negSpecs),
        JSON.stringify(customCases),
        JSON.stringify(posSpecs),
      ],
      { encoding: "utf8", timeout: 60000 },
    );
    assert.equal(pyCheck.status, 0, pyCheck.stderr || pyCheck.stdout);
    assert.equal(pyCheck.stdout.trim().split("\n").at(-1), "OK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("judgeRecord and reportFromFiles strictly enforce string types for wav_sha256, pcmu_sha256, and source_commit", async () => {
  const h02Fail = "聽不懂";
  const h10Ok = "没关系那你们下午两点到四点回拨我这支电话就好";
  const h10Fail = "没关系那你们下午两点到四点回拨我这只电话就好";
  const h01Clip = manifest.utterances.find((u) => u.turn_id === "utt_h01_01");
  const bookingClip = bookingResponsesManifest.clips.find(
    (c) => c.original?.location === "booking-responses/b01-pickup.wav",
  );
  assert.ok(h01Clip && bookingClip);

  const validRec = makeAttempt("utt_h02_01", h02Fail, {
    recipe: "registered",
    voice: 90,
    take: 1,
    source_commit: "c4107e74da2569029ade4746036358f913601b6f",
  }).record;

  // 1. Direct judgeRecord & assertKnownAudioAttribution strict type checks.
  const badFieldValues = [
    ["wav_array", "wav_sha256", [validRec.wav_sha256]],
    ["pcmu_array", "pcmu_sha256", [validRec.pcmu_sha256]],
    ["commit_array", "source_commit", [validRec.source_commit]],
    ["wav_obj", "wav_sha256", { toString: () => validRec.wav_sha256 }],
    ["pcmu_obj", "pcmu_sha256", { toString: () => validRec.pcmu_sha256 }],
    ["commit_obj", "source_commit", { toString: () => validRec.source_commit }],
    ["wav_num", "wav_sha256", 123],
    ["pcmu_null", "pcmu_sha256", null],
    ["commit_upper", "source_commit", validRec.source_commit.toUpperCase()],
    ["wav_short", "wav_sha256", validRec.wav_sha256.slice(0, 63)],
    ["commit_short", "source_commit", validRec.source_commit.slice(0, 39)],
  ];
  for (const [label, field, value] of badFieldValues) {
    const mutated = { ...validRec, [field]: value };
    assert.throws(
      () => judgeRecord(spec, mutated),
      /record_hash_invalid/,
      `judgeRecord:${label}`,
    );
    if (field !== "source_commit") {
      assert.throws(
        () => assertKnownAudioAttribution(mutated),
        /record_hash_invalid/,
        `assertKnownAudioAttribution:${label}`,
      );
    }
  }

  // Positive control: historical valid lowercase hex string SHAs still pass.
  for (const sha of [
    "c4107e74da2569029ade4746036358f913601b6f",
    "064bccb1ccf58fe8b7653a30065f4773b45d9540",
  ]) {
    const res = judgeRecord(spec, { ...validRec, source_commit: sha });
    assert.equal(res.source_commit, sha);
  }

  // 2. Non-object measurements throws recognizers_invalid cleanly instead of TypeError.
  for (const badMeas of [null, []]) {
    assert.throws(
      () => judgeRecord(spec, { ...validRec, measurements: badMeas }),
      /recognizers_invalid/,
    );
  }

  const dir = mkdtempSync(join(tmpdir(), "telephony-caller-r6-2-"));
  try {
    const writeJsonOnly = (subdir, rec) => {
      const target = join(dir, subdir);
      mkdirSync(target, { recursive: true });
      writeFileSync(
        join(target, `${rec.attempt_id}.json`),
        JSON.stringify(rec),
      );
      return target;
    };

    const earlyBase = (take, extra = {}) =>
      makeAttempt("utt_h02_01", h02Fail, {
        stopped_early: true,
        recipe: "registered",
        voice: 90,
        take,
        measurements: {
          Paraformer: positions.slice(0, 4).map((position_ms) => ({
            position_ms,
            text: h02Fail,
          })),
          SenseVoice: [],
        },
        ...extra,
      }).record;
    const v902 = earlyBase(2);

    // Early-stopped duplicate bypass repro (no audio on disk).
    const dupStrDir = writeJsonOnly("dup_str", v902);
    writeFileSync(
      join(dupStrDir, "utt_h02_01.registered.v90.1.json"),
      JSON.stringify(earlyBase(1, { pcmu_sha256: v902.pcmu_sha256 })),
    );
    await assert.rejects(
      () => reportFromFiles({ records: dupStrDir }),
      /pcmu_sha256_duplicated/,
    );

    const dupArrDir = writeJsonOnly("dup_arr", v902);
    writeFileSync(
      join(dupArrDir, "utt_h02_01.registered.v90.1.json"),
      JSON.stringify(earlyBase(1, { pcmu_sha256: [v902.pcmu_sha256] })),
    );
    await assert.rejects(
      () => reportFromFiles({ records: dupArrDir }),
      /record_hash_invalid/,
    );

    // Early-stopped known-borrow bypass repro (string vs single-element array).
    for (const [label, override, strErr] of [
      [
        "h11",
        {
          wav_sha256: DEV47_H11_TRIGGER_FORBIDDEN.wav_sha256,
          pcmu_sha256: DEV47_H11_TRIGGER_FORBIDDEN.pcmu_sha256,
        },
        /h11_trigger_reuse_forbidden/,
      ],
      [
        "other_case",
        { wav_sha256: h01Clip.original.sha256 },
        /cross_case_audio_borrowed/,
      ],
      [
        "booking_resp",
        { pcmu_sha256: bookingClip.transcoded.sha256 },
        /cross_case_audio_borrowed/,
      ],
    ]) {
      const strDir = writeJsonOnly(
        `borrow_str_${label}`,
        earlyBase(1, override),
      );
      await assert.rejects(() => reportFromFiles({ records: strDir }), strErr);

      const arrOverride = Object.fromEntries(
        Object.entries(override).map(([k, v]) => [k, [v]]),
      );
      const arrDir = writeJsonOnly(
        `borrow_arr_${label}`,
        earlyBase(1, arrOverride),
      );
      await assert.rejects(
        () => reportFromFiles({ records: arrDir }),
        /record_hash_invalid/,
      );
    }

    // 3. Simulated registered 8/11 H10 A through real validateCorpus + reportFromFiles:
    // source_commit=[sha] must throw record_hash_invalid, valid string sha yields ready=true.
    const h10Desc = describeAttempt(spec, "utt_h10_01", "registered", 93);
    const h10Audio = tone(9340);
    const h10Format = transcodeWavToPcmu(h10Audio.wav);
    const corpDir = join(dir, "corp");
    mkdirSync(join(corpDir, "seeds"), { recursive: true });
    writeFileSync(join(corpDir, "seeds/h10.wav"), h10Audio.wav);
    writeFileSync(join(corpDir, "seeds/h10.ulaw"), h10Audio.pcmu);
    const h10ManifestPath = join(corpDir, "manifest.json");
    writeFileSync(
      h10ManifestPath,
      JSON.stringify({
        schema_version: "1.0.0",
        utterances: [
          {
            utterance_id: `utt_${"e".repeat(32)}`,
            case_id: "VA-H10",
            turn_id: "utt_h10_01",
            speaker_id: `spk_${"b".repeat(32)}`,
            script_family_id: `script_${"e".repeat(32)}`,
            recording_session_id: `rec_${"e".repeat(32)}`,
            partition: "dev_tuning",
            source_type: "synthetic_tts",
            source_ref: "cases_86",
            synthesis: {
              ...h10Desc.synthesis,
              input_sha256: h10Desc.input_sha256,
            },
            rights: {
              status: "synthetic_test_only",
              license: "internal_repo_synthetic_test_only_no_pii",
              consent_evidence: null,
            },
            language_stratum: "cmn_tw_mandarin",
            accent: "synthetic_mandarin_unspecified",
            speech_rate: "normal",
            noise_profile: "quiet_indoor",
            original: {
              location: "seeds/h10.wav",
              sha256: sha256(h10Audio.wav),
              ...h10Format.originalFormat,
            },
            transcoded: {
              location: "seeds/h10.ulaw",
              sha256: sha256(h10Audio.pcmu),
              ...h10Format.transcodedFormat,
            },
            scoring_only: { semantic_tags: ["time"] },
          },
        ],
      }),
    );
    const h02Gap = makeAttempt("utt_h02_01", h02Fail);
    const h10Pass8Base = makeAttempt(
      "utt_h10_01",
      {
        Paraformer: positions.map((_, i) => (i < 8 ? h10Ok : h10Fail)),
        SenseVoice: positions.map((_, i) => (i < 8 ? h10Ok : h10Fail)),
      },
      {
        attempt_id: "utt_h10_01.registered.v93.4",
        recipe: "registered",
        voice: 93,
        take: 4,
        wav_sha256: sha256(h10Audio.wav),
        pcmu_sha256: sha256(h10Audio.pcmu),
        source_commit: "c4107e74da2569029ade4746036358f913601b6f",
      },
    );
    h10Pass8Base.audio = h10Audio;

    const writeFullRecDir = (subdir, h10RecObj) => {
      const target = join(dir, subdir);
      mkdirSync(target, { recursive: true });
      for (const [rec, audio] of [
        [h02Gap.record, h02Gap.audio],
        [h10RecObj, h10Audio],
      ]) {
        writeFileSync(
          join(target, `${rec.attempt_id}.json`),
          JSON.stringify(rec),
        );
        writeFileSync(join(target, `${rec.attempt_id}.wav`), audio.wav);
        writeFileSync(join(target, `${rec.attempt_id}.ulaw`), audio.pcmu);
      }
      return target;
    };
    const arrCommitDir = writeFullRecDir("h10_arr_commit", {
      ...h10Pass8Base.record,
      source_commit: [h10Pass8Base.record.source_commit],
    });
    const okCommitDir = writeFullRecDir("h10_ok_commit", h10Pass8Base.record);

    const extraSeeds = [
      {
        name: "r6-test-h10-v93",
        caseId: "VA-H10",
        turnId: "utt_h10_01",
        source: "cases_86",
        kokoroVoice: 93,
        inputSha256: h10Desc.input_sha256,
        wavSha256: sha256(h10Audio.wav),
        pcmuSha256: sha256(h10Audio.pcmu),
        semanticTags: ["time"],
      },
    ];
    const loaderPath = join(dir, "r6-seed-loader.mjs");
    writeFileSync(
      loaderPath,
      `
import { registerHooks } from "node:module";
const extra = ${JSON.stringify(extraSeeds)};
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith("/tests/fixtures/voice-audio-e2e/sources.mjs")) {
      const res = nextLoad(url, context);
      const orig = res.source.toString();
      const target = "export const ttsSeeds = Object.freeze(\\n  [";
      if (!orig.includes(target)) throw new Error("ttsSeeds marker missing");
      const source = "const __extraR6 = " + JSON.stringify(extra) + ";\\n" +
        orig.replace(target, "export const ttsSeeds = Object.freeze(\\n  [...__extraR6,");
      return { format: "module", source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
`,
    );
    const run = spawnSync(
      "node",
      [
        "--import",
        pathToFileURL(loaderPath).href,
        "--input-type=module",
        "-e",
        `
import assert from "node:assert/strict";
import { reportFromFiles } from ${JSON.stringify(pathToFileURL(scriptPath).href)};
await assert.rejects(
  () => reportFromFiles({ records: process.argv[1], manifest: process.argv[3] }),
  /record_hash_invalid/,
);
const rep = await reportFromFiles({ records: process.argv[2], manifest: process.argv[3] });
const h10 = rep.turns.find((t) => t.turn_id === "utt_h10_01");
assert.equal(h10.status, "registered_clip_eligible");
assert.equal(h10.ready, true);
console.log("OK");
`,
        arrCommitDir,
        okCommitDir,
        h10ManifestPath,
      ],
      { encoding: "utf8", timeout: 60000 },
    );
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.equal(run.stdout.trim(), "OK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
