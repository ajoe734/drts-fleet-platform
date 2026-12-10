export interface SmsPort {
  availability(): "available" | "not_configured";
  sendOtp(
    target: string,
    code: string,
    expiresAt: string,
  ): Promise<{
    status: "sent" | "not_configured" | "failed";
  }>;
}

export type SmsFailureCategory =
  | "temporary_failure"
  | "invalid_number"
  | "credential_error";

export type SmsDeliveryStatus =
  | "accepted"
  | "queued"
  | "sending"
  | "sent"
  | "delivered"
  | "undelivered"
  | "failed"
  | "canceled";

export interface SmsSendResult {
  status: "sent" | "not_configured" | "failed";
  provider?: "twilio" | "mitake";
  messageSid?: string;
  deliveryStatus?: SmsDeliveryStatus;
  failureCategory?: SmsFailureCategory;
  providerErrorCode?: number;
  providerStatusCode?: string;
  httpStatus?: number;
  maskedTarget?: string;
}

export interface TwilioHttpResponse {
  status: number;
  text(): Promise<string>;
}

export type TwilioHttpTransport = (
  url: string,
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<TwilioHttpResponse>;

export const E164_PHONE_PATTERN = /^\+[1-9][0-9]{6,14}$/;
const TAIWAN_MOBILE_E164_PATTERN = /^\+886(9[0-9]{2})[0-9]{3}([0-9]{3})$/;
const OTP_CODE_PATTERN = /^[0-9]{6}$/;

export const defaultSmsHttpTransport: TwilioHttpTransport = async (
  url,
  init,
) => {
  const response = await fetch(url, init);
  return {
    status: response.status,
    text: () => response.text(),
  };
};

export function maskTaiwanPhone(phone: string): string {
  const trimmed = phone.trim();
  const twMatch = TAIWAN_MOBILE_E164_PATTERN.exec(trimmed);
  if (twMatch) {
    return `+886 ${twMatch[1]}-***-${twMatch[2]}`;
  }
  if (E164_PHONE_PATTERN.test(trimmed) && trimmed.length >= 8) {
    const prefix = trimmed.slice(0, 4);
    const suffix = trimmed.slice(-3);
    return `${prefix}-***-${suffix}`;
  }
  return "***";
}

export function formatTaiwanOtpBody(
  code: string,
  expiresAt: string,
  nowMs: number = Date.now(),
): string {
  if (!OTP_CODE_PATTERN.test(code)) {
    throw new Error("invalid_otp_code_format");
  }
  const expiresAtMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    throw new Error("expired_or_invalid_otp_window");
  }
  const minutes = Math.min(
    60,
    Math.max(1, Math.ceil((expiresAtMs - nowMs) / 60_000)),
  );
  return `[智行叫車] 您的驗證碼是 ${code}，${minutes} 分鐘內有效。請勿提供給他人。`;
}
