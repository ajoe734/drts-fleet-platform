import { describe, expect, it, vi } from "vitest";
import {
  MitakeVoiceBookingResultDelivery,
  TwilioVoiceBookingResultDelivery,
  createVoiceBookingResultDelivery,
  formatVoiceBookingResultSmsBody,
} from "../../../apps/api/src/modules/voice-booking/voice-booking-result-delivery";
import { VoiceCommandRunnerService } from "../../../apps/api/src/modules/voice-booking/voice-command-runner.service";

const VALID_TWILIO_ENV = {
  VOICE_BOOKING_RESULT_DELIVERY: "twilio",
  TWILIO_ACCOUNT_SID: "AC" + "a".repeat(32),
  TWILIO_API_KEY_SID: "SK" + "b".repeat(32),
  TWILIO_API_KEY_SECRET: "c".repeat(32),
  TWILIO_FROM_NUMBER: "+886900000001",
};

const VALID_MITAKE_ENV = {
  VOICE_BOOKING_RESULT_DELIVERY: "mitake",
  MITAKE_USERNAME: "drts_user",
  MITAKE_PASSWORD: "secret_password_value",
};

describe("VOICE-ARCH-COMPLETION-20261207: Voice Booking Result SMS Delivery", () => {
  it("returns null when unconfigured or missing credentials, and supports simulation", async () => {
    expect(createVoiceBookingResultDelivery({})).toBeNull();
    expect(
      createVoiceBookingResultDelivery({
        VOICE_BOOKING_RESULT_DELIVERY: "twilio",
      }),
    ).toBeNull();
    expect(
      createVoiceBookingResultDelivery({
        VOICE_BOOKING_RESULT_DELIVERY: "mitake",
      }),
    ).toBeNull();

    const sim = createVoiceBookingResultDelivery({
      VOICE_BOOKING_RESULT_DELIVERY: "simulation",
    });
    expect(sim?.provider).toBe("simulation");
    const simResult = await sim!.deliver({
      idempotencyKey: "idem-1",
      commandId: "cmd-1",
      voiceSessionId: "sess-1",
      brandId: "brand-1",
      callId: "call-1",
      orderId: "ord-1",
      bookingStatus: "succeeded",
      errorCode: null,
    });
    expect(simResult).toEqual({
      status: "simulated",
      providerMessageId: "simulation:idem-1",
    });
  });

  it("delivers via Twilio SMS when configured and fails closed on missing/invalid recipient phone", async () => {
    const transport = vi.fn(async () => ({
      status: 201,
      text: async () =>
        JSON.stringify({
          sid: "SM" + "1".repeat(32),
          status: "queued",
        }),
    }));

    const delivery = createVoiceBookingResultDelivery(
      VALID_TWILIO_ENV,
      transport,
    );
    expect(delivery).toBeInstanceOf(TwilioVoiceBookingResultDelivery);

    await expect(
      delivery!.deliver({
        idempotencyKey: "idem-2",
        commandId: "cmd-2",
        voiceSessionId: "sess-2",
        brandId: "brand-1",
        callId: "call-2",
        orderId: "ord-2",
        bookingStatus: "succeeded",
        errorCode: null,
        recipientPhone: null,
      }),
    ).rejects.toThrow(/valid E\.164 recipientPhone/);

    const sent = await delivery!.deliver({
      idempotencyKey: "idem-3",
      commandId: "cmd-3",
      voiceSessionId: "sess-3",
      brandId: "brand-1",
      callId: "call-3",
      orderId: "ord-3",
      bookingStatus: "succeeded",
      errorCode: null,
      recipientPhone: "+886912345678",
    });
    expect(sent).toEqual({
      status: "delivered",
      providerMessageId: "SM" + "1".repeat(32),
    });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(
      formatVoiceBookingResultSmsBody({
        idempotencyKey: "idem-3",
        commandId: "cmd-3",
        voiceSessionId: "sess-3",
        brandId: "brand-1",
        callId: "call-3",
        orderId: "ord-3",
        bookingStatus: "succeeded",
        errorCode: null,
      }),
    ).toContain("ord-3");
  });

  it("delivers via Mitake SMS when configured and throws on provider failure so runner retries", async () => {
    const okTransport = vi.fn(async () => ({
      status: 200,
      text: async () => "[1]\nmsgid=99887766\nstatuscode=1\nAccountPoint=100\n",
    }));
    const delivery = createVoiceBookingResultDelivery(
      VALID_MITAKE_ENV,
      okTransport,
    );
    expect(delivery).toBeInstanceOf(MitakeVoiceBookingResultDelivery);

    const res = await delivery!.deliver({
      idempotencyKey: "idem-4",
      commandId: "cmd-4",
      voiceSessionId: "sess-4",
      brandId: "brand-1",
      callId: "call-4",
      orderId: null,
      bookingStatus: "rejected",
      errorCode: "NO_SUPPLY",
      recipientPhone: "+886912345678",
    });
    expect(res).toEqual({
      status: "delivered",
      providerMessageId: "99887766",
    });

    const failTransport = vi.fn(async () => ({
      status: 200,
      text: async () => "[1]\nstatuscode=e\n",
    }));
    const failDelivery = createVoiceBookingResultDelivery(
      VALID_MITAKE_ENV,
      failTransport,
    );
    await expect(
      failDelivery!.deliver({
        idempotencyKey: "idem-5",
        commandId: "cmd-5",
        voiceSessionId: "sess-5",
        brandId: "brand-1",
        callId: "call-5",
        orderId: "ord-5",
        bookingStatus: "succeeded",
        errorCode: null,
        recipientPhone: "+886912345678",
      }),
    ).rejects.toThrow(/mitake/);
  });

  it("resolves recipient phone in VoiceCommandRunnerService and masks it in audit logs", async () => {
    const auditPayloads: Array<Record<string, unknown>> = [];
    const deliveredMessages: Array<Record<string, unknown>> = [];

    const mockCommands = {
      repository: {
        findReceiptById: vi.fn(async () => ({
          commandId: "cmd-10",
          intentId: "int-10",
          brandId: "brand-1",
          callId: "call-10",
          action: "create_owned_order",
          payloadHash: "ph-10",
          status: "succeeded",
          orderId: "ord-10",
          resultVersion: 1,
          errorCode: null,
          errorReason: null,
        })),
        withTransaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
          fn({
            query: async () => ({ rows: [{ tenant_id: "tenant-alpha" }] }),
          }),
        ),
      },
    };

    const runner = new VoiceCommandRunnerService(
      mockCommands as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        recordAuditLogAsync: vi.fn(async (entry) => {
          auditPayloads.push(entry.newValuesSummary);
          return { auditId: entry.auditId };
        }),
      } as never,
      {
        provider: "twilio",
        deliver: vi.fn(async (msg) => {
          deliveredMessages.push(msg as unknown as Record<string, unknown>);
          return { status: "delivered" as const, providerMessageId: "SM-10" };
        }),
      },
      {
        getEffectiveContactsDurable: vi.fn(async () => ({
          bookerContact: { name: "Booker", phone: "+886912345678" },
          passengerContact: { name: "Pax", phone: "+886988888888" },
          assertedCallerPhone: "+886912345678",
        })),
      } as never,
    );

    const out = await (
      runner as unknown as {
        handleNotifyBookingResult: (work: unknown) => Promise<unknown>;
      }
    ).handleNotifyBookingResult({
      workId: "work-10",
      commandId: "cmd-10",
      voiceSessionId: "sess-10",
      workType: "notify_booking_result",
      dedupeKey: "dedupe-10",
      leaseEpoch: 1,
      attempt: 1,
    });

    expect(out).toMatchObject({
      status: "delivered",
      provider: "twilio",
      providerMessageId: "SM-10",
    });
    expect(deliveredMessages[0]?.recipientPhone).toBe("+886912345678");
    expect(auditPayloads[0]?.maskedRecipient).toBe("+886 912-***-678");
    expect(JSON.stringify(auditPayloads[0])).not.toContain("+886912345678");
  });
});
