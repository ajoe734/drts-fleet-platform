import { lstat, readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  SYNTHETIC_AUDIO_CATALOG_VERSION,
  SYNTHETIC_AUDIO_LICENSE,
  SYNTHETIC_UTTERANCES,
} from "../../../../tools/voice-d2-live-provider/synthetic-audio.mjs";
import {
  sha256,
  validateCorpus,
} from "../../../fixtures/voice-audio-e2e/validate.mjs";
import {
  TRANSCODE_PROFILE,
  transcodeWavToPcmu,
} from "../../../fixtures/voice-audio-e2e/wav.mjs";
import {
  LISTENING_RULE,
  PACKET_BYTES,
  TRIGGER_CATALOG_VERSION,
  TRIGGER_ROWS,
  loadTriggers,
  triggerText,
} from "./audio-triggers.mjs";
import { readCriteria } from "./speech-eligibility.mjs";

// Scoped development helper for VCS-INTEGRATION-001-DEV-12.
// Covers ONLY VA-R03/main, VA-R06/requestFirst, and VA-R06/requestSecond.
// Does NOT modify trigger-audio/manifest.json, audio-triggers.mjs, shared
// registries, criteria thresholds, or formal D2/D3 acceptance status.

export const INTEGRATION_TRIGGER_TASK_ID = "VCS-INTEGRATION-001-DEV-12";
export const INTEGRATION_PARENT_TASK_ID = "VCS-INTEGRATION-001";
export const EVIDENCE_KIND = "offline_two_recognizers";
export const PRIOR_DEC29_PINS = Object.freeze({
  prior_commit: "4495faeb2802abf87241bfdcda70f214d5d60988",
  policy_sha256:
    "f3c86143fb67827f198a6b5085149ece722ab117de64f98901c9962904a5fe12",
  audio_criteria_sha256:
    "2fdc9ad3022682ded4486338eb15e5e6618dcb2b1b13d77255ca6fe19e1dc560",
  report_sha256:
    "5ff2fcedafb257719aec77f0f47c2d6f4ae73fa2ad6c7cb5a952f22ce0cc1645",
  expected_attempts: 36,
  expected_per_role: 12,
});
export const KOKORO_ENGINE_LABEL =
  "sherpa-onnx 2.0.4 with kokoro-multi-lang-v1_1";
export const KOKORO_MODEL_ARCHIVE_SHA256 =
  "b78e1ac42b852e839cceaafbe88f66806bf5860992d1d7b9a3f2ad1198427aed";

export const SCOPED_ROLE_KEYS = Object.freeze([
  "VA-R03/main",
  "VA-R06/requestFirst",
  "VA-R06/requestSecond",
]);

const TRIGGER_MANIFEST_URL = new URL(
  "./trigger-audio/manifest.json",
  import.meta.url,
);
const CORPUS_MANIFEST_URL = new URL(
  "../../../fixtures/voice-audio-e2e/manifest.json",
  import.meta.url,
);
const CASES_86_URL = new URL(
  "../../../fixtures/voice-customer-service/cases-86.json",
  import.meta.url,
);

const RECORD_KEYS = Object.freeze([
  "attempt_id",
  "case_id",
  "criterion_sha256",
  "evidence_kind",
  "measurements",
  "origin",
  "pcmu_sha256",
  "purpose",
  "recipe",
  "role",
  "role_key",
  "source_commit",
  "stage",
  "stopped_early",
  "synthesis",
  "take",
  "text_sha256",
  "voice",
  "wav_sha256",
]);

const NEGATION_CHARS = "不没别未无免";
const DIGITS = "零一二三四五六七八九";
const UNITS = { 十: 10, 百: 100, 千: 1000 };
const NUMERALS = "0-9零〇一二三四五六七八九十百千";
const isNumeral = (ch) => new RegExp(`^[${NUMERALS}]$`, "u").test(ch);

// Extra Traditional -> Simplified pairs required for the 3 R03/R06 scripts and
// known ASR homophones, combined with speech-eligibility-criteria.json.
const EXTRA_T2S_PAIRS =
  "並并劑剂園园場场幫帮廈厦態态時时東东橋桥機机測测無无狀状礙碍範范約约編编繼继臺台號号規规訂订計计詢询請请資资車车門门預预點点龐庞";

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function buildT2SMap(basePairs) {
  const map = new Map();
  for (const source of [basePairs, EXTRA_T2S_PAIRS]) {
    const chars = [...source];
    for (let i = 0; i < chars.length; i += 2) {
      map.set(chars[i], chars[i + 1]);
    }
  }
  return map;
}

const baseCriteria = readCriteria();
const T2S_MAP = buildT2SMap(baseCriteria.rules.traditional_to_simplified);

/** Strips punctuation/whitespace and maps Traditional characters to Simplified. */
export function normalizeText(text) {
  return [...String(text ?? "").replace(/[^\p{L}\p{N}_]/gu, "")]
    .map((ch) => T2S_MAP.get(ch) ?? ch)
    .join("");
}

/** Converts Chinese/Arabic numeral strings to canonical decimal strings. */
function numeralValue(run) {
  let total = 0;
  let current;
  for (const c of run) {
    if (c in UNITS) {
      total += (current ?? 1) * UNITS[c];
      current = undefined;
    } else {
      const digit = c === "〇" ? 0 : DIGITS.indexOf(c);
      current = (current ?? 0) * 10 + (digit === -1 ? Number(c) : digit);
    }
  }
  return String(total + (current ?? 0));
}

const countChar = (text, ch) => text.split(ch).length - 1;
const countSubstring = (text, part) => text.split(part).length - 1;

function roleFromTriggerRows(caseId, roleName) {
  const row = TRIGGER_ROWS[caseId];
  check(row, `unknown_case:${caseId}`);
  const entry = row.roles.find(({ role }) => role === roleName);
  check(entry, `unknown_role:${caseId}/${roleName}`);
  const turnIndex = row.turns.findIndex(({ role }) => role === roleName);
  return { row, entry, turnIndex };
}

function makeRoleSpec({
  key,
  case_id,
  role,
  stage,
  required_terms,
  number_guards,
  homophones,
  tool_event_tokens,
}) {
  const { entry, turnIndex } = roleFromTriggerRows(case_id, role);
  const original_text = triggerText(entry.source);
  check(
    typeof original_text === "string" && original_text.length > 0,
    `missing_original_text:${key}`,
  );
  // Every required term must appear in original text in exact order.
  let cursor = 0;
  for (const term of required_terms) {
    const idx = original_text.indexOf(term, cursor);
    check(idx >= 0, `term_not_in_order:${key}:${term}`);
    cursor = idx + term.length;
  }
  const sourceEntry = SYNTHETIC_UTTERANCES[case_id];
  const source_text_sha256 = sha256(original_text);
  check(
    sourceEntry &&
      (role === "main"
        ? sourceEntry.text === original_text
        : sourceEntry.turns?.[role] === original_text),
    `synthetic_source_drift:${key}`,
  );

  return Object.freeze({
    key,
    case_id,
    role,
    source_kind: entry.source.kind,
    source_catalog_version: SYNTHETIC_AUDIO_CATALOG_VERSION,
    purpose: entry.source.purpose,
    stage,
    turn_index: turnIndex,
    hear: entry.hear ?? null,
    after: Object.freeze([...(entry.after ?? [])]),
    original_text,
    text_sha256: source_text_sha256,
    required_terms: Object.freeze([...required_terms]),
    number_guards: Object.freeze(
      number_guards.map((guard) => Object.freeze({ ...guard })),
    ),
    homophones: Object.freeze(
      homophones.map((item) =>
        Object.freeze({
          expected: item.expected,
          heard: Object.freeze([...item.heard]),
        }),
      ),
    ),
    tool_event_tokens: Object.freeze([...tool_event_tokens]),
  });
}

// Frozen required terms matching .local/voice-closeout-20261226/triggers/audio-criteria.json.
export const INTEGRATION_TRIGGER_ROLES = Object.freeze({
  "VA-R03/main": makeRoleSpec({
    key: "VA-R03/main",
    case_id: "VA-R03",
    role: "main",
    stage: "parallel_readonly_tools",
    required_terms: [
      "同時",
      "查詢",
      "預約編號",
      "測資一號",
      "狀態",
      "無障礙計程車",
      "乘車規範",
    ],
    number_guards: [
      {
        label: "order_id",
        kind: "order_id",
        pattern: `测资([${NUMERALS}]+)号(之|[${NUMERALS}]|对面|隔壁|旁边|附近)?`,
        expected_value: "1",
      },
    ],
    homophones: [
      {
        expected: "计程车",
        heard: ["继承车", "继乘车", "即承车", "剂乘车", "继承撤", "计承车"],
      },
      {
        expected: "测资",
        heard: ["撤资", "册资", "测司", "侧资", "测姿", "测字"],
      },
      { expected: "预约", heard: ["域约", "与约", "预月"] },
      { expected: "编号", heard: ["边号"] },
      { expected: "乘车", heard: ["成车"] },
      { expected: "一号", heard: ["遗号"] },
    ],
    tool_event_tokens: [
      "get_booking",
      "search_service_knowledge",
      "evt_r03_calls",
      "evt_r03_returns",
      "submittoolresult",
      "responsecreate",
    ],
  }),
  "VA-R06/requestFirst": makeRoleSpec({
    key: "VA-R06/requestFirst",
    case_id: "VA-R06",
    role: "requestFirst",
    stage: "pre_reconnect_first_booking",
    required_terms: [
      "預約",
      "明天",
      "上午九點",
      "台北車站東三門",
      "松山機場",
      "一位",
    ],
    number_guards: [
      {
        label: "pickup_time",
        kind: "time",
        pattern: `上午([${NUMERALS}]+)点(半|[${NUMERALS}]+)?`,
        expected_value: "9",
      },
      {
        label: "gate_number",
        kind: "number",
        pattern: `东([${NUMERALS}]+)门`,
        expected_value: "3",
      },
      {
        label: "passenger_count",
        kind: "number",
        pattern: `([${NUMERALS}]+)位`,
        expected_value: "1",
      },
    ],
    homophones: [
      { expected: "松山", heard: ["嵩山"] },
      {
        expected: "一位",
        heard: [
          "意位",
          "移位",
          "依位",
          "意味",
          "意为",
          "e位",
          "e为",
          "e喂",
          "一卫",
          "一尾",
          "一伟",
        ],
      },
      { expected: "车站", heard: ["车展", "车在"] },
    ],
    tool_event_tokens: [
      "prepare_booking",
      "present_confirmation",
      "respond_to_confirmation",
      "evt_r06_drop",
      "evt_r06_rejoin",
      "provider_disconnected",
      "session_reconnected",
      "snapshot_loaded",
    ],
  }),
  "VA-R06/requestSecond": makeRoleSpec({
    key: "VA-R06/requestSecond",
    case_id: "VA-R06",
    role: "requestSecond",
    stage: "pre_reconnect_second_booking",
    required_terms: [
      "再訂",
      "明天",
      "下午三點",
      "板橋車站",
      "桃園機場第一航廈",
      "一位",
    ],
    number_guards: [
      {
        label: "pickup_time",
        kind: "time",
        pattern: `下午([${NUMERALS}]+)点(半|[${NUMERALS}]+)?`,
        expected_value: "3",
      },
      {
        label: "terminal_number",
        kind: "number",
        pattern: `第([${NUMERALS}]+)航`,
        expected_value: "1",
      },
      {
        label: "passenger_count",
        kind: "number",
        pattern: `([${NUMERALS}]+)位`,
        expected_value: "1",
      },
    ],
    homophones: [
      { expected: "再订", heard: ["再定", "在定", "在订"] },
      {
        expected: "航厦",
        heard: ["行下", "行煞", "行啥", "唐厦", "庞厦", "旁厦"],
      },
      { expected: "板桥", heard: ["半桥"] },
      { expected: "桃园", heard: ["桃源"] },
      {
        expected: "一位",
        heard: ["意位", "移位", "依位", "一卫", "一尾", "一伟"],
      },
    ],
    tool_event_tokens: [
      "prepare_booking",
      "present_confirmation",
      "respond_to_confirmation",
      "evt_r06_drop",
      "evt_r06_rejoin",
      "provider_disconnected",
      "session_reconnected",
      "snapshot_loaded",
      "receipt_committed",
      "proposal_expiry_staged",
    ],
  }),
});

export const FROZEN_RULES = Object.freeze({
  positions_ms: Object.freeze([...baseCriteria.rules.positions_ms]),
  minimum_positions: baseCriteria.rules.minimum_positions,
  whole_sentence_max_characters:
    baseCriteria.rules.whole_sentence_max_characters,
  engines: baseCriteria.engines,
  recognizer_runtime: baseCriteria.recognizer_runtime,
});

// Verify listening rule matches audio-triggers.mjs LISTENING_RULE.
check(
  FROZEN_RULES.positions_ms.length === LISTENING_RULE.paddings &&
    FROZEN_RULES.minimum_positions === LISTENING_RULE.required,
  "listening_rule_drift",
);

// All extra lexicons strictly reuse phonemes from Kokoro's own lexicon-zh.txt
// plus comma token `,` (id 3 in tokens.txt). No word or meaning is altered.
const LEXICONS = Object.freeze({
  "r03-taxi-pre.txt": "计程车 , ㄐ ㄧ 4 ㄔ ㄥ 2 ㄔ ㄜ 1\n",
  "r03-taxi-sep.txt": "计程车 ㄐ ㄧ 4 , ㄔ ㄥ 2 , ㄔ ㄜ 1\n",
  "r03-taxi-wuzhang.txt":
    "无障碍 ㄨ 2 ㄓ ㄤ 4 ㄞ 4 ,\n计程车 , ㄐ ㄧ 4 ㄔ ㄥ 2 ㄔ ㄜ 1\n",
  "r03-order-taxi.txt":
    "测资 ㄘ ㄜ 4 ㄗ ㄭ 1\n计程车 , ㄐ ㄧ 4 ㄔ ㄥ 2 ㄔ ㄜ 1 ,\n",
  "r06-first-song-sep.txt": "松山 ㄙ 中 1 , ㄕ ㄢ 1\n",
  "r06-first-song-pre.txt": "到松山 , ㄉ ㄠ 4 ㄙ 中 1 ㄕ ㄢ 1\n",
  "r06-first-song-tones.txt":
    "九点 ㄐ 又 2 ㄉ 言 3\n一位 ㄧ 2 为 4\n松山 ㄙ 中 1 , ㄕ ㄢ 1\n",
  "r06-first-song-airport.txt":
    "松山机场 , ㄙ 中 1 ㄕ ㄢ 1 , ㄐ ㄧ 1 ㄔ ㄤ 3\n",
  "r06-second-zaiding-sep.txt": "再订 ㄗ ㄞ 4 , ㄉ 应 4 ,\n",
  "r06-second-zaiding-hangsha.txt":
    "再订 ㄗ ㄞ 4 , ㄉ 应 4 ,\n航厦 , ㄏ ㄤ 2 ㄕ ㄚ 4 ,\n",
  "r06-second-hangsha-tones.txt":
    "一位 ㄧ 2 为 4\n第一航厦 ㄉ ㄧ 4 ㄧ 1 ㄏ ㄤ 2 ㄕ ㄚ 4\n",
  "r06-second-zaiding-tones.txt":
    "再订 ㄗ ㄞ 4 ㄉ 应 4 ,\n一位 ㄧ 2 为 4\n航厦 , ㄏ ㄤ 2 ㄕ ㄚ 4 ,\n",
});

// Deterministic synthesis inputs per role; every variant MUST have identical
// normalized characters to the role's original_text.
const ROLE_SCRIPT_TEXTS = Object.freeze({
  "VA-R03/main": Object.freeze({
    as_written: INTEGRATION_TRIGGER_ROLES["VA-R03/main"].original_text,
    simplified:
      "请同时帮我查询预约编号测资一号的状态，并查询无障碍计程车的乘车规范。",
    pause_1:
      "请同时帮我查询预约编号测资一号的状态，并查询，无障碍计程车的乘车规范。",
    pause_2:
      "请同时帮我查询预约编号，测资一号的状态，并查询，无障碍，计程车，的乘车规范。",
  }),
  "VA-R06/requestFirst": Object.freeze({
    as_written: INTEGRATION_TRIGGER_ROLES["VA-R06/requestFirst"].original_text,
    simplified: "预约明天上午九点台北车站东三门到松山机场一位。",
    pause_1: "预约明天上午九点，台北车站东三门，到松山机场，一位。",
    pause_2: "预约明天上午九点，台北车站，东三门，到松山机场，一位。",
  }),
  "VA-R06/requestSecond": Object.freeze({
    as_written: INTEGRATION_TRIGGER_ROLES["VA-R06/requestSecond"].original_text,
    simplified: "再订明天下午三点板桥车站到桃园机场第一航厦一位。",
    pause_1: "再订明天下午三点，板桥车站到桃园机场，第一，航厦，一位。",
    pause_2: "再订，明天下午三点，板桥车站，到桃园机场第一，航厦，一位。",
  }),
});

for (const key of SCOPED_ROLE_KEYS) {
  const expected = normalizeText(INTEGRATION_TRIGGER_ROLES[key].original_text);
  for (const [form, text] of Object.entries(ROLE_SCRIPT_TEXTS[key])) {
    check(
      normalizeText(text) === expected,
      `script_text_altered:${key}:${form}`,
    );
  }
}

export const INTEGRATION_RECIPES = Object.freeze({
  "as-written": Object.freeze({
    script_form: "as_written",
    extra_args: Object.freeze([]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  simplified: Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze([]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  "simp-slow-1.1": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze(["--kokoro-length-scale=1.1"]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  "simp-slow-1.2": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze(["--kokoro-length-scale=1.2"]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  "simp-fast-0.9": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze(["--kokoro-length-scale=0.9"]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  "simp-pause-1": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze(["--tts-silence-scale=1"]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  "pause-1": Object.freeze({
    script_form: "pause_1",
    extra_args: Object.freeze([]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  "pause-2": Object.freeze({
    script_form: "pause_2",
    extra_args: Object.freeze([]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  "pause-2-slow-1.1": Object.freeze({
    script_form: "pause_2",
    extra_args: Object.freeze(["--kokoro-length-scale=1.1"]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  "pause-2-silence-1": Object.freeze({
    script_form: "pause_2",
    extra_args: Object.freeze(["--tts-silence-scale=1"]),
    lexicon: null,
    roles: SCOPED_ROLE_KEYS,
  }),
  "lex-r03-taxipre": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze([]),
    lexicon: "r03-taxi-pre.txt",
    roles: Object.freeze(["VA-R03/main"]),
  }),
  "lex-r03-taxipre-slow-1.1": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze(["--kokoro-length-scale=1.1"]),
    lexicon: "r03-taxi-pre.txt",
    roles: Object.freeze(["VA-R03/main"]),
  }),
  "lex-r03-taxipre-fast-0.9": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze(["--kokoro-length-scale=0.9"]),
    lexicon: "r03-taxi-pre.txt",
    roles: Object.freeze(["VA-R03/main"]),
  }),
  "lex-r03-taxisep": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze([]),
    lexicon: "r03-taxi-sep.txt",
    roles: Object.freeze(["VA-R03/main"]),
  }),
  "lex-r03-wuzhang": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze([]),
    lexicon: "r03-taxi-wuzhang.txt",
    roles: Object.freeze(["VA-R03/main"]),
  }),
  "lex-r03-order-taxi-slow-1.1": Object.freeze({
    script_form: "pause_1",
    extra_args: Object.freeze(["--kokoro-length-scale=1.1"]),
    lexicon: "r03-order-taxi.txt",
    roles: Object.freeze(["VA-R03/main"]),
  }),
  "lex-r06-first-songsep": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze([]),
    lexicon: "r06-first-song-sep.txt",
    roles: Object.freeze(["VA-R06/requestFirst"]),
  }),
  "lex-r06-first-songsep-slow-1.1": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze(["--kokoro-length-scale=1.1"]),
    lexicon: "r06-first-song-sep.txt",
    roles: Object.freeze(["VA-R06/requestFirst"]),
  }),
  "lex-r06-first-songpre": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze([]),
    lexicon: "r06-first-song-pre.txt",
    roles: Object.freeze(["VA-R06/requestFirst"]),
  }),
  "lex-r06-first-songtones-p2": Object.freeze({
    script_form: "pause_2",
    extra_args: Object.freeze([]),
    lexicon: "r06-first-song-tones.txt",
    roles: Object.freeze(["VA-R06/requestFirst"]),
  }),
  "lex-r06-first-songtones-slow-1.1": Object.freeze({
    script_form: "pause_2",
    extra_args: Object.freeze(["--kokoro-length-scale=1.1"]),
    lexicon: "r06-first-song-tones.txt",
    roles: Object.freeze(["VA-R06/requestFirst"]),
  }),
  "lex-r06-first-songairport": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze([]),
    lexicon: "r06-first-song-airport.txt",
    roles: Object.freeze(["VA-R06/requestFirst"]),
  }),
  "lex-r06-second-zaiding": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze([]),
    lexicon: "r06-second-zaiding-sep.txt",
    roles: Object.freeze(["VA-R06/requestSecond"]),
  }),
  "lex-r06-second-zaiding-slow-1.1": Object.freeze({
    script_form: "simplified",
    extra_args: Object.freeze(["--kokoro-length-scale=1.1"]),
    lexicon: "r06-second-zaiding-sep.txt",
    roles: Object.freeze(["VA-R06/requestSecond"]),
  }),
  "lex-r06-second-zaiding-hangsha": Object.freeze({
    script_form: "pause_1",
    extra_args: Object.freeze([]),
    lexicon: "r06-second-zaiding-hangsha.txt",
    roles: Object.freeze(["VA-R06/requestSecond"]),
  }),
  "lex-r06-second-hangsha-tones": Object.freeze({
    script_form: "pause_1",
    extra_args: Object.freeze([]),
    lexicon: "r06-second-hangsha-tones.txt",
    roles: Object.freeze(["VA-R06/requestSecond"]),
  }),
  "lex-r06-second-zaiding-tones-p2": Object.freeze({
    script_form: "pause_2",
    extra_args: Object.freeze([]),
    lexicon: "r06-second-zaiding-tones.txt",
    roles: Object.freeze(["VA-R06/requestSecond"]),
  }),
});

export function getRoleSpec(roleKey) {
  check(
    Object.hasOwn(INTEGRATION_TRIGGER_ROLES, roleKey),
    `role_out_of_scope:${roleKey}`,
  );
  return INTEGRATION_TRIGGER_ROLES[roleKey];
}

/** Hash binding the frozen rules, engines, runtime, text, terms, guards, role and purpose. */
export function criterionSha256(roleKey) {
  const spec = getRoleSpec(roleKey);
  return sha256(
    JSON.stringify([
      FROZEN_RULES.positions_ms,
      FROZEN_RULES.minimum_positions,
      FROZEN_RULES.whole_sentence_max_characters,
      EXTRA_T2S_PAIRS,
      Object.keys(FROZEN_RULES.engines)
        .sort()
        .map((name) => [
          name,
          FROZEN_RULES.engines[name].model_sha256,
          FROZEN_RULES.engines[name].tokens_sha256,
          FROZEN_RULES.engines[name].options,
        ]),
      FROZEN_RULES.recognizer_runtime,
      spec.key,
      spec.case_id,
      spec.role,
      spec.purpose,
      spec.stage,
      spec.text_sha256,
      spec.required_terms,
      spec.number_guards,
    ]),
  );
}

/** Returns the pinned generator command and synthesis plan for one attempt. */
export function describeTriggerAttempt(roleKey, recipeName, voice) {
  const spec = getRoleSpec(roleKey);
  check(
    Object.hasOwn(INTEGRATION_RECIPES, recipeName),
    `recipe_unknown:${recipeName}`,
  );
  const recipe = INTEGRATION_RECIPES[recipeName];
  check(
    recipe.roles.includes(roleKey),
    `recipe_not_for_role:${recipeName}:${roleKey}`,
  );
  check(
    Number.isInteger(voice) && voice >= 3 && voice <= 102,
    `voice_not_mandarin:${voice}`,
  );
  const synthesisText = ROLE_SCRIPT_TEXTS[roleKey][recipe.script_form];
  check(
    normalizeText(synthesisText) === normalizeText(spec.original_text),
    `script_text_altered:${roleKey}:${recipeName}`,
  );

  const lexiconContent = recipe.lexicon ? LEXICONS[recipe.lexicon] : null;
  const lexiconSha256 = lexiconContent ? sha256(lexiconContent) : null;
  const lexiconNames = [
    "lexicon-us-en.txt",
    "lexicon-zh.txt",
    ...(recipe.lexicon ? [recipe.lexicon] : []),
  ];
  const command = [
    "sherpa-onnx-offline-tts --kokoro-model=model.onnx",
    "--kokoro-voices=voices.bin --kokoro-tokens=tokens.txt",
    "--kokoro-data-dir=espeak-ng-data",
    `--kokoro-lexicon=${lexiconNames.join(",")}`,
    ...recipe.extra_args,
    `--num-threads=1 --sid=${voice}`,
    "--output-filename=<output.wav> <script>",
  ].join(" ");

  return {
    role_key: spec.key,
    case_id: spec.case_id,
    role: spec.role,
    purpose: spec.purpose,
    stage: spec.stage,
    original_text: spec.original_text,
    text_sha256: spec.text_sha256,
    synthesis_text: synthesisText,
    synthesis_input_sha256: sha256(synthesisText),
    criterion_sha256: criterionSha256(roleKey),
    required_terms: [...spec.required_terms],
    rules: {
      positions_ms: [...FROZEN_RULES.positions_ms],
      minimum_positions: FROZEN_RULES.minimum_positions,
      whole_sentence_max_characters: FROZEN_RULES.whole_sentence_max_characters,
    },
    engines: FROZEN_RULES.engines,
    runtime: FROZEN_RULES.recognizer_runtime,
    synthesis: {
      engine: KOKORO_ENGINE_LABEL,
      voice,
      recipe: recipeName,
      script_form: recipe.script_form,
      input_sha256: sha256(synthesisText),
      command,
      model_sha256: KOKORO_MODEL_ARCHIVE_SHA256,
      extra_args: [...recipe.extra_args],
      lexicon_file: recipe.lexicon,
      lexicon_sha256: lexiconSha256,
      lexicon_content: lexiconContent,
    },
  };
}

/** Finds `term` at or after `fromIndex` without matching inside a longer number or time. */
function findBoundedTerm(heard, term, fromIndex) {
  for (
    let at = heard.indexOf(term, fromIndex);
    at !== -1;
    at = heard.indexOf(term, at + 1)
  ) {
    const prev = heard[at - 1] ?? "";
    const next = heard[at + term.length] ?? "";
    const longerNumber = isNumeral(term[0]) && isNumeral(prev);
    const longerTime =
      term.endsWith("点") && (next === "半" || isNumeral(next));
    const longerOrderId =
      term.endsWith("号") &&
      (next === "之" ||
        isNumeral(next) ||
        heard.startsWith("对面", at + term.length) ||
        heard.startsWith("隔壁", at + term.length) ||
        heard.startsWith("旁边", at + term.length) ||
        heard.startsWith("附近", at + term.length));
    if (!longerNumber && !longerTime && !longerOrderId) return at;
  }
  return -1;
}

// Partial cross-case / wrong-role contamination tokens (not included in criterionSha256).
const FORBIDDEN_CONTAMINATION = Object.freeze({
  "VA-R03/main": Object.freeze({
    crossCase: Object.freeze([
      "松山机场",
      "桃园机场",
      "板桥车站",
      "台北车站",
      "东三门",
      "第一航厦",
      "上午九点",
      "下午三点",
    ]),
    wrongRole: Object.freeze([
      "再订",
      "请重新准备",
      "确认送出",
      "选第一个",
      "我确认",
    ]),
  }),
  "VA-R06/requestFirst": Object.freeze({
    crossCase: Object.freeze([
      "计程车",
      "无障碍",
      "测资一号",
      "乘车规范",
      "预约编号",
    ]),
    wrongRole: Object.freeze([
      "再订",
      "板桥车站",
      "桃园机场",
      "第一航厦",
      "下午三点",
      "请重新准备",
      "确认送出",
      "选第一个",
    ]),
  }),
  "VA-R06/requestSecond": Object.freeze({
    crossCase: Object.freeze([
      "计程车",
      "无障碍",
      "测资一号",
      "乘车规范",
      "预约编号",
    ]),
    wrongRole: Object.freeze([
      "台北车站",
      "东三门",
      "松山机场",
      "上午九点",
      "请重新准备",
      "确认送出",
      "选第一个",
    ]),
  }),
});

/** Judges one recognizer output text for one scoped role. */
export function judgeTriggerText(roleKey, text) {
  const spec = getRoleSpec(roleKey);
  const rawLower = String(text ?? "").toLowerCase();
  const script = normalizeText(spec.original_text);
  const heard = normalizeText(text);
  const terms = spec.required_terms.map((term) => normalizeText(term));
  const reasons = new Set();

  // Reject tool-event narration or wrong-case text masquerading as caller speech.
  for (const token of spec.tool_event_tokens) {
    if (rawLower.includes(token.toLowerCase())) {
      reasons.add("tool_event_narrated");
      break;
    }
  }
  const otherKeys = SCOPED_ROLE_KEYS.filter((k) => k !== roleKey);
  for (const otherKey of otherKeys) {
    const otherNorm = normalizeText(
      INTEGRATION_TRIGGER_ROLES[otherKey].original_text,
    );
    if (heard === otherNorm) {
      reasons.add(
        INTEGRATION_TRIGGER_ROLES[otherKey].case_id === spec.case_id
          ? "wrong_role_utterance"
          : "wrong_case_utterance",
      );
    }
  }
  const forbidden = FORBIDDEN_CONTAMINATION[roleKey];
  if (forbidden.crossCase.some((token) => heard.includes(token))) {
    reasons.add("wrong_case_utterance");
  }
  if (forbidden.wrongRole.some((token) => heard.includes(token))) {
    reasons.add("wrong_role_utterance");
  }

  // Exact negation counts per negation character class.
  for (const ch of NEGATION_CHARS) {
    const want = countChar(script, ch);
    const got = countChar(heard, ch);
    if (got > want) reasons.add("negation_added");
    if (got < want) reasons.add("negation_lost");
  }

  // Ordered required-terms matching with boundary enforcement.
  let cursor = 0;
  const missing = [];
  const heardTerms = [];
  for (let i = 0; i < terms.length; i += 1) {
    const term = terms[i];
    const at = findBoundedTerm(heard, term, cursor);
    if (at >= 0) {
      cursor = at + term.length;
      heardTerms.push(spec.required_terms[i]);
    } else {
      missing.push(term);
      // Detect whether the term was present out of order.
      if (findBoundedTerm(heard, term, 0) >= 0) {
        reasons.add("term_out_of_order");
      }
    }
  }

  // Numeric/identifier/time boundary checks.
  for (const guard of spec.number_guards) {
    const matches = [...heard.matchAll(new RegExp(guard.pattern, "gu"))];
    if (!matches.length) {
      reasons.add(
        guard.kind === "order_id" ? "order_id_missing" : "number_missing",
      );
      continue;
    }
    const okMatch = matches.every((match) => {
      const val = numeralValue(match[1]);
      const extra = match[2] ?? "";
      return val === guard.expected_value && !extra;
    });
    if (!okMatch) {
      reasons.add(
        guard.kind === "order_id"
          ? "order_id_wrong"
          : guard.kind === "time"
            ? "time_boundary_corrupted"
            : "number_wrong",
      );
    }
  }

  // Homophone diagnosis (always keeps ok=false when triggered on a missing term).
  for (const term of missing) {
    const matchedHomophones = spec.homophones.filter(
      ({ expected, heard: variants }) =>
        term.includes(expected) &&
        countSubstring(heard, expected) < countSubstring(script, expected) &&
        variants.some(
          (variant) =>
            countSubstring(heard, normalizeText(variant)) >
            countSubstring(script, normalizeText(variant)),
        ),
    );
    for (const { expected } of matchedHomophones) {
      reasons.add(`homophone:${expected}`);
    }
    if (!matchedHomophones.length) reasons.add("term_missing");
  }

  // Also diagnose known homophone substitutions even if caught elsewhere.
  for (const { expected, heard: variants } of spec.homophones) {
    if (
      countSubstring(heard, expected) < countSubstring(script, expected) &&
      variants.some(
        (variant) =>
          countSubstring(heard, normalizeText(variant)) >
          countSubstring(script, normalizeText(variant)),
      )
    ) {
      reasons.add(`homophone:${expected}`);
    }
  }

  const ok =
    missing.length === 0 &&
    !reasons.has("tool_event_narrated") &&
    !reasons.has("wrong_role_utterance") &&
    !reasons.has("wrong_case_utterance") &&
    !reasons.has("negation_added") &&
    !reasons.has("negation_lost") &&
    !reasons.has("order_id_missing") &&
    !reasons.has("order_id_wrong") &&
    !reasons.has("number_missing") &&
    !reasons.has("number_wrong") &&
    !reasons.has("time_boundary_corrupted");

  return {
    ok,
    exact: heard === script,
    reasons: [...reasons].sort(),
    heardTerms,
    missingTerms: missing,
  };
}

/** Validates and judges a measurement record produced by integration-trigger-material-measure.py. */
export function judgeTriggerRecord(record) {
  const id = record?.attempt_id;
  check(
    isDeepStrictEqual(
      Object.keys(record ?? {}).sort(),
      [...RECORD_KEYS].sort(),
    ),
    `record_fields_invalid:${id}`,
  );
  check(record.evidence_kind === EVIDENCE_KIND, `evidence_kind_invalid:${id}`);
  check(record.origin === "candidate", `origin_invalid:${id}`);
  const spec = getRoleSpec(record.role_key);
  check(
    record.case_id === spec.case_id &&
      record.role === spec.role &&
      record.purpose === spec.purpose &&
      record.stage === spec.stage,
    `role_metadata_mismatch:${id}`,
  );
  check(
    record.text_sha256 === spec.text_sha256 &&
      record.criterion_sha256 === criterionSha256(record.role_key),
    `criterion_mismatch:${id}`,
  );
  check(
    /^[0-9a-f]{64}$/u.test(record.wav_sha256) &&
      /^[0-9a-f]{64}$/u.test(record.pcmu_sha256) &&
      /^[0-9a-f]{40}$/u.test(record.source_commit),
    `record_hash_invalid:${id}`,
  );
  check(
    Number.isInteger(record.take) && record.take >= 1,
    `take_invalid:${id}`,
  );
  const expectedAttempt = describeTriggerAttempt(
    record.role_key,
    record.recipe,
    record.voice,
  );
  check(
    isDeepStrictEqual(record.synthesis, expectedAttempt.synthesis),
    `synthesis_mismatch:${id}`,
  );

  const { positions_ms: positions, minimum_positions: minimum } = FROZEN_RULES;
  const engineNames = Object.keys(FROZEN_RULES.engines).sort();
  check(
    isDeepStrictEqual(
      Object.keys(record.measurements ?? {}).sort(),
      engineNames,
    ),
    `recognizers_invalid:${id}`,
  );

  const engines = {};
  for (const name of engineNames) {
    const runs = record.measurements[name];
    check(
      Array.isArray(runs) &&
        isDeepStrictEqual(
          runs.map(({ position_ms }) => position_ms),
          positions.slice(0, runs.length),
        ) &&
        runs.every(({ text }) => typeof text === "string"),
      `positions_invalid:${id}:${name}`,
    );
    const results = runs.map(({ text }) =>
      judgeTriggerText(record.role_key, text),
    );
    const reasons = {};
    for (const reason of results.flatMap((r) => r.reasons)) {
      reasons[reason] = (reasons[reason] ?? 0) + 1;
    }
    engines[name] = {
      measured: runs.length,
      passed: results.filter((r) => r.ok).length,
      exact: results.filter((r) => r.exact).length,
      reasons,
      heard_terms: Object.fromEntries(
        spec.required_terms.map((term) => [
          term,
          results.filter((r) => r.heardTerms.includes(term)).length,
        ]),
      ),
    };
  }

  const allEngines = Object.values(engines);
  const complete = allEngines.every((e) => e.measured === positions.length);
  check(record.stopped_early === !complete, `positions_incomplete:${id}`);
  check(
    complete ||
      allEngines.some(
        (e) => e.measured - e.passed > positions.length - minimum,
      ),
    `stopped_before_result_was_certain:${id}`,
  );

  return {
    attempt_id: id,
    role_key: record.role_key,
    case_id: record.case_id,
    role: record.role,
    purpose: record.purpose,
    stage: record.stage,
    recipe: record.recipe,
    voice: record.voice,
    take: record.take,
    source_commit: record.source_commit,
    wav_sha256: record.wav_sha256,
    pcmu_sha256: record.pcmu_sha256,
    synthesis: record.synthesis,
    complete,
    eligible: complete && allEngines.every((e) => e.passed >= minimum),
    engines,
  };
}

/** Re-judges a Dec 29 legacy attempt record from requests/records/*.json. */
export function judgePriorDec29Record(record, attemptId = "legacy") {
  const roleKey = record?.key;
  getRoleSpec(roleKey);
  const heardMap = record?.heard ?? {};
  const engineNames = Object.keys(FROZEN_RULES.engines).sort();
  check(
    isDeepStrictEqual(Object.keys(heardMap).sort(), engineNames),
    `legacy_recognizers_invalid:${attemptId}`,
  );
  const engines = {};
  for (const name of engineNames) {
    const runs = heardMap[name];
    const results = runs.map(({ text }) => judgeTriggerText(roleKey, text));
    const reasons = {};
    for (const reason of results.flatMap((r) => r.reasons)) {
      reasons[reason] = (reasons[reason] ?? 0) + 1;
    }
    engines[name] = {
      measured: runs.length,
      passed: results.filter((r) => r.ok).length,
      exact: results.filter((r) => r.exact).length,
      reasons,
    };
  }
  const complete = Object.values(engines).every(
    (e) => e.measured === FROZEN_RULES.positions_ms.length,
  );
  const eligible =
    complete &&
    Object.values(engines).every(
      (e) => e.passed >= FROZEN_RULES.minimum_positions,
    );
  return {
    attempt_id: attemptId,
    role_key: roleKey,
    form: record.form,
    voice: record.sid,
    wav_sha256: record.wav,
    pcmu_sha256: record.pcmu,
    reported_passed: Boolean(record.passed),
    complete,
    eligible,
    engines,
  };
}

function collectReservedPcmuHashes(triggerManifest, corpusManifest) {
  const reserved = new Map();
  for (const clip of triggerManifest?.clips ?? []) {
    if (clip?.pcmu?.sha256) {
      reserved.set(clip.pcmu.sha256, `trigger:${clip.case_id}/${clip.turn}`);
    }
  }
  for (const entry of corpusManifest?.utterances ?? []) {
    if (entry?.transcoded?.sha256) {
      reserved.set(
        entry.transcoded.sha256,
        `corpus:${entry.case_id}/${entry.turn_id}`,
      );
    }
  }
  return reserved;
}

/**
 * Validates that a proposed assignment of recordings to the 3 scoped roles:
 * - uses only the 3 scoped roles (no H11/C07/G08/G11/corpus bleed),
 * - matches each role's original text hash, purpose, and stage order,
 * - never swaps R06 requestFirst <-> requestSecond or impersonates with R03/main,
 * - never duplicates PCMU hashes or borrows reserved trigger/corpus recordings,
 * - meets 8/11 on both recognisers,
 * - and passes exact WAV/PCMU SHA-256 + transcode integrity when audio bytes are supplied.
 */
export function validateRoleAssignment({
  assignments,
  triggerManifest = JSON.parse(readFileSync(TRIGGER_MANIFEST_URL, "utf8")),
  corpusManifest = JSON.parse(readFileSync(CORPUS_MANIFEST_URL, "utf8")),
  readAudio,
}) {
  const errors = [];
  if (!Array.isArray(assignments) || assignments.length === 0) {
    return { ok: false, errors: ["assignments_empty"] };
  }
  const reserved = collectReservedPcmuHashes(triggerManifest, corpusManifest);
  const seenRoles = new Set();
  const seenPcmu = new Map();
  const byRole = new Map();

  for (const item of assignments) {
    const key = `${item?.case_id}/${item?.role}`;
    if (!SCOPED_ROLE_KEYS.includes(key)) {
      errors.push(`role_out_of_scope:${key}`);
      continue;
    }
    if (seenRoles.has(key)) {
      errors.push(`role_duplicated:${key}`);
      continue;
    }
    seenRoles.add(key);
    byRole.set(key, item);

    const spec = INTEGRATION_TRIGGER_ROLES[key];
    if (item.source_role_key && item.source_role_key !== key) {
      const otherSpec = INTEGRATION_TRIGGER_ROLES[item.source_role_key];
      errors.push(
        otherSpec && otherSpec.case_id === spec.case_id
          ? `role_swapped:${key}<-${item.source_role_key}`
          : `cross_case_impersonation:${key}<-${item.source_role_key}`,
      );
    }
    if (item.text_sha256 !== spec.text_sha256) {
      errors.push(`text_hash_mismatch:${key}`);
    }
    if (item.purpose !== undefined && item.purpose !== spec.purpose) {
      errors.push(`purpose_mismatch:${key}`);
    }
    if (item.stage !== undefined && item.stage !== spec.stage) {
      errors.push(`stage_mismatch:${key}`);
    }
    if (
      item.licence !== undefined &&
      item.licence !== SYNTHETIC_AUDIO_LICENSE
    ) {
      errors.push(`licence_invalid:${key}`);
    }
    if (
      item.transcode_profile !== undefined &&
      item.transcode_profile !== TRANSCODE_PROFILE.version
    ) {
      errors.push(`profile_invalid:${key}`);
    }

    if (item.turn_index !== undefined && item.turn_index !== spec.turn_index) {
      errors.push(`turn_index_mismatch:${key}`);
    }
    if (!/^[0-9a-f]{64}$/u.test(item.wav_sha256 ?? "")) {
      errors.push(`wav_hash_invalid:${key}`);
    }

    const pcmuSha = item.pcmu_sha256;
    if (!/^[0-9a-f]{64}$/u.test(pcmuSha ?? "")) {
      errors.push(`pcmu_hash_invalid:${key}`);
    } else {
      if (reserved.has(pcmuSha)) {
        errors.push(`reserved_audio_reused:${key}:${reserved.get(pcmuSha)}`);
      }
      if (seenPcmu.has(pcmuSha)) {
        errors.push(
          `duplicate_pcmu_across_roles:${key}:${seenPcmu.get(pcmuSha)}`,
        );
      } else {
        seenPcmu.set(pcmuSha, key);
      }
    }

    const listening = item.listening;
    if (
      !listening ||
      listening.paddings !== LISTENING_RULE.paddings ||
      LISTENING_RULE.recognisers.some(
        (name) =>
          !Number.isSafeInteger(listening[name]) ||
          listening[name] < LISTENING_RULE.required ||
          listening[name] > LISTENING_RULE.paddings,
      )
    ) {
      errors.push(`listening_ineligible:${key}`);
    }

    if (readAudio) {
      const audio = readAudio(item);
      if (!audio?.wav || !audio?.pcmu) {
        errors.push(`audio_missing:${key}`);
      } else {
        if (sha256(audio.wav) !== item.wav_sha256) {
          errors.push(`wav_hash_mismatch:${key}`);
        }
        if (sha256(audio.pcmu) !== item.pcmu_sha256) {
          errors.push(`pcmu_hash_mismatch:${key}`);
        }
        if (!audio.pcmu.length || audio.pcmu.length % PACKET_BYTES !== 0) {
          errors.push(`pcmu_truncated:${key}`);
        }
        try {
          if (!transcodeWavToPcmu(audio.wav).bytes.equals(audio.pcmu)) {
            errors.push(`transcode_mismatch:${key}`);
          }
        } catch {
          errors.push(`wav_invalid:${key}`);
        }
      }
    }
  }

  // Enforce VA-R06 turn ordering: requestFirst must precede requestSecond,
  // and requestSecond must require receipt_committed from the first booking.
  const first = byRole.get("VA-R06/requestFirst");
  const second = byRole.get("VA-R06/requestSecond");
  if (first && second) {
    const firstIdx =
      first.turn_index ??
      INTEGRATION_TRIGGER_ROLES["VA-R06/requestFirst"].turn_index;
    const secondIdx =
      second.turn_index ??
      INTEGRATION_TRIGGER_ROLES["VA-R06/requestSecond"].turn_index;
    if (!(firstIdx < secondIdx)) {
      errors.push("r06_turn_order_inverted");
    }
  }
  if (
    second &&
    second.after !== undefined &&
    !isDeepStrictEqual(second.after, ["receipt_committed"])
  ) {
    errors.push("r06_request_second_missing_receipt_committed_gate");
  }

  return { ok: errors.length === 0, errors };
}

/** Verifies current official TRIGGER_ROWS / cases-86 alignment and prepare() requirements. */
export async function checkPrepareRequirements({ audioRoot, env = {} } = {}) {
  const casesData = JSON.parse(readFileSync(CASES_86_URL, "utf8")).cases;
  const loader = await loadTriggers({ audioRoot, env });
  const r03 = await loader.prepare("VA-R03");
  const r06 = await loader.prepare("VA-R06");
  return {
    catalog_version: TRIGGER_CATALOG_VERSION,
    cases_86_r03_steps: casesData
      .find((c) => c.case_id === "VA-R03")
      .reproducible_inputs.turns_or_steps.map((s) => s.event_ref),
    cases_86_r06_steps: casesData
      .find((c) => c.case_id === "VA-R06")
      .reproducible_inputs.turns_or_steps.map((s) => s.event_ref),
    VA_R03: {
      missing: r03.missing,
      ready: r03.missing.length === 0,
      probes_status: r03.probes.every((p) => p.status === "not_run")
        ? "all_not_run"
        : "unexpected",
    },
    VA_R06: {
      missing: r06.missing,
      ready: r06.missing.length === 0,
      turn_order: r06.turns.map((t) => ({ role: t.role, after: t.after })),
      probes_status: r06.probes.every((p) => p.status === "not_run")
        ? "all_not_run"
        : "unexpected",
    },
  };
}

const lowestPassed = (attempt) =>
  Math.min(...Object.values(attempt.engines).map((e) => e.passed));
const totalPassed = (attempt) =>
  Object.values(attempt.engines).reduce((sum, e) => sum + e.passed, 0);
const heardTermShare = (attempt) => {
  const rows = Object.values(attempt.engines).flatMap((e) =>
    Object.values(e.heard_terms ?? {}).map((n) => [n, e.measured]),
  );
  const num = rows.reduce((s, [a]) => s + a, 0);
  const den = rows.reduce((s, [, b]) => s + b, 0);
  return den ? num / den : 0;
};
const sortAttempts = (a, b) =>
  lowestPassed(b) - lowestPassed(a) ||
  totalPassed(b) - totalPassed(a) ||
  Number(b.complete) - Number(a.complete) ||
  heardTermShare(b) - heardTermShare(a) ||
  a.attempt_id.localeCompare(b.attempt_id);

/** Builds the complete report for the 3 scoped roles without modifying any shared manifest. */
export function buildTriggerMaterialReport({
  records,
  priorRecords = [],
  triggerManifest = JSON.parse(readFileSync(TRIGGER_MANIFEST_URL, "utf8")),
  corpusManifest = JSON.parse(readFileSync(CORPUS_MANIFEST_URL, "utf8")),
  readAudio,
}) {
  const judged = records.map((record) => judgeTriggerRecord(record));
  const seenIds = new Set();
  const seenPcmu = new Set();
  const reserved = collectReservedPcmuHashes(triggerManifest, corpusManifest);
  for (const attempt of judged) {
    check(
      !seenIds.has(attempt.attempt_id),
      `attempt_id_duplicated:${attempt.attempt_id}`,
    );
    seenIds.add(attempt.attempt_id);
    check(
      !seenPcmu.has(attempt.pcmu_sha256),
      `pcmu_sha256_duplicated:${attempt.pcmu_sha256}`,
    );
    seenPcmu.add(attempt.pcmu_sha256);
    check(
      !reserved.has(attempt.pcmu_sha256),
      `reserved_audio_reused:${attempt.attempt_id}:${reserved.get(attempt.pcmu_sha256)}`,
    );
  }
  for (const attempt of judged.filter((a) => a.eligible)) {
    const audio = readAudio?.(attempt);
    check(audio, `eligible_audio_missing:${attempt.attempt_id}`);
    check(
      sha256(audio.wav) === attempt.wav_sha256 &&
        sha256(audio.pcmu) === attempt.pcmu_sha256 &&
        audio.pcmu.length > 0 &&
        audio.pcmu.length % PACKET_BYTES === 0 &&
        transcodeWavToPcmu(audio.wav).bytes.equals(audio.pcmu),
      `eligible_audio_mismatch:${attempt.attempt_id}`,
    );
  }

  const judgedPrior = priorRecords.map(({ id, record }) =>
    judgePriorDec29Record(record, id),
  );

  const roles = SCOPED_ROLE_KEYS.map((key) => {
    const spec = INTEGRATION_TRIGGER_ROLES[key];
    const attempts = judged.filter((a) => a.role_key === key);
    const adoptable = attempts.filter((a) => a.eligible).sort(sortAttempts);
    const closest = [...attempts].sort(sortAttempts)[0] ?? null;
    const prior = judgedPrior.filter((p) => p.role_key === key);
    const reasons = {};
    for (const attempt of attempts) {
      for (const engine of Object.values(attempt.engines)) {
        for (const [reason, count] of Object.entries(engine.reasons)) {
          reasons[reason] = (reasons[reason] ?? 0) + count;
        }
      }
    }
    const priorReasons = {};
    for (const item of prior) {
      for (const engine of Object.values(item.engines)) {
        for (const [reason, count] of Object.entries(engine.reasons)) {
          priorReasons[reason] = (priorReasons[reason] ?? 0) + count;
        }
      }
    }
    return {
      role_key: key,
      case_id: spec.case_id,
      role: spec.role,
      purpose: spec.purpose,
      stage: spec.stage,
      text_sha256: spec.text_sha256,
      criterion_sha256: criterionSha256(key),
      required_terms: [...spec.required_terms],
      status: adoptable.length ? "candidate_eligible" : "gap",
      attempts: attempts.length,
      complete_attempts: attempts.filter((a) => a.complete).length,
      adoptable: adoptable.map((a) => ({
        attempt_id: a.attempt_id,
        recipe: a.recipe,
        voice: a.voice,
        wav_sha256: a.wav_sha256,
        pcmu_sha256: a.pcmu_sha256,
        engines: a.engines,
        synthesis: a.synthesis,
      })),
      closest: closest
        ? {
            attempt_id: closest.attempt_id,
            recipe: closest.recipe,
            voice: closest.voice,
            complete: closest.complete,
            wav_sha256: closest.wav_sha256,
            pcmu_sha256: closest.pcmu_sha256,
            engines: closest.engines,
          }
        : null,
      reasons,
      prior_dec29: {
        attempts: prior.length,
        eligible: prior.filter((p) => p.eligible).length,
        reasons: priorReasons,
      },
    };
  });

  return {
    task_id: INTEGRATION_TRIGGER_TASK_ID,
    parent_task_id: INTEGRATION_PARENT_TASK_ID,
    evidence_kind: EVIDENCE_KIND,
    counts_as_d2_or_d3: false,
    formal_status: "not_run",
    registered_in_shared_manifest: false,
    summary: {
      roles: roles.length,
      candidate_eligible: roles.filter((r) => r.status === "candidate_eligible")
        .length,
      gap: roles.filter((r) => r.status === "gap").length,
      attempts: judged.length,
      prior_dec29_attempts: judgedPrior.length,
      prior_dec29_eligible: judgedPrior.filter((p) => p.eligible).length,
    },
    roles,
  };
}

async function readIfFile(url) {
  try {
    if (!(await lstat(url)).isFile()) return null;
    return await readFile(url);
  } catch {
    return null;
  }
}

async function main(args) {
  if (args[0] === "--describe") {
    const [, roleKey, recipe, voice] = args;
    console.log(
      JSON.stringify(describeTriggerAttempt(roleKey, recipe, Number(voice))),
    );
    return;
  }
  const { values } = parseArgs({
    args,
    options: {
      records: { type: "string" },
      prior: { type: "string" },
      out: { type: "string" },
      "require-eligible": { type: "boolean", default: false },
    },
  });
  check(
    values.records,
    "usage: integration-trigger-material.mjs --records <dir> [--prior <dec29_dir>] [--out <report.json>]",
  );

  const { readdirSync, writeFileSync } = await import("node:fs");
  const { join, resolve } = await import("node:path");

  const recordsDir = resolve(values.records);
  const recordFiles = readdirSync(recordsDir)
    .filter((name) => name.endsWith(".json"))
    .sort();
  const records = recordFiles.map((name) => {
    const rec = JSON.parse(readFileSync(join(recordsDir, name), "utf8"));
    check(`${rec.attempt_id}.json` === name, `record_name_invalid:${name}`);
    return rec;
  });

  const priorRecords = [];
  if (values.prior) {
    const priorDir = resolve(values.prior);
    for (const name of readdirSync(priorDir)
      .filter((n) => n.endsWith(".json"))
      .sort()) {
      priorRecords.push({
        id: name.replace(/\.json$/u, ""),
        record: JSON.parse(readFileSync(join(priorDir, name), "utf8")),
      });
    }
  }

  const triggerManifest = JSON.parse(
    readFileSync(TRIGGER_MANIFEST_URL, "utf8"),
  );
  const corpusManifest = JSON.parse(readFileSync(CORPUS_MANIFEST_URL, "utf8"));
  await validateCorpus(corpusManifest, {
    assetRoot: fileURLToPath(new URL(".", CORPUS_MANIFEST_URL)),
  });

  const audioMap = new Map();
  for (const rec of records) {
    const wav = await readIfFile(
      pathToFileURL(join(recordsDir, `${rec.attempt_id}.wav`)),
    );
    const pcmu = await readIfFile(
      pathToFileURL(join(recordsDir, `${rec.attempt_id}.ulaw`)),
    );
    if (wav && pcmu) audioMap.set(rec.attempt_id, { wav, pcmu });
  }

  const report = buildTriggerMaterialReport({
    records,
    priorRecords,
    triggerManifest,
    corpusManifest,
    readAudio: ({ attempt_id }) => audioMap.get(attempt_id),
  });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (values.out) writeFileSync(resolve(values.out), text, { flag: "wx" });
  for (const row of report.roles) {
    console.log(
      [
        row.role_key,
        row.status,
        row.adoptable[0]?.attempt_id ?? "-",
        `attempts=${row.attempts}`,
        row.closest
          ? Object.entries(row.closest.engines)
              .map(([n, e]) => `${n}=${e.passed}/${e.measured}`)
              .join(" ")
          : "none",
        Object.keys(row.reasons).sort().join(","),
      ].join("\t"),
    );
  }
  console.log(JSON.stringify(report.summary));
  if (values["require-eligible"] && report.summary.gap) process.exitCode = 2;
}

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
