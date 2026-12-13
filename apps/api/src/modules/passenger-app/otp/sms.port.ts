import type { SmsPort } from "./sms-common";

export {
  classifyMitakeStatusCode,
  DEFAULT_MITAKE_API_URL,
  MitakeSmsAdapter,
  mitakeSmsConfigFromEnv,
  normalizeMitakeTaiwanMobile,
  parseMitakeSendResponse,
  type MitakeSendResponse,
  type MitakeSmsConfig,
} from "./mitake-sms.adapter";
export {
  classifyTwilioError,
  createSmsPortFromEnv,
  formatTaiwanOtpBody,
  isValidTwilioSender,
  maskTaiwanPhone,
  parseTwilioDeliveryReport,
  TwilioSmsAdapter,
  twilioSmsConfigFromEnv,
  type SmsDeliveryStatus,
  type SmsFailureCategory,
  type SmsSendResult,
  type TwilioDeliveryReport,
  type TwilioHttpResponse,
  type TwilioHttpTransport,
  type TwilioSmsConfig,
} from "./twilio-sms.adapter";

export const SMS_PORT = Symbol("PASSENGER_SMS_PORT");

export type { SmsPort };

/** A provider adapter must explicitly replace this port; credentials alone cannot enable it. */
export class UnconfiguredSmsPort implements SmsPort {
  availability(): "not_configured" {
    return "not_configured";
  }
  async sendOtp(): Promise<{ status: "not_configured" }> {
    return { status: "not_configured" };
  }
}
