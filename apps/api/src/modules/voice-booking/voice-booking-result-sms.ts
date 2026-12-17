import type { OwnedOrderRecord } from "@drts/contracts";

/** NCC/台灣簡訊慣例：品牌前綴，禁止 URL。 */
export const VOICE_BOOKING_RESULT_SMS_BRAND_PREFIX = "[智行叫車]";

const E164_PHONE_PATTERN = /^\+[1-9][0-9]{6,14}$/;
const TAIWAN_LOCAL_MOBILE_PATTERN = /^0(9\d{8})$/;
const URL_PATTERN = /https?:\/\//i;
const MAX_PICKUP_SUMMARY_LENGTH = 20;

/**
 * `crm.phase1_call_sessions.record.callerPhone` is whatever format the
 * PBX/telephony provider handed back (local "09xxxxxxxx" in the fixtures
 * this task's integration test seeds, already-E.164 in other paths).
 * TwilioSmsAdapter only accepts E.164; this is the one normalization step
 * between the two, not a second phone-parsing implementation.
 */
export function normalizeCallerPhoneToE164(phone: string): string | null {
  const trimmed = phone.trim();
  if (E164_PHONE_PATTERN.test(trimmed)) return trimmed;
  const local = TAIWAN_LOCAL_MOBILE_PATTERN.exec(trimmed);
  return local ? `+886${local[1]}` : null;
}

/**
 * A short, human-readable reference for the SMS body only -- never an
 * authoritative identifier. Derived deterministically from `orderId` so it
 * never needs its own storage or migration.
 */
export function buildOrderShortCode(orderId: string): string {
  const alnum = orderId.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
  return alnum.slice(-8) || "ORDER";
}

function summarizePickupAddress(pickup: {
  addressName?: string | null;
  maskedAddress?: string | null;
  address: string;
}): string {
  const raw =
    pickup.addressName?.trim() ||
    pickup.maskedAddress?.trim() ||
    pickup.address?.trim() ||
    "";
  if (!raw) return "";
  return raw.length > MAX_PICKUP_SUMMARY_LENGTH
    ? `${raw.slice(0, MAX_PICKUP_SUMMARY_LENGTH)}…`
    : raw;
}

/**
 * Asia/Taipei has no DST (fixed UTC+8), so a plain offset add is exact --
 * unlike `Intl.DateTimeFormat`, which inserts locale-dependent separators
 * (e.g. zh-TW's U+2009 thin space) that would otherwise leak into the SMS
 * body unpredictably.
 */
function summarizeReservationTime(order: OwnedOrderRecord): string {
  if (order.timingMode === "scheduled" && order.reservationWindowStart) {
    const parsed = new Date(order.reservationWindowStart);
    if (!Number.isNaN(parsed.getTime())) {
      const taipei = new Date(parsed.getTime() + 8 * 60 * 60 * 1000);
      const pad = (n: number) => String(n).padStart(2, "0");
      const formatted = `${pad(taipei.getUTCMonth() + 1)}/${pad(taipei.getUTCDate())} ${pad(taipei.getUTCHours())}:${pad(taipei.getUTCMinutes())}`;
      return `預約時間 ${formatted}`;
    }
  }
  return "即時叫車";
}

export interface VoiceBookingResultSmsInput {
  bookingStatus: "succeeded" | "rejected";
  orderId: string | null;
  errorCode: string | null;
  /** Looked up separately by orderId; null when unavailable or not applicable. */
  order: OwnedOrderRecord | null;
}

/**
 * Builds the Taiwan-compliant SMS body for a voice booking result: brand
 * prefix, no URL, only the result fields the acceptance names (reservation
 * time, pickup summary, order short code) -- never the full phone number or
 * other PII.
 */
export function buildVoiceBookingResultSmsBody(
  input: VoiceBookingResultSmsInput,
): string {
  let body: string;
  if (input.bookingStatus === "succeeded") {
    if (!input.orderId) {
      throw new Error("Succeeded booking result is missing an order id");
    }
    const shortCode = buildOrderShortCode(input.orderId);
    if (input.order) {
      const time = summarizeReservationTime(input.order);
      const pickup = summarizePickupAddress(input.order.pickup);
      body = pickup
        ? `${VOICE_BOOKING_RESULT_SMS_BRAND_PREFIX} 訂單 ${shortCode} 已成立，${time}，上車地點：${pickup}。`
        : `${VOICE_BOOKING_RESULT_SMS_BRAND_PREFIX} 訂單 ${shortCode} 已成立，${time}。`;
    } else {
      body = `${VOICE_BOOKING_RESULT_SMS_BRAND_PREFIX} 訂單 ${shortCode} 已成立。`;
    }
  } else {
    const code = input.errorCode?.trim() || "UNKNOWN";
    body = `${VOICE_BOOKING_RESULT_SMS_BRAND_PREFIX} 您的叫車未能成立（代碼 ${code}），請重新致電或洽客服。`;
  }
  if (URL_PATTERN.test(body)) {
    throw new Error("Voice booking result SMS body must not contain a URL");
  }
  return body;
}
