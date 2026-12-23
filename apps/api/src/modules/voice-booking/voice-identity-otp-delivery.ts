import type { VoiceAgentToolCall } from "@drts/contracts";
import { ApiRequestError } from "../../common/api-envelope";
import type { PassengerOtpService } from "../passenger-app/otp/passenger-otp.service";

type OtpService = Pick<PassengerOtpService, "providers" | "request">;
type VerificationMethod = Extract<
  VoiceAgentToolCall,
  { name: "begin_identity_verification" }
>["args"]["method"];

const SMS_METHOD = "sms_otp" satisfies VerificationMethod;

type DeliveryResult =
  | { ok: true; method: typeof SMS_METHOD; challenge: string }
  | {
      ok: false;
      reason:
        | "unsupported_method"
        | "sms_unavailable"
        | "request_rejected"
        | "request_failed"
        | "invalid_challenge";
    };

/** Project only methods backed by a currently available delivery channel. */
export function availableVoiceIdentityMethods(
  otp: OtpService | undefined,
): readonly (typeof SMS_METHOD)[] {
  if (!otp || typeof otp.request !== "function") return [];
  try {
    const { providers } = otp.providers();
    return Array.isArray(providers) && providers.includes("phone")
      ? [SMS_METHOD]
      : [];
  } catch {
    return [];
  }
}

/** The challenge is for server-side verification only, never the tool response. */
export async function deliverVoiceIdentityOtp(
  otp: OtpService | undefined,
  method: VerificationMethod,
  destination: string,
): Promise<DeliveryResult> {
  if (method !== SMS_METHOD) return { ok: false, reason: "unsupported_method" };
  // Availability can change after the model receives its method options.
  if (!otp || !availableVoiceIdentityMethods(otp).includes(method)) {
    return { ok: false, reason: "sms_unavailable" };
  }

  try {
    const response = await otp.request(
      { provider: "phone", purpose: "login", target: destination },
      null,
      "127.0.0.1",
    );
    if (response?.success !== true)
      return { ok: false, reason: "request_failed" };
    // Match PassengerOtpService.verify before persisting a pending challenge.
    const { challenge } = response;
    if (
      typeof challenge !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(challenge)
    ) {
      return { ok: false, reason: "invalid_challenge" };
    }
    return { ok: true, method: SMS_METHOD, challenge };
  } catch (error) {
    if (error instanceof ApiRequestError && error.getStatus() === 400) {
      return { ok: false, reason: "request_rejected" };
    }
    return { ok: false, reason: "request_failed" };
  }
}
