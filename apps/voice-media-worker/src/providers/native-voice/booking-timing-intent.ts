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

/** Strictly non-PII tracker state. Never includes raw caller transcripts. */
export interface BookingTimingTrackerSnapshot {
  readonly intent: BookingTimingIntentState;
  readonly scheduledEpoch: number;
  readonly clarifiedEpoch: number;
}

export const TIMING_MODE_MISMATCH_CLARIFICATION_ACTION =
  "請先向來電者確認是要現在出發，還是預約指定日期與時間，確認後再重新呼叫 prepare_booking。";

const TIMING_MODE_MISMATCH_ERROR_MESSAGE =
  "Caller mentioned a reservation or future time, which conflicts with timing.mode=on_demand. Do not create an on-demand proposal yet. Ask the caller clearly whether they want a car right now or a scheduled reservation at a specific date and time, then call prepare_booking again with the confirmed timing.";

const MAX_FRAGMENT_CHARS = 500;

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
};

const CLAUSE_SPLIT_RE = /[，,、。！？!?;；\n]+/u;
const STRIP_PARTICLES_RE = /[嗯恩啊喔哦對是好啦吧了的\s]+/gu;

// Existing-booking inquiries, status lookups, and change/cancel requests.
// Must NOT match new-booking requests such as "我要預約..." or "幫我預約...".
const EXISTING_BOOKING_INQUIRY_RE =
  /(?:查|查詢|問|詢問|請問|確認一下|看一下|幫我看|幫我查).*(?:預約單|預約的|預約|訂單|那(?:一)?(?:筆|趟|台)|剛(?:剛|才)預|之前預|原本預|既有)|(?:預約單|既有的預約|之前的預約|原本的預約|剛(?:剛|才)預約的|已經預約(?:了|的)?|預約的那(?:一)?(?:筆|趟|台))|我有(?:一筆|一個)?.*預約(?:單)?.*(?:想問|想查|要問|要查|請問|司機|車牌|時間|幾點|狀態|到了嗎|到了沒|在哪)/u;

const EXISTING_BOOKING_MUTATION_RE =
  /(?:取消|退掉|刪掉|改單|修改|更改|變更).*(?:預約|訂單|那(?:一)?(?:筆|趟)|明天|後天|這筆)|(?:預約|訂單).*(?:要取消|想取消|幫我取消|要改|想改|幫我改|改成|改到|改期|延後|提前)/u;

// Negation of a reservation or future timing.
const NEGATED_RESERVATION_RE =
  /(?:不要|不用|不是|別|不用再|不必|不需(?:要)?|非|免)\s*(?:預約|預訂|預定|排程)|(?:不要|不用|不是|別)\s*(?:明天|後天|大後天|下(?:個)?(?:週|星期|禮拜)|晚點|晚一點|稍後)/u;

// Strong immediate-departure cues (excluding "馬上幫我預約" style requests).
const STRONG_IMMEDIATE_RE =
  /(?:馬上|立刻|立即|即刻|即時(?:叫車|派車|出發|要車|搭車)|直接(?:派車|叫車|出發)|改(?:成|為)?現在|換(?:成|為)?現在|改(?:成|為)?馬上|就是現在|就現在|right\s+now|immediately|asap|on[\s-]?demand)(?!\s*(?:幫我)?(?:預約|預訂|預定))/u;

// "現在" when indicating departure (excludes "現在在..." location and "現在想預約...").
const NOW_DEPARTURE_RE =
  /現在(?:\s*(?:就要|要車|要搭|要走|出發|叫車|派車|過來|來接|上車|搭車|走|要一台|叫一台|需(?:要)?車|要的|的))/u;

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
const CLOCK_ZH_NON_ONE_RE =
  /(?:早上|上午|清晨|凌晨|半夜|中午|下午|傍晚|晚上|晚間|今晚|今早)?(?:(?:2[0-3]|1[0-9]|[02-9])|(?:零|二|兩|三|四|五|六|七|八|九|十[一二三四五六七八九]?|二十[一二三]?))點(?:半|鐘|整|[0-5]?[0-9]分?|[零一二三四五六七八九十]{1,3}分?)?/u;

// Hour 1 is treated as a clock time only when paired with a temporal qualifier or minute/half/o'clock suffix.
const CLOCK_ZH_ONE_RE =
  /(?:早上|上午|清晨|凌晨|半夜|中午|下午|傍晚|晚上|晚間|今晚|今早|今天|明天|後天)[一1]點(?:半|鐘|整|[0-5]?[0-9]分?|[零一二三四五六七八九十]{1,3}分?)?|[一1]點(?:半|鐘|整|[0-5]?[0-9]分|[零一二三四五六七八九十]{1,3}分)|(?<![0-9])1點/u;

const FUTURE_TIME_OF_DAY_OR_OFFSET_RE =
  /(?:今晚|今天晚上|今天下午|今天中午|今天傍晚)|(?:過|再過)?(?:半個?小時|[0-9]+(?:個)?小時|[一二兩三四五六七八九十]+個小時|(?:[2-9][0-9]|[二三四五六七八九]十[一二三四五六七八九]?|[一二三四五六七八九]十五)分鐘)(?:後|以後|之後)|(?:晚點|晚一點|稍後|等一下再|等會兒再|過一陣子再)(?:出發|叫車|派車|搭車|過來|來接|去|走)/u;

function normalizeText(raw: string): string {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/./gu, (ch) => SIMPLIFIED_TO_TRADITIONAL[ch] ?? ch)
    .trim();
}

function hasScheduledSignal(clause: string): boolean {
  return (
    RESERVATION_VERB_RE.test(clause) ||
    FUTURE_RELATIVE_DATE_RE.test(clause) ||
    EXPLICIT_CALENDAR_DATE_RE.test(clause) ||
    CLOCK_24H_RE.test(clause) ||
    CLOCK_AMPM_RE.test(clause) ||
    CLOCK_ZH_NON_ONE_RE.test(clause) ||
    CLOCK_ZH_ONE_RE.test(clause) ||
    FUTURE_TIME_OF_DAY_OR_OFFSET_RE.test(clause)
  );
}

function findImmediateMatchIndex(clause: string): number {
  const strong = STRONG_IMMEDIATE_RE.exec(clause);
  if (strong) return strong.index;
  const nowDep = NOW_DEPARTURE_RE.exec(clause);
  if (nowDep) return nowDep.index;
  const stripped = clause.replace(STRIP_PARTICLES_RE, "");
  if (STANDALONE_IMMEDIATE_SET.has(stripped)) return 0;
  return -1;
}

function findScheduledMatchIndex(clause: string): number {
  const patterns = [
    RESERVATION_VERB_RE,
    FUTURE_RELATIVE_DATE_RE,
    EXPLICIT_CALENDAR_DATE_RE,
    CLOCK_24H_RE,
    CLOCK_AMPM_RE,
    CLOCK_ZH_NON_ONE_RE,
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
  return earliest;
}

function classifyClause(clause: string): BookingTimingUtteranceSignal {
  const trimmed = clause.trim();
  if (!trimmed) return "neutral";

  if (
    EXISTING_BOOKING_INQUIRY_RE.test(trimmed) ||
    EXISTING_BOOKING_MUTATION_RE.test(trimmed)
  ) {
    return "existing_booking_reference";
  }

  const negatedMatch = NEGATED_RESERVATION_RE.exec(trimmed);
  const immediateIdx = findImmediateMatchIndex(trimmed);
  if (negatedMatch && immediateIdx !== -1) {
    return "immediate";
  }
  if (negatedMatch) {
    return "negated_reservation";
  }

  const scheduled = hasScheduledSignal(trimmed);
  if (immediateIdx !== -1 && scheduled) {
    const scheduledIdx = findScheduledMatchIndex(trimmed);
    return immediateIdx >= scheduledIdx ? "immediate" : "scheduled";
  }
  if (immediateIdx !== -1) {
    return "immediate";
  }
  if (scheduled) {
    return "scheduled";
  }
  return "neutral";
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
  for (const clause of clauses) {
    const signal = classifyClause(clause);
    if (signal === "immediate" || signal === "negated_reservation") {
      result = signal;
    } else if (signal === "scheduled") {
      result = "scheduled";
    } else if (signal === "existing_booking_reference") {
      if (result === "neutral") {
        result = "existing_booking_reference";
      }
    }
  }
  return result;
}

/**
 * Tracks the caller's latest booking-timing intent across one call from
 * provider input transcription without relying on the model's self-discipline.
 *
 * - Missing or delayed transcripts stay in `"unknown"` and never block calls.
 * - Existing-booking inquiries/changes/cancellations never promote to
 *   `"scheduled"`, and streaming fragments that resolve to an existing-booking
 *   reference roll back any provisional scheduled state from that fragment.
 * - Each scheduled intent mismatch triggers clarification at most once so a
 *   caller who clarifies can proceed without getting stuck in a retry loop.
 * - Never logs or exposes raw transcript strings or phone numbers.
 */
export class BookingTimingIntentTracker {
  private intent: BookingTimingIntentState = "unknown";
  private scheduledEpoch = 0;
  private clarifiedEpoch = 0;

  private pendingFragment = "";
  private preFragmentState: {
    intent: BookingTimingIntentState;
    scheduledEpoch: number;
  } | null = null;
  private fragmentEpochAssigned = false;

  getSnapshot(): BookingTimingTrackerSnapshot {
    return {
      intent: this.intent,
      scheduledEpoch: this.scheduledEpoch,
      clarifiedEpoch: this.clarifiedEpoch,
    };
  }

  recordChunk(text: string, finished = false): void {
    if (typeof text === "string" && text.length > 0) {
      if (this.pendingFragment.length === 0) {
        this.preFragmentState = {
          intent: this.intent,
          scheduledEpoch: this.scheduledEpoch,
        };
        this.fragmentEpochAssigned = false;
      }
      this.pendingFragment = (this.pendingFragment + text).slice(
        0,
        MAX_FRAGMENT_CHARS,
      );
      const signal = classifyCallerTimingUtterance(this.pendingFragment);
      if (signal === "scheduled") {
        this.intent = "scheduled";
        if (!this.fragmentEpochAssigned) {
          this.scheduledEpoch += 1;
          this.fragmentEpochAssigned = true;
        }
      } else if (signal === "immediate" || signal === "negated_reservation") {
        this.intent = "immediate";
      } else if (signal === "existing_booking_reference") {
        if (this.fragmentEpochAssigned && this.preFragmentState) {
          this.intent = this.preFragmentState.intent;
          this.scheduledEpoch = this.preFragmentState.scheduledEpoch;
          this.fragmentEpochAssigned = false;
        }
      }
    }
    if (finished) {
      this.endUtterance();
    }
  }

  recordUtterance(transcript: string): void {
    this.endUtterance();
    this.recordChunk(transcript, true);
  }

  endUtterance(): void {
    this.pendingFragment = "";
    this.preFragmentState = null;
    this.fragmentEpochAssigned = false;
  }

  reset(): void {
    this.intent = "unknown";
    this.scheduledEpoch = 0;
    this.clarifiedEpoch = 0;
    this.endUtterance();
  }

  checkToolCall(
    call: VoiceAgentToolCall,
    correlationRef: string,
  ): VoiceToolExecutionResult | null {
    if (call.name !== "prepare_booking") return null;
    if (call.args.timing.mode !== "on_demand") return null;
    if (this.intent !== "scheduled") return null;
    if (this.scheduledEpoch <= this.clarifiedEpoch) return null;

    this.clarifiedEpoch = this.scheduledEpoch;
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
