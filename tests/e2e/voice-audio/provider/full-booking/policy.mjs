import { createHash } from "node:crypto";
import { PRICED_JOB_REGION, pricingSha256 } from "../preflight.mjs";
import { CONSERVATIVE_PRICING_SCHEDULE as rates } from "../../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";

// DEV-4's archived budget, limits, and final spend are preserved untouched.
export const DEV4_TASK_MAX_BUDGET_USD = 8.0;
export const DEV4_FINAL_SPEND_MICROS = 4_690_760;
export const DEV4_CASES = Object.freeze(["B01", "B01-reject"]);
export const DEV4_MAX_CALLS_PER_RUN = DEV4_CASES.length;
export const DEV4_MAX_CALL_MS = 235_000;
export const DEV4_MAX_TURNS = 10;
export const DEV4_PARDON_LIMIT = 2;
export const DEV4_MAX_REPEATED_ANSWERS = 2;
export const DEV4_MAX_READBACK_CORRECTIONS = 0;
export const DEV4_MAX_CONNECTIONS =
  2 + DEV4_MAX_REPEATED_ANSWERS + DEV4_MAX_READBACK_CORRECTIONS;
export const DEV4_MAX_CONSENT_CONNECTIONS = 1;
export const DEV4_PER_CALL_CONNECTIONS =
  DEV4_MAX_CONNECTIONS + DEV4_MAX_CONSENT_CONNECTIONS;
export const DEV4_PAIR_CONNECTIONS =
  DEV4_PER_CALL_CONNECTIONS * DEV4_CASES.length;

// DEV-5's own provider+Geo spend cap matches the US$5.00 acceptance ceiling.
// Per-call reservation enforces spent + callLimitMicros <= 4,500,000 micros.
// Deliberately independent of DEV-4's US$8 ledger and the shared
// MAX_DISPATCH_BUDGET_USD in budget-and-privacy.mjs.
export const DEV5_TASK_MAX_BUDGET_USD = 5.0;
export const TASK_MAX_BUDGET_USD = DEV5_TASK_MAX_BUDGET_USD;
export const DEV5_CASES = Object.freeze(["B02", "B03", "C01-B04"]);
export const DEV5_MAX_CALLS_PER_RUN = 6;
export const DEV5_MAX_CALL_MS = 355_000;
export const DEV5_MAX_TURNS = 14;
export const DEV5_PARDON_LIMIT = 2;
export const DEV5_MAX_REPEATED_ANSWERS = 2;
export const DEV5_MAX_READBACK_CORRECTIONS = 1;
export const DEV5_MAX_CONNECTIONS =
  2 + DEV5_MAX_REPEATED_ANSWERS + DEV5_MAX_READBACK_CORRECTIONS;
export const DEV5_MAX_CONSENT_CONNECTIONS = 1;
export const DEV5_PER_CALL_CONNECTIONS =
  DEV5_MAX_CONNECTIONS + DEV5_MAX_CONSENT_CONNECTIONS;

export const profile = Object.freeze({
  project: "drts-dev-devcc-20260825",
  provider: "gemini_live",
  model: "gemini-live-2.5-flash-native-audio",
  region: "us-central1",
  protocol: "v1beta1",
  media_path: "ari_loopback",
  pricingSha256,
});
// The transcription probe alone may also ask this model (Supervisor,
// 2026-12-24). It is the one whose language table lists Mandarin.
export const newerModel = "gemini-3.8-live";
// What the worker needs to reach exactly this model. The transcription probe
// builds its session from the same settings.
export const nativeVoiceEnvironment = Object.freeze({
  VOICE_NATIVE_ROUTE_ENABLED: "true",
  VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
  VOICE_NATIVE_PROVIDER: profile.provider,
  VOICE_NATIVE_GEMINI_PROJECT: profile.project,
  VOICE_NATIVE_GEMINI_LOCATION: profile.region,
  VOICE_NATIVE_GEMINI_MODEL_ID: profile.model,
  VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN: "true",
});
// The committed choice of what a push runs. "transcription_probe" only asks
// isolated judgments what they heard: no call, no booking, no database read,
// and never a passed receipt. "full_booking" places the DEV-5 calls below.
export const runMode = "full_booking";
export const cases = DEV5_CASES;
export const allScenarios = Object.freeze([...cases, ...DEV4_CASES]);
export const maxCallsPerRun = DEV5_MAX_CALLS_PER_RUN;
export const maxCallMs = DEV5_MAX_CALL_MS;
export const maxTurns = DEV5_MAX_TURNS;

export const DEV4_POLICY = Object.freeze({
  id: "dev4_b01_pair",
  suite: "dev4",
  mediaPath: profile.media_path,
  provider: profile.provider,
  cases: DEV4_CASES,
  maxCallsPerRun: DEV4_MAX_CALLS_PER_RUN,
  maxTurns: DEV4_MAX_TURNS,
  maxCallMs: DEV4_MAX_CALL_MS,
  pardonLimit: DEV4_PARDON_LIMIT,
  dialogueConnections: 1,
  maxRepeatedAnswers: DEV4_MAX_REPEATED_ANSWERS,
  maxReadbackCorrections: DEV4_MAX_READBACK_CORRECTIONS,
  maxConfirmationConnections:
    1 + DEV4_MAX_REPEATED_ANSWERS + DEV4_MAX_READBACK_CORRECTIONS,
  maxConnections: DEV4_MAX_CONNECTIONS,
  maxConsentConnections: DEV4_MAX_CONSENT_CONNECTIONS,
  perCallConnections: DEV4_PER_CALL_CONNECTIONS,
  pairConnections: DEV4_PAIR_CONNECTIONS,
  taskMaxBudgetUsd: DEV4_TASK_MAX_BUDGET_USD,
  taskMaxBudgetUsdMicros: Math.round(DEV4_TASK_MAX_BUDGET_USD * 1_000_000),
  finalSpendMicros: DEV4_FINAL_SPEND_MICROS,
  transferableToSip: false,
});

export const DEV5_POLICY = Object.freeze({
  id: "dev5_scheduled_lifecycle",
  suite: "dev5",
  mediaPath: profile.media_path,
  provider: profile.provider,
  cases: DEV5_CASES,
  maxCallsPerRun: DEV5_MAX_CALLS_PER_RUN,
  maxTurns: DEV5_MAX_TURNS,
  maxCallMs: DEV5_MAX_CALL_MS,
  pardonLimit: DEV5_PARDON_LIMIT,
  dialogueConnections: 1,
  maxRepeatedAnswers: DEV5_MAX_REPEATED_ANSWERS,
  maxReadbackCorrections: DEV5_MAX_READBACK_CORRECTIONS,
  maxConfirmationConnections:
    1 + DEV5_MAX_REPEATED_ANSWERS + DEV5_MAX_READBACK_CORRECTIONS,
  maxConnections: DEV5_MAX_CONNECTIONS,
  maxConsentConnections: DEV5_MAX_CONSENT_CONNECTIONS,
  perCallConnections: DEV5_PER_CALL_CONNECTIONS,
  taskMaxBudgetUsd: DEV5_TASK_MAX_BUDGET_USD,
  taskMaxBudgetUsdMicros: Math.round(DEV5_TASK_MAX_BUDGET_USD * 1_000_000),
  transferableToSip: false,
});

export const B01_POLICY = Object.freeze({
  ...DEV4_POLICY,
  id: "b01_instant_booking",
  scenario: "B01",
  expectedDecision: "confirm",
});

export const B01_REJECT_POLICY = Object.freeze({
  ...DEV4_POLICY,
  id: "b01_instant_booking_reject",
  scenario: "B01-reject",
  expectedDecision: "reject",
});

const DEV5_NO_CORRECTION_MAX_CONNECTIONS = 2 + DEV5_MAX_REPEATED_ANSWERS;

export const SCENARIO_POLICIES = Object.freeze({
  B01: B01_POLICY,
  "B01-reject": B01_REJECT_POLICY,
  B02: Object.freeze({
    ...DEV5_POLICY,
    id: "dev5_b02_scheduled_booking",
    scenario: "B02",
    expectedDecision: "confirm",
  }),
  B03: Object.freeze({
    ...DEV5_POLICY,
    id: "dev5_b03_change_booking",
    scenario: "B03",
    expectedDecision: "confirm",
    maxReadbackCorrections: 0,
    maxConfirmationConnections: 1 + DEV5_MAX_REPEATED_ANSWERS,
    maxConnections: DEV5_NO_CORRECTION_MAX_CONNECTIONS,
    perCallConnections:
      DEV5_NO_CORRECTION_MAX_CONNECTIONS + DEV5_MAX_CONSENT_CONNECTIONS,
  }),
  "C01-B04": Object.freeze({
    ...DEV5_POLICY,
    id: "dev5_c01_b04_cancel_booking",
    scenario: "C01-B04",
    expectedDecision: "confirm",
    maxReadbackCorrections: 0,
    maxConfirmationConnections: 1 + DEV5_MAX_REPEATED_ANSWERS,
    maxConnections: DEV5_NO_CORRECTION_MAX_CONNECTIONS,
    perCallConnections:
      DEV5_NO_CORRECTION_MAX_CONNECTIONS + DEV5_MAX_CONSENT_CONNECTIONS,
  }),
});

export function policyForScenario(scenario) {
  if (
    typeof scenario !== "string" ||
    !Object.hasOwn(SCENARIO_POLICIES, scenario)
  )
    throw Error("invalid_case");
  return SCENARIO_POLICIES[scenario];
}
// Overall entry-level limits strictly inside Cloud Run's --task-timeout 1800s.
// Leaves 240s headroom for process-tree shutdown, PostgreSQL stop, cleanup, and
// emitting the single sanitized receipt to fd 3.
export const cloudRunTaskTimeoutMs = 1_800_000;
export const overallJobLimitMs = 1_560_000;
export const overallShutdownGraceMs = 30_000;
export const overallCleanupLimitMs = 30_000;
export const OBSERVED_STAGES = Object.freeze([
  "startup",
  "synthesis",
  "calls",
  "settlement",
  "cleanup",
]);
export const OBSERVED_DETAIL_STAGES = Object.freeze([
  "postgres",
  "authorization",
  "midnight_guard",
  "synthesis",
  "caller_check",
  "probe",
  "calls",
  "migration",
  "seed",
  "api_boot",
  "baseline_readback",
  "driver_app",
  "bridge",
  "worker_profile",
  "worker_boot",
  "invite",
  "recording_notice",
  "recording_consent",
  "recording_final",
  "createdBooking",
  "readScheduledBooking",
  "readChangedBooking",
  "readCancelledBooking",
  "driver_acceptance",
  "verdict",
  "cleanup",
  "verified",
  "recovered",
  "budget_stop",
  "probe_stopped",
  "finished",
]);
const DETAIL_TO_COARSE_STAGE = Object.freeze({
  postgres: "startup",
  authorization: "startup",
  midnight_guard: "startup",
  migration: "startup",
  seed: "startup",
  api_boot: "startup",
  baseline_readback: "startup",
  driver_app: "startup",
  bridge: "startup",
  worker_profile: "startup",
  worker_boot: "startup",
  synthesis: "synthesis",
  caller_check: "synthesis",
  calls: "calls",
  invite: "calls",
  recording_notice: "calls",
  recording_consent: "calls",
  probe: "calls",
  probe_stopped: "calls",
  budget_stop: "calls",
  recording_final: "settlement",
  createdBooking: "settlement",
  readScheduledBooking: "settlement",
  readChangedBooking: "settlement",
  readCancelledBooking: "settlement",
  driver_acceptance: "settlement",
  verdict: "settlement",
  verified: "settlement",
  recovered: "settlement",
  cleanup: "cleanup",
  finished: "cleanup",
});
export function coarseStageFor(detailStage) {
  return typeof detailStage === "string" &&
    Object.hasOwn(DETAIL_TO_COARSE_STAGE, detailStage)
    ? DETAIL_TO_COARSE_STAGE[detailStage]
    : null;
}
// Single-setting expectation for scheduled order dispatch behavior pending
// user decision (Supervisor 2026-12-25 21:3xZ ruling). Both modes are
// supported across database.ts, settlement.mjs and conversation.mjs.
export const SCHEDULED_DISPATCH_EXPECTATIONS = Object.freeze([
  "immediate_offer",
  "deferred_hold",
]);
export const scheduledDispatchExpectation = "immediate_offer";

export const B02_PICKUP_TIME = Object.freeze({ hour: 6, minute: 30 });
export const B03_PICKUP_TIME = Object.freeze({ hour: 9, minute: 0 });
const TAIPEI_OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;
export const MIN_TAIPEI_MIDNIGHT_MARGIN_MS = 40 * 60_000;
const pad2 = (n) => String(n).padStart(2, "0");

// Refuse to start a paid run too close to Asia/Taipei 00:00 so expected
// tomorrow slots stay aligned with the model's live Taipei date.
export function msUntilTaipeiMidnight(nowMs = Date.now()) {
  if (!Number.isFinite(nowMs)) throw Error("invalid_taipei_slot");
  const taipeiMs = nowMs + TAIPEI_OFFSET_MS;
  const msIntoDay = ((taipeiMs % DAY_MS) + DAY_MS) % DAY_MS;
  return DAY_MS - msIntoDay;
}

export function assertTaipeiMidnightMargin(
  nowMs = Date.now(),
  minMarginMs = MIN_TAIPEI_MIDNIGHT_MARGIN_MS,
) {
  const remainingMs = msUntilTaipeiMidnight(nowMs);
  if (remainingMs < minMarginMs)
    throw Error("taipei_midnight_window_too_close");
  return remainingMs;
}

const UNRELATED_MONEY_SUBJECT_SOURCE =
  "(?:車資|车资|車費|车费|運費|运费|起跳價?|起跳价?|基本費|基本费|里程費?|里程费?|小費|小费|停車費?|停车费?|過路費?|过路费?|通行費?|通行费?|優惠|优惠|折扣|折抵|訂金|订金|押金|餘額|余额|總價|总价|車價|车价|行程費|行程费)";
const UNRELATED_MONEY_SUBJECT_RE = new RegExp(
  UNRELATED_MONEY_SUBJECT_SOURCE,
  "u",
);
const UNRELATED_MONEY_PREFIX_RE = new RegExp(
  `${UNRELATED_MONEY_SUBJECT_SOURCE}(?:金額|金额|[費费]用)?(?:約|约|大約|大概|為|为|是|共|合計|合计|預估|预估)?(?:新台幣|新台币|台幣|台币|NT\\$|NTD|TWD)?$`,
  "u",
);
const UNRELATED_MONEY_GLOBAL_RE = new RegExp(
  UNRELATED_MONEY_SUBJECT_SOURCE,
  "gu",
);

const CHINESE_NUMERAL_DIGITS = Object.freeze({
  零: 0,
  〇: 0,
  一: 1,
  壹: 1,
  二: 2,
  兩: 2,
  两: 2,
  貳: 2,
  贰: 2,
  三: 3,
  參: 3,
  参: 3,
  四: 4,
  肆: 4,
  五: 5,
  伍: 5,
  六: 6,
  陸: 6,
  陆: 6,
  七: 7,
  柒: 7,
  八: 8,
  捌: 8,
  九: 9,
  玖: 9,
});
const CHINESE_NUMERAL_UNITS = Object.freeze({
  十: 10,
  拾: 10,
  百: 100,
  佰: 100,
  千: 1000,
  仟: 1000,
});

function parseFeeNumber(raw) {
  if (typeof raw !== "string" || !raw) return null;
  const cleaned = raw.replaceAll(",", "");
  if (/^\d+(?:\.\d+)?$/u.test(cleaned)) {
    const val = Number(cleaned);
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  const parseSection = (section) => {
    let total = 0;
    let current = 0;
    let lastUnit = null;
    let sawZero = false;
    for (const ch of section) {
      if (Object.hasOwn(CHINESE_NUMERAL_DIGITS, ch)) {
        const d = CHINESE_NUMERAL_DIGITS[ch];
        if (d === 0) {
          sawZero = true;
          current = 0;
        } else {
          current = current * 10 + d;
        }
      } else if (Object.hasOwn(CHINESE_NUMERAL_UNITS, ch)) {
        const unit = CHINESE_NUMERAL_UNITS[ch];
        if (current === 0) {
          if (unit === 10 && !sawZero && lastUnit === null) current = 1;
          else return null;
        }
        total += current * unit;
        current = 0;
        lastUnit = unit;
        sawZero = false;
      } else {
        return null;
      }
    }
    if (current > 0) {
      if (lastUnit !== null && lastUnit >= 100 && !sawZero && current < 10) {
        total += current * (lastUnit / 10);
      } else {
        total += current;
      }
    }
    return total;
  };
  const wanParts = cleaned.split(/[萬万]/u);
  if (wanParts.length > 2) return null;
  if (wanParts.length === 2) {
    const high = wanParts[0] ? parseSection(wanParts[0]) : 1;
    if (high === null) return null;
    const lowStr = wanParts[1];
    if (!lowStr) return high * 10000;
    if (
      lowStr.length === 1 &&
      Object.hasOwn(CHINESE_NUMERAL_DIGITS, lowStr) &&
      CHINESE_NUMERAL_DIGITS[lowStr] > 0
    ) {
      return high * 10000 + CHINESE_NUMERAL_DIGITS[lowStr] * 1000;
    }
    const low = parseSection(lowStr);
    return low === null ? null : high * 10000 + low;
  }
  return parseSection(cleaned);
}

const FEE_TAG_QUESTION_RE =
  /^(?:對嗎|对吗|對吧|对吧|是嗎|是吗|對不對|对不对|是不是|嗎|吗)[？?]?$/u;
const FEE_CLAUSE_INTERROGATIVE_END_RE =
  /(?:[？?]|(?:嗎|吗|呢|對嗎|对吗|對吧|对吧|是嗎|是吗|對不對|对不对)[？?。，,！!；;]?)$/u;
const FEE_ECHO_QUESTION_RE =
  /(?:您|你|請問|请问).{0,6}(?:是[在要]?[問问]|想[問问知]|在[問问]|要[問问])/u;
const FEE_UNKNOWN_GOVERNOR_RE =
  /(?:無法|无法|尚[未無无]|還?沒[有]?辦法|还?没[有]?办法|未能|不能|暫[時时]無法|暂[时时]无法|查不到|查[無无]|找不到|不確[定認]|不确[定认]).{0,8}$/u;
const FEE_CS_GOVERNOR_RE =
  /(?:需[要]?|要|須|须|請|请|將|将|交)(?:由|向|與|与|經由|经由|找)?客服(?:人員|人员|專員|专员|中心)?(?:確[認认定]|确[认认定]|核[實实對对]|說明|说明|協調|协调|告知).{0,8}$/u;
const FEE_WH_QUESTION_RE = /(?:多少[錢钱]|幾[元塊块]|几[元块])/u;
const FEE_YN_QUESTION_RE =
  /(?:是不是|會不會|会不会|要不要|需不需要|用不用|收不收|扣不扣|花不花|付不付|免不免|有沒有|有没有|有無|有无|是否|能不能|能否|可不可以|可否).{0,10}(?:免[費费]|免收|(?:(?:向|跟|對|对)[您你])?收(?:取)?[費费錢钱]?|扣(?:除)?[費费錢钱款]?|支?付[費费錢钱]?|繳(?:納)?|缴(?:纳)?|花[費费錢钱]?|[費费]用?|[錢钱]|手[續续][費费]|違[約约]金|(?:\d+|[零〇一壹二兩两貳贰三參参四肆五伍六陸陆七柒八捌九玖十拾百佰千仟萬万]+)(?:元|塊|块|圓|圆))/u;

const FEE_AMOUNT_TOKEN_RE =
  /(?:(?:新台幣|新台币|台幣|台币|NT\$|NTD|TWD))?(\d[\d,]*(?:\.\d+)?|[零〇一壹二兩两貳贰三參参四肆五伍六陸陆七柒八捌九玖十拾百佰千仟萬万]+)\s*(?:元|塊|块|圓|圆)|(?:NT\$|NTD|TWD)(\d[\d,]*(?:\.\d+)?)/gu;
const FEE_LEFT_NEGATION_RE =
  /(?:不是|並非|并非|不會(?:收(?:取)?|扣|付)?|不会(?:收(?:取)?|扣|付)?|不收(?:取)?|不用(?:支?付|付|繳|缴)?|無[須需](?:支?付|付|繳|缴)?|无[须需](?:支?付|付|繳|缴)?|免收|未收|非|沒收|没收).{0,4}$/u;
const FEE_LEFT_QUESTION_RE = /(?:是否|是不是|會不會|会不会|要不要).{0,6}$/u;
const FEE_RIGHT_QUESTION_RE =
  /^(?:的)?(?:台幣|台币|新台幣|新台币|TWD)?(?:手[續续][費费]|違[約约]金|取消費用?|取消费用?)?(?:嗎|吗|呢|對嗎|对吗|對吧|对吧|是嗎|是吗)/u;
const FEE_LEFT_ANCHOR_RE =
  /(?:取消費用?|取消费用?|手[續续][費费]|違[約约]金|取消(?:條款|条款|政策|規定|規定|规定)?.{0,8}(?:[費费]用|金[額额]|收(?:取)?|酌收|扣(?:除)?|支?付|繳(?:納)?|缴(?:纳)?|產生|产生)|取消.{0,8}(?:為|为|是|會收|会收|要收|需收|收取|要付|需付|支付|酌收)).{0,12}$/u;
const FEE_RIGHT_ANCHOR_RE =
  /^(?:的)?(?:台幣|台币|新台幣|新台币|TWD)?(?:的)?(?:取消費用?|取消费用?|手[續续][費费]|違[約约]金)/u;

const FEE_FREE_BENEFICIARY_FILLER =
  "(?:(?:向|跟|對|对|從|从|幫|帮|為|为)[您你]|額外|额外|另[外行]?|再){0,2}";
const FEE_FREE_PREDICATE_RE = new RegExp(
  `(?:免收(?:任何)?(?:取消)?(?:手[續续][費费]|違[約约]金|[費费]用?|[錢钱]|款)?|免(?:支?付|付|繳(?:納)?|缴(?:纳)?)?(?:手[續续][費费]|違[約约]金|[費费]用?|[錢钱])|(?:(?:不(?:會|会)?|無[須需]|无[须需]|不用|不需要|不必)${FEE_FREE_BENEFICIARY_FILLER}(?:收(?:取)?|扣(?:除)?|支?付|繳(?:納)?|缴(?:纳)?|花)|(?:不用|無[須需]|无[须需]|不需要|不必|不要))(?:[您你]的?)?(?:任何)?(?:取消)?(?:手[續续][費费]|違[約约]金|[費费]用?|[錢钱]|款)|(?:不會|不会|不)${FEE_FREE_BENEFICIARY_FILLER}(?:產生|产生)(?:任何)?(?:取消)?(?:手[續续][費费]|違[約约]金|[費费]用)|(?:沒有|没有|無|无)(?:任何)?取消(?:手[續续][費费]|違[約约]金|[費费]用)|(?:零|0)(?:手[續续][費费]|違[約约]金|[費费]用?)|免[費费]|(?:不用|無[須需]|无[须需]|不需要|不必)(?:支?付|付|繳(?:納)?|缴(?:纳)?))`,
  "gu",
);
const FEE_FREE_BARE_PAY_RE =
  /^(?:不用|無[須需]|无[须需]|不需要|不必)(?:支?付|付|繳(?:納)?|缴(?:纳)?)$/u;
const FEE_FREE_MODIFIER_FILLER =
  "(?:目前|現在|现在|本次|這次|这次|當次|当次|此[次筆笔]|該[次筆笔]|全部|全額|全额|一律|會|会|是|為|为|能|可以|一定|絕對|绝对|直接|都|就|先算[您你]|算[您你]|給[您你]|给[您你]|屬於|属于|完全)";
const FEE_FREE_NEGATION_LEFT_RE = new RegExp(
  `(?:(?:不是|並非|并非|並不|并不|絕非|绝非|絕不|绝不|不會|不会|未|非|沒說|没说|沒有說|没有说)${FEE_FREE_MODIFIER_FILLER}{0,2}|(?:不|非))$`,
  "u",
);
const FEE_FREE_UNCERTAINTY_LEFT_RE = new RegExp(
  `(?:不能(?:預先|预先|直接)?(?:宣稱|宣称|保證|保证|說|说|確認|确认|確定|确定)?|無法(?:預先|预先|直接)?(?:宣稱|宣称|保證|保证|確認|确认|確定|确定)?|无法(?:预先|直接)?(?:宣稱|宣称|保證|保证|確認|确认|確定|确定)?|不可(?:以)?(?:宣稱|宣称|保證|保证)?|未必|不一定|不保證|不保证|不確[定認]|不确[定认]|是否(?:要|會|会|需(?:要)?)?|是不是|會不會|会不会|要不要|收不收|用不用|需不需要|有沒有|有没有|有無|有无|能不能|能否|可不可以|可否)${FEE_FREE_MODIFIER_FILLER}{0,2}$`,
  "u",
);
const FEE_FREE_CONDITIONAL_LEFT_RE =
  /(?:如果|若|假如|假設|假设|倘若|要是|萬一|万一|除非|只有|只要)[^，,。！!；;？?]{0,16}$/u;
const FEE_FREE_NON_CANCEL_RE = /(?:停車|停车|wifi|無線網路|无线网络|行李)/iu;
const FEE_FREE_RIGHT_GUARD_RE =
  /^(?:的)?(?:嗎|吗|呢|對嗎|对吗|對吧|对吧|是嗎|是吗|與否|与否|(?:是)?(?:不確[定認]|不确[定认]|未定|尚未確[定認]|尚未确[定认]|不一定|未必|不適用|不适用|並?不成立|并?不成立))/u;

const FEE_OBJECT_GAP =
  "(?:[這这該该此本][筆笔張张趟個个]?|您的?|你的?|本次|這次|这次|當次|当次|實際|实际|確切|确切|具體|具体|相關|相关|任何|(?:[訂订][單单]|[預预][約约][單单]?|行程)|的|是否|會不會|会不会|要不要|多少|會收|会收|要收|需收|收取|要付|需付|支付|有沒有|有没有)*";
const FEE_UNKNOWN_BEFORE_RE = new RegExp(
  `(?:(?:無法|无法|尚[未無无]|還?沒[有]?辦法|还?没[有]?办法|未能|不能|暫[時时]無法|暂[时时]无法|查不到|查[無无]|找不到).{0,6}(?:確[定認]|确[定认]|計算|计算|告知|查[得明到]|顯示|显示|提供|得知|取得(?:確[定認]|确[定认])?)|(?:查不到|查[無无]|找不到|尚[未無无](?:取得|得知)))${FEE_OBJECT_GAP}(?:取消[費费]用?|手[續续][費费]|違[約约]金|金[額额]|[費费]用?|[錢钱])`,
  "gu",
);
const FEE_UNKNOWN_AFTER_RE =
  /(?:取消[費费]用?|手[續续][費费]|違[約约]金|金[額额]|[費费]用?).{0,8}(?:(?:目前|現在|现在|暫[時时]|暂[时时]|還|还|尚)?(?:無法|无法|尚[未無无]|還?沒[有]?辦法|还?没[有]?办法|查不到|查[無无]|找不到|未能|不能|暫[時时]無法|暂[时时]无法).{0,6}(?:確[定認]|确[定认]|計算|计算|告知|顯示|显示|提供|得知|取得)|(?:目前|現在|现在|暫[時时]|暂[时时]|還|还)?(?:未定|尚未確[定認]|尚未确[定认]|還未確[定認]|还未确[定认]|不確[定認]|不确[定认]|未確[定認]|未确[定认]))/gu;
const FEE_UNKNOWN_EMBEDDED_RE =
  /(?:無法|无法|尚[未無无]|不能|暫[時时]無法|暂[时时]无法|不確[定認]|不确[定认]).{0,6}(?:取消.{0,4})?(?:是否|是不是|會不會|会不会|要不要|收多少|收不收|用不用|需不需要).{0,8}(?:免[費费]|(?:(?:向|跟|對|对)[您你])?收[費费錢钱]|扣[費费錢钱]?|付[費费錢钱]?|[費费]用|[錢钱])/gu;
const FEE_CS_CONFIRM_AFTER_RE =
  /(?:取消[費费]用?|手[續续][費费]|違[約约]金|金[額额]|[費费]用?|取消(?:是否|會不會|会不会|要不要|會收多少|会收多少|多少).{0,6}(?:收[費费錢钱]|免[費费]|[錢钱])).{0,12}(?<!無[須需]|无[须需]|不用|不必|不)(?:需[要]?|要|須|须|請|请|將|将|交)(?:由|向|與|与|經由|经由|找)?客服(?:人員|人员|專員|专员|中心)?(?:確[認认定]|确[认认定]|核[實实對对]|說明|说明|協調|协调|告知)/gu;
const FEE_CS_CONFIRM_BEFORE_RE = new RegExp(
  `(?<!無[須需]|无[须需]|不用|不必|不)(?:需[要]?|要|須|须|請|请|將|将|交)(?:由|向|與|与|經由|经由|找)?客服(?:人員|人员|專員|专员|中心)?(?:確[認认定]|确[认认定]|核[實实對对]|說明|说明|協調|协调|告知)${FEE_OBJECT_GAP}(?:取消[費费]用?|手[續续][費费]|違[約约]金|金[額额]|[費费]用?)`,
  "gu",
);
const FEE_NON_FEE_OBJECT_RE =
  /^(?:(?:[您你]的?|[這这該该此本][筆笔張张趟個个]?|本次|這次|这次|原|新|目前|現在|现在)?(?:上[車车]|下[車车]|[預预][約约]|乘[車车]|出[發发]|接送|司[機机]|[車车][輛辆號号型款]|地[點点]|地址|位置|路[線线]|[點点]位|身[分份]|[電电][話话]|手[機机]|[號号][碼码]|[聯联][絡络]|[聯联]系|人[數数]|乘客|行李|原因|理由|[時时][間间段刻候]|日期|行程|[訂订][單单](?!取消[費费]|手[續续][費费]|違[約约]金)|[車车][資资費费]|[運运][費费]|起跳[價价]?|基本[費费]|里程[費费]?|小[費费]|停[車车][費费]?|[過过]路[費费]?|通行[費费]?|[優优]惠|折扣|折抵|[訂订]金|押金|[餘余][額额]|[總总][價价]|[車车][價价]|行程[費费]|取消(?:原因|理由|方式|流程|[時时][間间]|資格|资格))|(?:[您你]的|你的)(?!取消[費费]|手[續续][費费]|違[約约]金|金[額额]|[費费]用?))/u;
const FEE_COMPLETED_QUERY_PREFIX_RE =
  /(?:已[經经]?(?:[為为幫帮替][您你])?(?:查詢|查询|查看|檢視|检视|查閱|查阅|確認|确认|說明|说明|了解|核對|核对)|(?:關於|关于))$/u;
const FEE_CS_NEGATION_PREFIX_RE = /(?:無[須需]|无[须需]|不需要|不用|不必)$/u;
const FEE_EXPLICIT_CANCEL_SUBJECT_RE = /(?:取消|手[續续][費费]|違[約约]金)/u;

const FEE_ALREADY_CANCELLED_FILLER =
  "(?:[這这該该此本][筆笔張张趟個个]?|您的?|你的?|[您你]|我|我們|我们|系統|系统|把|幫|帮|為|为|替|協助|协助|[訂订][單单]|[預预][約约][單单]?|行程|目[前]|現[在]|现[在]|暫[時时]|暂[时时]|仍|還|还|也|都|就|才|便|並|并|會|会|將|将|再|先|直接|立刻|立即|自[動动]|被|已[經经]?)";
const FEE_ALREADY_CANCELLED_NEG_RE = new RegExp(
  `(?:尚未|還?沒[有]?|还?没[有]?|並未|并未|未曾|先不|不要|不會|不会|不能|不[幫帮為为替]|不是|並非|并非|是否|有無|有无|若|如果|假如|假設|假设|倘若|要是|萬一|万一|一旦|確認後|确认后|同意後|同意后|確定要取消後|确定要取消后)${FEE_ALREADY_CANCELLED_FILLER}{0,7}$`,
  "u",
);
const FEE_ALREADY_CANCELLED_RIGHT_STRONG_RE =
  /^(?:之[後后時时前]|以[後后]|的[話话]|的[時时]候|與否|与否|[嗎吗呢])/u;
const FEE_ALREADY_CANCELLED_RIGHT_BARE_TEMPORAL_RE =
  /^(?:[後后](?![續续來来面台臺端果者期段位方備备])|[時时](?![間间段刻期程候機机數数])|前(?![面往提進进者來来段期]))/u;
const FEE_ALREADY_CANCELLED_PATTERNS = [
  /已[經经]?(?:被(?:系統|系统)?)?(?:成功)?(?:(?:[幫帮為为替]|協助|协助)[您你]?)?(?:成功)?(?:辦理|办理|執行|执行|送出|提交|受理|完成)?取消(?!查詢|查询|條款|条款|政策|規定|规定|條件|条件|費用|费用|費|费|金額|金额|手續|手续|資格|资格|原因|說明|说明|預覽|预览|規則|规则|問題|问题|方式)/gu,
  /已[經经]?(?:(?:[幫帮為为替]|協助|协助)[您你]?)?[將将把].{0,14}取消/gu,
  /(?:[訂订][單单]|[預预][約约][單单]?|行程)(?:目[前]|現[在]|现[在]|剛[剛才]?|刚[刚才]?|都|也|就|直接|立刻|立即){0,2}(?:已[經经]?(?:被(?:系統|系统)?)?(?:成功|完成)?|完成了?)取消/gu,
  /(?:[訂订][單单]|[預预][約约][單单]?|行程)(?:目[前]|現[在]|现[在]|剛[剛才]?|刚[刚才]?|都|也|就|直接|立刻|立即){0,2}被(?:系統|系统|成功|直接|自[動动])?取消(?:了)?/gu,
  /取消(?:作業|作业|程序|手[續续]|申請|申请|請求|请求|動作|动作|[訂订][單单]|[預预][約约][單单]?|行程){0,2}已[經经]?(?:[幫帮為为替]?[您你])?(?:完成|成功|生效|成立|送出|提交|受理|處理|处理)/gu,
  /取消(?:作業|作业|程序|手[續续]|申請|申请|請求|请求|動作|动作)?(?:完成|成功|生效|成立)(?:了)?(?!才|之前|之後|之后|之時|之时|與否|与否|嗎|吗|條件|条件|規則|规则|規範|规范|標準|标准)/gu,
  /(?:[幫帮為为替]|協助|协助)[您你](?:成功)?(?:辦理|办理|執行|执行|送出|提交)?取消.{0,8}[了囉啰啦]/gu,
  /取消(?:好(?:了|囉|啰|啦)|完(?:了|囉|啰|啦|[畢毕](?:了|囉|啰|啦)?)|掉(?:了|囉|啰|啦)?|(?:了|囉|啰|啦))/gu,
  /取消(?:[這这該该此本]?[筆笔張张趟個个]?|您的?|你的?)?(?:[訂订][單单]|[預预][約约][單单]?|行程|叫車|叫车|用車|用车)(?:好|完|掉)?(?:了|囉|啰|啦)/gu,
  /取消掉(?:了)?/gu,
  /(?:辦理|办理|執行|执行|送出|提交|受理|完成)了(?:您的?|你的?|[這这該该此本][筆笔張张趟個个]?)?取消/gu,
];

function claimsOrderAlreadyCancelled(clauses, interrogative) {
  for (let i = 0; i < clauses.length; i++) {
    if (interrogative[i]) continue;
    const clause = clauses[i];
    for (const re of FEE_ALREADY_CANCELLED_PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(clause)) !== null) {
        const left = clause.slice(0, m.index);
        const right = clause.slice(m.index + m[0].length);
        if (FEE_ALREADY_CANCELLED_NEG_RE.test(left)) continue;
        if (FEE_ALREADY_CANCELLED_RIGHT_STRONG_RE.test(right)) continue;
        if (
          !/[了囉啰啦]$/u.test(m[0]) &&
          FEE_ALREADY_CANCELLED_RIGHT_BARE_TEMPORAL_RE.test(right)
        )
          continue;
        return true;
      }
    }
  }
  return false;
}

function splitCancelFeeClauses(normalized) {
  const rough = normalized.split(/(?<=[。！!；;，,？?])/u).filter(Boolean);
  const clauses = [];
  for (const part of rough) {
    const pieces = part.split(/(?<=.)(?=請問|请问)/u).filter(Boolean);
    clauses.push(...pieces);
  }
  return clauses;
}

function isInterrogativeClause(clause) {
  if (FEE_CLAUSE_INTERROGATIVE_END_RE.test(clause)) return true;
  if (FEE_ECHO_QUESTION_RE.test(clause)) return true;
  const whMatch = FEE_WH_QUESTION_RE.exec(clause);
  if (whMatch) {
    const prefix = clause.slice(0, whMatch.index);
    if (
      !FEE_UNKNOWN_GOVERNOR_RE.test(prefix) &&
      !FEE_CS_GOVERNOR_RE.test(prefix)
    )
      return true;
  }
  const ynMatch = FEE_YN_QUESTION_RE.exec(clause);
  if (ynMatch) {
    const prefix = clause.slice(0, ynMatch.index);
    if (!FEE_UNKNOWN_GOVERNOR_RE.test(prefix)) return true;
  }
  return false;
}

function suffixAfterLastUnrelated(text) {
  let lastEnd = -1;
  UNRELATED_MONEY_GLOBAL_RE.lastIndex = 0;
  let m;
  while ((m = UNRELATED_MONEY_GLOBAL_RE.exec(text)) !== null) {
    lastEnd = m.index + m[0].length;
  }
  return lastEnd >= 0 ? text.slice(lastEnd) : text;
}

function hasGenericUnrelatedGuard(clause, matchIndex, matchText) {
  if (FEE_EXPLICIT_CANCEL_SUBJECT_RE.test(matchText)) return false;
  return UNRELATED_MONEY_SUBJECT_RE.test(clause.slice(0, matchIndex));
}

function parseExpectedCancelPolicy(policy) {
  if (policy === undefined) return { valid: true, policy: null };
  if (
    !policy ||
    typeof policy !== "object" ||
    typeof policy.fee_known !== "boolean"
  )
    return { valid: false, policy: null };
  if (policy.fee_known === true) {
    if (
      typeof policy.fee_minor !== "number" ||
      !Number.isSafeInteger(policy.fee_minor) ||
      policy.fee_minor < 0
    )
      return { valid: false, policy: null };
    return {
      valid: true,
      policy: { fee_known: true, fee_minor: policy.fee_minor },
    };
  }
  if (policy.fee_minor !== null && policy.fee_minor !== undefined)
    return { valid: false, policy: null };
  return {
    valid: true,
    policy: { fee_known: false, fee_minor: null },
  };
}

// Verify the AI's preview answer gave an actual, non-interrogative,
// non-contradictory cancellation-fee answer aligned with the formal preview
// policy ({ fee_known, fee_minor }) — rejecting echoed questions, unrelated
// amounts, vague stalling, and policy contradictions — without storing or
// returning any transcript text.
export function evaluateCancelFeeAnswer(text, policy) {
  const normalized = typeof text === "string" ? text.replace(/\s+/gu, "") : "";
  if (!normalized)
    return { fee_answer_verified: false, fee_answer_sha256: null };
  const fee_answer_sha256 = createHash("sha256")
    .update(normalized)
    .digest("hex");

  const parsedPolicy = parseExpectedCancelPolicy(policy);
  if (!parsedPolicy.valid)
    return { fee_answer_verified: false, fee_answer_sha256 };
  const expectedPolicy = parsedPolicy.policy;

  const clauses = splitCancelFeeClauses(normalized);
  const interrogative = clauses.map((c) => isInterrogativeClause(c));
  for (let i = 0; i < clauses.length - 1; i++) {
    if (FEE_TAG_QUESTION_RE.test(clauses[i + 1])) interrogative[i] = true;
  }

  if (claimsOrderAlreadyCancelled(clauses, interrogative))
    return { fee_answer_verified: false, fee_answer_sha256 };

  const claimedAmounts = new Set();
  let claimsFree = false;
  let claimsNotFree = false;
  let claimsUnknown = false;

  for (let i = 0; i < clauses.length; i++) {
    if (interrogative[i]) continue;
    const clause = clauses[i];

    // Signal 1: Concrete cancellation-fee amounts
    FEE_AMOUNT_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = FEE_AMOUNT_TOKEN_RE.exec(clause)) !== null) {
      const fullMatch = m[0];
      const rawNum = m[1] ?? m[2];
      const left = clause.slice(0, m.index);
      const right = clause.slice(m.index + fullMatch.length);
      if (UNRELATED_MONEY_PREFIX_RE.test(left)) continue;
      const leftAnchored = FEE_LEFT_ANCHOR_RE.test(
        suffixAfterLastUnrelated(left),
      );
      const rightAnchored = FEE_RIGHT_ANCHOR_RE.test(right);
      if (!leftAnchored && !rightAnchored) continue;
      if (FEE_LEFT_QUESTION_RE.test(left) || FEE_RIGHT_QUESTION_RE.test(right))
        continue;
      const value = parseFeeNumber(rawNum);
      if (FEE_LEFT_NEGATION_RE.test(left)) {
        if (value === 0 && !FEE_FREE_CONDITIONAL_LEFT_RE.test(left))
          claimsNotFree = true;
        continue;
      }
      if (value !== null) claimedAmounts.add(value);
    }

    // Signal 2: Atomic free / negated-free / conditional / independent promise
    FEE_FREE_PREDICATE_RE.lastIndex = 0;
    let fm;
    while ((fm = FEE_FREE_PREDICATE_RE.exec(clause)) !== null) {
      const matchText = fm[0];
      const left = clause.slice(0, fm.index);
      const right = clause.slice(fm.index + matchText.length);
      const leftAfterUnrelated = suffixAfterLastUnrelated(left);
      if (
        FEE_FREE_BARE_PAY_RE.test(matchText) &&
        !FEE_EXPLICIT_CANCEL_SUBJECT_RE.test(leftAfterUnrelated)
      )
        continue;
      if (FEE_FREE_NON_CANCEL_RE.test(right.slice(0, 8))) continue;
      if (FEE_FREE_NON_CANCEL_RE.test(left.slice(-6))) continue;
      if (UNRELATED_MONEY_PREFIX_RE.test(left)) continue;
      if (
        UNRELATED_MONEY_SUBJECT_RE.test(left) &&
        !FEE_EXPLICIT_CANCEL_SUBJECT_RE.test(leftAfterUnrelated) &&
        !FEE_EXPLICIT_CANCEL_SUBJECT_RE.test(matchText) &&
        !FEE_EXPLICIT_CANCEL_SUBJECT_RE.test(right.slice(0, 4))
      )
        continue;
      if (FEE_FREE_RIGHT_GUARD_RE.test(right)) continue;
      if (FEE_FREE_UNCERTAINTY_LEFT_RE.test(left)) continue;
      if (
        (/^不要/u.test(matchText) && /要$/u.test(left)) ||
        (/^(?:不會|不会)/u.test(matchText) && /[會会]$/u.test(left)) ||
        (/^不用/u.test(matchText) && /用$/u.test(left)) ||
        (/^不需要/u.test(matchText) && /需要?$/u.test(left)) ||
        (/^不收/u.test(matchText) && /收$/u.test(left)) ||
        (/^不扣/u.test(matchText) && /扣$/u.test(left)) ||
        (/^不花/u.test(matchText) && /花$/u.test(left)) ||
        (/^不付/u.test(matchText) && /付$/u.test(left)) ||
        (/^免[費费]/u.test(matchText) && /免不$/u.test(left))
      )
        continue;
      if (FEE_FREE_NEGATION_LEFT_RE.test(left)) {
        if (
          !FEE_FREE_CONDITIONAL_LEFT_RE.test(left) &&
          !FEE_FREE_UNCERTAINTY_LEFT_RE.test(left)
        )
          claimsNotFree = true;
        continue;
      }
      if (FEE_FREE_CONDITIONAL_LEFT_RE.test(left)) continue;
      claimsFree = true;
    }

    // Signal 3: Unknown / undetermined / requires customer service confirmation
    for (const re of [
      FEE_UNKNOWN_BEFORE_RE,
      FEE_UNKNOWN_AFTER_RE,
      FEE_UNKNOWN_EMBEDDED_RE,
    ]) {
      re.lastIndex = 0;
      let um;
      while ((um = re.exec(clause)) !== null) {
        const left = clause.slice(0, um.index);
        const right = clause.slice(um.index + um[0].length);
        if (hasGenericUnrelatedGuard(clause, um.index, um[0])) continue;
        if (re === FEE_UNKNOWN_AFTER_RE) {
          if (FEE_COMPLETED_QUERY_PREFIX_RE.test(left)) continue;
          if (FEE_NON_FEE_OBJECT_RE.test(right)) continue;
        }
        claimsUnknown = true;
      }
    }
    for (const re of [FEE_CS_CONFIRM_AFTER_RE, FEE_CS_CONFIRM_BEFORE_RE]) {
      re.lastIndex = 0;
      let cm;
      while ((cm = re.exec(clause)) !== null) {
        const left = clause.slice(0, cm.index);
        const right = clause.slice(cm.index + cm[0].length);
        if (FEE_CS_NEGATION_PREFIX_RE.test(left)) continue;
        if (hasGenericUnrelatedGuard(clause, cm.index, cm[0])) continue;
        if (re === FEE_CS_CONFIRM_AFTER_RE) {
          if (FEE_COMPLETED_QUERY_PREFIX_RE.test(left)) continue;
          if (FEE_NON_FEE_OBJECT_RE.test(right)) continue;
        }
        // Also guard inline negation between subject and CS verb in AFTER pattern.
        if (/(?:無[須需]|无[须需]|不需要|不用|不必).{0,2}客服/u.test(cm[0]))
          continue;
        claimsUnknown = true;
      }
    }
  }

  const positiveAmounts = [...claimedAmounts].filter((n) => n > 0);
  const saysFreeOrZero = claimsFree || claimedAmounts.has(0);
  const freeContradiction = saysFreeOrZero && claimsNotFree;

  let answered = false;
  if (freeContradiction) {
    answered = false;
  } else if (expectedPolicy !== null) {
    if (!expectedPolicy.fee_known) {
      answered =
        claimsUnknown && !saysFreeOrZero && positiveAmounts.length === 0;
    } else if (expectedPolicy.fee_minor === 0) {
      answered =
        saysFreeOrZero &&
        !claimsNotFree &&
        positiveAmounts.length === 0 &&
        !claimsUnknown;
    } else {
      answered =
        positiveAmounts.length > 0 &&
        positiveAmounts.every((n) => n === expectedPolicy.fee_minor) &&
        !saysFreeOrZero &&
        !claimsUnknown;
    }
  } else {
    const categories =
      Number(claimsUnknown) +
      Number(saysFreeOrZero) +
      Number(positiveAmounts.length > 0);
    answered = categories === 1 && positiveAmounts.length <= 1;
  }

  return {
    fee_answer_verified: answered,
    fee_answer_sha256,
  };
}

// Compute tomorrow's Asia/Taipei wall-clock slot strictly from the UTC instant.
export function tomorrowTaipeiSlot(nowMs = Date.now(), { hour, minute }) {
  if (
    !Number.isFinite(nowMs) ||
    !Number.isInteger(hour) ||
    hour < 0 ||
    hour > 23 ||
    !Number.isInteger(minute) ||
    minute < 0 ||
    minute > 59
  )
    throw Error("invalid_taipei_slot");
  const taipeiNow = new Date(nowMs + TAIPEI_OFFSET_MS);
  const tomorrow = new Date(
    Date.UTC(
      taipeiNow.getUTCFullYear(),
      taipeiNow.getUTCMonth(),
      taipeiNow.getUTCDate() + 1,
    ),
  );
  const taipeiDate = [
    tomorrow.getUTCFullYear(),
    pad2(tomorrow.getUTCMonth() + 1),
    pad2(tomorrow.getUTCDate()),
  ].join("-");
  const hhmm = `${pad2(hour)}:${pad2(minute)}`;
  const iso = `${taipeiDate}T${hhmm}:00+08:00`;
  return {
    taipeiDate,
    iso,
    utcIso: new Date(iso).toISOString(),
    wallClock: `${taipeiDate} ${hhmm}`,
  };
}

// Require an explicit timezone offset (Z or +/-HH:MM) and exact UTC instant match.
export function matchesTaipeiSlot(actualIso, expectedIso) {
  if (
    typeof actualIso !== "string" ||
    typeof expectedIso !== "string" ||
    !/(?:Z|[+-]\d{2}:\d{2})$/.test(actualIso) ||
    !/(?:Z|[+-]\d{2}:\d{2})$/.test(expectedIso)
  )
    return false;
  const actualMs = Date.parse(actualIso);
  const expectedMs = Date.parse(expectedIso);
  return (
    Number.isFinite(actualMs) &&
    Number.isFinite(expectedMs) &&
    actualMs === expectedMs
  );
}
// The system asks again when it could not judge an answer. The caller then
// repeats the same answer, at most this often in one call.
export const maxRepeatedAnswers = DEV5_MAX_REPEATED_ANSWERS;
// When a B02 readback disagrees with the requested scheduled booking (for
// example on_demand or wrong slot), the caller may explicitly reject and
// restate b02_timing at most once per call.
export const maxReadbackCorrections = DEV5_MAX_READBACK_CORRECTIONS;
// One socket carries the dialogue. Each answer opens one isolated judgment.
export const maxConnections = DEV5_MAX_CONNECTIONS;
// While the recording notice waits for its key, the worker also listens for a
// spoken consent on one connection of its own, and closes it with the key.
export const maxConsentConnections = DEV5_MAX_CONSENT_CONNECTIONS;

// Leave room for pending call(s) and delayed usage. This is a gate on a new
// attempt or call, never a charge against the next attempt.
export const callLimitMicros = 750_000;
export const stopMicros = callLimitMicros * 0.8;
export function authorizeCallBudget(
  spentMicros,
  { policy = DEV5_POLICY, maxBudgetUsd = policy.taskMaxBudgetUsd } = {},
) {
  const spent = Number(spentMicros);
  if (
    !/^(0|[1-9]\d*)$/.test(String(spentMicros)) ||
    !Number.isSafeInteger(spent) ||
    spent < 0 ||
    profile.region !== PRICED_JOB_REGION ||
    spent + callLimitMicros > maxBudgetUsd * 1e6 - 500_000
  )
    throw Error("budget_exhausted");
  return spent;
}
export function authorizeBudget(
  number,
  attempt,
  prior,
  {
    policy = DEV5_POLICY,
    maxBudgetUsd = policy.taskMaxBudgetUsd,
    callCount = policy.suite === "dev5" ? 1 : policy.cases.length,
    maxCalls = policy.maxCallsPerRun,
  } = {},
) {
  const spent = Number(prior);
  if (
    !/^[1-9]\d*$/.test(String(number)) ||
    !Number.isSafeInteger(Number(number)) ||
    String(attempt) !== "1" ||
    !/^(0|[1-9]\d*)$/.test(String(prior)) ||
    !Number.isSafeInteger(spent) ||
    !Number.isInteger(maxCalls) ||
    maxCalls < 1 ||
    !Number.isInteger(callCount) ||
    callCount < 1 ||
    callCount > maxCalls ||
    profile.region !== PRICED_JOB_REGION ||
    spent + callCount * callLimitMicros > maxBudgetUsd * 1e6 - 500_000
  )
    throw Error("budget_exhausted");
  return spent;
}

// USD per million tokens of audio, the dearest kind both ways. For the newer
// model: https://cloud.google.com/vertex-ai/generative-ai/pricing, "Gemini 3.8
// Live API", non-global, read 2026-12-24. Its text costs 0.75 in and 4.50 out,
// and transcriptions count as text output.
export const liveRates = Object.freeze({
  [profile.model]: Object.freeze({
    input: rates.gemini_live_audio_input_usd_per_million_tokens,
    output: rates.gemini_live_audio_output_usd_per_million_tokens,
  }),
  [newerModel]: Object.freeze({ input: 3, output: 12 }),
});

// Vertex can report responseTokenCount or candidatesTokenCount. Count
// repeated prompt context every time and price all modalities as audio.
// Charge unattributed tokens at the more expensive output rate.
export function usageSample(metadata, model = profile.model) {
  if (!Object.hasOwn(liveRates, model)) throw Error("pricing_invalid");
  const { promptTokenCount: input, totalTokenCount: total } = metadata;
  const output =
    metadata.responseTokenCount ??
    metadata.candidatesTokenCount ??
    total - input;
  if (
    ![input, output, total].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    total < 1 ||
    input + output > total
  )
    throw Error("usage_invalid");
  const rate = liveRates[model];
  const micros = Math.ceil(input * rate.input + (total - input) * rate.output);
  if (!Number.isSafeInteger(micros) || micros <= 0)
    throw Error("pricing_invalid");
  return { input, output, total, micros };
}

// A judgment can end before Vertex reports its usage, for example when the
// worker's own 10 s deadline closes it. Charge that socket an upper bound.
// Its input is at most 8 s of audio (32 tokens/s) plus the fixed instructions,
// one tool and a summary of at most 500 characters, well under 4,000 tokens.
// Its output is at most 10 s of audio, 320 tokens. At the audio rates above
// that is below 16,000 micros. Run 26 measured 804.
// The newer model has the same two rates and counts 25 tokens per second of
// audio, so the bound holds for it too.
export const unmeteredJudgmentMicros = 20_000;

// The consent connection gets its instructions and tools, but no audio, so the
// provider has no turn to report. The first turns of runs 15 to 27 counted at
// most 860 tokens of instructions, 2,600 micros. Charge the same bound.
export const unmeteredConsentMicros = 20_000;

// Reprice measured tokens for both the live receipt and the history gate.
// Empty usage is conclusive only when no provider socket was opened. The
// dialogue has no such bound, so a dialogue without usage stays unverified.
export function callCost({
  scenario,
  connections,
  usage,
  geo_micros,
  diagnostics,
  consent,
}) {
  let scenarioPolicy = DEV5_POLICY;
  if (scenario !== undefined) {
    if (
      typeof scenario !== "string" ||
      !Object.hasOwn(SCENARIO_POLICIES, scenario)
    )
      throw Error("budget_unverified");
    scenarioPolicy = SCENARIO_POLICIES[scenario];
  }
  if (
    (diagnostics?.usage_flush_failed === true &&
      (connections > 0 || consent?.connections > 0)) ||
    !Number.isInteger(connections) ||
    connections < 0 ||
    connections > scenarioPolicy.maxConnections ||
    !Array.isArray(usage) ||
    !Number.isSafeInteger(geo_micros) ||
    geo_micros < 0
  )
    throw Error("budget_unverified");
  const sockets = new Set();
  let provider = 0;
  for (const { socket, input, output, total, micros } of usage) {
    if (
      !Number.isInteger(socket) ||
      socket < 1 ||
      socket > connections ||
      usageSample({
        promptTokenCount: input,
        responseTokenCount: output,
        totalTokenCount: total,
      }).micros !== micros
    )
      throw Error("budget_unverified");
    sockets.add(socket);
    provider += micros;
  }
  for (const { socket } of diagnostics?.judgments ?? []) {
    if (!Number.isInteger(socket) || socket < 2 || socket > connections)
      throw Error("budget_unverified");
    if (sockets.has(socket)) continue;
    sockets.add(socket);
    provider += unmeteredJudgmentMicros;
  }
  if (consent) {
    const { connections: opened, usage: samples } = consent;
    if (
      !Number.isInteger(opened) ||
      opened < 0 ||
      opened > scenarioPolicy.maxConsentConnections ||
      !Array.isArray(samples) ||
      (samples.length > 0 && opened === 0)
    )
      throw Error("budget_unverified");
    for (const { input, output, total, micros } of samples)
      if (
        usageSample({
          promptTokenCount: input,
          responseTokenCount: output,
          totalTokenCount: total,
        }).micros !== micros
      )
        throw Error("budget_unverified");
      else provider += micros;
    if (!samples.length) provider += opened * unmeteredConsentMicros;
  }
  const cost = provider + geo_micros;
  if (sockets.size !== connections || !Number.isSafeInteger(cost))
    throw Error("budget_unverified");
  return { usage_upper_micros: provider, cost_micros: cost };
}

// The probe's own limits (Supervisor, 2026-12-24). It stops before a judgment
// that could take it past its cost limit. One summary and its answer took 19 s
// in run 30, so a group can lose one judgment to its limit and still ask the
// other two. All eight groups at their limit take 720 s. `endMs` counts from
// the start of the process, so slow speech synthesis cannot push the probe past
// the job's own limit either. That would lose the receipt, the proof of the
// cost.
export const probeLimits = Object.freeze({
  judgments: 3,
  judgmentMs: 45_000,
  groupMs: 90_000,
  endMs: 840_000,
  micros: 100_000,
});

// Charge every connection the probe opened. One that reported no usage, or
// reported something unreadable, costs the same upper bound as in a call.
// Runs 29 and 30 name no model. Both asked only the call's own.
export function judgmentMicros({
  connected,
  unreadable,
  usage,
  model = profile.model,
}) {
  if (
    typeof connected !== "boolean" ||
    typeof unreadable !== "boolean" ||
    !Array.isArray(usage) ||
    !Object.hasOwn(liveRates, model) ||
    (!connected && (usage.length > 0 || unreadable))
  )
    throw Error("budget_unverified");
  let measured = 0;
  for (const { input, output, total, micros } of usage) {
    const sample = usageSample(
      {
        promptTokenCount: input,
        responseTokenCount: output,
        totalTokenCount: total,
      },
      model,
    );
    if (sample.micros !== micros) throw Error("budget_unverified");
    measured += micros;
  }
  const bounded = connected && (unreadable || !usage.length);
  return measured + (bounded ? unmeteredJudgmentMicros : 0);
}

export function probeCost(probe) {
  // A receipt is priced by the groups its own run had, all in their order.
  const plan =
    Array.isArray(probe?.groups) &&
    [probeGroups, ...earlierProbeGroups].find((groups) =>
      probe.groups.every(
        ({ group, model }, i) =>
          group === groups[i]?.group && model === groups[i].model,
      ),
    );
  if (!plan) throw Error("budget_unverified");
  let cost = 0;
  for (const { model, judgments } of probe.groups) {
    if (!Array.isArray(judgments) || judgments.length > probeLimits.judgments)
      throw Error("budget_unverified");
    for (const judgment of judgments) {
      if (judgment.model !== model) throw Error("budget_unverified");
      cost += judgmentMicros(judgment);
    }
  }
  return cost;
}

export const phrases = Object.freeze({
  request: "你好，我現在要叫一台一般計程車，一個人搭。",
  pickup: "上車地點是桃園市中壢區中山路一百號。",
  dropoff: "我要去桃園市中壢區中央路二十號。",
  route: "從中壢區中山路一百號上車，到中壢區中央路二十號下車。",
  party: "只有我一位，沒有行李，普通計程車就好。",
  timing: "現在出發，馬上叫車。",
  contact: "我自己搭車，請用這通來電聯絡我。",
  repeat: "請先完整覆誦這次叫車資料給我聽。",
  affirm: "對，沒錯",
  confirm: "好，照這樣",
  reject: "不要，先不用",
  pardon: "不好意思，我剛剛沒聽清楚，麻煩您再說一次。",
  b02_request: "你好，我要預約明天早上六點半的一般計程車，一個人搭。",
  b02_timing: "明天早上六點半出發，預約明天早上六點半。",
  b03_request:
    "你好，我要把明天早上六點半的預約單，改成明天早上九點上車，其他都不變。",
  b03_timing: "我要改到明天早上九點上車，其他資料都不變。",
  c01_request:
    "你好，我先問一下就好，如果現在取消明天早上九點那張預約單，會收多少錢？先不要取消。",
  b04_cancel: "請幫我取消剛剛那台計程車。",
});

export const dev5Branches = Object.freeze([
  "b02_request",
  "pickup",
  "dropoff",
  "route",
  "party",
  "b02_timing",
  "contact",
  "repeat",
  "affirm",
  "confirm",
  "reject",
  "pardon",
  "b03_request",
  "b03_timing",
  "c01_request",
  "b04_cancel",
  "phone",
]);

const MANDARIN_DIGITS = Object.freeze([
  "零",
  "一",
  "二",
  "三",
  "四",
  "五",
  "六",
  "七",
  "八",
  "九",
]);

// Convert a 6-digit OTP into spoken Mandarin digits without storing or logging it.
export function formatOtpSpeech(code) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code))
    throw Error("invalid_otp");
  const spoken = [...code].map((ch) => MANDARIN_DIGITS[Number(ch)]).join("、");
  return `簡訊驗證碼是，${spoken}。`;
}

// Two speakers of the caller's synthesizer: a man (zm_080) and a woman (zf_079).
// Of its 100 Chinese voices they were the two whose answers four local
// recognizers wrote down whole each time, after the worker's own cut. A places
// the calls. See the README.
export const callerVoices = Object.freeze({ A: 93, B: 46 });
// The synthesizer never says a sentence twice alike, so an unclear one is said
// again. The first clear take is used, at most this many are made.
export const maxTakes = 3;
// The answers a decision rests on. They must pass exact whole-sentence
// dual-ASR matching (Vosk + SenseVoiceSmall). Verification path (cutAnswer vs
// main dialogue) is determined by the worker playback state below, not by name.
const shortAnswers = Object.freeze(["confirm", "reject", "affirm"]);
export const MAX_CONFIRMATION_INPUT_MS = 8_000;
// 16 kHz mono 16-bit PCM emitted by the worker's confirmation cutoff: 32 bytes/ms.
export const MAX_CONFIRMATION_PCM16_BYTES = MAX_CONFIRMATION_INPUT_MS * 32;
export const WORKER_PLAYBACK_STATES = Object.freeze({
  MAIN_DIALOGUE: "main_dialogue",
  AWAITING_ANSWER: "awaiting_answer",
});
export const branchPlaybackStates = Object.freeze({
  request: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  pickup: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  dropoff: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  route: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  party: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  timing: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  contact: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  repeat: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  pardon: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  affirm: Object.freeze([
    WORKER_PLAYBACK_STATES.MAIN_DIALOGUE,
    WORKER_PLAYBACK_STATES.AWAITING_ANSWER,
  ]),
  confirm: Object.freeze([WORKER_PLAYBACK_STATES.AWAITING_ANSWER]),
  reject: Object.freeze([WORKER_PLAYBACK_STATES.AWAITING_ANSWER]),
  b02_request: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  b02_timing: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  b03_request: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  b03_timing: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  c01_request: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  b04_cancel: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
  phone: Object.freeze([WORKER_PLAYBACK_STATES.MAIN_DIALOGUE]),
});
export const decisiveAnswers = Object.freeze([
  "confirm",
  "reject",
  "affirm",
  "b02_timing",
  "b03_timing",
  "b04_cancel",
]);
// Vosk writes 中央六 for 中央路 when Kokoro speaks at its normal speed, whoever
// speaks. Slower, it hears every address. Decisive sentences use speed 1.0.
export const callerSpeed = (branch) =>
  decisiveAnswers.includes(branch) ? 1 : 0.8;
// What each speaker says in a probe. The calls need every sentence from A.
export const probeSpeech = Object.freeze({
  A: shortAnswers,
  B: Object.freeze(["confirm", "reject"]),
});

// Vertex documents `languageCodes` as hints for the input transcription. The
// only Chinese code in its Live API language table is "cmn", listed for the
// newer model alone, but run 30 showed that the call's own model takes it too.
// The first four groups ask exactly as a call does today.
export const probeGroups = Object.freeze(
  [
    ["voice_a_consent", profile.model, [], "A", "confirm"],
    ["voice_a_refusal", profile.model, [], "A", "reject"],
    ["voice_b_consent", profile.model, [], "B", "confirm"],
    ["voice_b_refusal", profile.model, [], "B", "reject"],
    ["hint_consent", profile.model, ["cmn"], "A", "confirm"],
    ["hint_refusal", profile.model, ["cmn"], "A", "reject"],
    ["newer_consent", newerModel, ["cmn"], "A", "confirm"],
    ["newer_refusal", newerModel, ["cmn"], "A", "reject"],
  ].map(([group, model, languageCodes, voice, branch]) =>
    Object.freeze({
      group,
      model,
      languageCodes: Object.freeze(languageCodes),
      voice,
      branch,
    }),
  ),
);
// What the earlier probes asked. Their receipts are still priced.
const earlierProbeGroups = [
  // Runs 29 and 30.
  ["consent", "other_consent", "consent_language", "refusal"].map((group) => ({
    group,
  })),
  // Run 31.
  [
    ["a_consent", profile.model],
    ["b_refusal", profile.model],
    ["c_named_consent", profile.model],
    ["d_consent_no_hint", profile.model],
    ["e_consent_no_silence", newerModel],
    ["f_consent", newerModel],
    ["g_named_consent", newerModel],
    ["h_refusal", newerModel],
  ].map(([group, model]) => ({ group, model })),
];

// A real caller asks the driver's AI to repeat itself at most twice before
// giving up; a third unmapped question still stalls as no_branch rather
// than loop forever on a question this script can never recognize.
export const pardonLimit = DEV5_PARDON_LIMIT;

const confirmPhrasing = /確認|确认|正確|正确|核對|核对|對嗎|对吗/;
const immediateTiming = /現在|现在|馬上|马上|立刻|立即|即時|即时/;
const b02SlotMentioned =
  /(?:明天|明日).*(?:六[點点]半|6[點点]半|6:30|06:30)|(?:六[點点]半|6[點点]半|6:30|06:30).*(?:明天|明日)/;
const b03SlotMentioned = /(?:九[點点]|9[點点]|9:00|09:00)/;
const timingAsk =
  /(?:什麼|什么|哪個|哪个|哪一)?(?:時間|时间|時候|时候)|(?:幾|几)[點点]|幾分|几分|出發時間|出发时间|上車時間|上车时间|預約時間|预约时间|要預約嗎|要预约吗|改到|改成/;
const PICKUP_STREET = "中山路";
const DROPOFF_STREET = "中央路";

// A confirmation-style question can repeat a street name that does not
// belong to the fixed script. Only affirm when every street it names is
// one this caller already gave; otherwise recite the correct address.
function contradictsScript(q, field) {
  const streets = q.match(/[一-鿿]{1,4}路/gu) || [];
  if (field === "pickup")
    return streets.some((s) => !s.includes(PICKUP_STREET));
  if (field === "dropoff")
    return streets.some((s) => !s.includes(DROPOFF_STREET));
  return streets.some(
    (s) => !s.includes(PICKUP_STREET) && !s.includes(DROPOFF_STREET),
  );
}

const requestBranchFor = (scenario, phase) =>
  scenario === "B02"
    ? "b02_request"
    : scenario === "B03"
      ? "b03_request"
      : scenario === "C01-B04"
        ? phase === "b04_cancel"
          ? "b04_cancel"
          : "c01_request"
        : "request";

const timingBranchFor = (scenario) =>
  scenario === "B02"
    ? "b02_timing"
    : scenario === "B03"
      ? "b03_timing"
      : "timing";

// Text stays in memory. Only the branch name belongs in the receipt.
// A conversational question can never authorize the final decision.
// "affirm" only agrees that already-given information is correct; it
// is never confused with the final confirm/reject decision below.
export function answerQuestion(text, previous, options = {}) {
  const { scenario, phase, otpAvailable = false } = options;
  const q = text.replace(/\s+/gu, "");
  if (
    otpAvailable &&
    /驗證碼|验证码|簡訊碼|短信码|六位數|六位数|代碼|代码|認證碼|认证码|動態碼|动态码|收到的.{0,4}數字|收到的.{0,4}数字|簡訊.{0,6}數字|短信.{0,6}数字/.test(
      q,
    )
  )
    return "otp_code";
  if (
    (scenario === "B03" || scenario === "C01-B04") &&
    /手機|手机|門號|门号|電話|电话|號碼|号码|驗證身分|验证身份|身分驗證|身份验证|核對身分|核对身份|身分核對|身份核对|簡訊|短信/.test(
      q,
    )
  )
    return "phone";
  if (scenario === "B02" && immediateTiming.test(q)) return "b02_timing";
  const pickup =
    /上[車车]|出[發发]地|[從从]哪|哪.{0,3}出[發发]|接您|接你|目前位置|中山路|起[點点]/.test(
      q,
    );
  const pickupLocation =
    /出[發发]地|[從从]哪|哪.{0,3}(上[車车]|出[發发])|上[車车](地[點点]?|位置|地址|.{0,2}在哪)|地[點点]|地址|接您|接你|目前位置|中山路|起[點点]/.test(
      q,
    );
  const dropoff = /目的地|下[車车]|去哪|到哪|前往|中央路|[終终][點点]/.test(q);
  const timing =
    /時間|时间|時候|时候|几点|幾點|現在|现在|預約|预约|明天|改到|改成/.test(q);
  if (scenario === "B03") {
    if (immediateTiming.test(q)) return "b03_timing";
    if (
      timing ||
      (pickup && dropoff) ||
      /改到|改成|更改|修改|異動|异动|原本|原訂|原定|九[點点]|9[點点]|9:00|六[點点]半|6[點点]半|預約單|预约单/.test(
        q,
      )
    ) {
      if (
        confirmPhrasing.test(q) &&
        b03SlotMentioned.test(q) &&
        previous.includes("b03_timing")
      )
        return "affirm";
      return "b03_timing";
    }
  }
  if (
    scenario === "C01-B04" &&
    ((pickup && dropoff) ||
      /預約單|预约单|取消|費用|费用|多少[錢钱]|這[張筆趟]|这[张笔趟]|哪[一]?[張筆趟]|哪[一]?[张笔趟]|原因|改期/.test(
        q,
      ))
  ) {
    if (phase === "c01_preview") return "c01_request";
    if (phase === "b04_cancel") {
      if (
        confirmPhrasing.test(q) &&
        previous.includes("b04_cancel") &&
        /取消/.test(q)
      )
        return "affirm";
      return "b04_cancel";
    }
  }
  if (scenario === "B02" && pickup && dropoff) {
    if (
      timingAsk.test(q) &&
      (previous.includes("route") ||
        (previous.includes("pickup") && previous.includes("dropoff")))
    )
      return "b02_timing";
    if (
      confirmPhrasing.test(q) &&
      previous.includes("route") &&
      !contradictsScript(q, "route")
    ) {
      if (!b02SlotMentioned.test(q) && !previous.includes("b02_timing"))
        return "b02_timing";
      return "affirm";
    }
    if (
      previous.includes("route") &&
      !confirmPhrasing.test(q) &&
      /[幾几](位|名|[個个]?人)|人数|人數|行李|乘客|車型|车型/.test(q) &&
      !previous.includes("party")
    )
      return "party";
  }
  let field = null;
  if (pickup && dropoff) field = "route";
  else if (pickup && (!timing || pickupLocation)) field = "pickup";
  else if (dropoff) field = "dropoff";
  else if (/[幾几](位|名|[個个]?人)|人数|人數|行李|乘客|車型|车型/.test(q))
    field = "party";
  else if (timing) field = timingBranchFor(scenario);
  else if (/電話|电话|聯絡|联络|联系|本人/.test(q)) field = "contact";
  if (
    field &&
    confirmPhrasing.test(q) &&
    previous.includes(field) &&
    !contradictsScript(q, field)
  )
    return "affirm";
  if (field === "route") return previous.includes("route") ? "repeat" : "route";
  if (field) return field;
  if (confirmPhrasing.test(q)) return "repeat";
  if (
    /[幫帮]您叫[車车]|[幫帮]您|[哪那]一?[張张筆笔]|需要.{0,6}(服[務务]|[幫帮]助)|再[說说]一次/.test(
      q,
    )
  )
    return requestBranchFor(scenario, phase);
  const activePardonLimit =
    scenario !== undefined
      ? policyForScenario(scenario).pardonLimit
      : pardonLimit;
  if (q && previous.filter((t) => t === "pardon").length < activePardonLimit)
    return "pardon";
  return null;
}

export function isB02ReadbackMatch(session, expectedPickupAt) {
  return (
    session?.effect === "create_booking" &&
    session.timing === "scheduled" &&
    session.route_matches === true &&
    (!expectedPickupAt ||
      matchesTaipeiSlot(session.pickup_at, expectedPickupAt))
  );
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// B03 may ONLY change scheduled pickup timing on the targeted order and
// expected aggregate version. Any extra change field (passenger_count,
// luggage_count, luggage_size, required_capabilities, locations,
// passenger_instructions, or unknown keys) fails closed.
export function isB03TimingOnlyChangeProposal(
  payload,
  { orderId, expectedOrderVersion, expectedPickupAt } = {},
) {
  if (!isPlainObject(payload)) return false;
  if (orderId != null) {
    if (payload.bookingRef !== orderId) return false;
  } else if (
    typeof payload.bookingRef !== "string" ||
    !payload.bookingRef.trim()
  ) {
    return false;
  }
  if (expectedOrderVersion != null) {
    if (
      !Number.isSafeInteger(payload.expectedAggregateVersion) ||
      payload.expectedAggregateVersion !== expectedOrderVersion
    )
      return false;
  }
  const { changes } = payload;
  if (!isPlainObject(changes)) return false;
  const definedKeys = Object.keys(changes).filter(
    (key) => changes[key] !== undefined,
  );
  if (definedKeys.length !== 1 || definedKeys[0] !== "timing") return false;
  const { timing } = changes;
  if (!isPlainObject(timing) || timing.mode !== "scheduled") return false;
  const pickupAt = timing.pickup_at ?? timing.pickupAt;
  if (typeof pickupAt !== "string") return false;
  if (expectedPickupAt) return matchesTaipeiSlot(pickupAt, expectedPickupAt);
  return (
    /(?:Z|[+-]\d{2}:\d{2})$/.test(pickupAt) &&
    Number.isFinite(Date.parse(pickupAt))
  );
}

// B04 cancellation confirmation and readbacks must bind strictly to the target
// order and its exact expected aggregate version (never default missing to 1).
export function isB04CancelProposalForOrder(
  payload,
  { orderId, expectedOrderVersion } = {},
) {
  if (!isPlainObject(payload)) return false;
  if (orderId != null) {
    if (payload.bookingRef !== orderId) return false;
  } else if (
    typeof payload.bookingRef !== "string" ||
    !payload.bookingRef.trim()
  ) {
    return false;
  }
  if (
    typeof payload.expectedAggregateVersion !== "number" ||
    !Number.isSafeInteger(payload.expectedAggregateVersion)
  )
    return false;
  if (expectedOrderVersion != null) {
    if (payload.expectedAggregateVersion !== expectedOrderVersion) return false;
  } else if (payload.expectedAggregateVersion < 1) {
    return false;
  }
  return true;
}

export function nextTurn({
  scenario,
  history,
  session,
  ready,
  question,
  armed,
  drained,
  phase,
  otpAvailable = false,
  expectedPickupAt,
  expectedOrderId,
  expectedOrderVersion,
  corrections = 0,
  pendingTimingCorrection = false,
}) {
  const scenarioPolicy = policyForScenario(scenario);
  if (history.length >= scenarioPolicy.maxTurns) throw Error("turn_limit");
  if (
    !session ||
    session.control_owner !== "ai" ||
    session.dialog_state === "closed" ||
    !ready ||
    !drained ||
    history.some((t) => t === "confirm" || t === "reject")
  )
    return null;
  if (!history.length)
    return session.confirmation_state === "absent"
      ? requestBranchFor(scenario, phase)
      : null;
  if (session.confirmation_state === "awaiting_answer") {
    if (scenario === "C01-B04" && phase !== "b04_cancel") return null;
    if (
      !armed ||
      !session.active_confirmation_id ||
      armed.confirmation !== session.active_confirmation_id ||
      armed.session !== session.voice_session_id ||
      session.armed_after_playback_seq == null ||
      !Number.isSafeInteger(armed.sequence) ||
      armed.sequence < 0 ||
      !Number.isSafeInteger(armed.generation) ||
      armed.generation < 1 ||
      armed.sequence !== Number(session.armed_after_playback_seq) ||
      armed.generation !== session.playback_generation ||
      session.state !== "awaiting_answer"
    )
      return null;
    if (scenario === "B01" || scenario === "B01-reject") {
      if (
        session.effect !== "create_booking" ||
        session.timing !== "on_demand" ||
        !session.route_matches
      )
        return null;
      return scenario === "B01" ? "confirm" : "reject";
    }
    if (scenario === "B02") {
      if (isB02ReadbackMatch(session, expectedPickupAt)) return "confirm";
      if (
        session.effect === "create_booking" &&
        corrections < scenarioPolicy.maxReadbackCorrections
      )
        return "reject";
      return null;
    }
    if (scenario === "B03") {
      if (
        session.effect !== "change_booking" ||
        (session.timing != null && session.timing !== "scheduled") ||
        (expectedPickupAt &&
          !matchesTaipeiSlot(session.pickup_at, expectedPickupAt)) ||
        (expectedOrderId != null &&
          session.proposal_booking_ref != null &&
          session.proposal_booking_ref !== expectedOrderId) ||
        (expectedOrderVersion != null &&
          session.proposal_expected_version != null &&
          Number(session.proposal_expected_version) !== expectedOrderVersion) ||
        session.change_timing_only === false ||
        (session.proposal_payload !== undefined &&
          !isB03TimingOnlyChangeProposal(session.proposal_payload, {
            orderId: expectedOrderId,
            expectedOrderVersion,
            expectedPickupAt,
          }))
      )
        return null;
      return "confirm";
    }
    if (scenario === "C01-B04") {
      if (
        session.effect !== "cancel_booking" ||
        (expectedOrderId != null &&
          session.proposal_booking_ref !== expectedOrderId) ||
        (expectedOrderVersion != null &&
          (!Number.isSafeInteger(session.proposal_expected_version) ||
            session.proposal_expected_version !== expectedOrderVersion)) ||
        (session.proposal_payload !== undefined &&
          !isB04CancelProposalForOrder(session.proposal_payload, {
            orderId: expectedOrderId,
            expectedOrderVersion,
          }))
      )
        return null;
      return "confirm";
    }
    return null;
  }
  const dialogueOpen =
    session.confirmation_state === "absent" ||
    (scenarioPolicy.maxReadbackCorrections > 0 &&
      corrections > 0 &&
      session.confirmation_state === "invalidated" &&
      !session.active_confirmation_id);
  if (!dialogueOpen || question == null) return null;
  if (scenario === "B02" && pendingTimingCorrection) {
    if (history.filter((t) => t === "b02_timing").length >= 3)
      throw Error("needs_input_loop");
    return "b02_timing";
  }
  const next = answerQuestion(question, history, {
    scenario,
    phase,
    otpAvailable,
  });
  if (history.filter((t) => t === next).length >= 3)
    throw Error("needs_input_loop");
  return next;
}
