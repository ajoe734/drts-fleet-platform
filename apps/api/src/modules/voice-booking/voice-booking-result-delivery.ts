import {
  defaultSmsHttpTransport,
  E164_PHONE_PATTERN,
  type TwilioHttpTransport,
} from "../passenger-app/otp/sms-common";
import {
  MitakeSmsAdapter,
  mitakeSmsConfigFromEnv,
  type MitakeSmsConfig,
} from "../passenger-app/otp/mitake-sms.adapter";
import {
  TwilioSmsAdapter,
  twilioSmsConfigFromEnv,
  type TwilioSmsConfig,
} from "../passenger-app/otp/twilio-sms.adapter";
import type { SmsSendResult } from "../passenger-app/otp/sms-common";

export const VOICE_BOOKING_RESULT_DELIVERY = Symbol(
  "VOICE_BOOKING_RESULT_DELIVERY",
);

export interface VoiceBookingResultMessage {
  idempotencyKey: string;
  commandId: string;
  voiceSessionId: string;
  brandId: string;
  callId: string;
  orderId: string | null;
  bookingStatus: "succeeded" | "rejected";
  errorCode: string | null;
  recipientPhone?: string | null | undefined;
}

/** External delivery adapters must replay the acknowledgement for this key. */
export interface VoiceBookingResultDelivery {
  readonly provider: string;
  deliver(message: VoiceBookingResultMessage): Promise<{
    status: "delivered" | "simulated";
    providerMessageId: string;
  }>;
}

export function formatVoiceBookingResultSmsBody(
  message: VoiceBookingResultMessage,
): string {
  if (message.bookingStatus === "succeeded" && message.orderId) {
    return `DRTS 語音叫車已受理成立，訂單編號 ${message.orderId}。車輛派遣進度將依預約資料通知。`;
  }
  return `DRTS 語音叫車未能完成受理，請致電客服專線由專人為您協助。`;
}

interface SmsOnboardingSender {
  availability(): "available" | "not_configured";
  sendDriverOnboarding(target: string, body: string): Promise<SmsSendResult>;
}

async function deliverViaSmsSender(
  provider: "twilio" | "mitake",
  sender: SmsOnboardingSender,
  message: VoiceBookingResultMessage,
): Promise<{ status: "delivered"; providerMessageId: string }> {
  if (sender.availability() !== "available") {
    throw new Error(
      `Voice booking SMS delivery '${provider}' is not configured`,
    );
  }
  const recipient = message.recipientPhone?.trim() ?? "";
  if (!recipient || !E164_PHONE_PATTERN.test(recipient)) {
    throw new Error(
      "Voice booking SMS delivery requires a valid E.164 recipientPhone",
    );
  }

  const smsBody = formatVoiceBookingResultSmsBody(message);
  const result = await sender.sendDriverOnboarding(recipient, smsBody);
  if (result.status !== "sent" || !result.messageSid) {
    throw new Error(
      `Voice booking SMS delivery failed via '${provider}' (${result.failureCategory ?? result.status})`,
    );
  }

  return {
    status: "delivered",
    providerMessageId: result.messageSid,
  };
}

export class TwilioVoiceBookingResultDelivery implements VoiceBookingResultDelivery {
  readonly provider = "twilio";
  private readonly adapter: TwilioSmsAdapter;

  constructor(
    config: TwilioSmsConfig | null,
    transport: TwilioHttpTransport = defaultSmsHttpTransport,
  ) {
    this.adapter = new TwilioSmsAdapter(config, transport);
  }

  availability(): "available" | "not_configured" {
    return this.adapter.availability();
  }

  deliver(message: VoiceBookingResultMessage) {
    return deliverViaSmsSender("twilio", this.adapter, message);
  }
}

export class MitakeVoiceBookingResultDelivery implements VoiceBookingResultDelivery {
  readonly provider = "mitake";
  private readonly adapter: MitakeSmsAdapter;

  constructor(
    config: MitakeSmsConfig | null,
    transport: TwilioHttpTransport = defaultSmsHttpTransport,
  ) {
    this.adapter = new MitakeSmsAdapter(config, transport);
  }

  availability(): "available" | "not_configured" {
    return this.adapter.availability();
  }

  deliver(message: VoiceBookingResultMessage) {
    return deliverViaSmsSender("mitake", this.adapter, message);
  }
}

/**
 * Explicit review simulation or configured real SMS delivery (`twilio` / `mitake`).
 * An absent or misconfigured external provider fails closed by returning `null`.
 */
export function createVoiceBookingResultDelivery(
  env: NodeJS.ProcessEnv = process.env,
  transport: TwilioHttpTransport = defaultSmsHttpTransport,
): VoiceBookingResultDelivery | null {
  const mode = env.VOICE_BOOKING_RESULT_DELIVERY?.trim().toLowerCase();
  if (mode === "simulation") {
    return {
      provider: "simulation",
      async deliver(message) {
        return {
          status: "simulated",
          providerMessageId: `simulation:${message.idempotencyKey}`,
        };
      },
    };
  }
  if (mode === "twilio") {
    const config = twilioSmsConfigFromEnv(env);
    if (!config) return null;
    const delivery = new TwilioVoiceBookingResultDelivery(config, transport);
    return delivery.availability() === "available" ? delivery : null;
  }
  if (mode === "mitake") {
    const config = mitakeSmsConfigFromEnv(env);
    if (!config) return null;
    const delivery = new MitakeVoiceBookingResultDelivery(config, transport);
    return delivery.availability() === "available" ? delivery : null;
  }
  return null;
}
