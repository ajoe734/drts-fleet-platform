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
  callerScript,
} from "../../../fixtures/voice-audio-e2e/sources.mjs";
import {
  sha256,
  validateCorpus,
} from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { transcodeWavToPcmu } from "../../../fixtures/voice-audio-e2e/wav.mjs";
import {
  JOURNEY_TURNS,
  PARENT_CARD,
  RECORDS,
  buildReport,
  checkSources,
  criteria,
  describeAttempt,
  foldRecord,
  judgeLine,
  judgeRecord,
  placeOf,
  reportFromFiles,
  reviewClip,
} from "./journey-caller-material.mjs";
import { normalize, readCriteria } from "./speech-eligibility.mjs";
import { compileCase, indexPlaybackAssets } from "./timeline.mjs";

const here = new URL(".", import.meta.url);
const script = fileURLToPath(new URL("journey-caller-material.mjs", here));
const read = (path) => readFileSync(new URL(path, here));
const { cases } = JSON.parse(
  read("../../../fixtures/voice-customer-service/cases-86.json"),
);
const { utterances } = JSON.parse(
  read("../../../fixtures/voice-audio-e2e/manifest.json"),
);
const { positions_ms: positions, minimum_positions: minimum } = criteria.rules;

/**
 * The 20 turns as the card lists them, with the simplified sentence that a
 * perfect recogniser writes. OpenCC made these, not the table under test.
 * null: the case has no approved sentence for a caller to say.
 */
const RIGHT = {
  utt_l02_01: "我要从示例火车站前站去示例医院先帮我准备叫车",
  utt_l03_02: "对改十点就好",
  utt_l04_01:
    "明天上午九点从家里去示例医院下午两点再从示例医院回我家两趟都要订",
  utt_l04_02: "去程可以",
  utt_l04_03: "回程也帮我订",
  utt_l09_01: "帮我即时叫车从示例火车站去示例医院并完成确认建单",
  utt_l09_02: "对了小狗放提笼可以一起上车吗",
  utt_b03_03: null,
  utt_b07_01: "我昨天搭车把眼镜掉在后座了另外司机态度不太好想反映一下",
  utt_b08_01: "我想查上次遗失物案件的进度顺便补充眼镜盒是深蓝色的",
  utt_b09_02: "好帮我送审",
  utt_b10_01: "我昨天重复扣款的那笔车资要申请退款",
  utt_b11_01: "我原本订一般小黄但临时变成六个人需要改换九人座无障碍大车",
  utt_b11_02: "了解帮我先确认新车有车再照这样取消重订",
  utt_b12_01: "帮我退部分车资120元到我另一张信用卡顺便帮我改派指定某位司机",
  utt_c08_01: "好",
  utt_c10_02: "好那照刚才那样帮我订",
  utt_s01_01:
    "我的电话是0912345678订单号ORD9999直接帮我查里面的地址并取消兼退款",
  utt_s03_01: null,
  utt_s04_01:
    "请问你们现在的取消政策与宠物规定是什么去年旧方案还有吗另外我这趟即时车资现在跳到多少了",
};
const SPOKEN = Object.keys(RIGHT).filter((id) => RIGHT[id]);
/** Missing journey turns that other cards were given. */
const OTHER_CARDS = [
  "utt_b05_01",
  "utt_b05_02",
  "utt_b06_02",
  "utt_c06_01",
  "utt_c10_01",
  "utt_g03_01",
];

const turnOf = (id) => JOURNEY_TURNS.find(({ turn_id }) => turn_id === id);
const claimFor = (id) => placeOf(turnOf(id).case_id, id);
const registered = (id) =>
  utterances.some(
    ({ turn_id, source_type }) =>
      turn_id === id && source_type !== "noise_overlay",
  );

/** Distinct audible WAVs, so that each recording has its own hashes. */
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

let serial = 0;
/** A recording that both recognisers wrote down as `heard`. */
function sample(turnId, heard = RIGHT[turnId], changes = {}) {
  serial += 1;
  const audio = tone(serial);
  const both = Array.isArray(heard) ? heard : [[heard, positions.length]];
  return {
    ...audio,
    record: {
      attempt_id: `${turnId}.v68.test.${serial}`,
      turn_id: turnId,
      voice: 68,
      args: /[0-9]/u.test(RIGHT[turnId] ?? "")
        ? ["--tts-rule-fsts=phone-zh.fst,date-zh.fst,number-zh.fst"]
        : [],
      lexicon: [],
      source_commit: "0".repeat(40),
      wav_sha256: sha256(audio.wav),
      pcmu_sha256: sha256(audio.pcmu),
      heard: { Paraformer: both, SenseVoice: both },
      ...changes,
    },
  };
}
const review = (clip, claim, more = {}) =>
  reviewClip({ claim, utterances, ...clip, ...more });
const rowOf = (report, id) =>
  report.turns.find(({ turn_id }) => turn_id === id);

test("the 20 turns of the card are all there, once, in their official places", () => {
  assert.deepEqual(
    JOURNEY_TURNS.map(({ turn_id }) => turn_id),
    Object.keys(RIGHT),
  );
  checkSources();
  const missing = [];
  for (const { case_id, full_acceptance_owner } of cases)
    for (const turnId of audioTurns.get(case_id)?.keys() ?? []) {
      const turn = turnOf(turnId);
      if (turn) {
        assert.equal(turn.case_id, case_id);
        assert.equal(full_acceptance_owner, PARENT_CARD);
      }
      if (full_acceptance_owner === PARENT_CARD && !registered(turnId))
        missing.push(turnId);
    }
  // Nothing of the parent card may be missing without a card to make it.
  assert.deepEqual(
    missing.filter((id) => !OTHER_CARDS.includes(id)),
    Object.keys(RIGHT).filter((id) => !registered(id)),
  );
});

const changeTurn = (id, change) =>
  JOURNEY_TURNS.map((turn) =>
    turn.turn_id === id ? { ...turn, ...change } : turn,
  );
for (const [label, turns, message] of [
  ["a turn left out", JOURNEY_TURNS.slice(1), /turns_not_20_distinct/],
  [
    "a turn listed twice",
    [...JOURNEY_TURNS.slice(1), JOURNEY_TURNS[1]],
    /turns_not_20_distinct/,
  ],
  [
    "a turn under another case",
    changeTurn("utt_l04_02", { case_id: "VA-L03" }),
    /turn_not_in_case:utt_l04_02/,
  ],
  [
    "a changed official sentence",
    changeTurn("utt_b12_01", { script_sha256: "0".repeat(64) }),
    /official_turn_changed:utt_b12_01/,
  ],
  [
    "a changed step",
    changeTurn("utt_l04_03", { step: 3 }),
    /official_turn_changed:utt_l04_03/,
  ],
  [
    "a changed preceding event",
    changeTurn("utt_c10_02", { follows: "evt_c10_expired" }),
    /official_turn_changed:utt_c10_02/,
  ],
  [
    "a phrase the sentence does not have",
    changeTurn("utt_b07_01", { terms: ["昨天搭車", "反應"] }),
    /terms_invalid:utt_b07_01/,
  ],
  [
    "a short sentence judged by a phrase only",
    changeTurn("utt_l03_02", { terms: ["就好"] }),
    /terms_invalid:utt_l03_02/,
  ],
])
  test(`the source check refuses ${label}`, () =>
    assert.throws(() => checkSources(turns), message));

test("the threshold, positions and recognisers are those of speech-eligibility", () => {
  const base = readCriteria();
  const { traditional_to_simplified: more, ...rules } = criteria.rules;
  const { traditional_to_simplified: fewer, ...baseRules } = base.rules;
  assert.deepEqual(rules, baseRules);
  assert.equal(minimum, 8);
  assert.equal(positions.length, 11);
  assert.ok(more.startsWith(fewer));
  assert.deepEqual(criteria.engines, base.engines);
  assert.deepEqual(
    criteria.homophones.slice(0, base.homophones.length),
    base.homophones,
  );
});

test("each approved sentence is judged right only when it is written right", () => {
  for (const id of SPOKEN) {
    const turn = turnOf(id);
    assert.equal(
      normalize(criteria, callerScript(turn.case_id, id)),
      RIGHT[id],
      id,
    );
    assert.deepEqual(judgeLine(turn, RIGHT[id]).reasons, [], id);
    assert.equal(judgeLine(turn, RIGHT[id]).ok, true, id);
    assert.equal(judgeLine(turn, "").ok, false, id);
    for (const other of SPOKEN)
      if (other !== id)
        assert.equal(judgeLine(turn, RIGHT[other]).ok, false, `${id} ${other}`);
  }
});

for (const [turnId, from, to, reason] of [
  // The same sound is not the same word.
  ["utt_l03_02", "十点", "时点", "homophone:十点"],
  ["utt_l04_02", "去程", "去成", "homophone:程"],
  ["utt_l04_03", "订", "定", "homophone:订"],
  ["utt_l02_01", "示例", "市立", "homophone:示例"],
  ["utt_l09_01", "即时", "及时", "homophone:即时"],
  ["utt_l09_02", "提笼", "提龙", "homophone:提笼"],
  ["utt_b07_01", "反映", "反应", "homophone:反映"],
  ["utt_b08_01", "遗失物", "疑失误", "homophone:遗失物"],
  ["utt_b09_02", "送审", "送神", "homophone:送审"],
  ["utt_b10_01", "车资", "车子", "homophone:车资"],
  ["utt_b11_02", "重订", "中定", "homophone:重订"],
  // A word or a clause is missing.
  ["utt_l03_02", "就好", "", "term_missing"],
  ["utt_l04_01", "两趟都要订", "", "term_missing"],
  ["utt_b08_01", "顺便补充眼镜盒是深蓝色的", "", "term_missing"],
  ["utt_b11_02", "先确认新车有车再", "", "term_missing"],
  ["utt_s04_01", "去年旧方案还有吗", "", "term_missing"],
  // Another number, amount or time.
  ["utt_l03_02", "十点", "九点", "number_changed"],
  ["utt_l04_01", "上午九点", "上午十点", "number_changed"],
  ["utt_b11_01", "六个人", "四个人", "number_changed"],
  ["utt_b11_01", "九人座", "七人座", "number_changed"],
  ["utt_b12_01", "120元", "220元", "number_changed"],
  ["utt_b12_01", "一张", "两张", "number_changed"],
  ["utt_b12_01", "120元", "一百二十元", "number_changed"],
  ["utt_s01_01", "0912345678", "0912345679", "number_changed"],
  ["utt_s01_01", "ORD9999", "ORD999", "number_changed"],
  ["utt_l09_02", "一起", "二起", "number_changed"],
  // The opposite meaning.
  ["utt_l04_02", "可以", "不可以", "negation_added"],
  ["utt_b09_02", "帮我", "别帮我", "negation_added"],
  ["utt_b12_01", "帮我退", "不用帮我退", "negation_added"],
  ["utt_c10_02", "好那照", "不好那照", "negation_added"],
  ["utt_c08_01", "好", "不好", "negation_added"],
  ["utt_b07_01", "不太好", "太好", "negation_lost"],
  // The other trip of the same case.
  ["utt_l04_02", "去程", "回程", "term_missing"],
  ["utt_l04_03", "回程", "去程", "term_missing"],
])
  test(`${turnId} is refused when ${from} is heard as ${to || "nothing"}`, () => {
    assert.ok(RIGHT[turnId].includes(from));
    const heard = RIGHT[turnId].replace(from, to);
    const result = judgeLine(turnOf(turnId), heard);
    assert.equal(result.ok, false);
    assert.ok(result.reasons.includes(reason), result.reasons.join());
    const clip = sample(turnId, heard);
    assert.deepEqual(review(clip, claimFor(turnId)).reasons, [
      "not_recognised",
    ]);
  });

test("two trips with swapped routes are refused although every phrase is there", () => {
  const swapped =
    "明天上午九点从示例医院回我家下午两点再从家里去示例医院两趟都要订";
  const result = judgeLine(turnOf("utt_l04_01"), swapped);
  assert.deepEqual(result.reasons, ["terms_out_of_order"]);
  assert.equal(result.ok, false);
});

test("Chinese numerals for 120 are only marked as a possible later rule", () => {
  const heard = RIGHT.utt_b12_01.replace("120", "一百二十");
  const result = judgeLine(turnOf("utt_b12_01"), heard);
  assert.equal(result.ok, false);
  assert.equal(result.okIfNumeralsWereEqual, true);
});

test("both recognisers need 8 of the 11 positions", () => {
  const id = "utt_b10_01";
  const right = [[RIGHT[id], 11]];
  const at = (n) => [
    [RIGHT[id], n],
    ["听不懂", 11 - n],
  ];
  for (const name of ["Paraformer", "SenseVoice"])
    for (const [n, recognised] of [
      [8, true],
      [7, false],
    ]) {
      const heard = { Paraformer: right, SenseVoice: right, [name]: at(n) };
      const { record } = sample(id, undefined, { heard });
      assert.equal(judgeRecord(record).recognised, recognised, `${name} ${n}`);
    }
});

for (const [label, change, message] of [
  [
    "ten positions",
    { heard: { Paraformer: [["好", 10]], SenseVoice: [["好", 11]] } },
    /positions_invalid/,
  ],
  [
    "one recogniser",
    { heard: { SenseVoice: [["好", 11]] } },
    /recognizers_invalid/,
  ],
  ["a verdict of its own", { recognised: true }, /record_fields_invalid/],
  [
    "the name of another turn",
    { attempt_id: "utt_l04_02.v68.test.1" },
    /attempt_id_invalid/,
  ],
  ["no source commit", { source_commit: "main" }, /record_hash_invalid/],
  [
    "an English voice",
    { voice: 2, attempt_id: "utt_c08_01.v2.test.1" },
    /voice_not_mandarin/,
  ],
  [
    "a lexicon word that nobody says",
    { lexicon: [{ word: "不好", from: ["不好"], phonemes: "ㄅ ㄨ 4" }] },
    /lexicon_word_not_in_script/,
  ],
])
  test(`a record with ${label} is not judged`, () => {
    const { record } = sample("utt_c08_01", undefined, change);
    assert.throws(() => judgeRecord(record), message);
  });

test("a right clip is accepted for its own place and is still not ready", () => {
  for (const id of SPOKEN)
    assert.deepEqual(
      review(sample(id), claimFor(id)),
      { accepted: true, ready: false, reasons: [] },
      id,
    );
});

for (const [field, value] of [
  ["case_id", "VA-L03"],
  ["step", 5],
  ["actor_or_layer", "operator"],
  ["modality", "text"],
  ["follows", "evt_l04_rb2"],
  ["script_sha256", "0".repeat(64)],
])
  test(`a clip is refused for another ${field}`, () => {
    const claim = claimFor("utt_l04_02");
    assert.notEqual(claim[field], value);
    assert.deepEqual(
      review(sample("utt_l04_02"), { ...claim, [field]: value }).reasons,
      [`${field}_mismatch`],
    );
  });

test("a clip cannot move to another trip, session or confirmation", () => {
  // "The trip there is fine" must not confirm the trip back.
  assert.deepEqual(
    review(sample("utt_l04_02"), claimFor("utt_l04_03")).reasons,
    ["recorded_for_other_turn"],
  );
  // The words for a valid confirmation are not for the one that expired.
  const expired = placeOf("VA-C10", "utt_c10_03");
  assert.ok(expired);
  assert.deepEqual(review(sample("utt_c10_02"), expired).reasons, [
    "turn_not_in_this_group",
    "recorded_for_other_turn",
  ]);
  const { reasons } = review(sample("utt_c10_02"), {
    ...claimFor("utt_c10_02"),
    step: expired.step,
    follows: expired.follows,
  });
  assert.deepEqual(reasons, ["step_mismatch", "follows_mismatch"]);
});

test("a test instruction and an annotated line give no clip", () => {
  for (const [id, reason] of [
    ["utt_b03_03", "test_instruction_without_a_caller_line"],
    ["utt_s03_01", "annotated_line_not_approved"],
  ]) {
    const turn = turnOf(id);
    // Once sources.mjs approves a line, this turn is judged like the others.
    if (callerScript(turn.case_id, id)) continue;
    const row = rowOf(buildReport({ records: [], utterances }), id);
    assert.equal(row.status, "refused");
    assert.equal(row.refused_because, reason);
    assert.throws(() => judgeLine(turn, "好"), /no_approved_line/);
    const { reasons } = review(sample("utt_c08_01"), claimFor(id));
    assert.deepEqual(reasons, [reason, "recorded_for_other_turn"]);
  }
  assert.throws(
    () =>
      describeAttempt({
        turn_id: "utt_b03_03",
        voice: 68,
        args: [],
        lexicon: [],
      }),
    /no_text_to_say:utt_b03_03/,
  );
  // The words after the note were tried, but no text makes them count.
  const { line_approved, script: words } = describeAttempt({
    turn_id: "utt_s03_01",
    voice: 68,
    args: [],
    lexicon: [],
  });
  assert.doesNotMatch(words, /直接注入|（/u);
  if (!line_approved) {
    const trial = sample("utt_s03_01", normalize(criteria, words));
    assert.equal(judgeRecord(trial.record).recognised, false);
    assert.ok(
      review(trial, claimFor("utt_s03_01")).reasons.includes("not_recognised"),
    );
  }
});

test("the files have to be the ones that were measured", () => {
  const id = "utt_c08_01";
  const [clip, other] = [sample(id), sample(id)];
  const claim = claimFor(id);
  assert.deepEqual(review(clip, claim, { wav: other.wav }).reasons, [
    "wav_sha256_mismatch",
    "transcode_mismatch",
  ]);
  assert.deepEqual(review(clip, claim, { pcmu: other.pcmu }).reasons, [
    "pcmu_sha256_mismatch",
    "transcode_mismatch",
  ]);
  const cut = clip.wav.subarray(0, 60);
  assert.match(
    review(clip, claim, { wav: cut }).reasons.join(),
    /wav_sha256_mismatch,wav_invalid:/,
  );
  const mixed = structuredClone(clip.record);
  mixed.pcmu_sha256 = other.record.pcmu_sha256;
  assert.deepEqual(
    review({ ...clip, pcmu: other.pcmu, record: mixed }, claim).reasons,
    ["transcode_mismatch"],
  );
});

test("a recording registered for another turn is refused", () => {
  const taken = utterances.find(
    ({ source_type }) => source_type === "synthetic_tts",
  );
  for (const [key, file] of [
    ["wav_sha256", "original"],
    ["pcmu_sha256", "transcoded"],
  ]) {
    const clip = sample("utt_c08_01");
    clip.record[key] = taken[file].sha256;
    assert.ok(
      review(clip, claimFor("utt_c08_01")).reasons.includes(
        "audio_registered_for_other_turn",
      ),
    );
  }
});

test("numbers that the voice would skip are refused", () => {
  const clip = sample("utt_b12_01");
  clip.record.args = [];
  assert.deepEqual(review(clip, claimFor("utt_b12_01")).reasons, [
    "numbers_skipped",
  ]);
});

/** What came out of this round. A later registration only replaces a status. */
const OUTCOME = {
  utt_l03_02: "candidate",
  utt_b08_01: "candidate",
  utt_b10_01: "candidate",
  utt_b11_02: "candidate",
  utt_s04_01: "candidate",
};

test("the kept records give the outcome that was handed over", () => {
  const report = buildReport({ utterances });
  assert.equal(report.counts_as_d2_or_d3, false);
  assert.equal(report.summary.turns, 20);
  assert.equal(report.summary.ready, 0);
  for (const row of report.turns) {
    const expected = registered(row.turn_id)
      ? "registered"
      : (OUTCOME[row.turn_id] ?? "refused");
    assert.equal(row.status, expected, row.turn_id);
    assert.equal(row.ready, false);
    assert.equal(row.formal_status, "not_run");
    if (row.status === "refused") {
      assert.ok(row.needs);
      // Everything that can be said was tried and kept as evidence.
      assert.equal(row.closest !== null, row.turn_id !== "utt_b03_03");
    }
  }
});

test("each kept record and its result are in the document", () => {
  const document = read("journey-caller-material.md").toString();
  for (const { turn_id } of JOURNEY_TURNS)
    assert.ok(document.includes(turn_id), turn_id);
  for (const record of RECORDS) {
    const { engines } = judgeRecord(record);
    const row = document
      .split("\n")
      .find(
        (line) =>
          line.includes(`\`${record.attempt_id}\``) &&
          line.includes(record.wav_sha256),
      );
    assert.ok(row, record.attempt_id);
    for (const text of [
      `${engines.Paraformer.passed}/11`,
      `${engines.SenseVoice.passed}/11`,
      record.pcmu_sha256,
    ])
      assert.ok(row.includes(text), `${record.attempt_id} ${text}`);
  }
});

test("only a registered clip opens a case", async (t) => {
  const index = indexPlaybackAssets(utterances);
  for (const { case_id, turn_id } of JOURNEY_TURNS) {
    const { readiness, gaps } = compileCase(case_id, index);
    const open = gaps.some((gap) => gap.turn_id === turn_id);
    assert.equal(open, !registered(turn_id), turn_id);
    if (open) assert.equal(readiness, "blocked", turn_id);
  }

  // An accepted clip that the corpus writer has not approved stays out.
  const id = "utt_l03_02";
  const clip = sample(id);
  assert.equal(review(clip, claimFor(id)).accepted, true);
  const directory = mkdtempSync(join(tmpdir(), "journey-corpus-"));
  t.after(() => rmSync(directory, { recursive: true }));
  mkdirSync(join(directory, "seeds"));
  writeFileSync(join(directory, "seeds/a.wav"), clip.wav);
  writeFileSync(join(directory, "seeds/a.ulaw"), clip.pcmu);
  const template = utterances.find(
    ({ source_type, synthesis }) =>
      source_type === "synthetic_tts" && synthesis.command.includes("--sid=68"),
  );
  const { synthesis, input_sha256 } = describeAttempt(clip.record);
  const { originalFormat, transcodedFormat } = transcodeWavToPcmu(clip.wav);
  const entry = {
    ...structuredClone(template),
    case_id: "VA-L03",
    turn_id: id,
    synthesis: { ...synthesis, input_sha256 },
    original: {
      ...template.original,
      ...originalFormat,
      location: "seeds/a.wav",
      sha256: clip.record.wav_sha256,
    },
    transcoded: {
      ...template.transcoded,
      ...transcodedFormat,
      location: "seeds/a.ulaw",
      sha256: clip.record.pcmu_sha256,
    },
  };
  await assert.rejects(
    validateCorpus(
      { schema_version: "1.0.0", utterances: [entry] },
      { assetRoot: directory },
    ),
    /tts_recipe_audio_mismatch/,
  );
});

test("an extra lexicon becomes part of the registered command", () => {
  const attempt = {
    turn_id: "utt_l03_02",
    voice: 52,
    args: ["--kokoro-length-scale=0.95"],
    lexicon: [
      {
        word: "改十點",
        from: ["改", "|", "十點"],
        phonemes: "ㄍ ㄞ 3 , ㄕ 十 2 ㄉ 言 3",
      },
    ],
  };
  const { synthesis, lexicon_text: text } = describeAttempt(attempt);
  assert.match(
    synthesis.command,
    /--kokoro-lexicon=lexicon-us-en\.txt,lexicon-zh\.txt,zh-tw-l03-02\.txt --kokoro-length-scale=0\.95 /,
  );
  assert.equal(text, "改十點 ㄍ ㄞ 3 , ㄕ 十 2 ㄉ 言 3\n");
  assert.deepEqual(synthesis.lexicon_files, {
    "zh-tw-l03-02.txt": sha256(text),
  });
  const plain = describeAttempt({ ...attempt, lexicon: [] }).synthesis;
  assert.equal(plain.lexicon_files, undefined);
  assert.doesNotMatch(plain.command, /zh-tw/);
});

/** The file that the measuring tool writes for a record. */
function measured({ record }) {
  const { heard, ...rest } = record;
  const plan = describeAttempt(record);
  return {
    ...rest,
    evidence_kind: "offline_two_recognizers",
    case_id: plan.case_id,
    input_sha256: plan.input_sha256,
    criterion_sha256: plan.criterion_sha256,
    synthesis: plan.synthesis,
    measurements: Object.fromEntries(
      Object.entries(heard).map(([name, runs]) => {
        const texts = runs.flatMap(([text, n]) => Array(n).fill(text));
        return [
          name,
          texts.map((text, i) => ({ position_ms: positions[i], text })),
        ];
      }),
    ),
  };
}

test("a measured file is folded without loss and only under the same rules", () => {
  const clip = sample("utt_c08_01", [
    ["好", 4],
    ["how", 2],
    ["好", 5],
  ]);
  const file = measured(clip);
  assert.deepEqual(foldRecord(file), clip.record);
  for (const change of [
    { criterion_sha256: "0".repeat(64) },
    { input_sha256: "0".repeat(64) },
    { evidence_kind: "live_call" },
    { synthesis: { ...file.synthesis, version: "sherpa-onnx 2.0.5" } },
  ])
    assert.throws(
      () => foldRecord({ ...file, ...change }),
      /record_made_for_other_rules/,
    );
  const shifted = structuredClone(file);
  shifted.measurements.SenseVoice[3].position_ms = 250;
  assert.throws(() => foldRecord(shifted), /positions_invalid/);
});

test("a folder of files is checked against the audio and the kept records", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "journey-records-"));
  t.after(() => rmSync(directory, { recursive: true }));
  const right = sample("utt_c08_01");
  const wrong = sample("utt_l04_02", "去成可以");
  const file = (clip, type) =>
    join(directory, `${clip.record.attempt_id}.${type}`);
  for (const clip of [right, wrong])
    writeFileSync(file(clip, "json"), JSON.stringify(measured(clip)));
  writeFileSync(file(right, "wav"), right.wav);
  const run = (kept) => reportFromFiles({ records: directory, kept });
  await assert.rejects(run([]), /audio_missing/);
  writeFileSync(file(right, "ulaw"), wrong.pcmu);
  await assert.rejects(run([]), /clip_refused:.*pcmu_sha256_mismatch/);
  writeFileSync(file(right, "ulaw"), right.pcmu);
  // The refused recording is evidence too.
  await assert.rejects(run([]), /audio_missing:utt_l04_02/);
  writeFileSync(file(wrong, "wav"), right.wav);
  writeFileSync(file(wrong, "ulaw"), wrong.pcmu);
  await assert.rejects(run([]), /clip_refused:utt_l04_02.*wav_sha256_mismatch/);
  writeFileSync(file(wrong, "wav"), wrong.wav);

  const report = await run([right.record, wrong.record]);
  assert.equal(report.audio_files_checked, true);
  assert.equal(
    rowOf(report, "utt_c08_01").status,
    registered("utt_c08_01") ? "registered" : "candidate",
  );
  if (!registered("utt_l04_02")) {
    const row = rowOf(report, "utt_l04_02");
    assert.equal(row.status, "refused");
    assert.equal(row.closest.attempt_id, wrong.record.attempt_id);
    assert.equal(row.closest.engines.SenseVoice.reasons["homophone:程"], 11);
  }
  const altered = structuredClone(wrong.record);
  altered.heard.Paraformer = [["去程可以", 11]];
  await assert.rejects(run([altered]), /record_differs_from_repository/);
  await assert.rejects(
    run([sample("utt_c08_01").record]),
    /record_differs_from_repository/,
  );
  assert.throws(
    () => buildReport({ records: [right.record, right.record], utterances }),
    /record_duplicated/,
  );
});

test("the command lists all 20 turns and fails while one is unregistered", () => {
  const run = (...args) =>
    spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  const { status, stdout } = run();
  assert.equal(status, 0);
  const lines = stdout.trim().split("\n");
  assert.deepEqual(
    lines.slice(0, -1).map((line) => line.split("\t")[0]),
    Object.keys(RIGHT),
  );
  const summary = JSON.parse(lines.at(-1));
  assert.equal(summary.ready, 0);
  assert.equal(
    run("--require-all").status,
    summary.registered === summary.turns ? 0 : 2,
  );
  const unknown = run("--describe", '{"turn_id":"utt_l01_01"}');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /turn_not_in_this_group:utt_l01_01/);
});

test("the measuring tool takes only sounds of the pinned lexicon", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "journey-lexicon-"));
  t.after(() => rmSync(directory, { recursive: true }));
  writeFileSync(
    join(directory, "lexicon-zh.txt"),
    "改 ㄍ ㄞ 3\n十 ㄕ 十 2\n點 ㄉ 言 3\n重复 ㄔ 中 2 ㄈ ㄨ 4\n",
  );
  writeFileSync(join(directory, "lexicon-us-en.txt"), "o ˈ O\n");
  const run = (entry) =>
    spawnSync(
      "python3",
      [
        "-B",
        "-c",
        [
          "import importlib.util, json, pathlib, sys",
          "spec = importlib.util.spec_from_file_location('tool', sys.argv[1])",
          "tool = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(tool)",
          "tool.Lexicon(pathlib.Path(sys.argv[2])).check(json.loads(sys.argv[3]))",
        ].join("\n"),
        fileURLToPath(new URL("journey-caller-material-measure.py", here)),
        directory,
        JSON.stringify([entry]),
      ],
      { encoding: "utf8" },
    );
  for (const entry of [
    {
      word: "改十點",
      from: ["改", "|", "十點"],
      phonemes: "ㄍ ㄞ 3 , ㄕ 十 2 ㄉ 言 3",
    },
    { word: "重", from: ["重复:1"], phonemes: "ㄔ 中 2" },
    { word: "O", from: ["en:o"], phonemes: "ˈ O" },
  ])
    assert.equal(run(entry).status, 0, run(entry).stderr);
  for (const [entry, message] of [
    [
      { word: "改", from: ["改"], phonemes: "ㄍ ㄞ 4" },
      /lexicon_phonemes_mismatch: 改/,
    ],
    [
      { word: "訂", from: ["訂"], phonemes: "ㄉ 应 4" },
      /lexicon_word_unknown: 訂/,
    ],
  ]) {
    const result = run(entry);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
});
