import type {
  VoiceAgentToolCall,
  VoiceToolExecutionResult,
} from "@drts/contracts";

/** Strictly non-PII tracker state. Never includes raw caller transcripts or digests. */
export interface BookingTimingTrackerSnapshot {
  readonly needsClarification: boolean;
  readonly clarificationCount: number;
  readonly escalationRequired: boolean;
}

export interface BookingTimingSpeechMetadata {
  readonly audioStartMs?: number;
  readonly audioEndMs?: number;
  readonly startOrder?: number;
  readonly stopOrder?: number;
}

export interface BookingTimingUtteranceOptions {
  readonly epoch?: number;
  readonly positioned?: boolean;
  readonly speechTiming?: BookingTimingSpeechMetadata;
}

export const CLARIFICATION_ESCALATION_THRESHOLD = 3;

export const TIMING_MODE_MISMATCH_CLARIFICATION_ACTION =
  "請先向來電者確認是要現在出發，還是預約指定日期與時間，確認後再重新呼叫 prepare_booking。";

export const TIMING_MODE_MISMATCH_ESCALATION_ACTION =
  "同一通已澄清三次仍未確認出發時間，請來電者說出確切日期與時間，或提供轉接真人客服；仍不得以 on_demand 呼叫 prepare_booking。";

export const TIMING_MODE_MISMATCH_ERROR_MESSAGE =
  "Caller mentioned a reservation or future time clue, which requires clarification before timing.mode=on_demand. Do not create an on-demand proposal and do not retry prepare_booking with on_demand before the caller explicitly confirms they want a car right now. Ask the caller once whether they want a car right now or a scheduled reservation at a specific date and time.";

export const TIMING_MODE_MISMATCH_ESCALATION_ERROR_MESSAGE =
  "Caller timing has been clarified three times without an explicit request to depart right now. Do not call prepare_booking with timing.mode=on_demand. Ask the caller to state a specific date and time, or offer to transfer to a human agent (request_handoff).";

const MAX_UTTERANCE_BUFFER_CHARS = 4096;
const UTTERANCE_OVERLAP_CHARS = 128;
const UTTERANCE_BOUNDARY_LOOKAHEAD_CHARS = 64;
const MAX_VARIANT_COMBINATIONS = 256;

// Minimal simplified-to-traditional mapping for R1/R3 fixed-list tokens.
const SIMPLIFIED_TO_TRADITIONAL: Readonly<Record<string, string>> = {
  预: "預",
  约: "約",
  订: "訂",
  现: "現",
  马: "馬",
  点: "點",
  号: "號",
  车: "車",
  时: "時",
  间: "間",
  礼: "禮",
  周: "週",
  后: "後",
  这: "這",
  个: "個",
  钟: "鐘",
  别: "別",
  来: "來",
  没: "沒",
  两: "兩",
  头: "頭",
  几: "幾",
  发: "發",
  儿: "兒",
  阵: "陣",
  尽: "盡",
  过: "過",
  会: "會",
};

const ZH_HOUR_NON_ONE =
  "(?:2[0-3]|1[0-9]|[02-9]|二十[一二三]?|十[一二三四五六七八九]?|零|二|兩|三|四|五|六|七|八|九)";
const ZH_RELATIVE_COUNT =
  "(?:[1-9][0-9]*|(?:[二三四五六七八九]?十[一二三四五六七八九]?|[一二兩三四五六七八九幾]))";
const ZH_HOUR_UNIT = "(?:小時|鐘頭)";
const ZH_RELATIVE_HOURS = `(?:半個?${ZH_HOUR_UNIT}|[0-9]+(?:\\.[0-9]+)?(?:個半|個)?${ZH_HOUR_UNIT}|[一二兩三四五六七八九十幾]+(?:個半|個)?${ZH_HOUR_UNIT})`;
const ZH_RELATIVE_OFFSET = `(?:${ZH_RELATIVE_COUNT}(?:天|日|分鐘|(?:個)?(?:週|星期|禮拜))|${ZH_RELATIVE_HOURS}|一刻鐘)`;

// R1: Fixed reservation / future-time clue list.
// Intentionally performs NO negation, POI/store-name, or existing-booking analysis.
const FUTURE_TIMING_CLUE_PATTERNS: readonly RegExp[] = [
  /(?:預約|預訂|預定|先訂|提前訂|提前叫|事先訂|\b(?:schedule|scheduled|reserve|reservation|pre-?book|book\s+in\s+advance)\b)/u,
  /(?:明天|明日|明早|明晚|明午|明下午|後天|後日|大後天|下(?:個)?月|下(?:個)?(?:週|星期|禮拜)[一二三四五六日天末]?|(?:這|本)?(?:週|星期|禮拜)[一二三四五六日天]|週末|\btomorrow\b|\bday\s+after\s+tomorrow\b|\bnext\s+(?:week|month|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b)/u,
  /(?:[0-9]{1,2}|[一二三四五六七八九十]{1,3})月(?:[0-9]{1,2}|[一二三四五六七八九十]{1,3})[日號]|\b20\d{2}[-/]\d{1,2}[-/]\d{1,2}\b/u,
  /\b(?:[01]?[0-9]|2[0-3]):[0-5][0-9]\b/u,
  /\b(?:1[0-2]|[1-9])(?::[0-5][0-9])?\s*(?:a\.?m\.?|p\.?m\.?)\b/u,
  new RegExp(`(?<![0-9])${ZH_HOUR_NON_ONE}點`, "u"),
  /(?:早上|上午|清晨|凌晨|半夜|中午|下午|傍晚|晚上|晚間|今晚|今早|今天|明天|後天)[一1]點|[一1]點(?:半|鐘|整|[0-5]?[0-9]分|[零一二三四五六七八九十]{1,3}分)|(?<![0-9])1點/u,
  new RegExp(
    `(?:今晚|今天晚上|今天下午|今天中午|今天傍晚)|${ZH_RELATIVE_OFFSET}(?:後|以後|之後)|(?:過|再過|再等|等)${ZH_RELATIVE_OFFSET}|(?:晚點|晚一點|稍後|等一下|等會兒|過一陣子|過會兒|待會兒?|再等)|\\bin\\s+(?:an?\\s+(?:hour|day|week)|half\\s+an\\s+hour|[1-9][0-9]*\\s*(?:min(?:ute)?s?|hours?|hrs?|days?|weeks?))\\b`,
    "u",
  ),
];

// R3: Sole negation exception before checking negation chars and future clues.
const NEGATED_RESERVATION_EXCEPTION_RE = /(?:不要|不用|不是)\s*預約/gu;
const NEGATION_CHAR_RE = /[不別沒勿非]/u;
const EXPLICIT_IMMEDIATE_RE =
  /(?:現在(?:就|要|出發|叫車|派車|來|走)|就是現在|馬上|立刻|立即|即時|盡快)/u;
const PUNCT_AND_SPACE_RE = /[\p{P}\p{S}\s]+/gu;

function normalizeFragment(raw: string): string {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/./gu, (ch) => SIMPLIFIED_TO_TRADITIONAL[ch] ?? ch);
}

function normalizeText(raw: string): string {
  return normalizeFragment(raw).trim();
}

const WHITESPACE_RUN_RE = /\s+/gu;
// Neutral punctuation/symbols that never participate in any timing regex
// (preserving `-`, `/`, `:`, `.`, `_` used by dates, times, pre-book, decimals, and `\b`).
const NEUTRAL_PUNCT_RE = /(?:(?![-/:._])[\p{P}\p{S}])+/gu;
// Spaces immediately preceded by ASCII/digits (English/time clues) or
// 不要/不用/不是 (negated-reservation exception) may be crossed by a regex;
// every other space and every canonical comma `,` is an exact regex barrier.
const UNSAFE_SPACE_PREFIX_RE = /(?:[a-z0-9]|不要|不用|不是)$/u;
const TRAILING_NEGATED_RESERVATION_PREFIX_RE =
  /(?:(?:不要|不用|不是)\s*預?|不)$/u;

type XianZaiState = "empty" | "xian" | "xianzai" | "other";

function canonicalizePartVariant(raw: string): string {
  return normalizeFragment(raw)
    .replace(WHITESPACE_RUN_RE, " ")
    .replace(NEUTRAL_PUNCT_RE, ",");
}

function collapseCanonicalConcat(text: string): string {
  return text.replace(WHITESPACE_RUN_RE, " ").replace(NEUTRAL_PUNCT_RE, ",");
}

function findLastSafeBarrierIndex(text: string): number {
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const ch = text[i];
    if (ch === ",") {
      return i;
    }
    if (ch === " ") {
      if (!UNSAFE_SPACE_PREFIX_RE.test(text.slice(0, i))) {
        return i;
      }
    }
  }
  return -1;
}

function advanceXianZaiState(
  current: XianZaiState,
  text: string,
): XianZaiState {
  if (current === "other") return "other";
  const stripped = text.replace(PUNCT_AND_SPACE_RE, "");
  if (!stripped) return current;
  const combined =
    (current === "empty" ? "" : current === "xian" ? "現" : "現在") + stripped;
  if (combined === "現") return "xian";
  if (combined === "現在") return "xianzai";
  return "other";
}

function hasNormalizedClue(normalized: string): boolean {
  return FUTURE_TIMING_CLUE_PATTERNS.some((pattern) =>
    pattern.test(normalized),
  );
}

function stripNegatedReservationExceptionPreservingLength(
  normalized: string,
): string {
  return normalized.replace(NEGATED_RESERVATION_EXCEPTION_RE, (match) =>
    " ".repeat(match.length),
  );
}

/** R1: Returns true when the text contains any fixed reservation or future-time clue. */
export function hasFutureTimingClue(text: string): boolean {
  const normalized = normalizeText(text);
  if (!normalized) return false;
  return hasNormalizedClue(normalized);
}

/**
 * R3: Returns true only when the utterance explicitly asks for a car now,
 * contains no negation character (except "不要/不用/不是預約"), and contains
 * no other future-time clue.
 */
export function isExplicitImmediateUnlock(text: string): boolean {
  const normalized = normalizeText(text);
  if (!normalized) return false;
  const effective = normalized.replace(NEGATED_RESERVATION_EXCEPTION_RE, " ");
  if (NEGATION_CHAR_RE.test(effective)) return false;
  if (hasNormalizedClue(effective)) {
    return false;
  }
  if (EXPLICIT_IMMEDIATE_RE.test(effective)) return true;
  return effective.replace(PUNCT_AND_SPACE_RE, "") === "現在";
}

/**
 * R1-R4 conservative booking-timing guard for one call.
 *
 * - R1: Any caller transcript matching `hasFutureTimingClue` enters
 *   `needsClarification` without negation, location, or existing-booking analysis.
 * - R2: While `needsClarification` is true, every `prepare_booking(on_demand)`
 *   returns `needs_input` regardless of retries, reconnects, chunking, or
 *   neutral follow-ups.
 * - R3: Only a subsequent utterance matching `isExplicitImmediateUnlock`
 *   (recomputed over the full accumulated utterance text) clears the lock.
 *   A later clue re-enters `needsClarification`.
 * - R4: After 3 clarifications separated by model audio output, escalation
 *   guidance asks for a specific date/time or human handoff while still
 *   blocking `on_demand`.
 * - Never logs or exposes raw transcripts, hashes, or phone numbers.
 */
export class BookingTimingIntentTracker {
  private needsClarification = false;
  private clarificationCount = 0;
  private modelSpokeSinceClarification = true;
  private highestSeq = 0;
  private readonly decisiveUtterances = new Map<number, "clue" | "unlock">();
  private readonly utteranceOrder = new Map<number, number>();
  private readonly utteranceEpoch = new Map<number, number>();
  private readonly utteranceTiming = new Map<
    number,
    BookingTimingSpeechMetadata
  >();
  private readonly unpositionedUtterances = new Set<number>();
  private readonly utteranceParts = new Map<number, Map<number, Set<string>>>();
  private readonly utteranceClueObserved = new Set<number>();
  private readonly utteranceEffectiveClueObserved = new Set<number>();
  private readonly utteranceFailedParts = new Map<number, Set<number>>();
  private inProgressChunkHasClue = false;
  private inProgressChunkHasEffectiveClue = false;
  private currentUtterance = "";
  private prefixOverflowed = false;
  private prefixHadRawClue = false;
  private prefixHadEffectiveClue = false;
  private prefixHadEffectiveNegation = false;
  private prefixHadExplicitImmediate = false;
  private externalSpeechBoundariesEnabled = false;
  private speechTurnSeq = 0;
  private speechInProgress = false;
  private speechFallbackPhase:
    | "none"
    | "awaiting_audio"
    | "awaiting_speech_start"
    | "awaiting_speech_end"
    | "completed_without_transcript" = "none";
  private speechFallbackGeneration = 0;
  private speechFallbackTurnSeq = 0;

  getSnapshot(): BookingTimingTrackerSnapshot {
    return {
      needsClarification: this.needsClarification,
      clarificationCount: this.clarificationCount,
      escalationRequired:
        this.clarificationCount >= CLARIFICATION_ESCALATION_THRESHOLD,
    };
  }

  enableExternalSpeechBoundaries(): void {
    this.externalSpeechBoundariesEnabled = true;
  }

  getAwaitingSpeechFallbackAudioGeneration(): number | null {
    return this.externalSpeechBoundariesEnabled &&
      this.speechFallbackPhase === "awaiting_audio"
      ? this.speechFallbackGeneration
      : null;
  }

  noteModelAudioForSpeechFallback(expectedGeneration?: number): boolean {
    if (
      !this.externalSpeechBoundariesEnabled ||
      this.speechFallbackPhase !== "awaiting_audio"
    ) {
      return false;
    }
    if (
      expectedGeneration !== undefined &&
      expectedGeneration !== this.speechFallbackGeneration
    ) {
      return false;
    }
    this.speechFallbackPhase = "awaiting_speech_start";
    return true;
  }

  noteCallerSpeechStarted(): void {
    if (!this.externalSpeechBoundariesEnabled || this.speechInProgress) {
      return;
    }
    this.speechInProgress = true;
    this.speechTurnSeq += 1;
    if (
      this.speechFallbackPhase === "awaiting_speech_start" ||
      this.speechFallbackPhase === "completed_without_transcript"
    ) {
      this.speechFallbackPhase = "awaiting_speech_end";
      this.speechFallbackTurnSeq = this.speechTurnSeq;
    }
  }

  noteCallerSpeechEnded(verified = true): void {
    if (!this.externalSpeechBoundariesEnabled || !this.speechInProgress) {
      return;
    }
    this.speechInProgress = false;
    if (
      this.speechFallbackPhase === "awaiting_speech_end" &&
      this.speechFallbackTurnSeq === this.speechTurnSeq
    ) {
      if (verified) {
        this.speechFallbackPhase = "completed_without_transcript";
      } else {
        this.speechFallbackPhase = "awaiting_speech_start";
        this.speechFallbackTurnSeq = 0;
      }
    }
  }

  /** Preserves lock and clarification count across reconnect while dropping any
   * in-flight or unconsumed missing-transcript speech boundary pass. */
  noteCallerSpeechDisconnected(): void {
    this.speechInProgress = false;
    this.clearSpeechFallback();
  }

  /** Clears any pending or unused missing-transcript speech fallback pass while
   * preserving the timing clarification lock and clarification count. */
  clearSpeechFallback(): void {
    this.speechFallbackPhase = "none";
    this.speechFallbackTurnSeq = 0;
    this.speechFallbackGeneration += 1;
  }

  private canConsumeSpeechBoundaryFallback(): boolean {
    return (
      this.externalSpeechBoundariesEnabled &&
      !this.speechInProgress &&
      this.speechFallbackPhase === "completed_without_transcript"
    );
  }

  recordChunk(text: string, finished = false): void {
    const hadPriorUtterance =
      this.prefixOverflowed || this.currentUtterance.length > 0;
    const hasSubstantiveText =
      typeof text === "string" &&
      normalizeText(text).replace(PUNCT_AND_SPACE_RE, "").length > 0;
    if (
      hasSubstantiveText &&
      (this.speechFallbackPhase === "awaiting_speech_end" ||
        this.speechFallbackPhase === "completed_without_transcript")
    ) {
      this.clearSpeechFallback();
    }
    if (typeof text === "string" && text.length > 0) {
      this.currentUtterance += normalizeFragment(text);
      if (this.currentUtterance.length > MAX_UTTERANCE_BUFFER_CHARS) {
        let cut = this.currentUtterance.length - UTTERANCE_OVERLAP_CHARS;
        const code = this.currentUtterance.charCodeAt(cut);
        if (code >= 0xdc00 && code <= 0xdfff) {
          cut -= 1;
        }
        const effective = stripNegatedReservationExceptionPreservingLength(
          this.currentUtterance,
        );
        const headEnd = Math.min(
          this.currentUtterance.length,
          cut + UTTERANCE_BOUNDARY_LOOKAHEAD_CHARS,
        );
        this.prefixOverflowed = true;
        this.prefixHadRawClue =
          this.prefixHadRawClue || hasNormalizedClue(this.currentUtterance);
        this.prefixHadEffectiveClue =
          this.prefixHadEffectiveClue ||
          hasNormalizedClue(effective.slice(0, headEnd));
        this.prefixHadEffectiveNegation =
          this.prefixHadEffectiveNegation ||
          NEGATION_CHAR_RE.test(effective.slice(0, cut));
        this.prefixHadExplicitImmediate =
          this.prefixHadExplicitImmediate ||
          EXPLICIT_IMMEDIATE_RE.test(effective.slice(0, headEnd));
        this.currentUtterance = effective.slice(cut);
      }
      if (this.prefixHadRawClue || hasNormalizedClue(this.currentUtterance)) {
        this.inProgressChunkHasClue = true;
      }
      if (
        this.prefixHadEffectiveClue ||
        hasNormalizedClue(
          stripNegatedReservationExceptionPreservingLength(
            this.currentUtterance,
          ),
        )
      ) {
        this.inProgressChunkHasEffectiveClue = true;
      }
      if (this.inProgressChunkHasClue) {
        if (!hadPriorUtterance) {
          this.clearSpeechFallback();
        }
        this.recomputeNeedsClarification();
      }
    }
    if (finished) {
      if (
        this.prefixOverflowed ||
        this.currentUtterance.length > 0 ||
        this.inProgressChunkHasClue
      ) {
        const effectiveTail = this.currentUtterance.replace(
          NEGATED_RESERVATION_EXCEPTION_RE,
          " ",
        );
        const hasRawClue =
          this.prefixHadRawClue ||
          this.inProgressChunkHasClue ||
          hasNormalizedClue(this.currentUtterance);
        const hasEffectiveClue =
          this.prefixHadEffectiveClue ||
          this.inProgressChunkHasEffectiveClue ||
          hasNormalizedClue(effectiveTail);
        const hasEffectiveNegation =
          this.prefixHadEffectiveNegation ||
          NEGATION_CHAR_RE.test(effectiveTail);
        const hasExplicitImmediate =
          this.prefixHadExplicitImmediate ||
          EXPLICIT_IMMEDIATE_RE.test(effectiveTail) ||
          (!this.prefixOverflowed &&
            effectiveTail.replace(PUNCT_AND_SPACE_RE, "") === "現在");
        const isUnlock =
          !hasEffectiveNegation && !hasEffectiveClue && hasExplicitImmediate;
        if (isUnlock || hasRawClue) {
          if (!isUnlock && !hadPriorUtterance) {
            this.clearSpeechFallback();
          }
          this.highestSeq += 1;
          this.decisiveUtterances.set(
            this.highestSeq,
            isUnlock ? "unlock" : "clue",
          );
        }
      }
      this.endUtterance();
      this.recomputeNeedsClarification();
    }
  }

  recordUtterance(
    transcript: string,
    utteranceSeq?: number,
    contentIndex = 0,
    options?: BookingTimingUtteranceOptions,
  ): void {
    if (this.inProgressChunkHasClue) {
      this.highestSeq += 1;
      this.decisiveUtterances.set(this.highestSeq, "clue");
    }
    this.endUtterance();
    const seq = this.normalizeUtteranceSeq(utteranceSeq);
    this.recordUtterancePositionMetadata(seq, options);
    const partIndex = this.normalizePartIndex(contentIndex);
    let parts = this.utteranceParts.get(seq);
    if (!parts) {
      parts = new Map<number, Set<string>>();
      this.utteranceParts.set(seq, parts);
    }
    let variants = parts.get(partIndex);
    if (!variants) {
      variants = new Set<string>();
      parts.set(partIndex, variants);
    }
    const canonical = canonicalizePartVariant(transcript);
    variants.delete(canonical);
    variants.add(canonical);
    const failedParts = this.utteranceFailedParts.get(seq);
    if (failedParts) {
      failedParts.delete(partIndex);
      if (failedParts.size === 0) {
        this.utteranceFailedParts.delete(seq);
      }
    }
    this.recomputeUtteranceDecision(seq);
    this.recomputeNeedsClarification();
  }

  recordUtterancePartFailure(
    utteranceSeq?: number,
    contentIndex = 0,
    options?: BookingTimingUtteranceOptions,
  ): void {
    const seq = this.normalizeUtteranceSeq(utteranceSeq);
    this.recordUtterancePositionMetadata(seq, options);
    const partIndex = this.normalizePartIndex(contentIndex);
    if (this.utteranceParts.get(seq)?.has(partIndex)) {
      return;
    }
    let failedParts = this.utteranceFailedParts.get(seq);
    if (!failedParts) {
      failedParts = new Set<number>();
      this.utteranceFailedParts.set(seq, failedParts);
    }
    failedParts.add(partIndex);
    this.recomputeUtteranceDecision(seq);
    this.recomputeNeedsClarification();
  }

  updateUtteranceOrders(
    orders: Iterable<readonly [number, number]>,
    epoch?: number,
  ): void {
    const validEpoch =
      typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 0
        ? epoch
        : undefined;
    let changed = false;
    for (const [utteranceSeq, order] of orders) {
      if (
        !Number.isSafeInteger(utteranceSeq) ||
        utteranceSeq <= 0 ||
        !Number.isSafeInteger(order) ||
        order <= 0
      ) {
        continue;
      }
      if (utteranceSeq > this.highestSeq) {
        this.highestSeq = utteranceSeq;
      }
      if (order > this.highestSeq) {
        this.highestSeq = order;
      }
      const wasUnpositioned = this.unpositionedUtterances.delete(utteranceSeq);
      const prevOrder = this.utteranceOrder.get(utteranceSeq);
      const prevEpoch = this.utteranceEpoch.get(utteranceSeq);
      if (
        wasUnpositioned ||
        prevOrder !== order ||
        (validEpoch !== undefined && prevEpoch !== validEpoch)
      ) {
        this.utteranceOrder.set(utteranceSeq, order);
        if (validEpoch !== undefined) {
          this.utteranceEpoch.set(utteranceSeq, validEpoch);
        }
        changed = true;
      }
    }
    if (changed) {
      this.recomputeNeedsClarification();
    }
  }

  noteModelAudio(): void {
    this.modelSpokeSinceClarification = true;
  }

  private normalizeUtteranceSeq(utteranceSeq?: number): number {
    const seq =
      typeof utteranceSeq === "number" &&
      Number.isSafeInteger(utteranceSeq) &&
      utteranceSeq > 0
        ? utteranceSeq
        : this.highestSeq + 1;
    if (seq > this.highestSeq) {
      this.highestSeq = seq;
    }
    return seq;
  }

  private normalizePartIndex(contentIndex: number): number {
    return typeof contentIndex === "number" &&
      Number.isSafeInteger(contentIndex) &&
      contentIndex >= 0
      ? contentIndex
      : 0;
  }

  updateUtteranceTiming(
    utteranceSeq: number,
    speechTiming: BookingTimingSpeechMetadata,
    epoch?: number,
  ): void {
    if (!Number.isSafeInteger(utteranceSeq) || utteranceSeq <= 0) {
      return;
    }
    if (utteranceSeq > this.highestSeq) {
      this.highestSeq = utteranceSeq;
    }
    const sanitized = this.sanitizeSpeechTiming(speechTiming);
    this.utteranceTiming.set(utteranceSeq, sanitized);
    this.unpositionedUtterances.delete(utteranceSeq);
    if (
      typeof epoch === "number" &&
      Number.isSafeInteger(epoch) &&
      epoch >= 0
    ) {
      this.utteranceEpoch.set(utteranceSeq, epoch);
    }
    this.recomputeNeedsClarification();
  }

  private sanitizeSpeechTiming(
    speechTiming: BookingTimingSpeechMetadata,
  ): BookingTimingSpeechMetadata {
    return {
      ...(typeof speechTiming.audioStartMs === "number" &&
      Number.isFinite(speechTiming.audioStartMs) &&
      speechTiming.audioStartMs >= 0
        ? { audioStartMs: speechTiming.audioStartMs }
        : {}),
      ...(typeof speechTiming.audioEndMs === "number" &&
      Number.isFinite(speechTiming.audioEndMs) &&
      speechTiming.audioEndMs >= 0
        ? { audioEndMs: speechTiming.audioEndMs }
        : {}),
      ...(typeof speechTiming.startOrder === "number" &&
      Number.isSafeInteger(speechTiming.startOrder) &&
      speechTiming.startOrder > 0
        ? { startOrder: speechTiming.startOrder }
        : {}),
      ...(typeof speechTiming.stopOrder === "number" &&
      Number.isSafeInteger(speechTiming.stopOrder) &&
      speechTiming.stopOrder > 0
        ? { stopOrder: speechTiming.stopOrder }
        : {}),
    };
  }

  private recordUtterancePositionMetadata(
    seq: number,
    options?: BookingTimingUtteranceOptions,
  ): void {
    if (
      options?.epoch !== undefined &&
      Number.isSafeInteger(options.epoch) &&
      options.epoch >= 0
    ) {
      this.utteranceEpoch.set(seq, options.epoch);
    }
    if (options?.speechTiming !== undefined) {
      this.utteranceTiming.set(
        seq,
        this.sanitizeSpeechTiming(options.speechTiming),
      );
      this.unpositionedUtterances.delete(seq);
      return;
    }
    if (options?.positioned === false) {
      if (!this.utteranceOrder.has(seq) && !this.utteranceTiming.has(seq)) {
        this.unpositionedUtterances.add(seq);
      }
    } else if (options?.positioned === true) {
      this.unpositionedUtterances.delete(seq);
    }
  }

  private hasNonExceptionClue(
    text: string,
    stripAllReservation: boolean,
  ): boolean {
    const normalized = normalizeText(text);
    if (!normalized) return false;
    const effective = stripAllReservation
      ? normalized.replace(/預約/gu, " ")
      : stripNegatedReservationExceptionPreservingLength(normalized);
    return hasNormalizedClue(effective);
  }

  private allPartCombinationsUnlock(
    sortedParts: ReadonlyArray<readonly [number, Set<string>]>,
  ): boolean {
    interface UnlockDpState {
      readonly hasImmediate: boolean;
      readonly xianzai: XianZaiState;
      readonly tail: string;
    }

    let states = new Map<string, UnlockDpState>([
      ["0|empty|", { hasImmediate: false, xianzai: "empty", tail: "" }],
    ]);

    for (const [, variantSet] of sortedParts) {
      const nextStates = new Map<string, UnlockDpState>();
      for (const state of states.values()) {
        for (const variant of variantSet) {
          const next = collapseCanonicalConcat(state.tail + variant)
            .replace(NEGATED_RESERVATION_EXCEPTION_RE, " ")
            .replace(WHITESPACE_RUN_RE, " ");
          const barrierIdx = findLastSafeBarrierIndex(next);
          let hasImmediate = state.hasImmediate;
          let xianzai = state.xianzai;
          let tail: string;
          if (barrierIdx >= 0) {
            const head = next.slice(0, barrierIdx);
            if (NEGATION_CHAR_RE.test(head) || hasNormalizedClue(head)) {
              return false;
            }
            hasImmediate = hasImmediate || EXPLICIT_IMMEDIATE_RE.test(head);
            xianzai = advanceXianZaiState(xianzai, head);
            tail = next.slice(barrierIdx + 1);
          } else {
            tail = next;
          }
          if (
            NEGATION_CHAR_RE.test(
              tail.replace(TRAILING_NEGATED_RESERVATION_PREFIX_RE, ""),
            )
          ) {
            return false;
          }
          const key = `${hasImmediate ? 1 : 0}|${xianzai}|${tail}`;
          if (!nextStates.has(key)) {
            nextStates.set(key, { hasImmediate, xianzai, tail });
            if (nextStates.size > MAX_VARIANT_COMBINATIONS) {
              return false;
            }
          }
        }
      }
      states = nextStates;
    }

    for (const state of states.values()) {
      if (NEGATION_CHAR_RE.test(state.tail) || hasNormalizedClue(state.tail)) {
        return false;
      }
      const hasImmediate =
        state.hasImmediate || EXPLICIT_IMMEDIATE_RE.test(state.tail);
      const xianzai = advanceXianZaiState(state.xianzai, state.tail);
      if (!hasImmediate && xianzai !== "xianzai") {
        return false;
      }
    }
    return states.size > 0;
  }

  private recomputeUtteranceDecision(seq: number): void {
    const parts = this.utteranceParts.get(seq);
    if (!parts || parts.size === 0) {
      this.decisiveUtterances.delete(seq);
      return;
    }
    const sortedParts = [...parts.entries()].sort((a, b) => a[0] - b[0]);
    const maxPartIndex = sortedParts[sortedParts.length - 1]![0];
    const hasGap = sortedParts.length !== maxPartIndex + 1;
    const failedParts = this.utteranceFailedParts.get(seq);
    const hasFailedPart = failedParts !== undefined && failedParts.size > 0;
    const hasCurrentClue = this.hasClueInPartVariants(sortedParts, false);
    const hasCurrentEffectiveClue =
      hasCurrentClue && this.hasClueInPartVariants(sortedParts, true, hasGap);

    if (hasCurrentClue) {
      this.utteranceClueObserved.add(seq);
    }
    if (hasCurrentEffectiveClue) {
      this.utteranceEffectiveClueObserved.add(seq);
    }

    const isUnlock =
      !hasGap &&
      !hasFailedPart &&
      !this.utteranceEffectiveClueObserved.has(seq) &&
      this.allPartCombinationsUnlock(sortedParts);
    const isClue = hasCurrentClue || this.utteranceClueObserved.has(seq);

    if (isUnlock) {
      this.decisiveUtterances.set(seq, "unlock");
    } else if (isClue) {
      this.decisiveUtterances.set(seq, "clue");
    } else {
      this.decisiveUtterances.delete(seq);
    }
  }

  private hasClueInPartVariants(
    sortedParts: ReadonlyArray<readonly [number, Set<string>]>,
    effectiveOnly = false,
    hasGap = false,
  ): boolean {
    const runs: Array<{ startIndex: number; parts: string[][] }> = [];
    let currentRun: string[][] = [];
    let currentStartIndex = -1;
    let prevIndex = -1;
    for (const [idx, variants] of sortedParts) {
      const list = [...variants];
      if (prevIndex >= 0 && idx !== prevIndex + 1) {
        if (currentRun.length > 0) {
          runs.push({ startIndex: currentStartIndex, parts: currentRun });
        }
        currentRun = [];
        currentStartIndex = -1;
      }
      if (currentStartIndex < 0) {
        currentStartIndex = idx;
      }
      currentRun.push(list);
      prevIndex = idx;
    }
    if (currentRun.length > 0) {
      runs.push({ startIndex: currentStartIndex, parts: currentRun });
    }

    const matchPart = (text: string, isPrefixFromZero: boolean): boolean =>
      effectiveOnly
        ? this.hasNonExceptionClue(text, hasGap || !isPrefixFromZero)
        : hasFutureTimingClue(text);

    for (const { startIndex, parts: run } of runs) {
      for (let i = 0; i < run.length; i += 1) {
        const isPrefixFromZero = startIndex === 0 && i === 0;
        for (const text of run[i]!) {
          if (matchPart(text, isPrefixFromZero)) return true;
        }
      }
      if (run.length < 2) continue;
      const runFromZero = startIndex === 0;
      const stripAllReservation = hasGap || !runFromZero;
      const latest = run.map((variants) => variants[variants.length - 1]!);

      let latestPrefix = latest[0]!;
      for (let i = 1; i < run.length; i += 1) {
        latestPrefix += latest[i]!;
        if (matchPart(latestPrefix, runFromZero)) return true;
      }
      if (!run.some((variants) => variants.length > 1)) continue;

      let oldestPrefix = run[0]![0]!;
      for (let i = 1; i < run.length; i += 1) {
        oldestPrefix += run[i]![0]!;
        if (matchPart(oldestPrefix, runFromZero)) return true;
      }

      const stripForClueCheck = (text: string): string =>
        effectiveOnly
          ? text
              .replace(
                stripAllReservation
                  ? /預約/gu
                  : NEGATED_RESERVATION_EXCEPTION_RE,
                " ",
              )
              .replace(WHITESPACE_RUN_RE, " ")
          : text;

      let tails = new Set<string>([""]);
      let hitCap = false;
      for (let pos = 0; pos < run.length; pos += 1) {
        const variants = run[pos]!;
        const nextTails = new Set<string>();
        let checked = 0;
        outer: for (const tail of tails) {
          for (let k = variants.length - 1; k >= 0; k -= 1) {
            if (
              nextTails.size >= MAX_VARIANT_COMBINATIONS &&
              checked >= MAX_VARIANT_COMBINATIONS * 4
            ) {
              hitCap = true;
              break outer;
            }
            checked += 1;
            const next = stripForClueCheck(
              collapseCanonicalConcat(tail + variants[k]!),
            );
            if (pos >= 1 && hasNormalizedClue(next)) {
              return true;
            }
            const barrierIdx = findLastSafeBarrierIndex(next);
            const prunedTail =
              barrierIdx >= 0 ? next.slice(barrierIdx + 1) : next;
            if (nextTails.size < MAX_VARIANT_COMBINATIONS) {
              nextTails.add(prunedTail);
            } else {
              hitCap = true;
            }
          }
        }
        tails = nextTails;
      }

      if (hitCap) {
        let deviationRuns = 0;
        for (let i = 0; i < run.length; i += 1) {
          const variants = run[i]!;
          for (let k = variants.length - 2; k >= 0; k -= 1) {
            if (deviationRuns >= MAX_VARIANT_COMBINATIONS) return false;
            deviationRuns += 1;
            let acc = i === 0 ? variants[k]! : latest[0]!;
            for (let j = 1; j < run.length; j += 1) {
              acc += j === i ? variants[k]! : latest[j]!;
              if (matchPart(acc, runFromZero)) return true;
            }
          }
        }
      }
    }
    return false;
  }

  private isAfter(laterSeq: number, earlierSeq: number): boolean {
    const laterEpoch = this.utteranceEpoch.get(laterSeq) ?? 0;
    const earlierEpoch = this.utteranceEpoch.get(earlierSeq) ?? 0;
    if (laterEpoch !== earlierEpoch) {
      return laterEpoch > earlierEpoch;
    }
    if (
      this.unpositionedUtterances.has(laterSeq) ||
      this.unpositionedUtterances.has(earlierSeq)
    ) {
      return false;
    }
    const laterTiming = this.utteranceTiming.get(laterSeq);
    const earlierTiming = this.utteranceTiming.get(earlierSeq);
    if (laterTiming !== undefined || earlierTiming !== undefined) {
      if (laterTiming === undefined || earlierTiming === undefined) {
        return false;
      }
      return this.isSpeechTimingAfter(laterTiming, earlierTiming);
    }
    const laterOrder = this.utteranceOrder.get(laterSeq) ?? laterSeq;
    const earlierOrder = this.utteranceOrder.get(earlierSeq) ?? earlierSeq;
    return (
      laterOrder > earlierOrder ||
      (laterOrder === earlierOrder && laterSeq > earlierSeq)
    );
  }

  private isSpeechTimingAfter(
    later: BookingTimingSpeechMetadata,
    earlier: BookingTimingSpeechMetadata,
  ): boolean {
    const startTimeCmp =
      later.audioStartMs !== undefined && earlier.audioStartMs !== undefined
        ? Math.sign(later.audioStartMs - earlier.audioStartMs)
        : undefined;
    const endTimeCmp =
      later.audioEndMs !== undefined && earlier.audioEndMs !== undefined
        ? Math.sign(later.audioEndMs - earlier.audioEndMs)
        : undefined;
    const stopOrderCmp =
      later.stopOrder !== undefined && earlier.stopOrder !== undefined
        ? Math.sign(later.stopOrder - earlier.stopOrder)
        : undefined;

    if (startTimeCmp !== undefined && endTimeCmp !== undefined) {
      if (startTimeCmp < 0 || endTimeCmp < 0) return false;
      if (startTimeCmp > 0 || endTimeCmp > 0) return true;
      return stopOrderCmp !== undefined && stopOrderCmp > 0;
    }
    if (startTimeCmp !== undefined) {
      if (startTimeCmp < 0) return false;
      if (startTimeCmp > 0) {
        return stopOrderCmp === undefined || stopOrderCmp > 0;
      }
      return stopOrderCmp !== undefined && stopOrderCmp > 0;
    }
    if (endTimeCmp !== undefined) {
      if (endTimeCmp < 0) return false;
      if (endTimeCmp > 0) return true;
      return stopOrderCmp !== undefined && stopOrderCmp > 0;
    }
    return stopOrderCmp !== undefined && stopOrderCmp > 0;
  }

  private recomputeNeedsClarification(): void {
    if (this.inProgressChunkHasClue) {
      this.needsClarification = true;
      return;
    }
    const clues: number[] = [];
    const unlocks: number[] = [];
    for (const [seq, kind] of this.decisiveUtterances) {
      if (kind === "clue") clues.push(seq);
      else unlocks.push(seq);
    }
    if (clues.length === 0) {
      this.needsClarification = false;
      this.clearSpeechFallback();
      return;
    }
    this.needsClarification = clues.some(
      (clueSeq) =>
        !unlocks.some((unlockSeq) => this.isAfter(unlockSeq, clueSeq)),
    );
    if (!this.needsClarification) {
      this.clearSpeechFallback();
    }
  }

  private endUtterance(): void {
    this.currentUtterance = "";
    this.inProgressChunkHasClue = false;
    this.inProgressChunkHasEffectiveClue = false;
    this.prefixOverflowed = false;
    this.prefixHadRawClue = false;
    this.prefixHadEffectiveClue = false;
    this.prefixHadEffectiveNegation = false;
    this.prefixHadExplicitImmediate = false;
  }

  reset(): void {
    this.needsClarification = false;
    this.clarificationCount = 0;
    this.modelSpokeSinceClarification = true;
    this.highestSeq = 0;
    this.decisiveUtterances.clear();
    this.utteranceOrder.clear();
    this.utteranceEpoch.clear();
    this.utteranceTiming.clear();
    this.unpositionedUtterances.clear();
    this.utteranceParts.clear();
    this.utteranceClueObserved.clear();
    this.utteranceEffectiveClueObserved.clear();
    this.utteranceFailedParts.clear();
    this.speechTurnSeq = 0;
    this.speechInProgress = false;
    this.clearSpeechFallback();
    this.endUtterance();
  }

  wouldBlockToolCall(call: VoiceAgentToolCall): boolean {
    return (
      call.name === "prepare_booking" &&
      call.args.timing.mode === "on_demand" &&
      this.needsClarification &&
      !this.canConsumeSpeechBoundaryFallback()
    );
  }

  checkToolCall(
    call: VoiceAgentToolCall,
    correlationRef: string,
  ): VoiceToolExecutionResult | null {
    if (
      call.name === "respond_to_confirmation" &&
      (call.args.decision === "reject" || call.args.decision === "correct")
    ) {
      this.clearSpeechFallback();
      return null;
    }
    if (
      call.name === "prepare_booking" &&
      call.args.timing.mode === "scheduled"
    ) {
      this.clearSpeechFallback();
      return null;
    }
    if (
      call.name === "prepare_booking" &&
      call.args.timing.mode === "on_demand" &&
      this.needsClarification &&
      this.canConsumeSpeechBoundaryFallback()
    ) {
      this.clearSpeechFallback();
      return null;
    }
    if (!this.wouldBlockToolCall(call)) return null;

    if (this.modelSpokeSinceClarification) {
      this.clarificationCount += 1;
      this.modelSpokeSinceClarification = false;
    }
    if (this.externalSpeechBoundariesEnabled) {
      this.speechFallbackPhase = "awaiting_audio";
      this.speechFallbackTurnSeq = 0;
      this.speechFallbackGeneration += 1;
    }
    const escalated =
      this.clarificationCount >= CLARIFICATION_ESCALATION_THRESHOLD;

    return {
      tool: "prepare_booking",
      outcome: "needs_input",
      error_message: escalated
        ? TIMING_MODE_MISMATCH_ESCALATION_ERROR_MESSAGE
        : TIMING_MODE_MISMATCH_ERROR_MESSAGE,
      retryable: true,
      suggested_next_actions: escalated
        ? ["prepare_booking", "request_handoff"]
        : ["prepare_booking"],
      data: {
        clarification_required: true,
        reason: "timing_mode_mismatch",
        requested_mode: "on_demand",
        expected_mode: "scheduled",
        clarification_count: this.clarificationCount,
        escalation_recommended: escalated,
        action_required: escalated
          ? TIMING_MODE_MISMATCH_ESCALATION_ACTION
          : TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
      },
      correlation_ref: correlationRef,
    };
  }
}
