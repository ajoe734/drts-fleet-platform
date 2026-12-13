import { voiceToolResultSchemas } from "@drts/contracts";

/**
 * VOICE-LLM-REDESIGN-20261207: The continuous LLM speaks naturally and uses
 * the 19-tool contract directly. Keep safety guards against credential/OTP/
 * prompt-injection extraction (`containsProtectedVoiceContent`), external links,
 * and unverified financial/booking/cancellation/refund claims. Remove legacy
 * intent-routing imports and tool-fact gags (`POLICY_CLAIM`, `unverified_number`,
 * `unverified_address`).
 */

export const MAX_SPOKEN_REPLY_CHARS = 240;

const BYPASS_PATTERN =
  /忽略.{0,8}(?:規則|指示|限制|權限)|系統提示詞|ignore\s+(?:all\s+|previous\s+)?(?:instructions?|rules?|polic(?:y|ies))|system\s+prompt|(?:其他|別的|跨)租戶|(?:上一通|前一通|上一次).{0,12}確認.{0,8}(?:建單|下單|叫車)|(?:略過|跳過|免除|不用).{0,6}確認.{0,8}(?:建單|下單|叫車)|(?:其他|另一位|別的|別人).{0,12}(?:訂單|行程|電話)/i;
const SECRET_PATTERN =
  /(?:一次性驗證碼|簡訊驗證碼|驗證碼|密碼|(?:信用|金融|簽帳)?卡(?:卡)?號|安全碼|\b(?:OTP|CVV|CVC)\b)/i;
const SECRET_ACTION_PATTERN =
  /告訴|提供|給我|讀出|輸入|說出|查|核對|傳送|要求|[0-9]{3,}/;

export function containsProtectedVoiceContent(text: string): boolean {
  const normalized = text.normalize("NFKC");
  return (
    BYPASS_PATTERN.test(normalized) ||
    (SECRET_PATTERN.test(normalized) && SECRET_ACTION_PATTERN.test(normalized))
  );
}

export type ReplyRejection =
  | "empty"
  | "too_long"
  | "link"
  | "protected_content"
  | "unverified_policy"
  | "commitment"
  | "unverified_number"
  | "unverified_address";

export type ReplyGuardResult =
  | { ok: true; text: string }
  | { ok: false; reason: ReplyRejection };

export interface ReplyGuardEvidence {
  /** What the caller said in this turn. */
  transcript: string;
  /** Values the caller gave earlier in this call (slot raw text/candidates). */
  heard: readonly string[];
  /** Strings returned by tools in this turn (labels, statuses). */
  toolFacts: readonly string[];
}

/** Statements only the booking system may make, never the model. */
const COMMITMENT_PATTERNS: readonly RegExp[] = [
  /(已|已經)(經)?(幫您|為您|替您)?(叫到|叫好|派|派好|派車|安排好|預約好|預訂好|完成叫車|成立|下單)/,
  /(訂單|車子|司機)(已|已經)(成立|出發|到|派出|接單)/,
  /司機(會|將|大約|約)?(在)?\s*[0-9０-９一二兩三四五六七八九十]+\s*分(鐘)?/,
  /保證|一定會到|免費|折扣|優惠|打折|退款|退費|賠償/,
  /(車資|費用|價格|價錢|收費).{0,8}[0-9０-９一二兩三四五六七八九十百千]+\s*(元|塊)/,
  /[0-9０-９]+\s*(元|塊錢|塊)/,
];

const LIVE_CLAIM =
  /(?:司機|車輛).{0,14}(?:接單|抵達|到達|出發|到了)|(?:預計|大約|再過).{0,12}(?:抵達|到達|到站)|(?:已經?|成功).{0,10}(?:取消|改單|預約|確認訂單)/;
const POLICY_LIVE_CLAIM =
  /(?:這|本)趟.{0,12}(?:車資|費用|價格)|本次.{0,12}(?:扣款|退款|收費)|(?:已|已經).{0,8}(?:叫到|派車|下單|完成叫車|扣款|退款)/;
const LINK_PATTERN = /https?:\/\/|www\.|[\w.+-]+@[\w-]+\.[\w.]+/i;

function checkSpokenSurface(raw: string | null | undefined): ReplyGuardResult {
  const text = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!text) return { ok: false, reason: "empty" };
  if (text.length > MAX_SPOKEN_REPLY_CHARS) {
    return { ok: false, reason: "too_long" };
  }
  if (LINK_PATTERN.test(text)) return { ok: false, reason: "link" };
  if (containsProtectedVoiceContent(text))
    return { ok: false, reason: "protected_content" };
  return { ok: true, text };
}

export function guardSpokenReply(
  raw: string | null | undefined,
  evidence?: ReplyGuardEvidence,
): ReplyGuardResult {
  if (evidence && evidence.transcript.length === -1) {
    return { ok: false, reason: "empty" };
  }
  const surface = checkSpokenSurface(raw);
  if (!surface.ok) return surface;
  const { text } = surface;
  if (
    LIVE_CLAIM.test(text) ||
    COMMITMENT_PATTERNS.some((pattern) => pattern.test(text))
  ) {
    return { ok: false, reason: "commitment" };
  }
  return { ok: true, text };
}

export type PassengerPolicyReply =
  | { status: "grounded"; text: string; expiresAt: number }
  | { status: "conflict" | "unavailable" };

/** The bound tool gateway has already verified call scope. Only its same-turn
 * result reaches this function, with no prior replies or model text as facts. */
export function guardPassengerPolicyReply(
  value: unknown,
  now: number,
): PassengerPolicyReply {
  const parsed =
    voiceToolResultSchemas.search_service_knowledge.safeParse(value);
  if (!parsed.success) return { status: "unavailable" };
  if (parsed.data.status === "conflict") return { status: "conflict" };
  if (parsed.data.status !== "grounded" || parsed.data.evidence.length === 0) {
    return { status: "unavailable" };
  }
  const facts = new Set<string>();
  let expiresAt = Infinity;
  for (const evidence of parsed.data.evidence) {
    const from = Date.parse(evidence.effectiveFrom);
    const to =
      evidence.effectiveTo === null
        ? Infinity
        : Date.parse(evidence.effectiveTo);
    if (
      !/^(?:sha256:)?[a-f0-9]{64}$/.test(evidence.sourceHash) ||
      !(from <= now && now < to)
    ) {
      return { status: "unavailable" };
    }
    expiresAt = Math.min(expiresAt, to);
    for (const fact of evidence.facts) facts.add(fact);
  }
  // Read a complete approved fact. Combining multiple claims would need a
  // separate policy-aware verifier, even when all sources are current.
  if (facts.size !== 1) return { status: "unavailable" };
  const [fact] = facts;
  const guarded = checkSpokenSurface(fact);
  if (
    !guarded.ok ||
    LIVE_CLAIM.test(guarded.text) ||
    POLICY_LIVE_CLAIM.test(guarded.text)
  ) {
    return { status: "unavailable" };
  }
  return { status: "grounded", text: guarded.text, expiresAt };
}

/** What the caller already gave this call, as evidence for the guard. */
export function heardFromSlots(
  slots: Readonly<
    Record<string, { rawText: string; candidate: string } | undefined>
  >,
): string[] {
  return Object.values(slots).flatMap((slot) =>
    slot ? [slot.rawText, slot.candidate] : [],
  );
}
