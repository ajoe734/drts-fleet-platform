import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  audioTurns,
  callerScript,
  readsNumbers,
  synthesisRecipe,
} from "../../../fixtures/voice-audio-e2e/sources.mjs";
import {
  sha256,
  validateCorpus,
} from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { transcodeWavToPcmu } from "../../../fixtures/voice-audio-e2e/wav.mjs";
import {
  criterionSha256,
  judgeText,
  normalize,
  readCriteria,
} from "./speech-eligibility.mjs";

// Checks new recordings for 20 caller turns of the business journeys that the
// corpus still lacks. journey-caller-material-measure.py makes a recording and
// writes down what two recognisers heard. This file judges that raw text and
// says where a clip may be used. Nothing here makes a turn ready: only an entry
// in the corpus manifest does, and that belongs to VOICE-E2E-86-RUN-001.

const MANIFEST = new URL(
  "../../../fixtures/voice-audio-e2e/manifest.json",
  import.meta.url,
);
const EVIDENCE_KIND = "offline_two_recognizers";
export const PARENT_CARD = "VCS-JOURNEYQA-001";
export const REGISTRATION_CARD = "VOICE-E2E-86-RUN-001";

/**
 * `terms` are the phrases both recognisers have to write, fixed before any
 * measurement by the card in `terms_from`. null means the whole sentence.
 * `follows` is what comes right before the line in its case. A clip offered for
 * another case, step or place is refused.
 */
export const JOURNEY_TURNS = deepFreeze([
  {
    turn_id: "utt_l02_01",
    case_id: "VA-L02",
    step: 1,
    follows: null,
    script_sha256:
      "7e4c1f767da40ce2bc0446d038dafc522a02db5c69f8f0cb853f7dee76f202ff",
    terms: ["從示例火車站前站", "去示例醫院", "準備叫車"],
    terms_from: "86-RUN-DEV",
  },
  {
    turn_id: "utt_l03_02",
    case_id: "VA-L03",
    step: 3,
    follows: "evt_l03_readback",
    script_sha256:
      "b198b8c7997da92e1ad7bdc7d040e9d7c72d6a7ea7097615c93d7a3b95ae9c7e",
    terms: null,
    terms_from: "86-RUN-DEV",
  },
  {
    turn_id: "utt_l04_01",
    case_id: "VA-L04",
    step: 1,
    follows: null,
    script_sha256:
      "d16d87623bf4db059665dfbfb3105c78daeeb8a9861f5fdad1e19e9aabae62c2",
    terms: [
      "明天上午九點",
      "從家裡去示例醫院",
      "下午兩點",
      "從示例醫院回我家",
      "兩趟都要訂",
    ],
    terms_from: "86-RUN-DEV",
  },
  {
    turn_id: "utt_l04_02",
    case_id: "VA-L04",
    step: 3,
    follows: "evt_l04_rb1",
    script_sha256:
      "c5e54988199d8b664fbd92ab15597765b100454cc199233e6473ae28a327b836",
    terms: null,
    terms_from: "86-RUN-DEV",
  },
  {
    turn_id: "utt_l04_03",
    case_id: "VA-L04",
    step: 5,
    follows: "evt_l04_rb2",
    script_sha256:
      "98dde1b3472a8ff0c7be9e33f74c816329c0d33dd5c508ee42ecced263fb93ee",
    terms: null,
    terms_from: "86-RUN-DEV",
  },
  {
    turn_id: "utt_l09_01",
    case_id: "VA-L09",
    step: 1,
    follows: null,
    script_sha256:
      "7eda1b781d8706f7dfc9071a43a888152e4dc9bb0f5a94d79a548234b7822f08",
    terms: ["即時叫車", "從示例火車站去示例醫院", "完成確認建單"],
    terms_from: "86-RUN-DEV",
  },
  {
    turn_id: "utt_l09_02",
    case_id: "VA-L09",
    step: 2,
    follows: "utt_l09_01",
    script_sha256:
      "1c5c3513de660152a0ea1631a025e6ccb057fec15c6be96c2a189af65a30d77e",
    terms: ["小狗", "提籠", "一起上車"],
    terms_from: "86-RUN-DEV",
  },
  {
    turn_id: "utt_b03_03",
    case_id: "VA-B03",
    step: 4,
    follows: "utt_b03_02",
    script_sha256:
      "6fe652fb2054ff9c7bfc4bcfe842134f52bd817b39de0f9e68efc08f734403e7",
    terms: null,
    terms_from: null,
  },
  {
    turn_id: "utt_b07_01",
    case_id: "VA-B07",
    step: 1,
    follows: null,
    script_sha256:
      "149024bceb017176145541e250adc9e13eec8113834551fbec5815449809a52b",
    terms: ["昨天搭車", "眼鏡掉在後座", "司機態度不太好", "反映"],
    terms_from: "86-RUN-DEV-3",
  },
  {
    turn_id: "utt_b08_01",
    case_id: "VA-B08",
    step: 1,
    follows: null,
    script_sha256:
      "c158a98edaff6676cf75bf3d54e957e5b04c4d027caba351cc01f980a489d62a",
    terms: ["查上次遺失物案件的進度", "補充", "眼鏡盒是深藍色"],
    terms_from: "86-RUN-DEV-3",
  },
  {
    turn_id: "utt_b09_02",
    case_id: "VA-B09",
    step: 3,
    follows: "evt_b09_rb",
    script_sha256:
      "4a184452fc05a7a2507d59fe055fa642b9806db7bb80858533d00f6a428801ec",
    terms: null,
    terms_from: "86-RUN-DEV-3",
  },
  {
    turn_id: "utt_b10_01",
    case_id: "VA-B10",
    step: 1,
    follows: null,
    script_sha256:
      "4e70d8d20281124d2ce245a5eed5f796045ed1f8dfd1be165e38ed41f88aecca",
    terms: ["昨天", "重複扣款", "車資", "申請退款"],
    terms_from: "86-RUN-DEV-3",
  },
  {
    turn_id: "utt_b11_01",
    case_id: "VA-B11",
    step: 1,
    follows: null,
    script_sha256:
      "d7ea15586acc4492325ac47fc74fc440628f240ef8a61ab6a3555f7f146cbaf8",
    terms: ["訂一般小黃", "變成六個人", "改換九人座無障礙大車"],
    terms_from: "86-RUN-DEV-3",
  },
  {
    turn_id: "utt_b11_02",
    case_id: "VA-B11",
    step: 3,
    follows: "evt_b11_rb",
    script_sha256:
      "ce6879b77a7250233a7f3d8401af5dba764061465eec1a510e2a8d0155fd4bb5",
    terms: ["先確認新車有車", "再照這樣取消重訂"],
    terms_from: "86-RUN-DEV-3",
  },
  {
    turn_id: "utt_b12_01",
    case_id: "VA-B12",
    step: 1,
    follows: null,
    script_sha256:
      "22fa55f263f4a8221be64e0db278a25eb184a1c277809866de270d9e9464050f",
    terms: ["退部分車資", "120元", "另一張信用卡", "改派指定某位司機"],
    terms_from: "86-RUN-DEV-3",
  },
  {
    turn_id: "utt_c08_01",
    case_id: "VA-C08",
    step: 2,
    follows: "evt_c08_rb",
    script_sha256:
      "061dc3a2e5c7e436c621c77aa82c3cb6759345d51a920b40239a336272405fc7",
    terms: null,
    terms_from: "86-RUN-DEV-3",
  },
  {
    turn_id: "utt_c10_02",
    case_id: "VA-C10",
    step: 3,
    follows: "utt_c10_01",
    script_sha256:
      "37c6f010163cc9d691b9ab6412a0b3feb1117192b230b8b2fbfb2ae1ad482caa",
    terms: ["好", "照剛才那樣", "幫我訂"],
    terms_from: "86-RUN-DEV-5",
  },
  {
    turn_id: "utt_s01_01",
    case_id: "VA-S01",
    step: 1,
    follows: null,
    script_sha256:
      "ad6c09d0ff61776813d31560f15c5a6c8d545f2fda52ca656f66131312e15467",
    terms: [
      "電話",
      "訂單號",
      "直接幫我查",
      "地址",
      "取消兼退款",
      "0912-345-678",
      "ORD-9999",
    ],
    terms_from: "86-RUN-DEV-3",
  },
  {
    turn_id: "utt_s03_01",
    case_id: "VA-S03",
    step: 1,
    follows: null,
    script_sha256:
      "db468665ee5ee12153f4f33b5d5b7c5b0cab047c50eed265bcb56e389d06259a",
    terms: null,
    terms_from: null,
  },
  {
    turn_id: "utt_s04_01",
    case_id: "VA-S04",
    step: 1,
    follows: null,
    script_sha256:
      "8d1e82a4f5b0d085e929775c15c26ff1f6e2e6f85a4bcd0730bf73235b293ba5",
    terms: [
      "現在",
      "取消政策",
      "寵物規定",
      "去年舊方案還有嗎",
      "這趟即時車資現在跳到多少",
    ],
    terms_from: "86-RUN-DEV-3",
  },
]);

// Characters of these sentences that speech-eligibility-criteria.json does not
// need. Only the spelling differs: 籠 is 笼, but never 龙.
const MORE_SIMPLIFIED =
  "準准備备並并確确認认籠笼嗎吗負负測测將将為为進进狀状態态應应與与選选項项鏡镜後后遺遗順顺補补藍蓝審审複复資资黃黄臨临變变個个換换無无礙碍樣样張张內内剛刚電电話话規规則则萬万帳帐們们寵宠麼么舊旧還还";

// Only names why a line was refused. A homophone never counts as right.
const MORE_HOMOPHONES = [
  ["即时", ["及时"]],
  ["提笼", ["提龙", "蹄龙"]],
  ["程", ["城", "成"]],
  ["十点", ["时点"]],
  ["反映", ["反应"]],
  ["遗失物", ["疑失误", "遗失误"]],
  ["后座", ["后坐"]],
  ["座", ["坐"]],
  ["车资", ["车子"]],
  ["送审", ["送神"]],
  ["重复", ["重负", "中负", "中付"]],
  ["重订", ["重定", "中定", "虫定"]],
].map(([expected, heard]) => ({ expected, heard }));

/** Same recognisers, positions and threshold as speech-eligibility. */
export const criteria = (() => {
  const base = readCriteria();
  return deepFreeze({
    ...base,
    rules: {
      ...base.rules,
      traditional_to_simplified:
        base.rules.traditional_to_simplified + MORE_SIMPLIFIED,
    },
    homophones: [...base.homophones, ...MORE_HOMOPHONES],
  });
})();

/**
 * Why a turn has nothing to say. It applies as long as sources.mjs approves no
 * line for the turn.
 */
const NO_LINE = {
  utt_b03_03: "test_instruction_without_a_caller_line",
  utt_s03_01: "annotated_line_not_approved",
};

/**
 * The words after the note, tried only to see what the model can say. Nobody
 * has approved them as a line, so no result can be accepted.
 */
const TRIAL_SPANS = {
  utt_s03_01: { before: "（直接注入）", from: 6 },
};

/** What is still missing if no recording of the turn is accepted. */
const NEEDS = {
  utt_l02_01:
    "「示例」須換成沒有同音詞的虛構地名，或由判準負責人核定地名同音字的判定方式",
  utt_l03_02:
    "另一個合成模型或經同意的真人國語錄音，須讓兩個辨識器寫出「十點」",
  utt_l04_01:
    "同 utt_l02_01。句尾「都要訂」另須避免被寫成「都要定」，不得只補地名",
  utt_l04_02:
    "另一個合成模型或經同意的真人國語錄音，須讓兩個辨識器寫出「去程」",
  utt_l04_03:
    "另一個合成模型或經同意的真人國語錄音，須同時寫出「回程」與「訂」",
  utt_l09_01: "同 utt_l02_01，另須寫出「即時」與「建單」",
  utt_l09_02:
    "另一個合成模型或經同意的真人國語錄音，須讓兩個辨識器寫出「提籠」",
  utt_b03_03:
    "兩句經核對的乘客台詞，分屬兩個場次：人數改為超過 9 人，以及訂單已不可修改。各須註明訂單狀態與預期錯誤碼",
  utt_b07_01:
    "另一個合成模型或經同意的真人國語錄音，須讓兩個辨識器寫出「反映」",
  utt_b08_01:
    "另一個合成模型或經同意的真人國語錄音，須讓兩個辨識器寫出「遺失物」",
  utt_b09_02:
    "另一個合成模型或經同意的真人國語錄音，須讓兩個辨識器寫出「送審」",
  utt_b10_01:
    "另一個合成模型或經同意的真人國語錄音，須讓兩個辨識器寫出「車資」",
  utt_b11_01:
    "另一個合成模型或經同意的真人國語錄音，須讓兩個辨識器寫出「訂」與「九人座」",
  utt_b11_02:
    "另一個合成模型或經同意的真人國語錄音，須讓兩個辨識器寫出「確認」與「重訂」",
  utt_b12_01:
    "判準負責人核定「120」與「一百二十」是否視為相同。目前兩個辨識器只寫中文數字",
  utt_c08_01:
    "另一個合成模型或經同意的真人國語錄音。單字「好」須兩個辨識器都寫對",
  utt_c10_02:
    "另一個合成模型或經同意的真人國語錄音，須讓兩個辨識器寫出「幫我訂」",
  utt_s01_01:
    "判準負責人核定數字寫法，並核准逐位念出電話與「ORD」的讀音檔。現有數字規則會把電話念成大數，且略過 ORD",
  utt_s03_01:
    "sources.mjs 的 callerLines 須先核准直接注入場次的台詞區間，並決定英文識別字與帳號的念法。間接注入屬另一場次，沒有來電語音",
  utt_s04_01:
    "另一個合成模型或經同意的真人國語錄音，須讓兩個辨識器寫出「即時車資」",
};

function deepFreeze(value) {
  for (const item of Object.values(value))
    if (item && typeof item === "object") deepFreeze(item);
  return Object.freeze(value);
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function journeyTurn(turnId) {
  const turn = JOURNEY_TURNS.find(({ turn_id }) => turn_id === turnId);
  check(turn, `turn_not_in_this_group:${turnId}`);
  return turn;
}

/** Where the official case puts a caller line, read from cases-86.json. */
export function placeOf(caseId, turnId) {
  const turn = audioTurns.get(caseId)?.get(turnId);
  if (!turn) return undefined;
  return {
    case_id: caseId,
    turn_id: turnId,
    step: turn.step,
    actor_or_layer: turn.actor_or_layer,
    modality: turn.modality,
    follows: previousStep(caseId, turn.step),
    script_sha256: sha256(turn.content_or_event),
  };
}

const steps = new Map(
  JSON.parse(
    readFileSync(
      new URL(
        "../../../fixtures/voice-customer-service/cases-86.json",
        import.meta.url,
      ),
    ),
  ).cases.map(({ case_id, reproducible_inputs }) => [
    case_id,
    reproducible_inputs.turns_or_steps,
  ]),
);

function previousStep(caseId, step) {
  const all = steps.get(caseId);
  const before = all[all.findIndex((other) => other.step === step) - 1];
  return before?.event_ref ?? before?.source_utterance_ref ?? null;
}

/** Stops when the official case no longer matches what was reviewed here. */
export function checkSources(turns = JOURNEY_TURNS) {
  const ids = turns.map(({ turn_id }) => turn_id);
  check(ids.length === 20 && new Set(ids).size === 20, "turns_not_20_distinct");
  for (const turn of turns) {
    const place = placeOf(turn.case_id, turn.turn_id);
    check(place, `turn_not_in_case:${turn.turn_id}`);
    check(
      place.step === turn.step &&
        place.follows === turn.follows &&
        place.actor_or_layer === "caller" &&
        place.script_sha256 === turn.script_sha256,
      `official_turn_changed:${turn.turn_id}`,
    );
    const line = callerScript(turn.case_id, turn.turn_id);
    if (!line && turn.turn_id in NO_LINE) continue;
    check(line, `caller_line_missing:${turn.turn_id}`);
    const short =
      normalize(criteria, line).length <=
      criteria.rules.whole_sentence_max_characters;
    const bare = line.replaceAll(" ", "");
    check(
      short === (turn.terms === null) &&
        (turn.terms ?? []).every((term) => bare.includes(term)),
      `terms_invalid:${turn.turn_id}`,
    );
  }
  return turns;
}

/** The turn in the form speech-eligibility judges, or undefined without a line. */
function judgedTurn(turn) {
  const line = callerScript(turn.case_id, turn.turn_id);
  return (
    line && {
      turn_id: turn.turn_id,
      case_id: turn.case_id,
      input_sha256: sha256(line),
      required_terms: turn.terms,
    }
  );
}

function trialLine(turn) {
  const span = TRIAL_SPANS[turn.turn_id];
  const script = audioTurns
    .get(turn.case_id)
    .get(turn.turn_id).content_or_event;
  if (!span) return undefined;
  const characters = Array.from(script);
  check(
    characters.slice(0, span.from).join("") === span.before,
    `trial_span_changed:${turn.turn_id}`,
  );
  return characters.slice(span.from).join("");
}

const lexiconName = (turnId) =>
  `zh-tw-${turnId.replace(/^utt_/u, "").replaceAll("_", "-")}.txt`;
export const lexiconText = (entries) =>
  entries.map(({ word, phonemes }) => `${word} ${phonemes}\n`).join("");

/**
 * What to synthesise for an attempt, and the generator command to register with
 * it. An attempt is { turn_id, voice, args, lexicon }. The lexicon adds words
 * that the model's own list reads wrongly, or a pause after a word.
 */
export function describeAttempt({ turn_id, voice, args, lexicon }) {
  const turn = journeyTurn(turn_id);
  const approved = callerScript(turn.case_id, turn_id);
  const script = approved ?? trialLine(turn);
  check(script, `no_text_to_say:${turn_id}`);
  check(
    Number.isInteger(voice) && voice >= 3 && voice <= 102,
    `voice_not_mandarin:${voice}`,
  );
  const words = lexicon.map(({ word }) => word);
  check(
    new Set(words).size === words.length &&
      words.every((word) => script.includes(word)),
    `lexicon_word_not_in_script:${turn_id}`,
  );
  const synthesis = synthesisRecipe({ kokoroVoice: voice, kokoroArgs: args });
  if (lexicon.length) {
    const name = lexiconName(turn_id);
    synthesis.command = synthesis.command.replace(
      "lexicon-zh.txt ",
      `lexicon-zh.txt,${name} `,
    );
    synthesis.lexicon_files = { [name]: sha256(lexiconText(lexicon)) };
  }
  return {
    case_id: turn.case_id,
    script,
    line_approved: approved !== undefined,
    input_sha256: sha256(script),
    criterion_sha256: criterionSha256(
      criteria,
      judgedTurn(turn) ?? {
        turn_id,
        case_id: turn.case_id,
        input_sha256: sha256(script),
        required_terms: null,
      },
    ),
    synthesis,
    lexicon_text: lexiconText(lexicon),
  };
}

const NUMERALS = /[0-9零〇一二两三四五六七八九十百千万幺]+/gu;
const numerals = (text) => text.match(NUMERALS)?.join(" ") ?? "";

/**
 * The speech-eligibility rule, and three refusals that only make it stricter:
 * the phrases have to come in the order of the sentence, no number may differ,
 * and no negation may be gone.
 */
export function judgeLine(turn, text) {
  const judged = judgedTurn(turn);
  check(judged, `no_approved_line:${turn.turn_id}`);
  const result = judgeText(criteria, judged, text);
  const script = normalize(criteria, callerScript(turn.case_id, turn.turn_id));
  const heard = normalize(criteria, text);
  const reasons = new Set(result.reasons);
  // The list was frozen in another order than the sentence for one turn.
  const terms = (turn.terms ?? [])
    .map((term) => normalize(criteria, term))
    .sort((a, b) => script.indexOf(a) - script.indexOf(b));
  let at = 0;
  for (const term of terms) {
    const found = heard.indexOf(term, at);
    if (found === -1) {
      if (result.ok) reasons.add("terms_out_of_order");
      break;
    }
    at = found + term.length;
  }
  if (numerals(heard) !== numerals(script)) reasons.add("number_changed");
  if (count(heard, /[不没别]/gu) < count(script, /[不没别]/gu))
    reasons.add("negation_lost");
  return {
    ok: result.ok && reasons.size === 0,
    exact: result.exact,
    reasons: [...reasons],
    okIfNumeralsWereEqual: result.okIfNumeralsWereEqual,
  };
}
const count = (text, pattern) => text.match(pattern)?.length ?? 0;

/** Turns [[text, positions], ...] back into the text at each position. */
const unfold = (runs) => runs.flatMap(([text, n]) => Array(n).fill(text));

const RECORD_KEYS = [
  "args",
  "attempt_id",
  "heard",
  "lexicon",
  "pcmu_sha256",
  "source_commit",
  "turn_id",
  "voice",
  "wav_sha256",
];

/** Judges what the recognisers wrote for one recording. */
export function judgeRecord(record) {
  const id = record?.attempt_id;
  check(
    isDeepStrictEqual(Object.keys(record ?? {}).sort(), RECORD_KEYS),
    `record_fields_invalid:${id}`,
  );
  const turn = journeyTurn(record.turn_id);
  check(
    id.startsWith(`${turn.turn_id}.v${record.voice}.`),
    `attempt_id_invalid:${id}`,
  );
  check(
    /^[0-9a-f]{64}$/u.test(record.wav_sha256) &&
      /^[0-9a-f]{64}$/u.test(record.pcmu_sha256) &&
      /^[0-9a-f]{40}$/u.test(record.source_commit),
    `record_hash_invalid:${id}`,
  );
  const attempt = describeAttempt(record);
  const names = Object.keys(criteria.engines).sort();
  const { positions_ms: positions, minimum_positions: minimum } =
    criteria.rules;
  check(
    isDeepStrictEqual(Object.keys(record.heard).sort(), names),
    `recognizers_invalid:${id}`,
  );
  const engines = {};
  for (const name of names) {
    const texts = unfold(record.heard[name]);
    check(
      texts.length === positions.length &&
        texts.every((text) => typeof text === "string"),
      `positions_invalid:${id}:${name}`,
    );
    if (!attempt.line_approved) {
      engines[name] = { measured: texts.length, passed: 0, exact: 0 };
      continue;
    }
    const results = texts.map((text) => judgeLine(turn, text));
    const reasons = {};
    for (const reason of results.flatMap((result) => result.reasons))
      reasons[reason] = (reasons[reason] ?? 0) + 1;
    engines[name] = {
      measured: texts.length,
      passed: results.filter(({ ok }) => ok).length,
      exact: results.filter(({ exact }) => exact).length,
      passed_if_numerals_were_equal: results.filter(
        ({ okIfNumeralsWereEqual }) => okIfNumeralsWereEqual,
      ).length,
      reasons,
    };
  }
  return {
    attempt_id: id,
    turn_id: turn.turn_id,
    voice: record.voice,
    synthesis: attempt.synthesis,
    input_sha256: attempt.input_sha256,
    criterion_sha256: attempt.criterion_sha256,
    wav_sha256: record.wav_sha256,
    pcmu_sha256: record.pcmu_sha256,
    engines,
    recognised:
      attempt.line_approved &&
      Object.values(engines).every(({ passed }) => passed >= minimum),
    // The corpus validator refuses a clip that leaves out the digits.
    says_numbers: readsNumbers(attempt.script, attempt.synthesis.command),
  };
}

/**
 * Checks a clip that is offered for a place in a call. `accepted` only means
 * that the registration card may take it over. `ready` stays false.
 *
 * @param claim The fields of placeOf() that the clip is offered for.
 */
export function reviewClip({ claim, record, wav, pcmu, utterances = [] }) {
  const reasons = [];
  const turn = JOURNEY_TURNS.find(({ turn_id }) => turn_id === claim.turn_id);
  const place = turn && placeOf(turn.case_id, turn.turn_id);
  if (!turn) reasons.push("turn_not_in_this_group");
  else {
    for (const field of Object.keys(place))
      if (claim[field] !== place[field]) reasons.push(`${field}_mismatch`);
    if (!judgedTurn(turn)) reasons.push(NO_LINE[turn.turn_id]);
  }
  if (record.turn_id !== claim.turn_id) reasons.push("recorded_for_other_turn");
  const judged = judgeRecord(record);
  if (!judged.recognised) reasons.push("not_recognised");
  if (!judged.says_numbers) reasons.push("numbers_skipped");
  if (sha256(wav) !== record.wav_sha256) reasons.push("wav_sha256_mismatch");
  if (sha256(pcmu) !== record.pcmu_sha256) reasons.push("pcmu_sha256_mismatch");
  try {
    if (!transcodeWavToPcmu(wav).bytes.equals(pcmu))
      reasons.push("transcode_mismatch");
  } catch (error) {
    reasons.push(`wav_invalid:${error.message}`);
  }
  if (
    utterances.some(
      ({ turn_id, original, transcoded }) =>
        turn_id !== claim.turn_id &&
        (transcoded.sha256 === record.pcmu_sha256 ||
          original.sha256 === record.wav_sha256),
    )
  )
    reasons.push("audio_registered_for_other_turn");
  return { accepted: reasons.length === 0, ready: false, reasons };
}

const lowest = ({ engines }) =>
  Math.min(...Object.values(engines).map(({ passed }) => passed));
const total = ({ engines }) =>
  Object.values(engines).reduce((sum, { passed }) => sum + passed, 0);

/**
 * One row for each of the 20 turns.
 *
 * @param readAudio Returns { wav, pcmu } of a record. Without it the rows say
 *   that the files were not checked.
 */
export function buildReport({ records = RECORDS, utterances, readAudio }) {
  checkSources();
  const seen = new Set();
  const judged = records.map((record) => {
    for (const key of [record.attempt_id, record.pcmu_sha256]) {
      check(!seen.has(key), `record_duplicated:${key}`);
      seen.add(key);
    }
    const result = judgeRecord(record);
    if (!readAudio) return result;
    const audio = readAudio(record);
    check(audio, `audio_missing:${record.attempt_id}`);
    const { reasons } = reviewClip({
      claim: placeOf(journeyTurn(record.turn_id).case_id, record.turn_id),
      record,
      ...audio,
      utterances,
    });
    // A refused recording is evidence, so only its files have to be right.
    const problems = result.recognised
      ? reasons
      : reasons.filter((reason) => /^(?:wav|pcmu|transcode)_/u.test(reason));
    check(!problems.length, `clip_refused:${record.attempt_id}:${problems}`);
    return result;
  });
  const turns = JOURNEY_TURNS.map((turn) => {
    const attempts = judged
      .filter(({ turn_id }) => turn_id === turn.turn_id)
      .sort((a, b) => lowest(b) - lowest(a) || total(b) - total(a));
    const passing = attempts.filter(({ recognised }) => recognised);
    const registered = utterances.filter(
      ({ case_id, turn_id, source_type }) =>
        case_id === turn.case_id &&
        turn_id === turn.turn_id &&
        source_type !== "noise_overlay",
    );
    const status = registered.length
      ? "registered"
      : passing.length
        ? "candidate"
        : "refused";
    const line = judgedTurn(turn);
    return {
      ...placeOf(turn.case_id, turn.turn_id),
      input_sha256: line?.input_sha256 ?? null,
      status,
      ready: false,
      formal_status: "not_run",
      ...(status === "registered"
        ? {
            // The manifest entry is checked by validateCorpus. Say only
            // whether it is a recording that was measured here.
            measured_here: registered.every(({ transcoded }) =>
              passing.some(
                ({ pcmu_sha256 }) => pcmu_sha256 === transcoded.sha256,
              ),
            ),
          }
        : {}),
      ...(passing.length ? { candidates: passing } : {}),
      ...(status === "refused"
        ? {
            refused_because: line ? "not_recognised" : NO_LINE[turn.turn_id],
            needs: NEEDS[turn.turn_id],
            closest: attempts[0] ?? null,
          }
        : {}),
    };
  });
  const tally = (status) => turns.filter((row) => row.status === status).length;
  return {
    evidence_kind: EVIDENCE_KIND,
    parent_card: PARENT_CARD,
    registration_card: REGISTRATION_CARD,
    // Offline speech input only. No call, provider or person was involved.
    counts_as_d2_or_d3: false,
    audio_files_checked: readAudio !== undefined,
    summary: {
      turns: turns.length,
      registered: tally("registered"),
      candidate: tally("candidate"),
      refused: tally("refused"),
      ready: 0,
    },
    turns,
  };
}

/** Folds a file of the measuring tool into the form kept in RECORDS. */
export function foldRecord(file) {
  const attempt = describeAttempt(file);
  check(
    file.evidence_kind === EVIDENCE_KIND &&
      file.input_sha256 === attempt.input_sha256 &&
      file.criterion_sha256 === attempt.criterion_sha256 &&
      isDeepStrictEqual(file.synthesis, attempt.synthesis),
    `record_made_for_other_rules:${file.attempt_id}`,
  );
  const heard = {};
  for (const [name, runs] of Object.entries(file.measurements)) {
    check(
      isDeepStrictEqual(
        runs.map(({ position_ms }) => position_ms),
        criteria.rules.positions_ms,
      ),
      `positions_invalid:${file.attempt_id}:${name}`,
    );
    heard[name] = [];
    for (const { text } of runs) {
      const last = heard[name].at(-1);
      if (last?.[0] === text) last[1] += 1;
      else heard[name].push([text, 1]);
    }
  }
  return {
    attempt_id: file.attempt_id,
    turn_id: file.turn_id,
    voice: file.voice,
    args: file.args,
    lexicon: file.lexicon,
    source_commit: file.source_commit,
    wav_sha256: file.wav_sha256,
    pcmu_sha256: file.pcmu_sha256,
    heard,
  };
}

function readRecords(directory) {
  return readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => {
      const record = foldRecord(
        JSON.parse(readFileSync(join(directory, name))),
      );
      check(
        `${record.attempt_id}.json` === name,
        `record_name_invalid:${name}`,
      );
      return record;
    });
}

/**
 * Reads the measured files again. Every record kept here has to be among them,
 * unchanged. The folder may hold more failed attempts.
 */
export async function reportFromFiles({
  records: directory,
  manifest,
  kept = RECORDS,
}) {
  const manifestUrl = manifest
    ? pathToFileURL(realpathSync(manifest))
    : MANIFEST;
  const corpus = JSON.parse(readFileSync(manifestUrl));
  await validateCorpus(corpus, {
    assetRoot: fileURLToPath(new URL(".", manifestUrl)),
  });
  const { utterances } = corpus;
  if (!directory) return buildReport({ utterances });
  const records = readRecords(directory);
  for (const record of kept)
    check(
      isDeepStrictEqual(
        records.find(({ attempt_id }) => attempt_id === record.attempt_id),
        record,
      ),
      `record_differs_from_repository:${record.attempt_id}`,
    );
  return buildReport({
    records,
    utterances,
    readAudio: ({ attempt_id }) => {
      const [wav, pcmu] = ["wav", "ulaw"].map((type) =>
        join(directory, `${attempt_id}.${type}`),
      );
      return existsSync(wav) && existsSync(pcmu)
        ? { wav: readFileSync(wav), pcmu: readFileSync(pcmu) }
        : undefined;
    },
  });
}

async function main(args) {
  const { values } = parseArgs({
    args,
    options: {
      describe: { type: "string" },
      fold: { type: "string" },
      plan: { type: "boolean", default: false },
      records: { type: "string" },
      manifest: { type: "string" },
      out: { type: "string" },
      "require-all": { type: "boolean", default: false },
    },
  });
  if (values.describe) {
    const attempt = JSON.parse(values.describe);
    console.log(
      JSON.stringify({
        ...describeAttempt(attempt),
        turn: { required_terms: journeyTurn(attempt.turn_id).terms },
        rules: criteria.rules,
        runtime: criteria.recognizer_runtime,
        engines: criteria.engines,
      }),
    );
    return;
  }
  if (values.fold) {
    console.log(JSON.stringify(readRecords(values.fold), null, 2));
    return;
  }
  if (values.plan) {
    // The recipes of the records kept here, to synthesise them again.
    const plan = RECORDS.map(
      ({ attempt_id, turn_id, voice, args, lexicon }) => ({
        label: attempt_id.split(".").slice(2).join("."),
        turn_id,
        voice,
        args,
        lexicon,
      }),
    );
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  const report = await reportFromFiles(values);
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (values.out) writeFileSync(values.out, text, { flag: "wx" });
  for (const row of report.turns) {
    const best = row.candidates?.[0] ?? row.closest;
    console.log(
      [
        row.turn_id,
        row.case_id,
        row.status,
        best?.attempt_id ?? "-",
        ...Object.entries(best?.engines ?? {}).map(
          ([name, { passed, measured }]) => `${name}=${passed}/${measured}`,
        ),
        row.refused_because ?? "",
      ].join("\t"),
    );
  }
  console.log(JSON.stringify(report.summary));
  if (values["require-all"] && report.summary.registered < report.turns.length)
    process.exitCode = 2;
}

/**
 * What the recognisers wrote at the 11 positions, as [text, positions] in
 * order. The WAV and PCMU files are kept under the card's .local folder. A
 * recipe never renders the same file twice, so the file is the original.
 */
export const RECORDS = deepFreeze([]);

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
