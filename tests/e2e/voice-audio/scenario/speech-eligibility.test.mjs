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
  audioTurns,
  calibrationSeeds,
  synthesisInput,
} from "../../../fixtures/voice-audio-e2e/sources.mjs";
import { sha256 } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { transcodeWavToPcmu } from "../../../fixtures/voice-audio-e2e/wav.mjs";
import {
  buildReport,
  criterionSha256,
  describeAttempt,
  judgeRecord,
  judgeText,
  readCriteria,
} from "./speech-eligibility.mjs";

const criteriaUrl = new URL(
  "speech-eligibility-criteria.json",
  import.meta.url,
);
const manifestUrl = new URL(
  "../../../fixtures/voice-audio-e2e/manifest.json",
  import.meta.url,
);
const criteria = readCriteria();
const { positions_ms: positions, minimum_positions: minimum } = criteria.rules;
const manifest = JSON.parse(readFileSync(manifestUrl));
const turnOf = (id) => criteria.turns.find(({ turn_id }) => turn_id === id);
const scriptOf = (id) => synthesisInput("cases_86", turnOf(id).case_id, id);

/** Distinct audible WAVs, so each attempt has its own hashes. */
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
  for (let i = 0; i < frames; i += 1)
    wav.writeInt16LE(
      Math.round(9000 * Math.sin((i * (seed + 3)) / 40)),
      44 + i * 2,
    );
  return { wav, pcmu: transcodeWavToPcmu(wav).bytes };
}

const runs = (texts) =>
  positions.map((position_ms, i) => ({
    position_ms,
    text: Array.isArray(texts) ? texts[i] : texts,
  }));

let serial = 0;
/** A full candidate recording in which both recognisers heard `texts`. */
function attempt(turnId, texts = {}, changes = {}) {
  serial += 1;
  const { recipe = "registered", voice = 68 } = changes;
  const audio = tone(serial);
  const heard = typeof texts === "string" ? { both: texts } : texts;
  const said = heard.both ?? scriptOf(turnId);
  const record = {
    attempt_id: `${turnId}.${recipe}.v${voice}.${serial}`,
    evidence_kind: "offline_two_recognizers",
    origin: "candidate",
    turn_id: turnId,
    ...describeAttempt(criteria, turnId, recipe, voice),
    source_commit: "0".repeat(40),
    recipe,
    voice,
    take: 1,
    wav_sha256: sha256(audio.wav),
    pcmu_sha256: sha256(audio.pcmu),
    stopped_early: false,
    measurements: {
      SenseVoice: runs(heard.SenseVoice ?? said),
      Paraformer: runs(heard.Paraformer ?? said),
    },
    ...changes,
  };
  return { record, audio };
}

const failing = (turnId) => attempt(turnId, "聽不懂");

/** Every turn has a failed attempt, except the ones given here. */
function report(attempts = [], options = {}) {
  const given = new Set(attempts.map(({ record }) => record.turn_id));
  const all = [
    ...attempts,
    ...criteria.turns
      .filter(({ turn_id }) => !given.has(turn_id))
      .map(({ turn_id }) => failing(turn_id)),
  ];
  const audio = new Map(all.map((x) => [x.record.attempt_id, x.audio]));
  return buildReport({
    criteria,
    records: all.map(({ record }) => record),
    utterances: options.utterances ?? manifest.utterances,
    readAudio: options.readAudio ?? (({ attempt_id }) => audio.get(attempt_id)),
  });
}
const rowOf = (result, id) =>
  result.turns.find(({ turn_id }) => turn_id === id);
const judge = ({ record }) => judgeRecord(criteria, record);
const firstPositions = (n, right, wrong) =>
  positions.map((_, i) => (i < n ? right : wrong));

test("the frozen rules and the 13 turns are the ones agreed before measuring", () => {
  assert.deepEqual(
    positions,
    [0, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000],
  );
  assert.equal(minimum, 8);
  assert.deepEqual(Object.keys(criteria.engines).sort(), [
    "Paraformer",
    "SenseVoice",
  ]);
  const terms = Object.fromEntries(
    criteria.turns.map(({ turn_id, required_terms }) => [
      turn_id,
      required_terms,
    ]),
  );
  assert.deepEqual(terms, {
    utt_l01_01: ["明天八點", "示例市立醫院", "改九點", "媽媽坐輪椅"],
    utt_l01_02: ["示例市仁愛路一段10號", "上車"],
    utt_b01_01: [
      "現在",
      "叫車",
      "示例信義區松壽路20號",
      "示例南港軟體園區二期",
      "一位乘客",
    ],
    utt_b02_01: [
      "預約",
      "明天早上六點半",
      "示例信義區松壽路20號",
      "示例機場第一航廈",
      "兩件大行李",
    ],
    utt_b03_01: [
      "明天",
      "訂單改成早上十點",
      "人數改三人",
      "加輪椅",
      "上車點改到示例站前廣場",
    ],
    utt_g01_01: ["中正路", "民生路交叉口", "便當店旁邊", "叫車"],
    utt_g01_02: ["示例市安南區", "這邊"],
    utt_g04_01: ["示例大型購物中心", "叫車"],
    utt_g05_01: [
      "示例市立醫院外面",
      "推輪椅",
      "沒辦法過分隔島馬路",
      "車可以停哪裡",
    ],
    utt_c02_01: ["現在", "示例松壽路20號", "叫車", "示例南港軟體園區"],
    utt_c03_01: ["目的地改去示例西門町", "時間改明天下午三點"],
    utt_c03_02: null,
    utt_c12_01: ["等等", "不要訂了", "撤掉"],
  });
});

test("the original sentence of every turn passes when both recognisers write it", () => {
  for (const { turn_id } of criteria.turns) {
    const result = judge(attempt(turn_id));
    assert.equal(result.eligible, true, turn_id);
    for (const engine of Object.values(result.engines))
      assert.deepEqual(
        [engine.passed, engine.exact, engine.reasons],
        [11, 11, {}],
        turn_id,
      );
  }
});

test("a house number that is missing or wrong is refused and named", () => {
  for (const [turnId, spoken, others] of [
    ["utt_b01_01", "20號", ["12號", "2號", "120號", "二十一號"]],
    ["utt_b02_01", "20號", ["12號", "2號", "120號", "二十一號"]],
    ["utt_c02_01", "20號", ["12號", "2號", "120號", "二十一號"]],
    ["utt_l01_02", "10號", ["1號", "100號", "110號", "十一號"]],
  ]) {
    const script = scriptOf(turnId);
    for (const heard of [
      script.replace(spoken, "號"),
      script.replace(spoken, ""),
    ]) {
      const verdict = judgeText(criteria, turnOf(turnId), heard);
      assert.equal(verdict.ok, false, heard);
      assert.equal(verdict.okIfNumeralsWereEqual, false, heard);
      assert.ok(verdict.reasons.includes("house_number_missing"), heard);
    }
    for (const other of others) {
      const heard = script.replace(spoken, other);
      const verdict = judgeText(criteria, turnOf(turnId), heard);
      assert.equal(verdict.ok, false, heard);
      assert.equal(verdict.okIfNumeralsWereEqual, false, heard);
      assert.ok(verdict.reasons.includes("house_number_wrong"), heard);
      assert.equal(judge(attempt(turnId, heard)).eligible, false);
    }
  }
});

test("another address, a negation or a homophone is refused however the number is written", () => {
  for (const [turnId, spoken, chinese, places] of [
    [
      "utt_b01_01",
      "20號",
      "二十號",
      [
        ["松壽路", "松仁路"],
        ["信義區", "中正區"],
        ["南港軟體園區二期", "南港軟體園區三期"],
      ],
    ],
    [
      "utt_b02_01",
      "20號",
      "二十號",
      [
        ["松壽路", "松仁路"],
        ["信義區", "中正區"],
        ["第一航廈", "第二航廈"],
      ],
    ],
    [
      "utt_c02_01",
      "20號",
      "二十號",
      [
        ["松壽路", "松仁路"],
        ["南港", "內湖"],
      ],
    ],
    [
      "utt_l01_02",
      "10號",
      "十號",
      [
        ["仁愛路", "信義路"],
        ["一段", "二段"],
      ],
    ],
  ]) {
    const turn = turnOf(turnId);
    const script = scriptOf(turnId);
    const written = script.replace(spoken, chinese);
    assert.deepEqual(
      [script, written].map((text) => {
        const { ok, okIfNumeralsWereEqual, houseNumber } = judgeText(
          criteria,
          turn,
          text,
        );
        return [ok, okIfNumeralsWereEqual, houseNumber];
      }),
      [
        [true, true, "right"],
        [false, true, "right"],
      ],
      turnId,
    );
    const refuse = (heard, reason, houseNumber) => {
      const verdict = judgeText(criteria, turn, heard);
      assert.deepEqual(
        [verdict.ok, verdict.okIfNumeralsWereEqual, verdict.houseNumber],
        [false, false, houseNumber],
        heard,
      );
      assert.ok(verdict.reasons.includes(reason), `${heard} ${reason}`);
      assert.equal(judge(attempt(turnId, heard)).eligible, false, heard);
    };
    for (const text of [script, written]) {
      const number = text === script ? spoken : chinese;
      for (const [from, to] of places)
        refuse(text.replace(from, to), "term_missing", "right");
      refuse(text.replace("示例", "市立"), "homophone:示例", "right");
      refuse(`不要${text}`, "negation_added", "right");
      refuse(text.replace(number, `不是${number}`), "negation_added", "right");
      // The number is there, but the caller names another place.
      for (const more of ["之1", "之一", "5樓", "對面", "隔壁", "旁邊", "附近"])
        refuse(
          text.replace(number, number + more),
          "house_number_wrong",
          "wrong",
        );
      refuse(
        text.replace(number, `${number}還是十二號`),
        "house_number_wrong",
        "wrong",
      );
    }
  }
});

test("the report counts how often the house number was read out", () => {
  const script = scriptOf("utt_l01_02");
  const said = script.replace("10號", "十號");
  const skipped = script.replace("10號", "號");
  const mixed = firstPositions(6, said, script.replace("10號", "十一號"));
  const row = rowOf(
    report([
      attempt("utt_l01_02", said, { recipe: "rules" }),
      attempt("utt_l01_02", { both: mixed }, { recipe: "rules-slow-1.3" }),
      attempt("utt_l01_02", skipped),
      attempt("utt_l01_02", skipped, { recipe: "slow-1.1" }),
    ]),
    "utt_l01_02",
  );
  assert.deepEqual(row.house_number_reading, {
    with_number_rules: { recordings: 2, right: 34, missing: 0, wrong: 10 },
    without_number_rules: { recordings: 2, right: 0, missing: 44, wrong: 0 },
  });
  assert.equal(row.status, "gap");
  assert.equal(
    Object.hasOwn(rowOf(report(), "utt_g01_01"), "house_number_reading"),
    false,
  );
});

test("the same number in Chinese numerals is only a diagnostic", () => {
  const heard = scriptOf("utt_b01_01").replace("20號", "二十號");
  const verdict = judgeText(criteria, turnOf("utt_b01_01"), heard);
  assert.deepEqual(
    [verdict.ok, verdict.okIfNumeralsWereEqual, verdict.reasons],
    [false, true, ["term_missing", "house_number_in_chinese_numerals"]],
  );
  const result = report([attempt("utt_b01_01", heard, { recipe: "rules" })]);
  const row = rowOf(result, "utt_b01_01");
  assert.equal(row.status, "gap");
  assert.deepEqual(row.adoptable, []);
  assert.equal(row.numeral_diagnostic.counts_toward_eligibility, false);
  assert.deepEqual(row.numeral_diagnostic.passed_if_numerals_were_equal, {
    Paraformer: 11,
    SenseVoice: 11,
  });
  // The row says which phrases were heard and which one was not.
  assert.deepEqual(row.closest.engines.SenseVoice.heard_terms, {
    現在: 11,
    叫車: 11,
    示例信義區松壽路20號: 0,
    示例南港軟體園區二期: 11,
    一位乘客: 11,
  });
  // Place names around the number still have to be right.
  const place = judgeText(
    criteria,
    turnOf("utt_b01_01"),
    heard.replace("松壽路", "松樹路"),
  );
  assert.equal(place.okIfNumeralsWereEqual, false);
});

test("same-sounding words are refused and named", () => {
  for (const [turnId, from, to, reason] of [
    ["utt_g01_02", "示例", "市立", "homophone:示例"],
    ["utt_g01_02", "示例", "是历", "homophone:示例"],
    ["utt_g05_01", "示例", "市立", "homophone:示例"],
    ["utt_c12_01", "訂", "定", "homophone:订"],
    ["utt_c03_02", "訂", "定", "homophone:订"],
    ["utt_g01_01", "叫車", "轎車", "homophone:叫车"],
  ]) {
    const heard = scriptOf(turnId).replace(from, to);
    const verdict = judgeText(criteria, turnOf(turnId), heard);
    assert.deepEqual([verdict.ok, verdict.reasons], [false, [reason]], heard);
    assert.equal(judge(attempt(turnId, heard)).eligible, false);
  }
});

test("a lost or added negation is refused", () => {
  const lost = judgeText(
    criteria,
    turnOf("utt_c12_01"),
    "等等我要訂了幫我撤掉",
  );
  assert.equal(lost.ok, false);
  assert.ok(lost.reasons.includes("negation_lost"));
  const ramp = judgeText(
    criteria,
    turnOf("utt_g05_01"),
    scriptOf("utt_g05_01").replace("沒辦法", "辦法"),
  );
  assert.ok(ramp.reasons.includes("negation_lost"));
  // Every required term is still there, but the caller now says the opposite.
  const added = judgeText(
    criteria,
    turnOf("utt_b01_01"),
    scriptOf("utt_b01_01").replace("我現在要叫車", "我現在不要叫車"),
  );
  assert.deepEqual([added.ok, added.reasons], [false, ["negation_added"]]);
  // The first rule would have let it through, so the report says so.
  assert.equal(added.okByTermsAlone, true);
  const question = attempt("utt_g01_01", `${scriptOf("utt_g01_01")}不`);
  const row = rowOf(report([question]), "utt_g01_01");
  assert.equal(row.status, "gap");
  assert.deepEqual(row.refused_only_by_stricter_checks, [
    question.record.attempt_id,
  ]);
});

test("a required phrase inside a longer number or time is refused", () => {
  for (const [turnId, from, to] of [
    ["utt_b01_01", "一位乘客", "十一位乘客"],
    ["utt_l01_01", "改九點", "改九點半"],
    ["utt_b03_01", "早上十點", "早上十點半"],
    ["utt_c03_01", "下午三點", "下午三點二十"],
  ]) {
    const heard = scriptOf(turnId).replace(from, to);
    assert.equal(judgeText(criteria, turnOf(turnId), heard).ok, false, heard);
  }
});

test("both recognisers need 8 of the 11 positions", () => {
  const right = scriptOf("utt_c12_01");
  const wrong = right.replace("訂", "定");
  const enough = firstPositions(minimum, right, wrong);
  const short = firstPositions(minimum - 1, right, wrong);
  for (const [SenseVoice, Paraformer, eligible] of [
    [enough, enough, true],
    [short, runs(right).map(({ text }) => text), false],
    [runs(right).map(({ text }) => text), short, false],
    [runs(wrong).map(({ text }) => text), right, false],
  ])
    assert.equal(
      judge(attempt("utt_c12_01", { SenseVoice, Paraformer })).eligible,
      eligible,
    );
});

test("missing, repeated or unfinished positions are refused", () => {
  const change = (edit) => {
    const { record } = attempt("utt_c12_01");
    edit(record);
    return () => judgeRecord(criteria, record);
  };
  const wrong = { text: "等等我不要定了幫我撤掉" };
  assert.throws(
    change((r) => r.measurements.Paraformer.pop()),
    /positions_incomplete/u,
  );
  assert.throws(
    change((r) => (r.measurements.Paraformer[4].position_ms = 300)),
    /positions_invalid/u,
  );
  assert.throws(
    change((r) => r.measurements.Paraformer.splice(2, 1)),
    /positions_invalid/u,
  );
  assert.throws(
    change((r) =>
      r.measurements.Paraformer.push({ ...wrong, position_ms: 1100 }),
    ),
    /positions_invalid/u,
  );
  assert.throws(
    change((r) => delete r.measurements.SenseVoice),
    /recognizers_invalid/u,
  );
  // Stopping is only allowed once 8 positions are out of reach.
  const stopped = (failed) => (r) => {
    r.stopped_early = true;
    r.measurements.SenseVoice = [];
    r.measurements.Paraformer = r.measurements.Paraformer.slice(0, 5).map(
      (run, i) => (i < failed ? { ...run, ...wrong } : run),
    );
  };
  assert.throws(change(stopped(3)), /stopped_before_result_was_certain/u);
  assert.equal(change(stopped(4))().eligible, false);
  assert.throws(
    change((r) => (r.stopped_early = true)),
    /positions_incomplete/u,
  );
});

test("a record of another kind, sentence, version or generator is refused", () => {
  const other = describeAttempt(criteria, "utt_g01_02", "registered", 68);
  for (const [changes, message] of [
    // A finished SIP call or C12 branch says nothing about what was heard.
    [{ evidence_kind: "sip_call_completed" }, /evidence_kind_invalid/u],
    [{ eligible: true }, /record_fields_invalid/u],
    [{ criterion_sha256: "0".repeat(64) }, /criterion_mismatch/u],
    [{ criterion_sha256: other.criterion_sha256 }, /criterion_mismatch/u],
    [{ input_sha256: other.input_sha256 }, /criterion_mismatch/u],
    [{ case_id: "VA-B01" }, /criterion_mismatch/u],
    [{ turn_id: "utt_b01_02" }, /turn_unknown/u],
    [{ pcmu_sha256: "missing" }, /record_hash_invalid/u],
    [{ origin: "human" }, /origin_invalid/u],
    [{ origin: "corpus" }, /origin_invalid/u],
  ]) {
    const { record } = attempt("utt_c12_01");
    assert.throws(
      () => judgeRecord(criteria, { ...record, ...changes }),
      message,
    );
  }
  for (const [changes, message] of [
    [{ voice: 30 }, /synthesis_mismatch/u],
    [{ recipe: "slow-1.3" }, /synthesis_mismatch/u],
    [{ recipe: "rewritten" }, /recipe_unknown/u],
    [{ voice: 2 }, /voice_not_mandarin/u],
  ]) {
    const { record } = attempt("utt_c12_01");
    assert.throws(
      () => judgeRecord(criteria, { ...record, ...changes }),
      message,
    );
  }
});

test("changing a rule, term or recogniser voids earlier records", () => {
  const { record } = attempt("utt_c12_01");
  const c12 = (changed) =>
    changed.turns.find(({ turn_id }) => turn_id === "utt_c12_01");
  for (const edit of [
    (c) => (c.rules.minimum_positions = 7),
    (c) => c.rules.positions_ms.pop(),
    (c) => c12(c).required_terms.pop(),
    (c) => (c.engines.SenseVoice.model_sha256 = "0".repeat(64)),
    (c) => (c.recognizer_runtime = "another"),
  ]) {
    const changed = structuredClone(criteria);
    edit(changed);
    assert.throws(() => judgeRecord(changed, record), /criterion_mismatch/u);
  }
  // A further recipe leaves finished measurements valid.
  const extended = structuredClone(criteria);
  extended.recipes.new = { extra_args: ["--kokoro-length-scale=2"] };
  assert.equal(judgeRecord(extended, record).eligible, true);

  const rewritten = structuredClone(criteria);
  c12(rewritten).input_sha256 = "0".repeat(64);
  assert.throws(
    () => readCriteria(JSON.stringify(rewritten)),
    /criteria_script_changed:utt_c12_01/u,
  );
  const repeated = structuredClone(criteria);
  repeated.turns.push(repeated.turns[0]);
  assert.throws(
    () => readCriteria(JSON.stringify(repeated)),
    /criteria_turn_duplicated/u,
  );
});

test("the report lists all 13 turns once and names what may be adopted", () => {
  const good = attempt("utt_c12_01", {}, { recipe: "slow-1.3", voice: 30 });
  const close = attempt("utt_c12_01", {
    SenseVoice: firstPositions(
      8,
      scriptOf("utt_c12_01"),
      "等等我不要定了幫我撤掉",
    ),
  });
  const result = report([close, good, failing("utt_c12_01")]);
  assert.deepEqual(
    result.turns.map(({ turn_id }) => turn_id),
    criteria.turns.map(({ turn_id }) => turn_id),
  );
  assert.equal(result.counts_as_d2_or_d3, false);
  assert.deepEqual(result.summary, {
    turns: 13,
    registered_clip_eligible: 0,
    candidate_eligible: 1,
    gap: 12,
    attempts: 15,
  });
  const row = rowOf(result, "utt_c12_01");
  assert.equal(row.status, "candidate_eligible");
  assert.deepEqual(
    row.adoptable.map(({ attempt_id }) => attempt_id),
    [good.record.attempt_id, close.record.attempt_id],
  );
  assert.equal(row.adoptable[0].wav_sha256, sha256(good.audio.wav));
  assert.equal(row.adoptable[0].pcmu_sha256, sha256(good.audio.pcmu));
  assert.match(
    row.adoptable[0].synthesis.command,
    /--kokoro-length-scale=1\.3 --num-threads=1 --sid=30 /u,
  );
  assert.ok(
    result.turns.every((x) => x.status !== "gap" || !x.adoptable.length),
  );
});

test("a missing turn or a repeated measurement stops the report", () => {
  const records = criteria.turns.map(({ turn_id }) => failing(turn_id).record);
  const build = (list) =>
    buildReport({
      criteria,
      records: list,
      utterances: manifest.utterances,
      readAudio: () => undefined,
    });
  assert.equal(build(records).summary.gap, 13);
  for (const [i, { turn_id }] of records.entries())
    assert.throws(
      () => build(records.toSpliced(i, 1)),
      new RegExp(`turn_not_measured:${turn_id}`, "u"),
    );
  assert.throws(
    () => build([...records, records[0]]),
    /attempt_id_duplicated/u,
  );
  // Measuring one recording twice must not offer a choice of results.
  assert.throws(
    () => build([...records, { ...records[0], attempt_id: "again" }]),
    /pcmu_sha256_duplicated/u,
  );
});

test("a swapped file cannot use the score of the measured one", () => {
  const good = attempt("utt_c12_01");
  const other = tone(9001);
  for (const [audio, message] of [
    [undefined, /eligible_audio_missing/u],
    [other, /eligible_audio_mismatch/u],
    [{ ...good.audio, wav: other.wav }, /eligible_audio_mismatch/u],
    [{ ...good.audio, pcmu: other.pcmu }, /eligible_audio_mismatch/u],
  ])
    assert.throws(() => report([good], { readAudio: () => audio }), message);
  // Hashes that fit the files, but a PCMU made from another WAV.
  const mixed = attempt("utt_c12_01");
  mixed.audio = { wav: mixed.audio.wav, pcmu: other.pcmu };
  mixed.record.pcmu_sha256 = sha256(other.pcmu);
  assert.throws(() => report([mixed]), /eligible_audio_mismatch/u);
  // Right files under the hash of another recording.
  for (const [field, bytes] of [
    ["wav_sha256", other.wav],
    ["pcmu_sha256", other.pcmu],
  ]) {
    const renamed = attempt("utt_c12_01");
    renamed.record[field] = sha256(bytes);
    assert.throws(() => report([renamed]), /eligible_audio_mismatch/u);
  }
});

test("scores follow the recording when the corpus changes", () => {
  const good = attempt("utt_c12_01");
  const clip = (pcmu, wav) => (entry) =>
    entry.turn_id === "utt_c12_01"
      ? {
          ...entry,
          original: { ...entry.original, sha256: wav },
          transcoded: { ...entry.transcoded, sha256: pcmu },
        }
      : entry;
  const registered = rowOf(report([good]), "utt_c12_01").registered_clip;
  assert.equal(registered.measured, false);

  const adopted = manifest.utterances.map(
    clip(good.record.pcmu_sha256, good.record.wav_sha256),
  );
  const row = rowOf(report([good], { utterances: adopted }), "utt_c12_01");
  assert.equal(row.status, "registered_clip_eligible");
  assert.equal(row.registered_clip.measured, true);

  // Replacing the adopted clip loses its result until it is measured again.
  const replaced = adopted.map(clip("1".repeat(64), "2".repeat(64)));
  const after = rowOf(report([good], { utterances: replaced }), "utt_c12_01");
  assert.equal(after.status, "candidate_eligible");
  assert.equal(after.registered_clip.measured, false);

  // Clips of other turns can be added or removed freely.
  const entry = manifest.utterances.find(
    ({ turn_id }) => turn_id === "utt_b01_02",
  );
  const more = [...manifest.utterances, { ...entry, turn_id: "utt_b06_01" }];
  assert.deepEqual(
    report([good], { utterances: more }).summary,
    report([good]).summary,
  );
  const twice = [...manifest.utterances, ...adopted].filter(
    ({ turn_id }) => turn_id === "utt_c12_01",
  );
  assert.throws(
    () =>
      report([good], {
        utterances: [
          ...manifest.utterances.filter(
            ({ turn_id }) => turn_id !== "utt_c12_01",
          ),
          ...twice,
        ],
      }),
    /registered_clip_invalid:utt_c12_01/u,
  );
});

// What both recognisers wrote for the G01 recording in the corpus, measured by
// VOICE-E2E-86-RUN-001-DEV-9 and replayed with the same text by DEV-10.
test("the registered G01 recording is the measured one and is eligible", () => {
  const heard = "我在中正路跟民生路交叉口便当店旁边要叫车";
  const entry = manifest.utterances.find(
    ({ turn_id }) => turn_id === "utt_g01_01",
  );
  const read = ({ location }) => readFileSync(new URL(location, manifestUrl));
  const audio = { wav: read(entry.original), pcmu: read(entry.transcoded) };
  const measured = attempt(
    "utt_g01_01",
    {
      SenseVoice: heard,
      Paraformer: positions.map((ms) =>
        ms === 300 ? heard.replace("叫车", "轿车") : heard,
      ),
    },
    {
      recipe: "slow-1.1",
      voice: 93,
      wav_sha256:
        "6ccede31c716b144c900ec263fc6d5e46ff7b7a643a93b812f52aea1ecc62b00",
      pcmu_sha256:
        "f5e959c4ca734d8f7f5a4dad2d993db7888bb2e6662c0a495f5e142b24b7da1b",
    },
  );
  const { input_sha256, ...synthesis } = entry.synthesis;
  assert.deepEqual(synthesis, measured.record.synthesis);
  assert.equal(input_sha256, measured.record.input_sha256);
  const result = report([{ ...measured, audio }]);
  const row = rowOf(result, "utt_g01_01");
  assert.equal(row.status, "registered_clip_eligible");
  assert.deepEqual(
    [row.registered_clip.wav_sha256, row.registered_clip.pcmu_sha256],
    [measured.record.wav_sha256, measured.record.pcmu_sha256],
  );
  assert.deepEqual(
    Object.entries(row.registered_clip.engines).map(([name, x]) => [
      name,
      x.passed,
      x.exact,
    ]),
    [
      ["Paraformer", 10, 10],
      ["SenseVoice", 11, 11],
    ],
  );
  assert.deepEqual(result.summary, {
    turns: 13,
    registered_clip_eligible: 1,
    candidate_eligible: 0,
    gap: 12,
    attempts: 13,
  });
  // The retired eSpeak file cannot use this score.
  const retired = calibrationSeeds.find(
    ({ name }) => name === "g01-intersection",
  );
  const old = {
    ...entry,
    original: { ...entry.original, sha256: retired.wavSha256 },
    transcoded: { ...entry.transcoded, sha256: retired.pcmuSha256 },
  };
  const before = rowOf(
    report([{ ...measured, audio }], {
      utterances: manifest.utterances.map((x) => (x === entry ? old : x)),
    }),
    "utt_g01_01",
  );
  assert.equal(before.status, "candidate_eligible");
  assert.equal(before.registered_clip.measured, false);
});

test("the command reads records from disk and reports gaps with its exit code", () => {
  const directory = mkdtempSync(join(tmpdir(), "speech-eligibility-"));
  try {
    const good = attempt("utt_c12_01");
    const all = [
      good,
      ...criteria.turns
        .filter(({ turn_id }) => turn_id !== "utt_c12_01")
        .map(({ turn_id }) => failing(turn_id)),
    ];
    const records = join(directory, "records");
    mkdirSync(records);
    for (const { record, audio } of all) {
      const base = join(records, record.attempt_id);
      writeFileSync(`${base}.json`, JSON.stringify(record));
      if (record === good.record) {
        writeFileSync(`${base}.wav`, audio.wav);
        writeFileSync(`${base}.ulaw`, audio.pcmu);
      }
    }
    const run = (...args) =>
      spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL("speech-eligibility.mjs", import.meta.url)),
          "--records",
          records,
          ...args,
        ],
        { encoding: "utf8", timeout: 60_000 },
      );
    const out = join(directory, "report.json");
    const listed = run("--out", out);
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /utt_c12_01\tcandidate_eligible/u);
    const saved = JSON.parse(readFileSync(out));
    assert.equal(saved.summary.candidate_eligible, 1);
    // The list names hashes and counts. It does not repeat what was heard.
    assert.ok(!readFileSync(out, "utf8").includes("聽不懂"));
    assert.equal(run("--require-eligible").status, 2);

    writeFileSync(
      join(records, `${good.record.attempt_id}.ulaw`),
      tone(9002).pcmu,
    );
    const swapped = run();
    assert.equal(swapped.status, 1);
    assert.match(swapped.stderr, /eligible_audio_mismatch/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("criteria name real caller turns and only pinned recipe files", () => {
  assert.equal(criteria.turns.length, 13);
  for (const turn of criteria.turns) {
    assert.ok(audioTurns.get(turn.case_id).has(turn.turn_id));
    assert.match(criterionSha256(criteria, turn), /^[0-9a-f]{64}$/u);
    for (const recipe of Object.keys(criteria.recipes))
      describeAttempt(criteria, turn.turn_id, recipe, 68);
  }
  const unpinned = structuredClone(criteria);
  unpinned.recipes.other = { extra_args: ["--tts-rule-fsts=other.fst"] };
  assert.throws(
    () => describeAttempt(unpinned, "utt_b01_01", "other", 68),
    /recipe_file_unpinned:other\.fst/u,
  );
  // The corpus registers clips with the same rule files as measured here.
  const drifted = structuredClone(criteria);
  drifted.recipe_files["number-zh.fst"] = "0".repeat(64);
  assert.throws(
    () => describeAttempt(drifted, "utt_b01_01", "rules", 68),
    /recipe_file_unpinned:number-zh\.fst/u,
  );
  assert.ok(readFileSync(criteriaUrl, "utf8").endsWith("}\n"));
});
