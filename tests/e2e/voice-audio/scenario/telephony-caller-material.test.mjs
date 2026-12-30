import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  callerScript,
  synthesisInput,
} from "../../../fixtures/voice-audio-e2e/sources.mjs";
import { sha256 } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { transcodeWavToPcmu } from "../../../fixtures/voice-audio-e2e/wav.mjs";
import {
  buildReport,
  criterionSha256,
  describeAttempt,
  DEV47_H11_TRIGGER_FORBIDDEN,
  EXCLUDED_DISPATCHED_TURNS,
  judgeRecord,
  judgeText,
  PREVIOUS_ROUND_BASELINE,
  readPhoneNumber,
  readSpecification,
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

const casesData = JSON.parse(readFileSync(casesUrl, "utf8"));
const manifest = JSON.parse(readFileSync(manifestUrl, "utf8"));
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
  const audio = tone(serial);
  const described = describeAttempt(spec, turnId, recipe, voice, {
    diagnostic,
  });
  const defaultSaid = described.script;
  const heard = typeof texts === "string" ? { both: texts } : texts;
  const said = heard.both ?? defaultSaid;
  const record = {
    attempt_id: `${turnId}.${recipe}.v${voice}.${serial}${diagnostic ? ".diag" : ""}`,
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
    take: 1,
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
    utterances: options.utterances ?? manifest.utterances,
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
    ...manifest.utterances,
    {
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

  // If manifest registered the exact measured PCMU, it flips to registered_clip_eligible.
  const matchedUtterances = [
    ...manifest.utterances,
    {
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
    const outReport = join(dir, "report.json");
    const run = spawnSync(
      "node",
      [
        scriptPath,
        "--records",
        recordsDir,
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
      wav_sha256:
        "8b4939fb674c90400a8e246ad101d221f848d34619c8a2563995dd9f4326dcfb",
      pcmu_sha256:
        "888d5b57d4036a6e3b4ed4da889e9c16ec6acf34dda65f4ef52a081fafc76666",
    },
  );
  const jPass = judgeRecord(spec, h02Pass.record);
  assert.equal(jPass.eligible, true);
  assert.equal(jPass.adoptable, true);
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
