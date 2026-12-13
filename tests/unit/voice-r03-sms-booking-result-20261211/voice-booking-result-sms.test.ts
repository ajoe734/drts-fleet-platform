import { describe, expect, it } from "vitest";
import type { OwnedOrderRecord } from "@drts/contracts";
import {
  buildOrderShortCode,
  buildVoiceBookingResultSmsBody,
  normalizeCallerPhoneToE164,
  VOICE_BOOKING_RESULT_SMS_BRAND_PREFIX,
} from "../../../apps/api/src/modules/voice-booking/voice-booking-result-sms";

function order(overrides: Partial<OwnedOrderRecord> = {}): OwnedOrderRecord {
  return {
    pickup: { address: "台北市信義區市府路1號" },
    timingMode: "on_demand",
    reservationWindowStart: null,
    ...overrides,
  } as unknown as OwnedOrderRecord;
}

describe("buildVoiceBookingResultSmsBody", () => {
  it("includes the brand prefix, no URL, pickup summary and short code for a succeeded realtime booking", () => {
    const body = buildVoiceBookingResultSmsBody({
      bookingStatus: "succeeded",
      orderId: "voice-committed-command-1",
      errorCode: null,
      order: order(),
    });
    expect(body.startsWith(VOICE_BOOKING_RESULT_SMS_BRAND_PREFIX)).toBe(true);
    expect(body).not.toMatch(/https?:\/\//i);
    expect(body).toContain(buildOrderShortCode("voice-committed-command-1"));
    expect(body).toContain("即時叫車");
    expect(body).toContain("台北市信義區市府路1號");
  });

  it("formats the scheduled reservation window in Asia/Taipei local time", () => {
    const body = buildVoiceBookingResultSmsBody({
      bookingStatus: "succeeded",
      orderId: "voice-scheduled-1",
      errorCode: null,
      order: order({
        timingMode: "scheduled",
        reservationWindowStart: "2026-12-12T02:30:00.000Z",
      }),
    });
    // 2026-12-12T02:30Z == 2026-12-12 10:30 Asia/Taipei (+08:00).
    expect(body).toContain("12/12 10:30");
    expect(body).not.toMatch(/https?:\/\//i);
  });

  it("prefers addressName, then maskedAddress, then address, and truncates long pickup text", () => {
    const longAddress = "台北市信義區市府路1號信義威秀影城旁邊很長的地址敘述超過上限字數";
    const body = buildVoiceBookingResultSmsBody({
      bookingStatus: "succeeded",
      orderId: "voice-truncate-1",
      errorCode: null,
      order: order({ pickup: { address: longAddress } } as never),
    });
    expect(body).toContain(`${longAddress.slice(0, 20)}…`);
    expect(body).not.toContain(longAddress);
  });

  it("falls back to a short-code-only message when no order context is available", () => {
    const body = buildVoiceBookingResultSmsBody({
      bookingStatus: "succeeded",
      orderId: "voice-no-context-1",
      errorCode: null,
      order: null,
    });
    expect(body.startsWith(VOICE_BOOKING_RESULT_SMS_BRAND_PREFIX)).toBe(true);
    expect(body).toContain(buildOrderShortCode("voice-no-context-1"));
    expect(body).not.toMatch(/https?:\/\//i);
  });

  it("throws rather than silently inventing an order id for a succeeded result", () => {
    expect(() =>
      buildVoiceBookingResultSmsBody({
        bookingStatus: "succeeded",
        orderId: null,
        errorCode: null,
        order: null,
      }),
    ).toThrow();
  });

  it("builds a rejected-result message with the error code and no order/phone detail", () => {
    const body = buildVoiceBookingResultSmsBody({
      bookingStatus: "rejected",
      orderId: null,
      errorCode: "BOOKING_REQUIREMENTS_INVALID",
      order: null,
    });
    expect(body.startsWith(VOICE_BOOKING_RESULT_SMS_BRAND_PREFIX)).toBe(true);
    expect(body).toContain("BOOKING_REQUIREMENTS_INVALID");
    expect(body).not.toMatch(/https?:\/\//i);
  });

  it("never emits a URL even if an upstream field smuggles one in", () => {
    expect(() =>
      buildVoiceBookingResultSmsBody({
        bookingStatus: "succeeded",
        orderId: "voice-url-1",
        errorCode: null,
        order: order({
          pickup: { address: "見 https://evil.example/track" },
        } as never),
      }),
    ).toThrow(/URL/);
  });
});

describe("buildOrderShortCode", () => {
  it("is deterministic and derived from the order id only", () => {
    expect(buildOrderShortCode("voice-committed-command")).toBe(
      buildOrderShortCode("voice-committed-command"),
    );
    expect(buildOrderShortCode("voice-committed-command")).not.toBe(
      buildOrderShortCode("voice-other-command"),
    );
  });

  it("never exceeds 8 characters", () => {
    expect(buildOrderShortCode("voice-a-very-long-command-identifier-123456").length).toBeLessThanOrEqual(
      8,
    );
  });
});

describe("normalizeCallerPhoneToE164", () => {
  it("passes through an already-E.164 number", () => {
    expect(normalizeCallerPhoneToE164("+886912345678")).toBe("+886912345678");
  });

  it("converts a local Taiwan mobile number to E.164", () => {
    expect(normalizeCallerPhoneToE164("0912345678")).toBe("+886912345678");
  });

  it("rejects an unrecognized format rather than guessing", () => {
    expect(normalizeCallerPhoneToE164("unknown")).toBeNull();
    expect(normalizeCallerPhoneToE164("")).toBeNull();
    expect(normalizeCallerPhoneToE164("02-2345-6789")).toBeNull();
  });
});
