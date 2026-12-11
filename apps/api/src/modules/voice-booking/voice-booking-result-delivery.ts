import type { OwnedOrderRecord } from "@drts/contracts";
import {
  maskTaiwanPhone,
  TwilioSmsAdapter,
  twilioSmsConfigFromEnv,
} from "../passenger-app/otp/sms.port";
import {
  buildVoiceBookingResultSmsBody,
  normalizeCallerPhoneToE164,
} from "./voice-booking-result-sms";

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
}

/** External delivery adapters must replay the acknowledgement for this key. */
export interface VoiceBookingResultDelivery {
  readonly provider: string;
  deliver(message: VoiceBookingResultMessage): Promise<{
    status: "delivered" | "simulated";
    providerMessageId: string;
  }>;
}

/**
 * Looks up the data the Twilio SMS body needs that `VoiceBookingResultMessage`
 * does not itself carry (the work item only threads command/order
 * identifiers, never PII or display text). `VoiceBookingModule` wires this
 * over its already-injected `VoiceSessionRepository`/`OwnedMobilityRepository`
 * -- never a second set of DB connections.
 */
export interface VoiceBookingResultDeliveryDeps {
  findCallerPhone(voiceSessionId: string): Promise<string | null>;
  findOrderById(orderId: string): Promise<OwnedOrderRecord | null>;
}

/**
 * Twilio mode (SD review finding R03 §6.3): reuses the passenger-OTP
 * `TwilioSmsAdapter`/`twilioSmsConfigFromEnv` (same `drts-dev-twilio-*`
 * secrets, no second Twilio client, no Mitake). Missing or malformed
 * credentials fail closed by returning null here, exactly like the
 * simulation branch below returning null for an unset mode -- the caller
 * (`VoiceCommandRunnerService.handleNotifyBookingResult`) already throws
 * when `bookingResultDelivery` is unavailable, which the existing work-item
 * retry/terminal-state rules turn into a queryable `failed` status without
 * ever reporting success.
 */
function createTwilioVoiceBookingResultDelivery(
  env: NodeJS.ProcessEnv,
  deps: VoiceBookingResultDeliveryDeps,
): VoiceBookingResultDelivery | null {
  const config = twilioSmsConfigFromEnv(env);
  if (!config) return null;
  const adapter = new TwilioSmsAdapter(config);
  return {
    provider: "twilio",
    async deliver(message) {
      const rawPhone = await deps.findCallerPhone(message.voiceSessionId);
      const phone = rawPhone ? normalizeCallerPhoneToE164(rawPhone) : null;
      if (!phone) {
        throw new Error(
          "Caller phone unavailable or unrecognized for SMS delivery",
        );
      }
      const order = message.orderId
        ? await deps.findOrderById(message.orderId)
        : null;
      const body = buildVoiceBookingResultSmsBody({
        bookingStatus: message.bookingStatus,
        orderId: message.orderId,
        errorCode: message.errorCode,
        order,
      });
      // `sendDriverOnboarding` is TwilioSmsAdapter's only generic
      // already-formatted-body send path; its name is onboarding-specific
      // only because that was its first caller -- reusing it here is the
      // "no second Twilio client" requirement, not a semantic mismatch.
      const result = await adapter.sendDriverOnboarding(phone, body);
      if (result.status !== "sent" || !result.messageSid) {
        throw new Error(
          `Twilio SMS delivery failed (${result.failureCategory ?? result.status}) for ${maskTaiwanPhone(phone)}`,
        );
      }
      return { status: "delivered", providerMessageId: result.messageSid };
    },
  };
}

/**
 * Explicit mode selection; an absent or unrecognized external provider
 * stays unavailable (fail-closed) rather than silently falling back.
 */
export function createVoiceBookingResultDelivery(
  env: NodeJS.ProcessEnv = process.env,
  deps?: VoiceBookingResultDeliveryDeps,
): VoiceBookingResultDelivery | null {
  const mode = env.VOICE_BOOKING_RESULT_DELIVERY;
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
    if (!deps) return null;
    return createTwilioVoiceBookingResultDelivery(env, deps);
  }
  return null;
}
