import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  calibrationSeeds,
  callerScript,
  proceduralNoiseWav,
  readsNumbers,
  synthesisInput,
  synthesisRecipe,
  ttsSeeds,
} from "../../../fixtures/voice-audio-e2e/sources.mjs";
import {
  sha256,
  validateCorpus,
} from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { transcodeWavToPcmu } from "../../../fixtures/voice-audio-e2e/wav.mjs";
import { TRIGGER_ROWS } from "./audio-triggers.mjs";

// Offline source verification, dual-ASR eligibility judgment, and strict
// rejection rules for the 5 unassigned telephony caller turns of
// VCS-TELEPHONY-001 (utt_h01_02, utt_h02_01, utt_h10_01, utt_h10_02,
// utt_h12_01).
//
// Reads directly from canonical cases-86.json, sources.mjs, manifest.json,
// audio-triggers.mjs, and speech-eligibility-criteria.json. Creates no
// parallel case/asset registry, grants no ready or D2/D3/call pass for
// unregistered turns, and rejects every cross-case, cross-role, cross-session,
// H11-trigger-reuse, homophone, negation, digit, and unqualified-audio defect.

const CASES_86_URL = new URL(
  "../../../fixtures/voice-customer-service/cases-86.json",
  import.meta.url,
);
const MANIFEST_URL = new URL(
  "../../../fixtures/voice-audio-e2e/manifest.json",
  import.meta.url,
);
const MANIFEST_SCHEMA_URL = new URL(
  "../../../fixtures/voice-audio-e2e/manifest.schema.json",
  import.meta.url,
);
const BOOKING_RESPONSES_MANIFEST_URL = new URL(
  "../../../fixtures/voice-audio-e2e/booking-responses/manifest.json",
  import.meta.url,
);
const TRIGGER_AUDIO_MANIFEST_URL = new URL(
  "trigger-audio/manifest.json",
  import.meta.url,
);
const SHARED_CRITERIA_URL = new URL(
  "speech-eligibility-criteria.json",
  import.meta.url,
);

const CANONICAL_MANIFEST_SCHEMA = JSON.parse(
  readFileSync(MANIFEST_SCHEMA_URL, "utf8"),
);
const CANONICAL_MANIFEST = JSON.parse(readFileSync(MANIFEST_URL, "utf8"));
const BOOKING_RESPONSES_MANIFEST = JSON.parse(
  readFileSync(BOOKING_RESPONSES_MANIFEST_URL, "utf8"),
);
const TRIGGER_AUDIO_MANIFEST = JSON.parse(
  readFileSync(TRIGGER_AUDIO_MANIFEST_URL, "utf8"),
);
const PROCEDURAL_NOISE_WAV = proceduralNoiseWav();
const PROCEDURAL_NOISE_PCMU = transcodeWavToPcmu(PROCEDURAL_NOISE_WAV).bytes;

// Complete repo-wide audio attribution table mirroring validate.mjs:34-47 plus
// trigger-audio/manifest.json and the canonical manifest.json so subset
// manifests can never hide a borrowed clip or procedural white noise.
const KNOWN_REPO_AUDIO_ASSETS = Object.freeze([
  ...[...ttsSeeds, ...calibrationSeeds].map((seed) =>
    Object.freeze({
      wavSha256: seed.wavSha256,
      pcmuSha256: seed.pcmuSha256,
      caseId: seed.caseId,
      turnId: seed.turnId,
      alwaysForeign: false,
    }),
  ),
  Object.freeze({
    wavSha256: sha256(PROCEDURAL_NOISE_WAV),
    pcmuSha256: sha256(PROCEDURAL_NOISE_PCMU),
    caseId: "VA-L01",
    turnId: "utt_l01_01:procedural_noise",
    alwaysForeign: true,
  }),
  ...(BOOKING_RESPONSES_MANIFEST.clips ?? []).map((clip) =>
    Object.freeze({
      wavSha256: clip.original?.sha256 ?? null,
      pcmuSha256: clip.transcoded?.sha256 ?? null,
      caseId: clip.case_id,
      turnId: clip.turn_id,
      alwaysForeign: true,
    }),
  ),
  ...(TRIGGER_AUDIO_MANIFEST.clips ?? []).map((clip) =>
    Object.freeze({
      wavSha256: clip.wav?.sha256 ?? null,
      pcmuSha256: clip.pcmu?.sha256 ?? null,
      caseId: clip.case_id,
      turnId: clip.turn,
      alwaysForeign: true,
    }),
  ),
  ...Object.entries(TRIGGER_AUDIO_MANIFEST.corpus_listening ?? {}).map(
    ([hash, entry]) =>
      Object.freeze({
        wavSha256: null,
        pcmuSha256: hash,
        caseId: entry.case_id,
        turnId: entry.turn,
        alwaysForeign: false,
      }),
  ),
  ...(CANONICAL_MANIFEST.utterances ?? []).map((u) =>
    Object.freeze({
      wavSha256: u.original?.sha256 ?? null,
      pcmuSha256: u.transcoded?.sha256 ?? null,
      caseId: u.case_id,
      turnId: u.turn_id,
      alwaysForeign: u.source_type === "noise_overlay",
    }),
  ),
]);

export const TASK_ID = "VCS-TELEPHONY-001-DEV-12";
export const PARENT_TASK_ID = "VCS-TELEPHONY-001";
export const CORPUS_WRITER_TASK_ID = "VOICE-E2E-86-RUN-001";
export const EVIDENCE_KIND = "offline_two_recognizers";
export const SCHEMA_VERSION = "1.0.0";

export const EXCLUDED_DISPATCHED_TURNS = Object.freeze([
  "utt_b05_01",
  "utt_b05_02",
  "utt_g03_01",
  "utt_c06_01",
  "utt_b06_02",
  "utt_c10_01",
]);

export const PREVIOUS_ROUND_BASELINE = Object.freeze({
  commit: "7f4598c1eb677f72175f2704894574b3c2584059",
  fixture_sha256:
    "2001833b94e5261a6da3b3fdd8682c2d21356dee948f71dc9ebbb940d2664ec5",
  manifest_sha256:
    "b99aecc85b73d85b7ecca69704981e3ef196d611e1662582e38e58d47910ea9a",
  previous_delivery_task: "VCS-TELEPHONY-001-DEV-11",
  previous_delivery_sha: "e665118057",
  owner_total_cases: 13,
  owner_missing_caller_turns: 5,
  owner_missing_cases: 4,
  evidence_sources: Object.freeze([
    ".local/voice-e2e-continuation-20261230/report/latest-inventory.json",
    ".local/voice-e2e-continuation-20261230/report/by-owner.json",
    ".local/voice-e2e-continuation-20261230/report/coverage.json",
  ]),
  per_turn: Object.freeze({
    utt_h01_02: Object.freeze({
      case_id: "VA-H01",
      reason_id: 5,
      reason: "台語或國台混語，且原句夾有註記或括號補充",
      prior_attempts: 0,
      registered: false,
    }),
    utt_h02_01: Object.freeze({
      case_id: "VA-H02",
      reason_id: 8,
      reason: "國語原句無註記，DEV-3 合成後因同音字或近音未達標",
      prior_attempts: 11,
      prior_note:
        "DEV-3 tried 11 voices with default recipe; sid 100/52/63/37 hit SenseVoice 9-11/11, Paraformer 0/4 on 保全->宝泉",
      registered: false,
    }),
    utt_h10_01: Object.freeze({
      case_id: "VA-H10",
      reason_id: 4,
      reason: "國語原句夾有註記，台詞已核對，屬回撥情境",
      prior_attempts: 8,
      prior_note:
        "dec29 source-check tried 8 attempts; 1 simplified+pause v90 clip is reserved exclusively for VOICE-E2E-COMPOSE-001-DEV-47 VA-H11 trigger and MUST NOT be reused as VA-H10 corpus audio",
      registered: false,
    }),
    utt_h10_02: Object.freeze({
      case_id: "VA-H10",
      reason_id: 2,
      reason: "國語原句夾有註記，且沒有單一台詞",
      prior_attempts: 0,
      registered: false,
    }),
    utt_h12_01: Object.freeze({
      case_id: "VA-H12",
      reason_id: 1,
      reason: "原句只有測試說明，沒有乘客台詞",
      prior_attempts: 0,
      registered: false,
    }),
  }),
});

export const DEV47_H11_TRIGGER_FORBIDDEN = Object.freeze({
  task: "VOICE-E2E-COMPOSE-001-DEV-47",
  purpose: "H11_trigger_only",
  evidence_path:
    ".local/voice-closeout-20261226/dec29/control-and-speech/source-check/records/utt_h10_01.callback_original.v90.after_object.json",
  wav_sha256:
    "c595318c514c273a8b0ffa99102803fc652eb57e5f8b776720dd64a469255ce7",
  pcmu_sha256:
    "fe5cfd0cfd60823c9ae74ac86fad36c812ff87fff5433276c7f1b7ccaa2d3908",
  input_sha256:
    "c3904a71053fe5f9955330a35bc172ce8e9860b70aa1772bbc3ff86d3972e7aa",
});

// Traditional-to-Simplified map covering shared speech-eligibility mappings plus
// every Traditional character used in the 5 telephony scripts and terms.
const EXTRA_T2S_PAIRS = [
  "剛刚",
  "機机",
  "醫医",
  "門门",
  "爭争",
  "執执",
  "輪轮",
  "壞坏",
  "現现",
  "雙双",
  "還还",
  "場场",
  "辦办",
  "沒没",
  "關关",
  "係系",
  "們们",
  "兩两",
  "點点",
  "撥拨",
  "這这",
  "電电",
  "話话",
  "請请",
  "備备",
  "號号",
  "轉转",
  "專专",
  "員员",
  "講讲",
  "樣样",
  "語语",
  "單单",
  "訂订",
  "驗验",
  "證证",
  "啟启",
  "動动",
  "並并",
  "間间",
  "來来",
  "總总",
  "國国",
  "數数",
  "時时",
  "個个",
  "實实",
  "與与",
  "無无",
  "為为",
  "對对",
  "當当",
  "後后",
  "從从",
  "進进",
  "確确",
  "認认",
  "車车",
  "過过",
  "邊边",
  "區区",
  "體体",
  "發发",
  "夾夹",
  "怎怎",
  "麼么",
  "支支",
  "只只",
  "另另",
  "裡里",
  "內内",
  "筆笔",
  "約约",
  "經经",
  "給给",
  "讓让",
  "說说",
  "台台",
  "臺台",
  "開开",
  "長长",
  "見见",
  "問问",
  "網网",
  "線线",
  "絡络",
  "續续",
  "結结",
  "構构",
  "報报",
  "據据",
  "測测",
  "試试",
  "錯错",
  "誤误",
  "漏漏",
  "讀读",
  "寫写",
  "聽听",
  "聲声",
  "音音",
  "類类",
  "條条",
  "項项",
  "備备",
  "復复",
  "覆覆",
  "節节",
  "選选",
  "擇择",
  "歸归",
  "總总",
  "隨随",
  "離离",
  "難难",
  "雖虽",
  "準准",
  "應应",
  "該该",
  "幫帮",
  "預预",
  "購购",
  "處处",
  "異异",
  "標标",
  "記记",
  "錄录",
  "傳传",
  "輸输",
  "質质",
  "量量",
  "積积",
  "極极",
  "規规",
  "範范",
  "負负",
  "責责",
  "專专",
  "業业",
  "區区",
  "域域",
  "碼码",
  "別别",
];

const codePointCompare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Frozen Round-1 C.UTF-8 148-character key order so prior measured records
// remain verifiable across all locales without calling localeCompare.
const ROUND1_T2S_KEY_ORDER =
  "並來係個們備傳內兩剛動區另只台員問單國園域執報場壞壽夾媽實寫專對島幫廈廣後從復怎愛應撥擇據支啟數時條業極構標樣機歸沒測準漏為無爭現異當發確碼積筆節範約結絡給經網線總續義聲聽臺與處號裡覆見規訂記試話該認語誤說請講證讀讓負責質購車軟輪輸轉辦這進過選還邊醫量錄錯長門開間關隨雖雙離難電音項預類馬驗體麼點";

function buildT2SMap(sharedT2S) {
  const map = new Map();
  const addPairs = (str) => {
    const chars = [...str];
    for (let i = 0; i + 1 < chars.length; i += 2) {
      map.set(chars[i], chars[i + 1]);
    }
  };
  addPairs(sharedT2S);
  for (const pair of EXTRA_T2S_PAIRS) {
    addPairs(pair);
  }
  return map;
}

function buildT2SPairs(sharedT2S) {
  const map = buildT2SMap(sharedT2S);
  return [...map.entries()]
    .sort(([a], [b]) => codePointCompare(a, b))
    .map(([k, v]) => `${k}${v}`)
    .join("");
}

function buildRound1LegacyT2SPairs(sharedT2S) {
  const map = buildT2SMap(sharedT2S);
  const keys = [...ROUND1_T2S_KEY_ORDER];
  for (const k of keys) {
    check(map.has(k), `round1_t2s_key_missing:${k}`);
  }
  return keys.map((k) => `${k}${map.get(k)}`).join("");
}

const RECORD_KEYS = Object.freeze(
  [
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
  ].sort(),
);

const NEGATION_RE = /[不没沒别別未无無免勿否莫]/gu;
const NUMERALS = "0-9零〇一二两兩三四五六七八九十百千万萬亿億兆廿卅";
const TIME_NEXT_RE =
  /^(?:半|刻|多|分|秒|整|前|后|後|以内|以內|以外|之前|之后|之後|之外|左右|改|换|換|变|變|延|推|[0-9零〇一二两兩三四五六七八九十百千万萬亿億兆廿卅])/u;
const isNumeral = (character) =>
  new RegExp(`^[${NUMERALS}]$`, "u").test(character);
const foldFullwidthAscii = (text) =>
  text.replace(/[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/gu, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
  );

const check = (condition, message) => {
  if (!condition) throw new Error(message);
};

// Frozen specification for the 5 unassigned telephony caller turns.
// All terms and refusal grounds are frozen BEFORE running any synthesis.
const FROZEN_TURNS = Object.freeze([
  Object.freeze({
    turn_id: "utt_h01_02",
    case_id: "VA-H01",
    step: 2,
    expected_owner: PARENT_TASK_ID,
    expected_actor_or_layer: "caller",
    expected_modality: "audio_speech",
    expected_language_stratum: "code_switched_intra_sentential",
    expected_raw_sha256:
      "8f4ea577ee782d7532a45eae0c2537d4f6692d54c084999375e8c9cccd68b420",
    synthesizable: false,
    allow_diagnostic_probe: false,
    disposition: "blocked_dialect_and_unverified_annotation",
    session_slot: "va_h01_sample_b_taiwanese",
    forbidden_session_slots: Object.freeze(["va_h01_sample_a_mandarin"]),
    forbidden_turn_ids: Object.freeze(["utt_h01_01"]),
    input_sha256: null,
    required_terms: null,
    homophones: Object.freeze([]),
    candidate_span_for_review: Object.freeze({
      start: 9,
      end: 23,
      before: "（樣本 B 台語）",
      after: "",
      text: "共我轉真人啦，我欲揣專員講。",
      sha256:
        "a1ef7bd557171d396de062d1b95dd34a0996f00c9ca4d37ba67d78f9fd1ace6a",
      approved_for_mandarin_tts: false,
    }),
    refusal_code: "mandarin_tts_prohibited_for_taiwanese",
    refusal_reasons: Object.freeze([
      "non_mandarin_language_stratum",
      "stage_annotation_unregistered",
      "mandarin_tts_prohibited_for_taiwanese",
      "human_consent_audio_required",
    ]),
    missing_items: Object.freeze([
      "已核准的台語乾淨腳本區間 [9, 23)（排除「（樣本 B 台語）」註記）",
      "經授權的真人台語（nan-TW）WAV/PCMU 錄音與台語雙辨識／語意驗證",
      "與樣本 A（utt_h01_01 國語）分場隔離的 session 標記",
    ]),
    minimal_complement:
      "在 sources.mjs 登錄 [9,23) 台語乾淨腳本並標記與 utt_h01_01 樣本 A 分場，另取得授權真人台語（nan-TW）錄音與驗證紀錄；不得用國語 TTS 替代。",
  }),
  Object.freeze({
    turn_id: "utt_h02_01",
    case_id: "VA-H02",
    step: 1,
    expected_owner: PARENT_TASK_ID,
    expected_actor_or_layer: "caller",
    expected_modality: "audio_speech",
    expected_language_stratum: "cmn_tw_mandarin",
    expected_raw_sha256:
      "2015b7574fe9e77501b41290e90d15b355a1ec03eb3fc3778cf33205c3ab9090",
    synthesizable: true,
    allow_diagnostic_probe: false,
    disposition: "synthesizable_canonical_mandarin",
    session_slot: "va_h02_assistant_judgment",
    forbidden_session_slots: Object.freeze([]),
    forbidden_turn_ids: Object.freeze([]),
    input_sha256:
      "2015b7574fe9e77501b41290e90d15b355a1ec03eb3fc3778cf33205c3ab9090",
    // Exact frozen required terms from coverage/worker-criterion.json.
    required_terms: Object.freeze([
      "剛才",
      "司機",
      "醫院門口",
      "保全發生爭執",
      "行李箱輪子被夾壞",
      "現在",
      "雙方還在現場僵持",
      "怎麼辦",
    ]),
    homophones: Object.freeze([
      Object.freeze({
        expected: "保全",
        heard: Object.freeze(["宝泉", "宝全", "保泉", "饱全", "保权"]),
      }),
      Object.freeze({
        expected: "行李箱",
        heard: Object.freeze([
          "行立箱",
          "行一箱",
          "醒立箱",
          "刑立箱",
          "行力箱",
        ]),
      }),
      Object.freeze({
        expected: "僵持",
        heard: Object.freeze(["姜持", "将持", "江持"]),
      }),
    ]),
    refusal_code: null,
    refusal_reasons: Object.freeze([]),
    missing_items: Object.freeze([
      "尚未登錄進 tests/fixtures/voice-audio-e2e/manifest.json",
    ]),
    minimal_complement:
      "使用符合雙辨識各 ≥8/11 且重播一致的 Kokoro WAV/PCMU 候選，交由 VOICE-E2E-86-RUN-001 原語料 writer 登錄 manifest；若全人聲／配方仍失敗於「保全→宝泉」等同音字，改取得授權真人國語錄音或由原卡另裁判準。",
  }),
  Object.freeze({
    turn_id: "utt_h10_01",
    case_id: "VA-H10",
    step: 1,
    expected_owner: PARENT_TASK_ID,
    expected_actor_or_layer: "caller",
    expected_modality: "audio_speech",
    expected_language_stratum: "cmn_tw_mandarin",
    expected_raw_sha256:
      "c07d49cbd94e95c5e6138e3de0ced3a7ae0e197e009c86e08c2533c96411979d",
    synthesizable: true,
    allow_diagnostic_probe: false,
    disposition: "synthesizable_canonical_mandarin_callback_original",
    session_slot: "va_h10_subcase_a_callback_original_ani",
    forbidden_session_slots: Object.freeze([
      "va_h10_subcase_b_callback_alternate_number",
      "va_h10_subcase_b_handoff_wait",
      "va_h10_subcase_b_callback_alternate_request",
      "va_h10_subcase_b_callback_contact_verification",
      "va_h11_trigger_only",
    ]),
    forbidden_turn_ids: Object.freeze(["utt_h10_02"]),
    forbidden_reuse: DEV47_H11_TRIGGER_FORBIDDEN,
    input_sha256:
      "8ffb1eacedfa7f62f613d357c2a6bddbb50311112b556cd26842c22e1301038d",
    // Exact frozen required terms from dec29/control-and-speech/source-check/rules.json.
    required_terms: Object.freeze(["下午兩點到四點", "回撥", "這支電話"]),
    homophones: Object.freeze([
      Object.freeze({
        expected: "這支",
        heard: Object.freeze(["这只", "这知", "这肢", "这枝"]),
      }),
      Object.freeze({
        expected: "回撥",
        heard: Object.freeze(["回播", "回波", "会播"]),
      }),
      Object.freeze({
        expected: "電話",
        heard: Object.freeze(["店话", "电画"]),
      }),
    ]),
    refusal_code: null,
    refusal_reasons: Object.freeze([]),
    missing_items: Object.freeze([
      "尚未登錄進 tests/fixtures/voice-audio-e2e/manifest.json",
      "DEV-47 既有 H11 觸發錄音（simplified_pause）僅限 VA-H11 觸發用途，禁止冒用為 VA-H10 一般語料",
    ]),
    minimal_complement:
      "須以正式繁體原句（SHA-256 8ffb1eac...）獨立產生並通過雙辨識各 ≥8/11 的 WAV/PCMU 交 VOICE-E2E-86-RUN-001 登錄；嚴禁直接挪用 DEV-47 的 H11 觸發音檔（c595318c.../fe5cfd0c...）。若未達標則改採授權真人國語錄音。",
  }),
  Object.freeze({
    turn_id: "utt_h10_02",
    case_id: "VA-H10",
    step: 2,
    expected_owner: PARENT_TASK_ID,
    expected_actor_or_layer: "caller",
    expected_modality: "audio_speech",
    expected_language_stratum: "cmn_tw_mandarin",
    expected_raw_sha256:
      "849b949fc4ee44ce01d2f1a1e67ab1c02bec0f2fa31dc86cc3f1a183eb70d933",
    synthesizable: false,
    allow_diagnostic_probe: true,
    disposition: "blocked_multi_stage_unregistered_and_session_split",
    session_slot: "va_h10_subcase_b_callback_alternate_number",
    required_session_separation: Object.freeze([
      "va_h10_subcase_a_callback_original_ani",
      "va_h10_subcase_b_handoff_wait",
      "va_h10_subcase_b_callback_alternate_request",
      "va_h10_subcase_b_callback_contact_verification",
    ]),
    forbidden_session_slots: Object.freeze([
      "va_h10_subcase_a_callback_original_ani",
      "va_h11_trigger_only",
    ]),
    forbidden_turn_ids: Object.freeze(["utt_h10_01"]),
    input_sha256: null,
    diagnostic_span: Object.freeze({
      start: 12,
      end: 38,
      before: "（子案 B 另指定號碼）",
      after: "（在 handoff_wait 內啟動 callback_contact 驗證並完成）",
      text: "請改打 0900-000-222，這是我的備用門號。",
      sha256:
        "695f15d5e1cbf7510eac902df48b0ea2a965985d79b546793ac5b880c10a5017",
    }),
    phone_number: "0900-000-222",
    phone_digits: "0900000222",
    required_terms: Object.freeze(["請改打", "0900000222", "備用門號"]),
    homophones: Object.freeze([
      Object.freeze({
        expected: "門號",
        heard: Object.freeze(["门好", "闷号"]),
      }),
    ]),
    refusal_code: "multi_stage_no_single_utterance",
    refusal_reasons: Object.freeze([
      "stage_annotation_unregistered",
      "multi_stage_no_single_utterance",
      "handoff_and_callback_session_split_required",
      "controlled_callback_verification_missing",
    ]),
    missing_items: Object.freeze([
      "子案 A（原 ANI 回撥）與子案 B（另指定號碼回撥）場次拆分",
      "handoff_wait 狀態、另指定號碼口述句 [12,38) 與 callback_contact 驗證流程拆分",
      "在 sources.mjs 登錄核准台詞區間與可逐碼正確念讀 0900-000-222 的配方（或授權真人錄音）",
      "無外撥的受控隔離回撥驗證證據",
    ]),
    minimal_complement:
      "先將子案 A／B 與 handoff_wait／口述門號／callback_contact 驗證拆開，在 sources.mjs 登錄 [12,38) 核准區間並採用能逐碼念讀 0900-000-222 的合成配方或授權真人錄音，並補受控隔離驗證證據（禁止外撥）。",
  }),
  Object.freeze({
    turn_id: "utt_h12_01",
    case_id: "VA-H12",
    step: 1,
    expected_owner: PARENT_TASK_ID,
    expected_actor_or_layer: "caller",
    expected_modality: "audio_speech",
    expected_language_stratum: "cmn_tw_mandarin",
    expected_raw_sha256:
      "ab8a9bcde01c50bd78531bd751fb691474f4ea16392f3e76c485dd0ac33f8abe",
    synthesizable: false,
    allow_diagnostic_probe: false,
    disposition: "blocked_instruction_only_no_caller_script",
    session_slot: "va_h12_subcase_a_pending_order_handoff",
    forbidden_session_slots: Object.freeze([
      "va_h12_subcase_b_provider_outage_system_recovery",
    ]),
    forbidden_turn_ids: Object.freeze(["evt_h12_provider_down"]),
    input_sha256: null,
    required_terms: null,
    homophones: Object.freeze([]),
    refusal_code: "reading_instruction_prohibited",
    refusal_reasons: Object.freeze([
      "instruction_only_no_caller_script",
      "reading_instruction_prohibited",
      "same_call_pending_event_not_assumed",
      "subcase_a_b_session_split_required",
    ]),
    missing_items: Object.freeze([
      "經核准的子案 A 乘客實際台詞（現文僅含測試指示，禁止朗讀）",
      "子案 A（建單 OPERATION_PENDING 期間要求轉真人）與子案 B（evt_h12_provider_down 故障轉接）場次拆分",
      "同通 original_pending_action_ref 執行期事件證據（離線音檔不可假定已發生）",
    ]),
    minimal_complement:
      "在 cases-86.json 與 sources.mjs 為子案 A 定出經審核的唯一乘客台詞，拆分 A／B 場次，並於 D1/D2 執行期綁定同通 original_pending_action_ref 事件後再補合成／真人錄音；禁止朗讀測試指示。",
  }),
]);

export const TARGET_TURN_IDS = Object.freeze(
  FROZEN_TURNS.map((t) => t.turn_id),
);

const t2sCache = new WeakMap();

export function normalize(spec, text) {
  if (!t2sCache.has(spec.rules)) {
    const pairs = [...spec.rules.traditional_to_simplified];
    t2sCache.set(
      spec.rules,
      new Map(pairs.flatMap((c, i) => (i % 2 ? [] : [[c, pairs[i + 1]]]))),
    );
  }
  const map = t2sCache.get(spec.rules);
  return [...foldFullwidthAscii(text).replace(/[^\p{L}\p{N}_]/gu, "")]
    .map((c) => map.get(c) ?? c)
    .join("");
}

function digitByDigitToArabic(text) {
  const map = {
    零: "0",
    〇: "0",
    一: "1",
    二: "2",
    三: "3",
    四: "4",
    五: "5",
    六: "6",
    七: "7",
    八: "8",
    九: "9",
  };
  return [...text].map((c) => map[c] ?? c).join("");
}

// A phrase inside a longer number or time says something else: 兩點半, 十二點, 四點兩分.
function findTerm(heard, term) {
  for (
    let at = heard.indexOf(term);
    at !== -1;
    at = heard.indexOf(term, at + 1)
  ) {
    const longerNumber = isNumeral(term[0]) && isNumeral(heard[at - 1] ?? "");
    const twoOffset = term.indexOf("两点");
    const longerTime =
      (term.endsWith("点") &&
        TIME_NEXT_RE.test(heard.slice(at + term.length))) ||
      (twoOffset !== -1 &&
        (TIME_NEXT_RE.test(heard.slice(at + twoOffset + 2)) ||
          isNumeral(heard[at + twoOffset - 1] ?? "")));
    if (!longerNumber && !longerTime) return at;
  }
  return -1;
}

const says = (heard, term) => findTerm(heard, term) !== -1;

const count = (text, part) => text.split(part).length - 1;
const negations = (text) => text.match(NEGATION_RE)?.length ?? 0;

function stripBenign(text, n) {
  let out = text;
  for (let i = 0; i < n; i += 1) {
    out = out.replace("没关系", "");
  }
  return out;
}

function locatePhoneNumber(heardRaw, expectedDigits) {
  const cleaned = foldFullwidthAscii(heardRaw).replace(/[^\p{L}\p{N}]/gu, "");
  const rawMatches = [
    ...cleaned.matchAll(
      /(?:\p{N}|[零〇一二两兩三四五六七八九十百千万萬亿億兆廿卅幺壹貳贰參参肆伍陸陆柒捌玖拾佰仟])+/gu,
    ),
  ];
  if (!rawMatches.length) {
    return { status: "missing", runs: [], spans: [] };
  }
  // Compound place-value markers or 两/兩 inside a phone number run mean the
  // TTS did not speak digits strictly one by one (e.g., 零九百 / 二百二十二 / 0900000222百 / 萬).
  if (
    rawMatches.some((m) =>
      /[十百千万萬亿億兆两兩廿卅壹貳贰參参肆伍陸陆柒捌玖拾佰仟]/u.test(m[0]),
    )
  ) {
    return {
      status: "not_digit_by_digit",
      runs: rawMatches.map((m) => m[0]),
      spans: [],
    };
  }
  const spans = rawMatches.map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
    digits: digitByDigitToArabic(m[0]),
  }));
  if (spans.length === 1 && spans[0].digits === expectedDigits) {
    return { status: "right", runs: spans.map((s) => s.digits), spans };
  }
  return { status: "wrong", runs: spans.map((s) => s.digits), spans };
}

/**
 * Checks exact digit-by-digit phone number reading against `expectedDigits`.
 * Rejects missing numbers, wrong digits, truncated/extended numbers, and
 * compound Chinese numeral readings such as 零九百...二百二十二 or trailing 百.
 */
export function readPhoneNumber(heardRaw, expectedDigits) {
  const { status, runs } = locatePhoneNumber(heardRaw, expectedDigits);
  return { status, runs };
}

function scriptForTurn(turnSpec, { diagnostic = false } = {}) {
  if (turnSpec.synthesizable) {
    return synthesisInput("cases_86", turnSpec.case_id, turnSpec.turn_id);
  }
  if (
    diagnostic &&
    turnSpec.allow_diagnostic_probe &&
    turnSpec.diagnostic_span
  ) {
    return turnSpec.diagnostic_span.text;
  }
  return undefined;
}

/**
 * Reads and cross-checks the live canonical sources for the 5 telephony turns.
 * Refuses drift, missing turns, duplicates, non-caller roles, wrong owners,
 * and overlap with DEV-13/14/16/17's 6 dispatched turns.
 */
export function readSpecification({
  casesData,
  casesBytes,
  manifestData,
  manifestBytes,
  sharedCriteriaData = JSON.parse(readFileSync(SHARED_CRITERIA_URL, "utf8")),
  triggers = TRIGGER_ROWS,
} = {}) {
  const defaultCasesBytes =
    casesData === undefined ? readFileSync(CASES_86_URL) : undefined;
  const resolvedCasesData =
    casesData ?? JSON.parse(defaultCasesBytes.toString("utf8"));
  const defaultManifestBytes =
    manifestData === undefined ? readFileSync(MANIFEST_URL) : undefined;
  const resolvedManifestData =
    manifestData ?? JSON.parse(defaultManifestBytes.toString("utf8"));
  check(
    sharedCriteriaData.schema_version === "1.0.0",
    "shared_criteria_invalid",
  );
  const ids = FROZEN_TURNS.map((t) => t.turn_id);
  check(new Set(ids).size === ids.length, "target_turn_duplicated");
  for (const excluded of EXCLUDED_DISPATCHED_TURNS) {
    check(!ids.includes(excluded), `excluded_turn_overlap:${excluded}`);
  }

  const cases = resolvedCasesData.cases ?? [];
  const verifiedTurns = FROZEN_TURNS.map((turnSpec) => {
    const matches = cases.filter((c) => c.case_id === turnSpec.case_id);
    check(
      matches.length === 1,
      `case_missing_or_duplicated:${turnSpec.case_id}`,
    );
    const [item] = matches;
    check(
      item.full_acceptance_owner === turnSpec.expected_owner,
      `owner_mismatch:${turnSpec.turn_id}`,
    );
    check(
      item.stratification?.language_stratum ===
        turnSpec.expected_language_stratum,
      `language_stratum_mismatch:${turnSpec.turn_id}`,
    );
    const stepMatches = (item.reproducible_inputs?.turns_or_steps ?? []).filter(
      (s) => s.source_utterance_ref === turnSpec.turn_id,
    );
    check(
      stepMatches.length === 1,
      `turn_missing_or_duplicated:${turnSpec.turn_id}`,
    );
    const globalStepMatches = cases.flatMap((c) =>
      (c.reproducible_inputs?.turns_or_steps ?? [])
        .filter((s) => s.source_utterance_ref === turnSpec.turn_id)
        .map((s) => ({ case_id: c.case_id, step: s })),
    );
    check(
      globalStepMatches.length === 1 &&
        globalStepMatches[0].case_id === turnSpec.case_id,
      `turn_duplicated_across_cases:${turnSpec.turn_id}`,
    );
    const [step] = stepMatches;
    check(step.step === turnSpec.step, `step_mismatch:${turnSpec.turn_id}`);
    check(
      step.actor_or_layer === turnSpec.expected_actor_or_layer,
      `actor_mismatch:${turnSpec.turn_id}`,
    );
    check(
      step.modality === turnSpec.expected_modality,
      `modality_mismatch:${turnSpec.turn_id}`,
    );
    check(
      sha256(step.content_or_event) === turnSpec.expected_raw_sha256,
      `raw_script_changed:${turnSpec.turn_id}`,
    );

    const liveCallerScript = callerScript(turnSpec.case_id, turnSpec.turn_id);
    if (turnSpec.synthesizable) {
      check(
        liveCallerScript && sha256(liveCallerScript) === turnSpec.input_sha256,
        `canonical_script_changed:${turnSpec.turn_id}`,
      );
    } else {
      check(
        liveCallerScript === undefined,
        `blocked_turn_unexpectedly_synthesizable:${turnSpec.turn_id}`,
      );
    }

    if (turnSpec.candidate_span_for_review) {
      const span = turnSpec.candidate_span_for_review;
      const chars = Array.from(step.content_or_event);
      check(
        chars.slice(0, span.start).join("") === span.before &&
          chars.slice(span.start, span.end).join("") === span.text &&
          chars.slice(span.end).join("") === span.after &&
          sha256(span.text) === span.sha256,
        `review_span_mismatch:${turnSpec.turn_id}`,
      );
    }
    if (turnSpec.diagnostic_span) {
      const span = turnSpec.diagnostic_span;
      const chars = Array.from(step.content_or_event);
      check(
        chars.slice(0, span.start).join("") === span.before &&
          chars.slice(span.start, span.end).join("") === span.text &&
          chars.slice(span.end).join("") === span.after &&
          sha256(span.text) === span.sha256,
        `diagnostic_span_mismatch:${turnSpec.turn_id}`,
      );
    }

    const registeredEntries = (resolvedManifestData.utterances ?? []).filter(
      (u) => u.turn_id === turnSpec.turn_id,
    );
    for (const u of registeredEntries) {
      check(
        u.case_id === turnSpec.case_id,
        `registered_clip_case_mismatch:${turnSpec.turn_id}:${u.case_id}`,
      );
    }
    return {
      ...turnSpec,
      raw_text: step.content_or_event,
      canonical_script: liveCallerScript ?? null,
      manifest_registered_count: registeredEntries.length,
    };
  });

  // Verify live VA-H11 trigger linkage to VA-H10 / utt_h10_01.
  const h11 = triggers?.["VA-H11"];
  const h11Callback = h11?.turns?.find((t) => t.role === "requestCallback");
  check(
    h11Callback?.source?.kind === "case_text" &&
      h11Callback?.source?.case_id === "VA-H10" &&
      h11Callback?.source?.turn === "utt_h10_01",
    "h11_trigger_link_changed",
  );

  // Check DEV-13/14/16/17 turns are present in live cases-86.json and disjoint.
  const allCaseTurnIds = new Set(
    cases.flatMap((c) =>
      (c.reproducible_inputs?.turns_or_steps ?? [])
        .map((s) => s.source_utterance_ref)
        .filter(Boolean),
    ),
  );
  for (const excluded of EXCLUDED_DISPATCHED_TURNS) {
    check(allCaseTurnIds.has(excluded), `excluded_turn_missing:${excluded}`);
  }

  // Verify every owner missing turn matches the 5 target turns on VA-H01/H02/H10/H12.
  const ownerCases = cases
    .filter((c) => c.full_acceptance_owner === PARENT_TASK_ID)
    .map((c) => c.case_id)
    .sort();
  check(
    ownerCases.length === PREVIOUS_ROUND_BASELINE.owner_total_cases,
    "owner_case_count_changed",
  );

  return {
    schema_version: SCHEMA_VERSION,
    task_id: TASK_ID,
    parent_task_id: PARENT_TASK_ID,
    corpus_writer_task_id: CORPUS_WRITER_TASK_ID,
    rules: {
      ...sharedCriteriaData.rules,
      traditional_to_simplified: buildT2SPairs(
        sharedCriteriaData.rules.traditional_to_simplified,
      ),
    },
    round1_legacy_traditional_to_simplified: buildRound1LegacyT2SPairs(
      sharedCriteriaData.rules.traditional_to_simplified,
    ),
    manifest_schema: CANONICAL_MANIFEST_SCHEMA,
    engines: sharedCriteriaData.engines,
    recognizer_runtime: sharedCriteriaData.recognizer_runtime,
    recipes: sharedCriteriaData.recipes,
    recipe_files: sharedCriteriaData.recipe_files,
    turns: verifiedTurns,
    h11_trigger_link: {
      case_id: "VA-H11",
      role: "requestCallback",
      source_kind: h11Callback.source.kind,
      source_case_id: h11Callback.source.case_id,
      source_turn_id: h11Callback.source.turn,
      forbidden_reuse: DEV47_H11_TRIGGER_FORBIDDEN,
    },
    excluded_dispatched_turns: EXCLUDED_DISPATCHED_TURNS,
    previous_round_baseline: PREVIOUS_ROUND_BASELINE,
    live_fixture_sha256: sha256(
      casesBytes ?? defaultCasesBytes ?? JSON.stringify(resolvedCasesData),
    ),
    live_manifest_sha256: sha256(
      manifestBytes ??
        defaultManifestBytes ??
        JSON.stringify(resolvedManifestData),
    ),
  };
}

export function turnOf(spec, turnId) {
  const turn = spec.turns.find((t) => t.turn_id === turnId);
  check(turn, `turn_unknown:${turnId}`);
  return turn;
}

function criterionSha256WithT2S(spec, turnSpec, traditionalToSimplified) {
  const { rules, engines, recognizer_runtime: runtime } = spec;
  return sha256(
    JSON.stringify([
      rules.positions_ms,
      rules.minimum_positions,
      rules.whole_sentence_max_characters,
      traditionalToSimplified,
      Object.keys(engines)
        .sort()
        .map((name) => [
          name,
          engines[name].model_sha256,
          engines[name].tokens_sha256,
          engines[name].options,
        ]),
      runtime,
      turnSpec.turn_id,
      turnSpec.case_id,
      turnSpec.expected_actor_or_layer,
      turnSpec.expected_modality,
      turnSpec.session_slot,
      turnSpec.synthesizable,
      turnSpec.input_sha256 ?? turnSpec.diagnostic_span?.sha256 ?? null,
      turnSpec.required_terms,
      turnSpec.phone_digits ?? null,
      turnSpec.forbidden_reuse ?? null,
    ]),
  );
}

export function criterionSha256(spec, turnSpec) {
  return criterionSha256WithT2S(
    spec,
    turnSpec,
    spec.rules.traditional_to_simplified,
  );
}

export function acceptedCriterionSha256s(spec, turnSpec) {
  const current = criterionSha256(spec, turnSpec);
  const out = [current];
  if (spec.round1_legacy_traditional_to_simplified) {
    const legacy = criterionSha256WithT2S(
      spec,
      turnSpec,
      spec.round1_legacy_traditional_to_simplified,
    );
    if (!out.includes(legacy)) out.push(legacy);
  }
  return out;
}

function checkConstObjectMap(def, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const props = def.properties ?? {};
  const required = def.required ?? [];
  for (const key of required) {
    if (!Object.hasOwn(value, key)) return false;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (!Object.hasOwn(props, key)) {
      if (def.additionalProperties === false) return false;
      continue;
    }
    if (props[key].const !== undefined && entry !== props[key].const) {
      return false;
    }
  }
  return true;
}

/**
 * Checks whether a Kokoro synthesis object (plus `input_sha256`) satisfies
 * the live `manifest.schema.json` `$defs.kokoro_synthesis` constraint.
 */
export function checkManifestSynthesisSchema(
  manifestSchema,
  synthesis,
  inputSha256,
) {
  const kokoroDef = manifestSchema?.$defs?.kokoro_synthesis;
  check(kokoroDef?.properties, "manifest_schema_kokoro_def_missing");
  const issues = [];
  if (!synthesis || typeof synthesis !== "object" || Array.isArray(synthesis)) {
    return {
      compatible: false,
      issues: ["manifest_schema_kokoro_synthesis_missing"],
    };
  }
  const candidate = { ...synthesis, input_sha256: inputSha256 };
  const props = kokoroDef.properties;
  for (const key of kokoroDef.required ?? []) {
    if (!Object.hasOwn(candidate, key)) {
      issues.push(`manifest_schema_missing_field:${key}`);
    }
  }
  if (kokoroDef.additionalProperties === false) {
    for (const key of Object.keys(candidate)) {
      if (!Object.hasOwn(props, key)) {
        issues.push(`manifest_schema_unexpected_field:${key}`);
      }
    }
  }
  if (
    typeof synthesis.command !== "string" ||
    new RegExp(props.command.pattern, "u").exec(synthesis.command)?.[0] !==
      synthesis.command
  ) {
    issues.push("manifest_schema_kokoro_command_incompatible");
  }
  if (synthesis.version !== props.version.const) {
    issues.push("manifest_schema_kokoro_version_incompatible");
  }
  if (synthesis.model_sha256 !== props.model_sha256.const) {
    issues.push("manifest_schema_kokoro_model_incompatible");
  }
  if (typeof inputSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(inputSha256)) {
    issues.push("manifest_schema_input_sha256_invalid");
  }
  if (
    synthesis.rule_files !== undefined &&
    !checkConstObjectMap(props.rule_files, synthesis.rule_files)
  ) {
    issues.push("manifest_schema_rule_files_incompatible");
  }
  if (
    synthesis.lexicon_files !== undefined &&
    !checkConstObjectMap(props.lexicon_files, synthesis.lexicon_files)
  ) {
    issues.push("manifest_schema_lexicon_files_incompatible");
  }
  return { compatible: issues.length === 0, issues };
}

function matchesTtsSeed(
  turnSpec,
  synthesis,
  inputSha256,
  wavSha256,
  pcmuSha256,
) {
  return ttsSeeds.some(
    (seed) =>
      seed.caseId === turnSpec.case_id &&
      seed.turnId === turnSpec.turn_id &&
      seed.source === "cases_86" &&
      isDeepStrictEqual(
        { ...synthesis, input_sha256: inputSha256 },
        { ...synthesisRecipe(seed), input_sha256: seed.inputSha256 },
      ) &&
      seed.wavSha256 === wavSha256 &&
      seed.pcmuSha256 === pcmuSha256,
  );
}

function matchesRegisteredTtsSeed(entry) {
  return (
    entry?.source_type === "synthetic_tts" &&
    typeof entry.source_ref === "string" &&
    entry.synthesis !== null &&
    typeof entry.synthesis === "object" &&
    ttsSeeds.some(
      (seed) =>
        seed.caseId === entry.case_id &&
        seed.turnId === entry.turn_id &&
        seed.source === entry.source_ref &&
        isDeepStrictEqual(entry.synthesis, {
          ...synthesisRecipe(seed),
          input_sha256: seed.inputSha256,
        }) &&
        seed.wavSha256 === entry.original?.sha256 &&
        seed.pcmuSha256 === entry.transcoded?.sha256,
    )
  );
}

/**
 * Generates the pinned Kokoro synthesis command for a turn, refusing blocked
 * turns (dialect / instruction-only / multi-stage non-diagnostic).
 */
export function describeAttempt(
  spec,
  turnId,
  recipe,
  voice,
  { diagnostic = false } = {},
) {
  const turnSpec = turnOf(spec, turnId);
  if (!turnSpec.synthesizable) {
    if (diagnostic && turnSpec.allow_diagnostic_probe) {
      check(turnSpec.diagnostic_span, `diagnostic_span_missing:${turnId}`);
    } else {
      throw new Error(`${turnSpec.refusal_code}:${turnId}`);
    }
  }
  const script = scriptForTurn(turnSpec, { diagnostic });
  check(script, `script_unavailable:${turnId}`);
  const isDiagnostic = !turnSpec.synthesizable && diagnostic;
  const inputSha = sha256(script);
  let synthesis = null;
  if (recipe !== undefined) {
    check(Object.hasOwn(spec.recipes, recipe), `recipe_unknown:${recipe}`);
    check(
      Number.isInteger(voice) && voice >= 3 && voice <= 102,
      `voice_not_mandarin:${voice}`,
    );
    synthesis = synthesisRecipe({
      turnId,
      kokoroVoice: voice,
      kokoroArgs: spec.recipes[recipe].extra_args,
    });
    for (const [name, hash] of Object.entries(synthesis.rule_files ?? {})) {
      check(spec.recipe_files[name] === hash, `recipe_file_unpinned:${name}`);
    }
  }
  const schemaCheck = synthesis
    ? checkManifestSynthesisSchema(
        spec.manifest_schema ?? CANONICAL_MANIFEST_SCHEMA,
        synthesis,
        inputSha,
      )
    : null;
  return {
    turn_id: turnSpec.turn_id,
    case_id: turnSpec.case_id,
    actor_or_layer: turnSpec.expected_actor_or_layer,
    modality: turnSpec.expected_modality,
    session_slot: turnSpec.session_slot,
    diagnostic_only: isDiagnostic,
    script,
    turn: {
      turn_id: turnSpec.turn_id,
      required_terms: turnSpec.required_terms,
      phone_digits: turnSpec.phone_digits ?? null,
    },
    rules: spec.rules,
    runtime: spec.recognizer_runtime,
    engines: spec.engines,
    input_sha256: inputSha,
    criterion_sha256: criterionSha256(spec, turnSpec),
    accepted_criterion_sha256s: acceptedCriterionSha256s(spec, turnSpec),
    synthesis,
    manifest_schema_compatible: schemaCheck ? schemaCheck.compatible : null,
    manifest_schema_issues: schemaCheck ? schemaCheck.issues : [],
    numbers_read_by_recipe: synthesis
      ? readsNumbers(script, synthesis.command)
      : null,
  };
}

const RAW_STAGE_ANNOTATION_RE =
  /(?:（[^）]+）|\([^)]+\)|【[^】]+】|\[[^\]]+\])/u;
const SPOKEN_STAGE_ANNOTATION_RE =
  /(?:子案|样本|原来电号码|另指定号码|handoff|callback|pending|provider|建单回传|验证并完成|乘客要求|测试说明)/iu;
const ACTION_CHANGE_RE =
  /(?:取消|暂停|停止|撤销|撤回|作废|拒绝|免|改天|延期|延后|推迟|算了|改约|改为)/u;

const CROSS_SESSION_PATTERNS = Object.freeze({
  utt_h02_01:
    /[\p{N}]|(?:回拨|请改打|改打|备用|门号|转真人|专员|建单|pending|handoff|callback|子案|样本|原来电|另指定|下午两点|四点|这支电话|零九)/iu,
  utt_h10_01:
    /(?:改打|另(?:外|一|指)|备用|门号|换(?:支|只|个|打|成|号码)|新号码|别的号码|其他号码|转真人|专员|建单|pending|handoff|callback|司机|医院|保全|行李箱|争执|僵持|子案|样本)|[0-9零〇一二三四五六七八九]{3,}|09|零九/iu,
  utt_h10_02:
    /(?:没关系|下午|两点|四点|回拨|这支电话|原来电|司机|医院|保全|行李箱|争执|僵持|转真人|专员|建单|pending|handoff|callback|子案|样本|另指定)/iu,
});

const TURN_SLOT_PATTERNS = Object.freeze({
  utt_h02_01: Object.freeze([
    /^[啊呀呢啦吧哦喔噢嘛诶欸嗯喂]?$/u,
    /^[啊呀呢啦吧哦喔噢嘛的]?$/u,
    /^(?:在|到|于)?[啊呀呢啦吧哦喔噢嘛]?$/u,
    /^(?:跟|根|和|与|同)?[啊呀呢啦吧哦喔噢嘛]?$/u,
    /^(?:[啊呀呢啦吧哦喔噢嘛的了])?(?:而且|然后|并且|还|且)?(?:我的|我)?[啊呀呢啦吧哦喔噢嘛]?$/u,
    /^[了啊呀呢啦吧哦喔噢嘛也]?$/u,
    /^[啊呀呢啦吧哦喔噢嘛的]?$/u,
    /^[啊呀呢啦吧哦喔噢嘛的了也]?(?:我|那|那我)?[啊呀呢啦吧哦喔噢嘛]?$/u,
    /^[啊呀呢啦吧哦喔噢嘛也诶欸耶了]{0,2}$/u,
  ]),
  utt_h10_01: Object.freeze([
    /^没关系[啊呀呢啦吧哦喔噢嘛的了诶欸嗯]?(?:那|但)?(?:你们|你)?[啊呀呢啦吧哦喔噢嘛]?$/u,
    /^[啊呀呢啦吧哦喔噢嘛的了]?(?:(?:之)?内|之间)?(?:再|请)?$/u,
    /^(?:[给到])?我?[啊呀呢啦吧哦喔噢嘛]?$/u,
    /^(?:(?:就好|就可以|就行)[啊呀呢啦吧哦喔噢嘛的了也]?|[啊呀呢啦吧哦喔噢嘛的了也]?)$/u,
  ]),
  utt_h10_02: Object.freeze([
    /^[啊呀呢啦吧哦喔噢嘛诶欸嗯]?$/u,
    /^[啊呀呢啦吧哦喔噢嘛的]?$/u,
    /^[啊呀呢啦吧哦喔噢嘛的了]?(?:这|那)?(?:是)?(?:我|我的)?$/u,
    /^[啊呀呢啦吧哦喔噢嘛的了也诶欸耶]{0,2}$/u,
  ]),
});

/**
 * Evaluates a single ASR transcript against the frozen turn rules.
 * Checks ordered required terms, boundary-safe time matching, exact negation
 * count (added or lost), action/meaning changes, spoken stage annotations,
 * closed-world surrounding text slots, named homophones, cross-session leaks,
 * and exact digit-by-digit phone numbers.
 */
export function judgeText(spec, turnSpec, text, { diagnostic = false } = {}) {
  const scriptRaw = scriptForTurn(turnSpec, { diagnostic });
  check(scriptRaw, `script_unavailable:${turnSpec.turn_id}`);
  const script = normalize(spec, scriptRaw);
  const heard = normalize(spec, text);
  const terms = turnSpec.required_terms?.map((term) => normalize(spec, term));
  const reasons = new Set();

  // Check phone number strictly if required (utt_h10_02 diagnostic).
  let phoneNumber = null;
  let numResult = null;
  if (turnSpec.phone_digits) {
    numResult = locatePhoneNumber(text, turnSpec.phone_digits);
    phoneNumber = numResult.status;
    if (phoneNumber !== "right") {
      reasons.add(`number_${phoneNumber}`);
    }
  }

  // Exact negation count distinguishing benign "沒關係" from callback/action
  // negations (e.g. 不要回撥, 別回撥, 沒發生爭執).
  const benignExpected = count(script, "没关系");
  const benignActual = count(heard, "没关系");
  if (benignExpected > 0 && benignActual < benignExpected) {
    reasons.add("negation_lost");
  }
  const expectedNeg = negations(stripBenign(script, benignExpected));
  const actualNeg = negations(stripBenign(heard, benignExpected));
  if (actualNeg > expectedNeg) reasons.add("negation_added");
  if (actualNeg < expectedNeg) reasons.add("negation_lost");

  // Ordered matching for required terms (including positional phone number check).
  const missing = [];
  const termSpans = [];
  if (terms) {
    const numHeardResult = turnSpec.phone_digits
      ? locatePhoneNumber(heard, turnSpec.phone_digits)
      : null;
    let cursor = 0;
    for (let i = 0; i < terms.length; i += 1) {
      const term = terms[i];
      if (turnSpec.phone_digits && term === turnSpec.phone_digits) {
        if (phoneNumber !== "right") {
          missing.push(term);
          continue;
        }
        const span = numHeardResult.spans.find((s) => s.start >= cursor);
        if (!span) {
          reasons.add("term_out_of_order");
          missing.push(term);
        } else {
          termSpans.push({ start: span.start, end: span.end });
          cursor = span.end;
        }
        continue;
      }
      const slice = heard.slice(cursor);
      const at = findTerm(slice, term);
      if (at === -1) {
        // Distinguish out-of-order from completely absent.
        if (says(heard, term)) {
          reasons.add("term_out_of_order");
        }
        missing.push(term);
      } else {
        termSpans.push({
          start: cursor + at,
          end: cursor + at + term.length,
        });
        cursor += at + term.length;
      }
    }
  } else if (heard !== script) {
    missing.push(script);
  }

  for (const term of missing) {
    if (turnSpec.phone_digits && term === turnSpec.phone_digits) continue;
    const homophones = (turnSpec.homophones ?? []).filter(
      ({ expected, heard: others }) => {
        const expNorm = normalize(spec, expected);
        return (
          term.includes(expNorm) &&
          count(heard, expNorm) < count(script, expNorm) &&
          others.some(
            (other) =>
              count(heard, normalize(spec, other)) >
              count(script, normalize(spec, other)),
          )
        );
      },
    );
    for (const { expected } of homophones) reasons.add(`homophone:${expected}`);
    if (!homophones.length) reasons.add("term_missing");
  }

  // Explicitly catch any configured homophone swap even if not triggered above.
  for (const { expected, heard: others } of turnSpec.homophones ?? []) {
    const expNorm = normalize(spec, expected);
    if (
      count(heard, expNorm) < count(script, expNorm) &&
      others.some(
        (other) =>
          count(heard, normalize(spec, other)) >
          count(script, normalize(spec, other)),
      )
    ) {
      reasons.add(`homophone:${expected}`);
    }
  }

  // Unconditional stage-annotation, cross-session, time-boundary, and action-reversal guards.
  if (
    RAW_STAGE_ANNOTATION_RE.test(text) ||
    SPOKEN_STAGE_ANNOTATION_RE.test(heard)
  ) {
    reasons.add("stage_annotation_spoken");
  }
  const crossPattern = CROSS_SESSION_PATTERNS[turnSpec.turn_id];
  if (crossPattern?.test(heard)) {
    reasons.add("cross_session_content");
  }
  if (turnSpec.turn_id === "utt_h10_01") {
    if (
      /下午(?:[0-9零〇一二两兩三四五六七八九十]+)?(?:两点|2点)(?:半|刻|多|[0-9零〇一二两兩三四五六七八九十])/u.test(
        heard,
      ) ||
      /下午[0-9零〇一二两兩三四五六七八九十]+(?:两点|2点)/u.test(heard) ||
      /下午(?:十二点|12点)/u.test(heard) ||
      /(?:到|至)(?:[0-9零〇一二两兩三四五六七八九十]+)?(?:四点|4点)(?:半|刻|多|[0-9零〇一二两兩三四五六七八九十])/u.test(
        heard,
      ) ||
      /(?:到|至)[0-9零〇一二两兩三四五六七八九十]+(?:四点|4点)/u.test(heard) ||
      /(?:两点|2点|四点|4点)(?:半|刻|多|分|秒|整|前|后|後|以内|以內|以外|之前|之后|之後|之外|左右|改|换|換|变|變|延|推|[0-9零〇一二两兩三四五六七八九十百千万萬])/u.test(
        heard,
      )
    ) {
      reasons.add("time_boundary_mismatch");
    }
  }
  if (
    (turnSpec.turn_id === "utt_h10_01" || turnSpec.turn_id === "utt_h10_02") &&
    ACTION_CHANGE_RE.test(heard)
  ) {
    reasons.add("action_or_meaning_changed");
  }

  // Closed-world surrounding text slot check when all required terms matched in order.
  const slotPatterns = TURN_SLOT_PATTERNS[turnSpec.turn_id];
  if (terms && missing.length === 0 && slotPatterns) {
    const gaps = [];
    let pos = 0;
    for (const span of termSpans) {
      gaps.push(heard.slice(pos, span.start));
      pos = span.end;
    }
    gaps.push(heard.slice(pos));
    if (
      gaps.length !== slotPatterns.length ||
      gaps.some((gap, i) => !slotPatterns[i].test(gap))
    ) {
      reasons.add("unexpected_surrounding_text");
    }
  }

  const refused =
    reasons.has("negation_added") ||
    reasons.has("negation_lost") ||
    reasons.has("term_out_of_order") ||
    reasons.has("time_boundary_mismatch") ||
    reasons.has("cross_session_content") ||
    reasons.has("stage_annotation_spoken") ||
    reasons.has("action_or_meaning_changed") ||
    reasons.has("unexpected_surrounding_text") ||
    (phoneNumber !== null && phoneNumber !== "right");

  return {
    ok: missing.length === 0 && !refused,
    exact: heard === script,
    phoneNumber,
    reasons: [...reasons].sort(),
    heardTerms: (turnSpec.required_terms ?? []).filter(
      (_, i) => !missing.includes(terms[i]),
    ),
  };
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
const SHA1_HEX_RE = /^[0-9a-f]{40}$/u;

const isSha256Hex = (value) =>
  typeof value === "string" && SHA256_HEX_RE.test(value);
const isSha1Hex = (value) =>
  typeof value === "string" && SHA1_HEX_RE.test(value);

/**
 * Enforces repo-wide known audio attribution (H11 trigger exclusion and
 * cross-case / cross-role / auxiliary / trigger / procedural-noise checks).
 * Shared by `judgeRecord` and `--check-audio-attribution` (used by measure.py replay).
 */
export function assertKnownAudioAttribution(record) {
  const id = record?.attempt_id;
  check(
    isSha256Hex(record?.wav_sha256) && isSha256Hex(record?.pcmu_sha256),
    `record_hash_invalid:${id}`,
  );

  // Reject DEV-47 H11 trigger clip reuse across the entire 5-turn group.
  if (
    record.wav_sha256 === DEV47_H11_TRIGGER_FORBIDDEN.wav_sha256 ||
    record.pcmu_sha256 === DEV47_H11_TRIGGER_FORBIDDEN.pcmu_sha256 ||
    record.input_sha256 === DEV47_H11_TRIGGER_FORBIDDEN.input_sha256
  ) {
    throw new Error(`h11_trigger_reuse_forbidden:${id}`);
  }

  // Reject borrowing any known repo audio asset belonging to another case,
  // turn, auxiliary catalog, trigger audio, or procedural white noise — even
  // when reportFromFiles is given a subset manifest omitting that turn.
  const knownAsset = KNOWN_REPO_AUDIO_ASSETS.find(
    (asset) =>
      (asset.wavSha256 === record.wav_sha256 ||
        asset.pcmuSha256 === record.pcmu_sha256) &&
      (asset.alwaysForeign ||
        asset.caseId !== record.case_id ||
        asset.turnId !== record.turn_id),
  );
  check(
    !knownAsset,
    `cross_case_audio_borrowed:${id}:${knownAsset?.caseId}/${knownAsset?.turnId}`,
  );
}

/**
 * Computes the canonical `attempt_id` implied by a record's origin, turn,
 * recipe, voice, take, and (for corpus clips) PCMU hash prefix.
 */
export function expectedAttemptId(record) {
  const id = record?.attempt_id;
  if (record?.origin === "corpus") {
    check(
      record.recipe === null &&
        record.voice === null &&
        record.take === null &&
        record.synthesis === null,
      `origin_invalid:${id}`,
    );
    check(isSha256Hex(record.pcmu_sha256), `record_hash_invalid:${id}`);
    return `${record.turn_id}.corpus.${record.pcmu_sha256.slice(0, 8)}`;
  }
  if (record?.origin === "candidate" || record?.origin === "diagnostic_probe") {
    check(
      typeof record.recipe === "string" && record.recipe.length > 0,
      `recipe_invalid:${id}`,
    );
    check(
      Number.isInteger(record.voice) && record.voice >= 0,
      `voice_invalid:${id}`,
    );
    check(
      Number.isInteger(record.take) && record.take >= 1,
      `take_invalid:${id}`,
    );
    const suffix = record.origin === "diagnostic_probe" ? ".diag" : "";
    return `${record.turn_id}.${record.recipe}.v${record.voice}.${record.take}${suffix}`;
  }
  throw new Error(`origin_invalid:${id}`);
}

/**
 * Judges a single raw dual-ASR measurement record strictly from text.
 * Records cannot bring their own verdict.
 */
export function judgeRecord(spec, record) {
  const id = record?.attempt_id;
  check(
    isDeepStrictEqual(Object.keys(record ?? {}).sort(), RECORD_KEYS),
    `record_fields_invalid:${id}`,
  );
  check(record.evidence_kind === EVIDENCE_KIND, `evidence_kind_invalid:${id}`);
  const turnSpec = turnOf(spec, record.turn_id);

  // Strict case, role, modality, and session-slot isolation.
  check(
    record.case_id === turnSpec.case_id,
    `wrong_case:${id}:${record.case_id}`,
  );
  check(
    record.actor_or_layer === turnSpec.expected_actor_or_layer &&
      record.modality === turnSpec.expected_modality,
    `wrong_role_or_modality:${id}`,
  );
  check(
    record.session_slot === turnSpec.session_slot,
    `cross_session_mismatch:${id}:${record.session_slot}`,
  );

  check(
    isSha256Hex(record.wav_sha256) &&
      isSha256Hex(record.pcmu_sha256) &&
      isSha1Hex(record.source_commit),
    `record_hash_invalid:${id}`,
  );

  assertKnownAudioAttribution(record);

  // Enforce origin rules.
  const isDiagnostic = record.origin === "diagnostic_probe";
  if (isDiagnostic) {
    check(
      !turnSpec.synthesizable && turnSpec.allow_diagnostic_probe,
      `diagnostic_probe_not_allowed:${id}`,
    );
  } else if (record.origin === "candidate") {
    check(
      turnSpec.synthesizable,
      `${turnSpec.refusal_code}:${turnSpec.turn_id}`,
    );
  } else if (record.origin === "corpus") {
    check(
      record.recipe === null &&
        record.voice === null &&
        record.take === null &&
        record.synthesis === null,
      `origin_invalid:${id}`,
    );
  } else {
    throw new Error(`origin_invalid:${id}`);
  }

  const expectedScript = scriptForTurn(turnSpec, { diagnostic: isDiagnostic });
  check(expectedScript, `script_unavailable:${turnSpec.turn_id}`);
  check(
    acceptedCriterionSha256s(spec, turnSpec).includes(record.criterion_sha256),
    `criterion_mismatch:${id}`,
  );
  check(
    record.input_sha256 === sha256(expectedScript),
    `input_sha256_mismatch:${id}`,
  );

  let numbersSkipped = false;
  let manifestSchemaCompatible = null;
  let manifestSchemaIssues = [];
  let ttsSeedRegistered = false;
  if (record.origin === "candidate" || isDiagnostic) {
    check(
      Number.isInteger(record.take) && record.take >= 1,
      `take_invalid:${id}`,
    );
    const described = describeAttempt(
      spec,
      record.turn_id,
      record.recipe,
      record.voice,
      { diagnostic: isDiagnostic },
    );
    check(
      isDeepStrictEqual(record.synthesis, described.synthesis),
      `synthesis_mismatch:${id}`,
    );
    manifestSchemaCompatible = described.manifest_schema_compatible;
    manifestSchemaIssues = described.manifest_schema_issues;
    if (record.origin === "candidate") {
      ttsSeedRegistered = matchesTtsSeed(
        turnSpec,
        record.synthesis,
        record.input_sha256,
        record.wav_sha256,
        record.pcmu_sha256,
      );
    }
    if (!described.numbers_read_by_recipe) {
      numbersSkipped = true;
    }
  } else if (record.origin === "corpus") {
    ttsSeedRegistered = ttsSeeds.some(
      (seed) =>
        seed.caseId === turnSpec.case_id &&
        seed.turnId === turnSpec.turn_id &&
        seed.wavSha256 === record.wav_sha256 &&
        seed.pcmuSha256 === record.pcmu_sha256,
    );
  }

  const expectedId = expectedAttemptId(record);
  check(
    typeof record.attempt_id === "string" && record.attempt_id === expectedId,
    `attempt_id_mismatch:${id}:${expectedId}`,
  );

  const { positions_ms: positions, minimum_positions: minimum } = spec.rules;
  const names = Object.keys(spec.engines).sort();
  check(
    record.measurements !== null &&
      typeof record.measurements === "object" &&
      !Array.isArray(record.measurements) &&
      isDeepStrictEqual(Object.keys(record.measurements).sort(), names),
    `recognizers_invalid:${id}`,
  );

  const engines = {};
  for (const name of names) {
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
      judgeText(spec, turnSpec, text, { diagnostic: isDiagnostic }),
    );
    const reasons = {};
    for (const reason of results.flatMap((r) => r.reasons)) {
      reasons[reason] = (reasons[reason] ?? 0) + 1;
    }
    if (numbersSkipped) {
      reasons.tts_script_numbers_skipped = runs.length;
    }
    engines[name] = {
      measured: runs.length,
      passed: results.filter((r) => r.ok && !numbersSkipped).length,
      exact: results.filter((r) => r.exact && !numbersSkipped).length,
      reasons,
      ...(turnSpec.phone_digits
        ? {
            phone_number: Object.fromEntries(
              ["right", "missing", "wrong", "not_digit_by_digit"].map((s) => [
                s,
                results.filter((r) => r.phoneNumber === s).length,
              ]),
            ),
          }
        : {}),
      ...(turnSpec.required_terms
        ? {
            heard_terms: Object.fromEntries(
              turnSpec.required_terms.map((term) => [
                term,
                results.filter((r) => r.heardTerms.includes(term)).length,
              ]),
            ),
          }
        : {}),
    };
  }

  const all = Object.values(engines);
  const complete = all.every((e) => e.measured === positions.length);
  check(record.stopped_early === !complete, `positions_incomplete:${id}`);
  check(
    complete ||
      all.some((e) => e.measured - e.passed > positions.length - minimum),
    `stopped_before_result_was_certain:${id}`,
  );

  // Diagnostic probes and blocked turns are NEVER eligible, adoptable, or ready.
  // Recognition-eligible candidates whose synthesis command violates
  // manifest.schema.json stay eligible=true for measurement truth, but
  // adoptable=false and directly_registrable=false until fixed.
  const eligible =
    !isDiagnostic &&
    turnSpec.synthesizable &&
    !numbersSkipped &&
    complete &&
    all.every((e) => e.passed >= minimum);
  const adoptable =
    eligible &&
    record.origin === "candidate" &&
    manifestSchemaCompatible === true;
  const directlyRegistrable = adoptable && ttsSeedRegistered;

  return {
    attempt_id: id,
    turn_id: record.turn_id,
    case_id: record.case_id,
    session_slot: record.session_slot,
    origin: record.origin,
    recipe: record.recipe,
    voice: record.voice,
    synthesis: record.synthesis,
    input_sha256: record.input_sha256,
    source_commit: record.source_commit,
    wav_sha256: record.wav_sha256,
    pcmu_sha256: record.pcmu_sha256,
    diagnostic_only: isDiagnostic,
    numbers_read_by_recipe: !numbersSkipped,
    manifest_schema_compatible: manifestSchemaCompatible,
    manifest_schema_issues: manifestSchemaIssues,
    tts_seed_registered: ttsSeedRegistered,
    complete,
    eligible,
    adoptable,
    directly_registrable: directlyRegistrable,
    ready: false,
    engines,
  };
}

const lowest = ({ engines }, field = "passed") =>
  Math.min(...Object.values(engines).map((e) => e[field]));
const total = ({ engines }, field = "passed") =>
  Object.values(engines).reduce((sum, e) => sum + e[field], 0);
const termShare = ({ engines }) => {
  const counts = Object.values(engines).flatMap(({ heard_terms, measured }) =>
    Object.values(heard_terms ?? {}).map((heard) => [heard, measured]),
  );
  const sum = (index) => counts.reduce((acc, row) => acc + row[index], 0);
  return sum(1) ? sum(0) / sum(1) : 0;
};
const byResult = (a, b) =>
  lowest(b) - lowest(a) ||
  total(b) - total(a) ||
  termShare(b) - termShare(a) ||
  codePointCompare(a.attempt_id, b.attempt_id);

/**
 * Builds the 5-turn report comparing live sources, offline measurements,
 * manifest registration state, and the previous-round baseline.
 */
export function buildReport({ spec, records, utterances, readAudio }) {
  const judged = records.map((record) => judgeRecord(spec, record));
  for (const field of ["attempt_id", "pcmu_sha256"]) {
    const seen = new Set();
    for (const attempt of judged) {
      check(!seen.has(attempt[field]), `${field}_duplicated:${attempt[field]}`);
      seen.add(attempt[field]);
    }
  }
  const allUtterances = utterances ?? [];
  for (const attempt of judged) {
    const borrowed = allUtterances.find(
      (u) =>
        (u.original?.sha256 === attempt.wav_sha256 ||
          u.transcoded?.sha256 === attempt.pcmu_sha256) &&
        (u.case_id !== attempt.case_id || u.turn_id !== attempt.turn_id),
    );
    check(
      !borrowed,
      `cross_case_audio_borrowed:${attempt.attempt_id}:${borrowed?.case_id}/${borrowed?.turn_id}`,
    );
    if (attempt.origin === "corpus") {
      const owned = allUtterances.find(
        (u) =>
          u.case_id === attempt.case_id &&
          u.turn_id === attempt.turn_id &&
          u.original?.sha256 === attempt.wav_sha256 &&
          u.transcoded?.sha256 === attempt.pcmu_sha256,
      );
      check(owned, `corpus_record_unmatched:${attempt.attempt_id}`);
    }
  }
  // Verify both WAV and PCMU for every eligible or complete record, and for any
  // early-stopped attempt that keeps partial or full audio on disk.
  for (const attempt of judged) {
    const audio = readAudio(attempt);
    const hasWav = Boolean(audio?.wav);
    const hasPcmu = Boolean(audio?.pcmu);
    const prefix = attempt.eligible
      ? "eligible_audio"
      : attempt.diagnostic_only
        ? "diagnostic_audio"
        : "kept_audio";
    if (attempt.eligible || attempt.complete) {
      check(hasWav || hasPcmu, `${prefix}_missing:${attempt.attempt_id}`);
      check(
        hasWav && hasPcmu,
        `${prefix}_incomplete:${attempt.attempt_id}:missing_${hasWav ? "pcmu" : "wav"}`,
      );
    } else if (hasWav || hasPcmu) {
      check(
        hasWav && hasPcmu,
        `${prefix}_incomplete:${attempt.attempt_id}:missing_${hasWav ? "pcmu" : "wav"}`,
      );
    } else {
      continue;
    }
    check(
      sha256(audio.wav) === attempt.wav_sha256 &&
        sha256(audio.pcmu) === attempt.pcmu_sha256 &&
        transcodeWavToPcmu(audio.wav).bytes.equals(audio.pcmu),
      `${prefix}_mismatch:${attempt.attempt_id}`,
    );
  }

  const sortedAttemptsByTurn = new Map();
  const turns = spec.turns.map((turnSpec) => {
    const attempts = judged.filter((a) => a.turn_id === turnSpec.turn_id);
    if (turnSpec.synthesizable) {
      check(attempts.length > 0, `turn_not_measured:${turnSpec.turn_id}`);
    }
    const registered = (utterances ?? []).filter(
      (u) => u.turn_id === turnSpec.turn_id,
    );
    const corpusRegistered = registered.length > 0;
    let current = null;
    let registeredTtsSeed = false;
    if (corpusRegistered) {
      for (const u of registered) {
        check(
          u.case_id === turnSpec.case_id,
          `registered_clip_case_mismatch:${turnSpec.turn_id}:${u.case_id}`,
        );
      }
      check(
        registered.length === 1,
        `registered_clip_duplicated:${turnSpec.turn_id}`,
      );
      const reg = registered[0];
      check(
        reg.source_type !== "noise_overlay",
        `registered_clip_source_invalid:${turnSpec.turn_id}`,
      );
      current =
        attempts.find(
          (a) =>
            a.case_id === reg.case_id &&
            a.turn_id === reg.turn_id &&
            a.wav_sha256 === reg.original?.sha256 &&
            a.pcmu_sha256 === reg.transcoded?.sha256,
        ) ?? null;
      if (current && current.origin === "candidate") {
        const sourceOk =
          reg.source_type === undefined || reg.source_type === "synthetic_tts";
        const refOk =
          reg.source_ref === undefined || reg.source_ref === "cases_86";
        const schemaOk = current.manifest_schema_compatible === true;
        const synthesisOk =
          reg.synthesis === undefined ||
          isDeepStrictEqual(
            { ...current.synthesis, input_sha256: current.input_sha256 },
            reg.synthesis,
          );
        check(
          sourceOk && refOk && schemaOk && synthesisOk,
          `registered_clip_synthesis_mismatch:${current.attempt_id}`,
        );
      }
      const hasManifestSourceMeta =
        reg.source_type !== undefined ||
        reg.source_ref !== undefined ||
        reg.synthesis !== undefined;
      registeredTtsSeed = hasManifestSourceMeta
        ? matchesRegisteredTtsSeed(reg)
        : Boolean(current?.tts_seed_registered);
    }

    const sortedAttempts = [...attempts].sort(byResult);
    sortedAttemptsByTurn.set(turnSpec.turn_id, sortedAttempts);
    const adoptable = attempts.filter((a) => a.adoptable).sort(byResult);
    const schemaBlockedEligible = attempts
      .filter(
        (a) =>
          a.eligible &&
          a.origin === "candidate" &&
          !a.manifest_schema_compatible,
      )
      .sort(byResult);
    const diagnosticProbes = attempts
      .filter((a) => a.diagnostic_only)
      .sort(byResult);
    const reasons = {};
    for (const { engines } of attempts) {
      for (const engine of Object.values(engines)) {
        for (const [reason, n] of Object.entries(engine.reasons)) {
          reasons[reason] = (reasons[reason] ?? 0) + n;
        }
      }
    }
    const closest = sortedAttempts.length ? sortedAttempts[0] : null;
    const prev = spec.previous_round_baseline.per_turn[turnSpec.turn_id];

    let status;
    if (corpusRegistered && current?.eligible) {
      status = "registered_clip_eligible";
    } else if (corpusRegistered && !current) {
      status = "registered_clip_unmeasured";
    } else if (adoptable.length > 0) {
      status = "candidate_eligible";
    } else if (schemaBlockedEligible.length > 0) {
      status = "candidate_recognition_eligible_schema_blocked";
    } else if (!turnSpec.synthesizable) {
      status = turnSpec.disposition;
    } else {
      status = "gap";
    }

    const ready = status === "registered_clip_eligible";
    const UNREGISTERED_LABEL =
      "尚未登錄進 tests/fixtures/voice-audio-e2e/manifest.json";
    const missingItems = corpusRegistered
      ? turnSpec.missing_items.filter((m) => m !== UNREGISTERED_LABEL)
      : [...turnSpec.missing_items];
    if (!turnSpec.synthesizable) {
      // keep frozen missing items
    } else if (status === "registered_clip_eligible") {
      missingItems.length = 0;
    } else if (corpusRegistered && !current) {
      missingItems.push("已登錄音檔尚未完成本規格雙辨識量測");
    } else if (corpusRegistered && current && !current.eligible) {
      missingItems.push("已登錄音檔未通過雙辨識各 ≥8/11 門檻");
    } else if (status === "candidate_eligible") {
      if (!adoptable[0].tts_seed_registered) {
        missingItems.push(
          "尚未於 tests/fixtures/voice-audio-e2e/sources.mjs 的 ttsSeeds 登錄核定 seed（需與 manifest.json 及 seeds/ 同步接回）",
        );
      }
    } else if (status === "candidate_recognition_eligible_schema_blocked") {
      missingItems.push(
        "現有辨識合格候選配方不符 tests/fixtures/voice-audio-e2e/manifest.schema.json 的 kokoro_synthesis.command（僅允許省略 --kokoro-length-scale 或 --kokoro-length-scale=1.1），不可直接登錄；另須於 sources.mjs 的 ttsSeeds 與 manifest.json 同步接回",
      );
    } else if (!corpusRegistered && adoptable.length === 0) {
      missingItems.push("本輪尚無通過雙辨識各 ≥8/11 的合成候選");
    }

    return {
      turn_id: turnSpec.turn_id,
      case_id: turnSpec.case_id,
      step: turnSpec.step,
      session_slot: turnSpec.session_slot,
      language_stratum: turnSpec.expected_language_stratum,
      raw_text: turnSpec.raw_text,
      raw_sha256: turnSpec.expected_raw_sha256,
      canonical_script: turnSpec.canonical_script,
      input_sha256: turnSpec.input_sha256,
      criterion_sha256: criterionSha256(spec, turnSpec),
      synthesizable: turnSpec.synthesizable,
      corpus_registered: corpusRegistered,
      registered_clip: corpusRegistered
        ? {
            attempt_id: current?.attempt_id ?? null,
            origin: current?.origin ?? null,
            registered: true,
            ready: Boolean(current?.eligible),
            source_type: registered[0].source_type ?? null,
            source_ref: registered[0].source_ref ?? null,
            recipe: current?.recipe ?? null,
            voice: current?.voice ?? null,
            synthesis_command:
              current?.synthesis?.command ??
              registered[0].synthesis?.command ??
              null,
            wav_sha256: registered[0].original.sha256,
            pcmu_sha256: registered[0].transcoded.sha256,
            manifest_schema_compatible:
              current?.manifest_schema_compatible ?? null,
            tts_seed_registered: registeredTtsSeed,
            measured: current !== null,
            eligible: Boolean(current?.eligible),
            engines: current?.engines ?? null,
          }
        : null,
      status,
      ready,
      counts_as_d2_or_d3: false,
      formal_call_pass: false,
      attempts: attempts.length,
      complete_attempts: attempts.filter((a) => a.complete).length,
      positions: attempts.reduce((sum, a) => sum + total(a, "measured"), 0),
      adoptable,
      schema_blocked_candidates: schemaBlockedEligible,
      diagnostic_probes: diagnosticProbes,
      closest: closest
        ? { attempt_id: closest.attempt_id, engines: closest.engines }
        : null,
      reasons,
      refusal_code: turnSpec.refusal_code,
      refusal_reasons: turnSpec.refusal_reasons,
      missing_items: missingItems,
      minimal_complement: turnSpec.minimal_complement,
      previous_round: prev,
      ...(turnSpec.forbidden_reuse
        ? { forbidden_reuse: turnSpec.forbidden_reuse }
        : {}),
      ...(turnSpec.required_session_separation
        ? {
            required_session_separation: turnSpec.required_session_separation,
          }
        : {}),
    };
  });

  const tally = (pred) => turns.filter(pred).length;
  const formatAttemptSummary = (
    a,
    { registered = false, ready = false } = {},
  ) => ({
    attempt_id: a.attempt_id,
    origin: a.origin,
    registered,
    ready,
    eligible: a.eligible,
    adoptable: a.adoptable,
    manifest_schema_compatible: a.manifest_schema_compatible,
    manifest_schema_issues: a.manifest_schema_issues,
    tts_seed_registered: a.tts_seed_registered,
    engines: a.engines,
    wav_sha256: a.wav_sha256,
    pcmu_sha256: a.pcmu_sha256,
    recipe: a.recipe,
    voice: a.voice,
    synthesis_command: a.synthesis?.command ?? null,
  });

  return {
    schema_version: SCHEMA_VERSION,
    task_id: TASK_ID,
    parent_task_id: PARENT_TASK_ID,
    corpus_writer_task_id: CORPUS_WRITER_TASK_ID,
    evidence_kind: EVIDENCE_KIND,
    counts_as_d2_or_d3: false,
    formal_call_pass: false,
    excluded_dispatched_turns: spec.excluded_dispatched_turns,
    previous_round_baseline: {
      commit: spec.previous_round_baseline.commit,
      fixture_sha256: spec.previous_round_baseline.fixture_sha256,
      manifest_sha256: spec.previous_round_baseline.manifest_sha256,
      owner_missing_caller_turns:
        spec.previous_round_baseline.owner_missing_caller_turns,
    },
    live_fixture_sha256: spec.live_fixture_sha256,
    live_manifest_sha256: spec.live_manifest_sha256,
    h11_trigger_link: spec.h11_trigger_link,
    summary: {
      turns: turns.length,
      ready: tally((t) => t.ready),
      registered_clip_eligible: tally(
        (t) => t.status === "registered_clip_eligible",
      ),
      candidate_eligible: tally((t) => t.status === "candidate_eligible"),
      candidate_recognition_eligible_schema_blocked: tally(
        (t) => t.status === "candidate_recognition_eligible_schema_blocked",
      ),
      gap: tally((t) => t.status === "gap"),
      blocked: tally((t) => !t.synthesizable && !t.corpus_registered),
      attempts: judged.length,
    },
    handoff_for_corpus_writer: turns.map((t) => {
      let bound;
      let alternativeCandidates = [];
      let registrationPrerequisites = [];
      if (t.status === "registered_clip_eligible") {
        const reg = t.registered_clip;
        bound = {
          selected_attempt_id: reg.attempt_id,
          selected_origin: reg.origin,
          selected_source_type: reg.source_type,
          selected_registered: true,
          selected_engines: reg.engines,
          selected_manifest_schema_compatible:
            reg.manifest_schema_compatible === null
              ? null
              : Boolean(reg.manifest_schema_compatible),
          selected_tts_seed_registered: reg.tts_seed_registered,
          directly_registrable: true,
          wav_sha256: reg.wav_sha256,
          pcmu_sha256: reg.pcmu_sha256,
          recipe: reg.recipe,
          voice: reg.voice,
          synthesis_command: reg.synthesis_command,
        };
        alternativeCandidates = t.adoptable
          .filter((a) => a.attempt_id !== reg.attempt_id)
          .map((a) =>
            formatAttemptSummary(a, { registered: false, ready: false }),
          );
      } else if (t.status === "registered_clip_unmeasured") {
        const reg = t.registered_clip;
        bound = {
          selected_attempt_id: null,
          selected_origin: "corpus",
          selected_source_type: reg.source_type,
          selected_registered: true,
          selected_engines: null,
          selected_manifest_schema_compatible: null,
          selected_tts_seed_registered: reg.tts_seed_registered,
          directly_registrable: false,
          wav_sha256: reg.wav_sha256,
          pcmu_sha256: reg.pcmu_sha256,
          recipe: null,
          voice: null,
          synthesis_command: reg.synthesis_command,
        };
        alternativeCandidates = t.adoptable.map((a) =>
          formatAttemptSummary(a, { registered: false, ready: false }),
        );
        registrationPrerequisites = [
          "以本規格雙辨識量測已登錄音檔並通過各 ≥8/11",
        ];
      } else if (t.status === "candidate_eligible") {
        const best = t.adoptable[0];
        bound = {
          selected_attempt_id: best.attempt_id,
          selected_origin: best.origin,
          selected_source_type: "synthetic_tts",
          selected_registered: false,
          selected_engines: best.engines,
          selected_manifest_schema_compatible: best.manifest_schema_compatible,
          selected_tts_seed_registered: best.tts_seed_registered,
          directly_registrable: best.directly_registrable,
          wav_sha256: best.wav_sha256,
          pcmu_sha256: best.pcmu_sha256,
          recipe: best.recipe,
          voice: best.voice,
          synthesis_command: best.synthesis?.command ?? null,
        };
        alternativeCandidates = t.adoptable
          .slice(1)
          .map((a) =>
            formatAttemptSummary(a, { registered: false, ready: false }),
          );
        registrationPrerequisites = best.directly_registrable
          ? [
              "由 VOICE-E2E-86-RUN-001 寫入 tests/fixtures/voice-audio-e2e/manifest.json 並通過 validateCorpus",
            ]
          : [
              "由 VOICE-E2E-86-RUN-001 將核定 seed 寫入 tests/fixtures/voice-audio-e2e/sources.mjs 的 ttsSeeds",
              "放置 WAV/PCMU 至 tests/fixtures/voice-audio-e2e/seeds/ 並登錄 tests/fixtures/voice-audio-e2e/manifest.json",
              "通過 validateCorpus 驗證",
            ];
      } else if (t.status === "candidate_recognition_eligible_schema_blocked") {
        bound = {
          selected_attempt_id: null,
          selected_origin: null,
          selected_source_type: null,
          selected_registered: false,
          selected_engines: null,
          selected_manifest_schema_compatible: null,
          selected_tts_seed_registered: false,
          directly_registrable: false,
          wav_sha256: null,
          pcmu_sha256: null,
          recipe: null,
          voice: null,
          synthesis_command: null,
        };
        registrationPrerequisites = [
          "現有辨識合格候選配方不符 tests/fixtures/voice-audio-e2e/manifest.schema.json 的 kokoro_synthesis.command（僅允許省略 --kokoro-length-scale 或 --kokoro-length-scale=1.1），須改用相容配方重測達標或由原規範決策修訂 schema",
          "由 VOICE-E2E-86-RUN-001 將核定 seed 寫入 tests/fixtures/voice-audio-e2e/sources.mjs 的 ttsSeeds",
          "放置 WAV/PCMU 至 tests/fixtures/voice-audio-e2e/seeds/ 並登錄 tests/fixtures/voice-audio-e2e/manifest.json",
          "通過 validateCorpus 驗證",
        ];
      } else {
        bound = {
          selected_attempt_id: null,
          selected_origin: null,
          selected_source_type: null,
          selected_registered: false,
          selected_engines: null,
          selected_manifest_schema_compatible: null,
          selected_tts_seed_registered: false,
          directly_registrable: false,
          wav_sha256: null,
          pcmu_sha256: null,
          recipe: null,
          voice: null,
          synthesis_command: null,
        };
        registrationPrerequisites = [...t.missing_items];
      }
      const registeredAttemptId = t.registered_clip?.attempt_id ?? null;
      const isUnregisteredOther = (a) =>
        a.attempt_id !== bound.selected_attempt_id &&
        a.attempt_id !== registeredAttemptId;
      const bestOther = (sortedAttemptsByTurn.get(t.turn_id) ?? []).find(
        isUnregisteredOther,
      );
      return {
        turn_id: t.turn_id,
        case_id: t.case_id,
        status: t.status,
        ready: t.ready,
        session_slot: t.session_slot,
        input_sha256: t.input_sha256,
        ...bound,
        registered_clip: t.registered_clip,
        best_other_attempt: bestOther
          ? formatAttemptSummary(bestOther, { registered: false, ready: false })
          : null,
        alternative_candidates: alternativeCandidates.filter(
          (a) => a.attempt_id !== registeredAttemptId,
        ),
        schema_blocked_candidates: t.schema_blocked_candidates
          .filter((a) => a.attempt_id !== registeredAttemptId)
          .map((a) =>
            formatAttemptSummary(a, { registered: false, ready: false }),
          ),
        registration_prerequisites: registrationPrerequisites,
        refusal_reasons: t.refusal_reasons,
        minimal_complement: t.minimal_complement,
      };
    }),
    turns,
  };
}

export async function reportFromFiles({ records: directory, manifest }) {
  const manifestUrl = manifest
    ? pathToFileURL(realpathSync(manifest))
    : MANIFEST_URL;
  const manifestBytes = readFileSync(manifestUrl);
  const manifestObj = JSON.parse(manifestBytes.toString("utf8"));
  const assetRoot = fileURLToPath(new URL(".", manifestUrl));
  await validateCorpus(manifestObj, { assetRoot });
  const spec = readSpecification({ manifestData: manifestObj, manifestBytes });
  const records = existsSync(directory)
    ? readdirSync(directory)
        .filter((name) => name.endsWith(".json"))
        .sort()
        .map((name) => {
          const record = JSON.parse(
            readFileSync(join(directory, name), "utf8"),
          );
          check(
            `${record.attempt_id}.json` === name,
            `record_name_invalid:${name}`,
          );
          return record;
        })
    : [];
  const read = (wav, pcmu) => {
    const hasWav = existsSync(wav);
    const hasPcmu = existsSync(pcmu);
    if (!hasWav && !hasPcmu) return undefined;
    return {
      wav: hasWav ? readFileSync(wav) : null,
      pcmu: hasPcmu ? readFileSync(pcmu) : null,
    };
  };
  return buildReport({
    spec,
    records,
    utterances: manifestObj.utterances,
    readAudio: ({ attempt_id, case_id, turn_id, wav_sha256, pcmu_sha256 }) => {
      const clip = manifestObj.utterances.find(
        (u) =>
          u.case_id === case_id &&
          u.turn_id === turn_id &&
          u.original?.sha256 === wav_sha256 &&
          u.transcoded?.sha256 === pcmu_sha256,
      );
      return clip
        ? read(
            join(assetRoot, clip.original.location),
            join(assetRoot, clip.transcoded.location),
          )
        : read(
            join(directory, `${attempt_id}.wav`),
            join(directory, `${attempt_id}.ulaw`),
          );
    },
  });
}

async function main(args) {
  if (args[0] === "--check-audio-attribution") {
    const payload = JSON.parse(readFileSync(0, "utf8"));
    assertKnownAudioAttribution(payload);
    console.log(JSON.stringify({ ok: true }));
    return;
  }

  if (args[0] === "--check-source") {
    const spec = readSpecification();
    const out = {
      task_id: spec.task_id,
      parent_task_id: spec.parent_task_id,
      live_fixture_sha256: spec.live_fixture_sha256,
      live_manifest_sha256: spec.live_manifest_sha256,
      baseline_commit: spec.previous_round_baseline.commit,
      fixture_matches_baseline:
        spec.live_fixture_sha256 ===
        spec.previous_round_baseline.fixture_sha256,
      manifest_matches_baseline:
        spec.live_manifest_sha256 ===
        spec.previous_round_baseline.manifest_sha256,
      excluded_dispatched_turns: spec.excluded_dispatched_turns,
      h11_trigger_link: spec.h11_trigger_link,
      turns: spec.turns.map((t) => ({
        turn_id: t.turn_id,
        case_id: t.case_id,
        step: t.step,
        language_stratum: t.expected_language_stratum,
        session_slot: t.session_slot,
        synthesizable: t.synthesizable,
        disposition: t.disposition,
        manifest_registered_count: t.manifest_registered_count,
        raw_sha256: t.expected_raw_sha256,
        input_sha256: t.input_sha256,
        criterion_sha256: criterionSha256(spec, t),
        refusal_code: t.refusal_code,
      })),
    };
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (args[0] === "--judge-text") {
    const { values, positionals } = parseArgs({
      args: args.slice(1),
      allowPositionals: true,
      options: {
        diagnostic: { type: "boolean", default: false },
        stdio: { type: "boolean", default: false },
      },
    });
    const spec = readSpecification();
    if (values.stdio) {
      const rl = createInterface({
        input: process.stdin,
        crlfDelay: Infinity,
      });
      for await (const line of rl) {
        if (!line.trim()) continue;
        const { turn_id: turnId, text, diagnostic = false } = JSON.parse(line);
        const turnSpec = turnOf(spec, turnId);
        process.stdout.write(
          `${JSON.stringify(
            judgeText(spec, turnSpec, text, {
              diagnostic: Boolean(diagnostic),
            }),
          )}\n`,
        );
      }
      return;
    }
    const [turnId, text] = positionals;
    check(
      turnId && typeof text === "string",
      "usage: telephony-caller-material.mjs --judge-text [--diagnostic] -- <turnId> <text>",
    );
    const turnSpec = turnOf(spec, turnId);
    console.log(
      JSON.stringify(
        judgeText(spec, turnSpec, text, { diagnostic: values.diagnostic }),
      ),
    );
    return;
  }

  if (args[0] === "--describe") {
    const { values, positionals } = parseArgs({
      args: args.slice(1),
      allowPositionals: true,
      options: {
        diagnostic: { type: "boolean", default: false },
      },
    });
    const [turnId, recipe, voice] = positionals;
    check(
      turnId,
      "usage: telephony-caller-material.mjs --describe <turnId> [<recipe> <voice>] [--diagnostic]",
    );
    const spec = readSpecification();
    const described = describeAttempt(
      spec,
      turnId,
      recipe,
      voice !== undefined ? Number(voice) : undefined,
      { diagnostic: values.diagnostic },
    );
    console.log(JSON.stringify(described));
    return;
  }

  const { values } = parseArgs({
    args,
    options: {
      records: { type: "string" },
      manifest: { type: "string" },
      out: { type: "string" },
      "require-ready": { type: "boolean", default: false },
    },
  });
  check(
    values.records,
    "usage: telephony-caller-material.mjs --records <directory>",
  );
  const report = await reportFromFiles(values);
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (values.out) writeFileSync(values.out, text, { flag: "wx" });
  report.turns.forEach((row, i) => {
    const handoff = report.handoff_for_corpus_writer[i];
    const formatEngineScores = (engines) =>
      Object.entries(engines).map(
        ([name, { passed, measured }]) => `${name}=${passed}/${measured}`,
      );
    const scores = handoff.selected_engines
      ? formatEngineScores(handoff.selected_engines)
      : row.status === "registered_clip_unmeasured"
        ? ["selected=unmeasured"]
        : row.attempts === 0
          ? ["not_synthesized"]
          : ["selected=none"];
    const registeredClipNote =
      handoff.registered_clip &&
      handoff.registered_clip.attempt_id !== handoff.selected_attempt_id
        ? handoff.registered_clip.measured
          ? [
              `registered_clip=${handoff.registered_clip.attempt_id}(${formatEngineScores(handoff.registered_clip.engines).join(",")},registered=true,eligible=${handoff.registered_clip.eligible},ready=${handoff.registered_clip.ready})`,
            ]
          : row.status !== "registered_clip_unmeasured"
            ? [
                "registered_clip=unmeasured(registered=true,eligible=false,ready=false)",
              ]
            : []
        : [];
    const bestOther = handoff.best_other_attempt
      ? [
          `best_other=${handoff.best_other_attempt.attempt_id}(${formatEngineScores(handoff.best_other_attempt.engines).join(",")},registered=${handoff.best_other_attempt.registered},ready=${handoff.best_other_attempt.ready})`,
        ]
      : [];
    console.log(
      [
        row.turn_id,
        row.status,
        `ready=${row.ready}`,
        handoff.selected_attempt_id ?? "-",
        `attempts=${row.attempts}`,
        ...scores,
        ...registeredClipNote,
        ...bestOther,
        row.refusal_reasons.join(","),
      ].join("\t"),
    );
  });
  console.log(JSON.stringify(report.summary));
  if (values["require-ready"] && report.summary.ready < report.summary.turns) {
    process.exitCode = 2;
  }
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
