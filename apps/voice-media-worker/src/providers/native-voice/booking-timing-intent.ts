import { createHash } from "node:crypto";
import type {
  VoiceAgentToolCall,
  VoiceToolExecutionResult,
} from "@drts/contracts";

export type BookingTimingUtteranceSignal =
  | "scheduled"
  | "immediate"
  | "existing_booking_reference"
  | "negated_reservation"
  | "neutral";

export type BookingTimingIntentState = "unknown" | "scheduled" | "immediate";

/** Strictly non-PII tracker state. Never includes raw caller transcripts or digests. */
export interface BookingTimingTrackerSnapshot {
  readonly intent: BookingTimingIntentState;
  readonly awaitingClarification: boolean;
  readonly clarificationCount: number;
  readonly utteranceSeq: number;
  readonly clarifiedAtUtteranceSeq: number;
}

export const TIMING_MODE_MISMATCH_CLARIFICATION_ACTION =
  "請先向來電者確認是要現在出發，還是預約指定日期與時間，確認後再重新呼叫 prepare_booking。";

const TIMING_MODE_MISMATCH_ERROR_MESSAGE =
  "Caller mentioned a reservation or future time, which conflicts with timing.mode=on_demand. Do not create an on-demand proposal and do not retry prepare_booking with on_demand before the caller replies. Ask the caller once whether they want a car right now or a scheduled reservation at a specific date and time (if you have already asked, wait for the caller's reply without repeating the question), then call prepare_booking with mode=scheduled and pickup_at or with the confirmed timing.";

const MAX_FRAGMENT_CHARS = 500;
const MAX_TRACKED_ITEMS = 256;
const MEANINGFUL_TEXT_RE = /[\p{L}\p{N}]/u;

// Simplified forms that ASR may emit for timing and booking intent words.
const SIMPLIFIED_TO_TRADITIONAL: Readonly<Record<string, string>> = {
  预: "預",
  约: "約",
  订: "訂",
  单: "單",
  现: "現",
  马: "馬",
  点: "點",
  号: "號",
  车: "車",
  询: "詢",
  问: "問",
  认: "認",
  确: "確",
  帮: "幫",
  时: "時",
  间: "間",
  礼: "禮",
  周: "週",
  后: "後",
  这: "這",
  个: "個",
  钟: "鐘",
  变: "變",
  换: "換",
  别: "別",
  离: "離",
  迟: "遲",
  刚: "剛",
  来: "來",
  过: "過",
  对: "對",
  错: "錯",
  没: "沒",
  说: "說",
  请: "請",
  驾: "駕",
  机: "機",
  两: "兩",
  晚: "晚",
  笔: "筆",
  趟: "趟",
  台: "台",
  退: "退",
  删: "刪",
  给: "給",
  听: "聽",
  记: "記",
  结: "結",
  账: "帳",
  开: "開",
  转: "轉",
  接: "接",
  还: "還",
  经: "經",
  已: "已",
  状: "狀",
  态: "態",
  牌: "牌",
  头: "頭",
  几: "幾",
  发: "發",
  儿: "兒",
  阵: "陣",
  为: "為",
  们: "們",
  让: "讓",
  办: "辦",
  无: "無",
  里: "裡",
  边: "邊",
  处: "處",
};

const CLAUSE_SPLIT_RE = /[，,、。！？!?;；\n]+/u;
const STRIP_PARTICLES_RE = /[嗯恩啊喔哦對是好啦吧了的\s]+/gu;

// Existing-booking inquiries, status lookups, and change/cancel requests.
// Must NOT match new-booking requests such as "我要預約...", "幫我預約...",
// or polite "請問可以幫我預約...".
const EXISTING_BOOKING_INQUIRY_RE =
  /(?:查|查詢|幫我查|幫我看|看一下)(?!.*(?:能不能|可不可以|能否|可以|要|想)\s*(?:預約|預訂|預定)).*(?:預約單|預約的那(?:一)?(?:筆|趟|台)|(?:我的|我(?:明天|後天|今天)?的)?預約(?!明天|後天|今天|早上|上午|中午|下午|晚上|晚間|[0-9一二兩三四五六七八九十])|剛(?:剛|才)預|之前預|原本預|既有|訂單)|確認一下.*(?:預約單|預約的那(?:一)?(?:筆|趟|台)|剛(?:剛|才)預|之前預|原本預|既有|訂單)|(?:預約單|既有的預約|之前的預約|原本的預約|本來的預約|剛(?:剛|才)預約(?:的|了)?|已經預約(?:了|的)?|預約的那(?:一)?(?:筆|趟|台)|(?:預約|訂單)(?:編號|狀態|紀錄|記錄|進度))|(?:我有(?:一筆|一個)?|請問|想問|要問|詢問).*(?:預約單|預約的那(?:一)?(?:筆|趟|台)|剛(?:剛|才)(?:的)?預約|之前(?:的)?預約|原本(?:的)?預約|已經預約)|(?:我(?:有(?:一筆|一個)?)?.*)?預約(?:單|的)?.*(?:司機(?:到了|來了|(?:現在)?在哪(?!(?:裡|邊)?(?:等|上車|搭車|坐車))|是誰|幾點到|還有多久|電話|聯絡)|車(?:子)?(?:(?:現在)?在哪(?!(?:裡|邊)?(?:等|上車|搭車|坐車))|開到哪|到哪了|到了嗎|到了沒|來了嗎|來了沒)|車牌|狀態|到了嗎|到了沒|來了嗎|來了沒|派(?:車|司機)了?(?:嗎|沒)|出車了?(?:嗎|沒))/u;

const EXISTING_BOOKING_MUTATION_RE =
  /(?:取消|退掉|刪掉|改單|修改|更改|變更).*(?:預約|訂單|那(?:一)?(?:筆|趟)|明天|後天|這筆)|(?:預約|訂單).*(?:要取消|想取消|幫我取消|要改|想改|幫我改|改成|改到|改期|延後|提前)/u;

// Negation helpers with narrow scope so affirmative future times or negated
// immediate phrases (e.g. "不要馬上出發", "不是明天是後天早上六點半") are preserved.
const STORE_NAME_DENIAL_RE = /(?:不是時間|是店名|是地名|那是店名|那是地名)/u;

const NEGATED_RESERVATION_VERB_RE =
  /(?:不要|不用|不是|別|不用再|不必|不需(?:要)?|非|免)\s*(?:預約|預訂|預定|排程)/u;

const CONTRASTIVE_RESERVATION_PIVOT_RE =
  /(?:而是|改(?:成|為|約|訂|預約)|換(?:成|為)|是要|是(?:預約|預訂|預定)|要(?:預約|預訂|預定))/u;

const IMMEDIATE_NEGATION_PREFIX_RE =
  /(?:(?:並|也|都)?(?:不要|不用再|不用|不是|別|不必|不需(?:要)?|非|免|並非|不想|不打算|不行|不可以|不能|沒辦法|無法|不方便)|先(?:不要|不用)|暫時(?:不要|不用)|\bnot(?:\s+(?:for\s+)?right)?\s*|\bdon'?t\s+(?:want(?:\s+to)?|need(?:\s+to)?|send(?:\s+(?:a\s+car|the\s+car|a\s+taxi|it))?)\s*)(?:要|想|打算|請|讓|叫|派|幫我|幫我們|給我|給我們|你|你們|您|我|我們|他|司機|車子|車|說|指|就|還|先|再|才|現在|馬上|立刻|立即|即刻|即時|直接|\s)*$/u;

const BARE_IMMEDIATE_FOR_NEGATION_RE =
  /(?:現在(?!\s*(?:在|的?(?:位置|地點|地址|定位|地方|這邊|這裡)))|即時|\bnow\b)/gu;

const POSTFIX_NEGATED_NOW_RE =
  /(?:現在|馬上|立刻|立即|即時)\s*(?:我|我們)?(?:先|還|都)?(?:不要|不用再?|不需要|不必|不想|別|不行|不可以|不能|沒辦法|無法|不方便|不急|不用急)(?:\s*(?:叫車|派車|出發|要車|搭車|坐車|來接|過來|上車|走|要|坐|啦|喔|哦|啊|吧|了|耶))?$/u;

// Strong immediate-departure cues (excluding "馬上幫我預約" style requests).
const STRONG_IMMEDIATE_RE =
  /(?:馬上|立刻|立即|即刻|即時(?:叫車|派車|出發|要車|搭車)|直接(?:派車|叫車|出發)|改(?:成|為)?現在|換(?:成|為)?現在|改(?:成|為)?馬上|就是現在|就現在|right\s+now|immediately|asap|on[\s-]?demand)(?!\s*(?:幫我)?(?:預約|預訂|預定))/gu;

// "現在" when indicating departure (excludes "現在在..." / "現在的位置..." and "現在想預約...").
const NOW_DEPARTURE_RE =
  /現在(?:\s*(?:就要|要車|要搭|要走|出發|叫車|派車|過來|來接|上車(?!地點|位置|處)|搭車|走|要一台|叫一台|需(?:要)?車|要的))/gu;

const STANDALONE_IMMEDIATE_SET = new Set([
  "現在",
  "馬上",
  "立刻",
  "立即",
  "即時",
  "now",
]);

// Scheduled / reservation / future date & clock-time cues.
const RESERVATION_VERB_RE =
  /(?:預約|預訂|預定|先訂|提前訂|提前叫|事先訂|\b(?:schedule|scheduled|reserve|reservation|pre-?book|book\s+in\s+advance)\b)/u;

const FUTURE_RELATIVE_DATE_RE =
  /(?:明天|明日|明早|明晚|明午|明下午|後天|後日|大後天|下(?:個)?(?:週|星期|禮拜)[一二三四五六日天末]?|(?:這|本)?(?:週|星期|禮拜)[一二三四五六日天]|下(?:個)?月|\btomorrow\b|\bday\s+after\s+tomorrow\b|\bnext\s+(?:week|mon|tue|wed|thu|fri|sat|sun))/u;

const EXPLICIT_CALENDAR_DATE_RE =
  /(?:[0-9]{1,2}|[一二三四五六七八九十]{1,3})月(?:[0-9]{1,2}|[一二三四五六七八九十]{1,3})[日號]|\b20\d{2}[-/]\d{1,2}[-/]\d{1,2}\b/u;

const CLOCK_24H_RE = /\b(?:[01]?[0-9]|2[0-3]):[0-5][0-9]\b/u;
const CLOCK_AMPM_RE =
  /\b(?:1[0-2]|[1-9])(?::[0-5][0-9])?\s*(?:a\.?m\.?|p\.?m\.?)\b/u;

// Chinese clock hours 0, 2-23 (excludes bare 一點 which is commonly an adverb/location word).
const ZH_HOUR_NON_ONE =
  "(?:(?:2[0-3]|1[0-9]|[02-9])|(?:零|二|兩|三|四|五|六|七|八|九|十[一二三四五六七八九]?|二十[一二三]?))";
const ZH_CLOCK_SUFFIX =
  "(?:半|鐘|整|[0-5]?[0-9]分?|[零一二三四五六七八九十]{1,3}分?)?";

const QUALIFIED_CLOCK_ZH_NON_ONE_RE = new RegExp(
  `(?:早上|上午|清晨|凌晨|半夜|中午|下午|傍晚|晚上|晚間|今晚|今早)${ZH_HOUR_NON_ONE}點${ZH_CLOCK_SUFFIX}`,
  "u",
);

const BARE_CLOCK_ZH_NON_ONE_RE = new RegExp(
  `(?<![0-9])${ZH_HOUR_NON_ONE}點${ZH_CLOCK_SUFFIX}`,
  "gu",
);

// Common POI / store-name suffixes that follow clock-like words without being a departure time.
const CLOCK_POI_SUFFIX_RE =
  /^(?:水|檔|便利商店|超商|餐廳|餐館|咖啡|茶館|茶坊|飲料|小吃|麵館|麵店|火鍋|燒烤|烘焙|門市|百貨|商行|小館|食堂|居酒屋|早午餐|水餃|店名|地名)/u;

// Hour 1 is treated as a clock time only when paired with a temporal qualifier or minute/half/o'clock suffix.
const CLOCK_ZH_ONE_RE =
  /(?:早上|上午|清晨|凌晨|半夜|中午|下午|傍晚|晚上|晚間|今晚|今早|今天|明天|後天)[一1]點(?:半|鐘|整|[0-5]?[0-9]分?|[零一二三四五六七八九十]{1,3}分?)?|[一1]點(?:半|鐘|整|[0-5]?[0-9]分|[零一二三四五六七八九十]{1,3}分)|(?<![0-9])1點/u;

const NEGATED_SPECIFIC_TIME_RE = new RegExp(
  `(?:不要|不用|不是|別)\\s*(?:明天|明日|明早|明晚|明午|明下午|後天|後日|大後天|下(?:個)?(?:週|星期|禮拜)[一二三四五六日天末]?|晚點|晚一點|稍後|(?:(?:早上|上午|清晨|凌晨|半夜|中午|下午|傍晚|晚上|晚間|今晚|今早)?(?:${ZH_HOUR_NON_ONE}|[一1])點${ZH_CLOCK_SUFFIX}))`,
  "gu",
);

const SELF_CORRECTION_RE =
  /(?:不對|錯了|改(?:成|為|約|訂|到|用|在)?|換(?:成|為|到)?|還是|算了|其實|等等|等一下|先不要|再(?:出發|叫車|派車|過來|來接|上車|搭車))/u;

const BARE_CLOCK_TEMPORAL_FOLLOW_RE =
  /^(?:左右|前後|之前|以前|之後|以後|前|後|整|準時|再|要(?:出發|搭車|上車|叫車|派車|去|走)|出發|來接|過來|上車|搭車)/u;

const ZH_RELATIVE_COUNT =
  "(?:[1-9][0-9]*|(?:[二三四五六七八九]?十[一二三四五六七八九]?|[一二兩三四五六七八九]))";
const ZH_HOUR_UNIT = "(?:小時|鐘頭)";
const ZH_RELATIVE_HOURS = `(?:半個?${ZH_HOUR_UNIT}|[0-9]+(?:\\.[0-9]+)?(?:個半|個)?${ZH_HOUR_UNIT}|[一二兩三四五六七八九十]+(?:個半|個)?${ZH_HOUR_UNIT})`;
const ZH_RELATIVE_DAYS_OR_WKS = `(?:${ZH_RELATIVE_COUNT}(?:天|日|(?:個)?(?:週|星期|禮拜)))`;
const ZH_RELATIVE_OFFSET = `(?:${ZH_RELATIVE_DAYS_OR_WKS}|${ZH_RELATIVE_HOURS}|${ZH_RELATIVE_COUNT}分鐘|一刻鐘)`;

const FUTURE_TIME_OF_DAY_OR_OFFSET_RE = new RegExp(
  `(?:今晚|今天晚上|今天下午|今天中午|今天傍晚)|(?:過|再過)?${ZH_RELATIVE_OFFSET}(?:後|以後|之後)|(?:過|再過)${ZH_RELATIVE_OFFSET}(?:再)?(?:出發|叫車|派車|搭車|坐車|上車|過來|來接|去|走)?|再等${ZH_RELATIVE_OFFSET}(?:(?:後|以後|之後)|(?:再|才要|才|要)?(?:出發|叫車|派車|搭車|坐車|上車|過來|來接|接我|去|走))?|(?<!已經|都)等${ZH_RELATIVE_OFFSET}(?:(?:後|以後|之後)|(?:再|才要|才|要)?(?:出發|叫車|派車|搭車|坐車|上車|過來|來接|接我|去|走))|(?:晚點|晚一點|稍後|等一下|等會兒|過一陣子|過會兒)(?:再|才要|才|要)?(?:出發|叫車|派車|搭車|坐車|上車|過來|來接|接我|去|走)|\\bin\\s+(?:an?\\s+(?:hour|day|week)|half\\s+an\\s+hour|[1-9][0-9]*\\s*(?:min(?:ute)?s?|hours?|hrs?|days?|weeks?))\\b`,
  "u",
);

function normalizeText(raw: string): string {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/./gu, (ch) => SIMPLIFIED_TO_TRADITIONAL[ch] ?? ch)
    .trim();
}

function digestNormalized(normalized: string): string {
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

interface BareClockMatch {
  readonly index: number;
  readonly hasTemporalFollow: boolean;
}

interface ClauseClassification {
  readonly signal: BookingTimingUtteranceSignal;
  readonly weakBareClockOnly: boolean;
  readonly hasOverrideCue: boolean;
  readonly negatedSpecificTimeOnly?: boolean;
}

function findBareClockMatch(clause: string): BareClockMatch | null {
  for (const match of clause.matchAll(BARE_CLOCK_ZH_NON_ONE_RE)) {
    const start = match.index;
    if (start === undefined) continue;
    const trailing = clause.slice(start + match[0].length);
    if (CLOCK_POI_SUFFIX_RE.test(trailing)) continue;
    return {
      index: start,
      hasTemporalFollow: BARE_CLOCK_TEMPORAL_FOLLOW_RE.test(trailing),
    };
  }
  return null;
}

function hasStrongScheduledSignal(clause: string): boolean {
  return (
    RESERVATION_VERB_RE.test(clause) ||
    FUTURE_RELATIVE_DATE_RE.test(clause) ||
    EXPLICIT_CALENDAR_DATE_RE.test(clause) ||
    CLOCK_24H_RE.test(clause) ||
    CLOCK_AMPM_RE.test(clause) ||
    QUALIFIED_CLOCK_ZH_NON_ONE_RE.test(clause) ||
    CLOCK_ZH_ONE_RE.test(clause) ||
    FUTURE_TIME_OF_DAY_OR_OFFSET_RE.test(clause)
  );
}

function findImmediateMatchIndex(clause: string): number {
  let earliest = -1;
  for (const pattern of [STRONG_IMMEDIATE_RE, NOW_DEPARTURE_RE]) {
    for (const match of clause.matchAll(pattern)) {
      const start = match.index;
      if (start === undefined) continue;
      if (IMMEDIATE_NEGATION_PREFIX_RE.test(clause.slice(0, start))) continue;
      if (earliest === -1 || start < earliest) earliest = start;
    }
  }
  if (earliest !== -1) return earliest;
  const stripped = clause.replace(STRIP_PARTICLES_RE, "");
  if (STANDALONE_IMMEDIATE_SET.has(stripped)) return 0;
  return -1;
}

function hasNegatedImmediate(clause: string): boolean {
  for (const pattern of [
    STRONG_IMMEDIATE_RE,
    NOW_DEPARTURE_RE,
    BARE_IMMEDIATE_FOR_NEGATION_RE,
  ]) {
    for (const match of clause.matchAll(pattern)) {
      const start = match.index;
      if (start === undefined) continue;
      if (IMMEDIATE_NEGATION_PREFIX_RE.test(clause.slice(0, start))) {
        return true;
      }
    }
  }
  return POSTFIX_NEGATED_NOW_RE.test(clause);
}

function findScheduledMatchIndex(
  clause: string,
  bareMatch: BareClockMatch | null,
): number {
  const patterns = [
    RESERVATION_VERB_RE,
    FUTURE_RELATIVE_DATE_RE,
    EXPLICIT_CALENDAR_DATE_RE,
    CLOCK_24H_RE,
    CLOCK_AMPM_RE,
    QUALIFIED_CLOCK_ZH_NON_ONE_RE,
    CLOCK_ZH_ONE_RE,
    FUTURE_TIME_OF_DAY_OR_OFFSET_RE,
  ];
  let earliest = -1;
  for (const pattern of patterns) {
    const match = pattern.exec(clause);
    if (match && (earliest === -1 || match.index < earliest)) {
      earliest = match.index;
    }
  }
  if (bareMatch && (earliest === -1 || bareMatch.index < earliest)) {
    earliest = bareMatch.index;
  }
  return earliest;
}

function classifyImmediateVsScheduled(clause: string): ClauseClassification {
  const immediateIdx = findImmediateMatchIndex(clause);
  const strongScheduled = hasStrongScheduledSignal(clause);
  const bareMatch = findBareClockMatch(clause);
  const scheduled = strongScheduled || bareMatch !== null;
  const weakBareClockOnly =
    !strongScheduled && bareMatch !== null && !bareMatch.hasTemporalFollow;
  const hasOverrideCue = SELF_CORRECTION_RE.test(clause);

  if (immediateIdx !== -1 && scheduled) {
    const scheduledIdx = findScheduledMatchIndex(clause, bareMatch);
    if (immediateIdx >= scheduledIdx) {
      return { signal: "immediate", weakBareClockOnly: false, hasOverrideCue };
    }
    if (!weakBareClockOnly || hasOverrideCue) {
      return {
        signal: "scheduled",
        weakBareClockOnly,
        hasOverrideCue,
      };
    }
    return { signal: "immediate", weakBareClockOnly: false, hasOverrideCue };
  }
  if (immediateIdx !== -1) {
    return { signal: "immediate", weakBareClockOnly: false, hasOverrideCue };
  }
  if (scheduled) {
    return { signal: "scheduled", weakBareClockOnly, hasOverrideCue };
  }
  if (hasNegatedImmediate(clause)) {
    return {
      signal: "scheduled",
      weakBareClockOnly: false,
      hasOverrideCue,
    };
  }
  return { signal: "neutral", weakBareClockOnly: false, hasOverrideCue };
}

function classifyClause(clause: string): ClauseClassification {
  const trimmed = clause.trim();
  if (!trimmed) {
    return {
      signal: "neutral",
      weakBareClockOnly: false,
      hasOverrideCue: false,
    };
  }

  if (
    EXISTING_BOOKING_INQUIRY_RE.test(trimmed) ||
    EXISTING_BOOKING_MUTATION_RE.test(trimmed)
  ) {
    return {
      signal: "existing_booking_reference",
      weakBareClockOnly: false,
      hasOverrideCue: false,
    };
  }

  if (STORE_NAME_DENIAL_RE.test(trimmed)) {
    return {
      signal:
        findImmediateMatchIndex(trimmed) !== -1
          ? "immediate"
          : "negated_reservation",
      weakBareClockOnly: false,
      hasOverrideCue: false,
    };
  }

  const negatedVerb = NEGATED_RESERVATION_VERB_RE.exec(trimmed);
  if (negatedVerb) {
    const after = trimmed.slice(negatedVerb.index + negatedVerb[0].length);
    const pivot = CONTRASTIVE_RESERVATION_PIVOT_RE.exec(after);
    if (pivot) {
      return classifyClause(after.slice(pivot.index));
    }
    const contrastiveIs = /(?<!不)是/u.exec(after);
    if (contrastiveIs) {
      const afterIs = classifyClause(after.slice(contrastiveIs.index + 1));
      if (afterIs.signal === "scheduled" || afterIs.signal === "immediate") {
        return afterIs;
      }
    }
    if (findImmediateMatchIndex(trimmed) !== -1) {
      return {
        signal: "immediate",
        weakBareClockOnly: false,
        hasOverrideCue: false,
      };
    }
    const hasOverrideCue = SELF_CORRECTION_RE.test(trimmed);
    const isContrastiveTimeOnly =
      /^(?:並)?不是/u.test(negatedVerb[0]) &&
      (hasStrongScheduledSignal(after) || findBareClockMatch(after) !== null) &&
      !hasOverrideCue;
    return {
      signal: "negated_reservation",
      weakBareClockOnly: false,
      hasOverrideCue,
      negatedSpecificTimeOnly: isContrastiveTimeOnly,
    };
  }

  let strippedAnyTime = false;
  const residual = trimmed.replace(NEGATED_SPECIFIC_TIME_RE, () => {
    strippedAnyTime = true;
    return " ";
  });
  if (strippedAnyTime) {
    const residualResult = classifyImmediateVsScheduled(residual);
    if (
      residualResult.signal === "scheduled" ||
      residualResult.signal === "immediate"
    ) {
      return residualResult;
    }
    return {
      signal: "negated_reservation",
      weakBareClockOnly: false,
      hasOverrideCue: SELF_CORRECTION_RE.test(trimmed),
      negatedSpecificTimeOnly: true,
    };
  }

  return classifyImmediateVsScheduled(trimmed);
}

/**
 * Classifies a caller utterance into a booking-timing intent signal.
 * Clauses are evaluated left-to-right so later self-corrections override
 * earlier clauses in the same utterance.
 */
export function classifyCallerTimingUtterance(
  transcript: string,
): BookingTimingUtteranceSignal {
  const normalized = normalizeText(transcript);
  if (!normalized) return "neutral";

  const clauses = normalized.split(CLAUSE_SPLIT_RE);
  let result: BookingTimingUtteranceSignal = "neutral";
  let resultWasNegatedSpecificTimeOnly = false;
  for (const clause of clauses) {
    const classified = classifyClause(clause);
    const {
      signal,
      weakBareClockOnly,
      hasOverrideCue,
      negatedSpecificTimeOnly,
    } = classified;
    if (signal === "immediate") {
      result = "immediate";
      resultWasNegatedSpecificTimeOnly = false;
    } else if (signal === "negated_reservation") {
      if (
        negatedSpecificTimeOnly &&
        !hasOverrideCue &&
        (result === "scheduled" || result === "immediate")
      ) {
        continue;
      }
      result = "negated_reservation";
      resultWasNegatedSpecificTimeOnly = Boolean(negatedSpecificTimeOnly);
    } else if (signal === "scheduled") {
      if (
        (result === "immediate" ||
          (result === "negated_reservation" &&
            !resultWasNegatedSpecificTimeOnly)) &&
        weakBareClockOnly &&
        !hasOverrideCue
      ) {
        continue;
      }
      result = "scheduled";
      resultWasNegatedSpecificTimeOnly = false;
    } else if (signal === "existing_booking_reference") {
      if (result === "neutral") {
        result = "existing_booking_reference";
      }
    }
  }
  return result;
}

function setBoundedMap<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  limit: number,
): void {
  if (!map.has(key) && map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function addBoundedSet<T>(set: Set<T>, value: T, limit: number): void {
  if (!set.has(value) && set.size >= limit) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

/**
 * Tracks the caller's latest booking-timing intent across one call from
 * provider input transcription without relying on the model's self-discipline.
 *
 * - Missing or delayed transcripts stay in `"unknown"` and never block calls.
 * - Existing-booking inquiries/changes/cancellations never promote to
 *   `"scheduled"`, and streaming fragments that resolve to an existing-booking
 *   reference roll back any provisional scheduled state from that fragment.
 * - Once a scheduled vs `on_demand` mismatch triggers clarification, every
 *   repeated `on_demand` call BEFORE a genuine new caller utterance continues
 *   returning the same clarification response (zero proposals, zero execution).
 * - Late tails of pre-clarification utterances, out-of-order older `item_id`
 *   transcripts, empty/punctuation-only transcripts, and exact replays never
 *   unlock clarification.
 * - A genuine new caller utterance that switches to immediate or has no
 *   detectable timing unlocks so existing readback + `isExplicitConsent`
 *   governance proceeds; a new reservation utterance keeps blocking `on_demand`.
 * - Never logs or exposes raw transcript strings, hashes, or phone numbers.
 */
export class BookingTimingIntentTracker {
  private intent: BookingTimingIntentState = "unknown";
  private awaitingClarification = false;
  private clarificationCount = 0;
  private utteranceSeq = 0;
  private clarifiedAtUtteranceSeq = 0;
  private lastDecisiveTimingSeq = 0;
  private postClarificationSpeechObserved = false;
  private usesExternalSpeechBoundaries = false;
  private speechTurnSeq = 0;
  private clarifiedAtSpeechTurnSeq = 0;
  private inboundAudioTurnSeq = 0;
  private clarifiedAtInboundAudioTurnSeq = 0;
  private inboundAudioCandidateActive = false;
  private inboundAudioCandidatePreClarification = false;
  private speechInProgress = false;

  private pendingFragment = "";
  private preFragmentState: {
    intent: BookingTimingIntentState;
    awaitingClarification: boolean;
  } | null = null;
  private fragmentBelongsToPreClarification = false;
  private lastUtteranceDigest: string | null = null;
  private clarifiedUtteranceDigest: string | null = null;
  private readonly itemUtteranceSeqs = new Map<string, number>();
  private readonly completedItemIds = new Set<string>();

  getSnapshot(): BookingTimingTrackerSnapshot {
    return {
      intent: this.intent,
      awaitingClarification: this.awaitingClarification,
      clarificationCount: this.clarificationCount,
      utteranceSeq: this.utteranceSeq,
      clarifiedAtUtteranceSeq: this.clarifiedAtUtteranceSeq,
    };
  }

  enableExternalSpeechBoundaries(): void {
    this.usesExternalSpeechBoundaries = true;
  }

  // Provider turn interruption never proves a new post-clarification caller
  // utterance and must not clear pre-clarification fragment attribution or
  // advance utteranceSeq.
  noteProviderInterrupted(): void {
    // Intentionally retained as a no-op for caller compatibility.
  }

  // Tracks inbound caller speech starts on Gemini Live without marking
  // postClarificationSpeechObserved (no-transcript unlocking remains owned
  // by VOICE-RESERVATION-SPEECH-BOUNDARY-20261229).
  noteInboundAudioSpeechCandidate(): void {
    if (this.usesExternalSpeechBoundaries) return;
    this.inboundAudioCandidateActive = true;
    this.inboundAudioCandidatePreClarification = false;
  }

  noteInboundAudioSpeechCandidateCancelled(): void {
    if (this.usesExternalSpeechBoundaries) return;
    this.inboundAudioCandidateActive = false;
    this.inboundAudioCandidatePreClarification = false;
  }

  noteInboundAudioSpeechStarted(): void {
    if (this.usesExternalSpeechBoundaries) return;
    const startedBeforeClarification =
      this.inboundAudioCandidatePreClarification;
    this.inboundAudioCandidateActive = false;
    this.inboundAudioCandidatePreClarification = false;
    this.inboundAudioTurnSeq += 1;
    if (this.awaitingClarification && startedBeforeClarification) {
      this.clarifiedAtInboundAudioTurnSeq = this.inboundAudioTurnSeq;
      return;
    }
    if (
      this.awaitingClarification &&
      this.inboundAudioTurnSeq > this.clarifiedAtInboundAudioTurnSeq &&
      this.fragmentBelongsToPreClarification
    ) {
      this.endUtterance();
    }
  }

  noteSpeechStarted(itemId?: string): void {
    if (typeof itemId === "string" && itemId.length > 0) {
      if (!this.itemUtteranceSeqs.has(itemId)) {
        setBoundedMap(
          this.itemUtteranceSeqs,
          itemId,
          ++this.utteranceSeq,
          MAX_TRACKED_ITEMS,
        );
      }
      return;
    }
    this.endUtterance();
    if (!this.speechInProgress) {
      this.speechInProgress = true;
      this.speechTurnSeq += 1;
      this.utteranceSeq += 1;
    }
  }

  noteSpeechStopped(itemId?: string): void {
    if (typeof itemId === "string" && itemId.length > 0) {
      let seq: number;
      const existing = this.itemUtteranceSeqs.get(itemId);
      if (existing !== undefined) {
        seq = existing;
      } else {
        seq = ++this.utteranceSeq;
        setBoundedMap(this.itemUtteranceSeqs, itemId, seq, MAX_TRACKED_ITEMS);
      }
      if (this.awaitingClarification && seq > this.clarifiedAtUtteranceSeq) {
        this.postClarificationSpeechObserved = true;
      }
      return;
    }
    if (!this.speechInProgress) return;
    this.speechInProgress = false;
    if (
      this.awaitingClarification &&
      this.speechTurnSeq > this.clarifiedAtSpeechTurnSeq
    ) {
      this.postClarificationSpeechObserved = true;
    }
  }

  recordChunk(text: string, finished = false): void {
    if (typeof text === "string" && MEANINGFUL_TEXT_RE.test(text)) {
      const preClarificationByExternalSpeech =
        this.usesExternalSpeechBoundaries &&
        this.awaitingClarification &&
        this.speechTurnSeq <= this.clarifiedAtSpeechTurnSeq;
      const preClarificationByInboundAudio =
        !this.usesExternalSpeechBoundaries &&
        this.inboundAudioTurnSeq > 0 &&
        this.awaitingClarification &&
        this.inboundAudioTurnSeq <= this.clarifiedAtInboundAudioTurnSeq;
      const preClarificationBySpeech =
        preClarificationByExternalSpeech || preClarificationByInboundAudio;
      const postClarificationAudioObserved =
        (this.usesExternalSpeechBoundaries &&
          this.speechTurnSeq > this.clarifiedAtSpeechTurnSeq) ||
        (!this.usesExternalSpeechBoundaries &&
          this.inboundAudioTurnSeq > this.clarifiedAtInboundAudioTurnSeq);
      if (this.pendingFragment.length === 0) {
        this.preFragmentState = {
          intent: this.intent,
          awaitingClarification: this.awaitingClarification,
        };
        if (!this.usesExternalSpeechBoundaries) {
          this.utteranceSeq += 1;
        }
        this.fragmentBelongsToPreClarification = preClarificationBySpeech;
      } else if (preClarificationBySpeech) {
        this.fragmentBelongsToPreClarification = true;
      }
      this.pendingFragment = (this.pendingFragment + text).slice(
        0,
        MAX_FRAGMENT_CHARS,
      );
      const normalized = normalizeText(this.pendingFragment);
      const digest = digestNormalized(normalized);
      this.lastUtteranceDigest = digest;
      const wasAwaitingAtFragmentStart =
        this.preFragmentState?.awaitingClarification ??
        this.awaitingClarification;
      if (
        !this.fragmentBelongsToPreClarification &&
        !postClarificationAudioObserved &&
        wasAwaitingAtFragmentStart &&
        this.clarifiedUtteranceDigest !== null &&
        digest === this.clarifiedUtteranceDigest
      ) {
        if (finished) {
          this.endUtterance();
        }
        return;
      }
      const signal = classifyCallerTimingUtterance(this.pendingFragment);
      if (this.fragmentBelongsToPreClarification) {
        if (signal === "scheduled") {
          this.intent = "scheduled";
          this.clarifiedUtteranceDigest = this.lastUtteranceDigest;
        } else if (signal === "immediate" || signal === "negated_reservation") {
          this.intent = "immediate";
          this.awaitingClarification = false;
          this.postClarificationSpeechObserved = false;
        } else if (
          signal === "existing_booking_reference" &&
          this.preFragmentState
        ) {
          this.intent = this.preFragmentState.intent;
          if (this.intent !== "scheduled") {
            this.awaitingClarification = false;
            this.postClarificationSpeechObserved = false;
          }
        }
      } else {
        const wasAwaiting =
          this.preFragmentState?.awaitingClarification ??
          this.awaitingClarification;
        if (signal === "scheduled") {
          this.intent = "scheduled";
          this.awaitingClarification = false;
          this.postClarificationSpeechObserved = false;
        } else if (signal === "immediate" || signal === "negated_reservation") {
          this.intent = "immediate";
          this.awaitingClarification = false;
          this.postClarificationSpeechObserved = false;
        } else if (signal === "existing_booking_reference") {
          if (wasAwaiting) {
            this.intent = "unknown";
            this.awaitingClarification = false;
            this.postClarificationSpeechObserved = false;
          } else if (this.preFragmentState) {
            this.intent = this.preFragmentState.intent;
            this.awaitingClarification =
              this.preFragmentState.awaitingClarification;
          }
        } else if (wasAwaiting) {
          this.intent = "unknown";
          this.awaitingClarification = false;
          this.postClarificationSpeechObserved = false;
        }
      }
    }
    if (finished) {
      this.endUtterance();
    }
  }

  recordUtterance(transcript: string, itemId?: string): void {
    if (typeof itemId === "string" && itemId.length > 0) {
      if (this.completedItemIds.has(itemId)) return;
      addBoundedSet(this.completedItemIds, itemId, MAX_TRACKED_ITEMS);

      let seq = this.itemUtteranceSeqs.get(itemId);
      if (seq === undefined) {
        seq = ++this.utteranceSeq;
        setBoundedMap(this.itemUtteranceSeqs, itemId, seq, MAX_TRACKED_ITEMS);
      }

      if (
        typeof transcript !== "string" ||
        !MEANINGFUL_TEXT_RE.test(transcript)
      )
        return;

      const normalized = normalizeText(transcript);
      const signal = classifyCallerTimingUtterance(transcript);

      if (this.awaitingClarification && seq <= this.clarifiedAtUtteranceSeq) {
        if (
          seq === this.clarifiedAtUtteranceSeq &&
          seq >= this.lastDecisiveTimingSeq &&
          (signal === "immediate" || signal === "negated_reservation")
        ) {
          this.lastDecisiveTimingSeq = Math.max(
            this.lastDecisiveTimingSeq,
            seq,
          );
          this.lastUtteranceDigest = digestNormalized(normalized);
          this.intent = "immediate";
          this.awaitingClarification = false;
          this.postClarificationSpeechObserved = false;
        }
        return;
      }

      if (seq < this.lastDecisiveTimingSeq) return;

      this.endUtterance();
      this.lastUtteranceDigest = digestNormalized(normalized);

      if (signal === "scheduled") {
        this.lastDecisiveTimingSeq = Math.max(this.lastDecisiveTimingSeq, seq);
        this.intent = "scheduled";
        this.awaitingClarification = false;
        this.postClarificationSpeechObserved = false;
      } else if (signal === "immediate" || signal === "negated_reservation") {
        this.lastDecisiveTimingSeq = Math.max(this.lastDecisiveTimingSeq, seq);
        this.intent = "immediate";
        this.awaitingClarification = false;
        this.postClarificationSpeechObserved = false;
      } else if (this.awaitingClarification) {
        this.lastDecisiveTimingSeq = Math.max(
          this.lastDecisiveTimingSeq,
          this.clarifiedAtUtteranceSeq,
        );
        this.intent = "unknown";
        this.awaitingClarification = false;
        this.postClarificationSpeechObserved = false;
      }
      return;
    }

    this.endUtterance();
    this.recordChunk(transcript, true);
  }

  noteConnectionReset(): void {
    if (!this.fragmentBelongsToPreClarification) {
      this.endUtterance();
    }
    this.speechInProgress = false;
    this.inboundAudioCandidateActive = false;
    this.inboundAudioCandidatePreClarification = false;
    this.itemUtteranceSeqs.clear();
    this.completedItemIds.clear();
  }

  endUtterance(): void {
    this.pendingFragment = "";
    this.preFragmentState = null;
    this.fragmentBelongsToPreClarification = false;
  }

  reset(): void {
    this.intent = "unknown";
    this.awaitingClarification = false;
    this.clarificationCount = 0;
    this.utteranceSeq = 0;
    this.clarifiedAtUtteranceSeq = 0;
    this.lastDecisiveTimingSeq = 0;
    this.postClarificationSpeechObserved = false;
    this.speechTurnSeq = 0;
    this.clarifiedAtSpeechTurnSeq = 0;
    this.inboundAudioTurnSeq = 0;
    this.clarifiedAtInboundAudioTurnSeq = 0;
    this.inboundAudioCandidateActive = false;
    this.inboundAudioCandidatePreClarification = false;
    this.speechInProgress = false;
    this.lastUtteranceDigest = null;
    this.clarifiedUtteranceDigest = null;
    this.itemUtteranceSeqs.clear();
    this.completedItemIds.clear();
    this.endUtterance();
  }

  wouldBlockToolCall(call: VoiceAgentToolCall): boolean {
    if (call.name !== "prepare_booking") return false;
    if (call.args.timing.mode !== "on_demand") return false;
    if (this.intent !== "scheduled") return false;
    if (this.awaitingClarification && this.postClarificationSpeechObserved)
      return false;
    return true;
  }

  checkToolCall(
    call: VoiceAgentToolCall,
    correlationRef: string,
  ): VoiceToolExecutionResult | null {
    if (call.name !== "prepare_booking") return null;
    if (call.args.timing.mode === "scheduled") {
      this.awaitingClarification = false;
      this.postClarificationSpeechObserved = false;
      return null;
    }
    if (call.args.timing.mode !== "on_demand") return null;
    if (this.intent !== "scheduled") return null;
    if (this.awaitingClarification && this.postClarificationSpeechObserved) {
      this.lastDecisiveTimingSeq = Math.max(
        this.lastDecisiveTimingSeq,
        this.clarifiedAtUtteranceSeq,
      );
      this.intent = "unknown";
      this.awaitingClarification = false;
      this.postClarificationSpeechObserved = false;
      return null;
    }

    if (!this.awaitingClarification) {
      this.awaitingClarification = true;
      this.clarifiedAtUtteranceSeq = this.utteranceSeq;
      this.clarifiedAtSpeechTurnSeq = this.speechTurnSeq;
      this.clarifiedAtInboundAudioTurnSeq = this.inboundAudioTurnSeq;
      if (this.inboundAudioCandidateActive) {
        this.inboundAudioCandidatePreClarification = true;
      }
      this.clarifiedUtteranceDigest = this.lastUtteranceDigest;
    }
    if (this.pendingFragment.length > 0) {
      this.fragmentBelongsToPreClarification = true;
    }
    this.clarificationCount += 1;
    return {
      tool: "prepare_booking",
      outcome: "needs_input",
      error_message: TIMING_MODE_MISMATCH_ERROR_MESSAGE,
      retryable: true,
      suggested_next_actions: ["prepare_booking"],
      data: {
        clarification_required: true,
        reason: "timing_mode_mismatch",
        requested_mode: "on_demand",
        expected_mode: "scheduled",
        action_required: TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
      },
      correlation_ref: correlationRef,
    };
  }
}
