import { afterEach, describe, expect, it, vi } from "vitest";
import type { OwnedOrderRecord } from "@drts/contracts";
import {
  createVoiceBookingResultDelivery,
  type VoiceBookingResultDeliveryDeps,
  type VoiceBookingResultMessage,
} from "../../../apps/api/src/modules/voice-booking/voice-booking-result-delivery";

const VALID_ACCOUNT_SID = "AC" + "a1b2c3d4".repeat(4);
const VALID_API_KEY_SID = "SK" + "e5f60718".repeat(4);
const VALID_API_KEY_SECRET = "TwilioUnitSecretValue1234567890abcd";
const VALID_E164_FROM = "+15551234567";
const TEST_MESSAGE_SID = "SM" + "9a8b7c6d".repeat(4);

const COMPLETE_TWILIO_ENV = {
  VOICE_BOOKING_RESULT_DELIVERY: "twilio",
  TWILIO_ACCOUNT_SID: VALID_ACCOUNT_SID,
  TWILIO_API_KEY_SID: VALID_API_KEY_SID,
  TWILIO_API_KEY_SECRET: VALID_API_KEY_SECRET,
  TWILIO_FROM_NUMBER: VALID_E164_FROM,
} satisfies NodeJS.ProcessEnv;

function baseMessage(
  overrides: Partial<VoiceBookingResultMessage> = {},
): VoiceBookingResultMessage {
  return {
    idempotencyKey: "committed-command:notify_booking_result",
    commandId: "committed-command",
    voiceSessionId: "original-session",
    brandId: "committed-brand",
    callId: "original-call",
    orderId: "voice-committed-command",
    bookingStatus: "succeeded",
    errorCode: null,
    ...overrides,
  };
}

function makeDeps(
  overrides: Partial<VoiceBookingResultDeliveryDeps> = {},
): VoiceBookingResultDeliveryDeps {
  return {
    findCallerPhone: vi.fn(async () => "0912345678"),
    findOrderById: vi.fn(async () => null as OwnedOrderRecord | null),
    ...overrides,
  };
}

function stubTwilioHttp(response: { status: number; json: unknown }) {
  const fetchMock = vi.fn<
    (url: string, init?: RequestInit) => Promise<{ status: number; text: () => Promise<string> }>
  >(async () => ({
    status: response.status,
    text: async () => JSON.stringify(response.json),
  }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("createVoiceBookingResultDelivery (twilio mode)", () => {
  it("fails closed (returns null) when twilio mode is selected but no deps are wired", () => {
    expect(createVoiceBookingResultDelivery(COMPLETE_TWILIO_ENV)).toBeNull();
  });

  it("fails closed when twilio credentials are missing or incomplete", () => {
    expect(
      createVoiceBookingResultDelivery(
        { VOICE_BOOKING_RESULT_DELIVERY: "twilio" },
        makeDeps(),
      ),
    ).toBeNull();
    expect(
      createVoiceBookingResultDelivery(
        {
          VOICE_BOOKING_RESULT_DELIVERY: "twilio",
          TWILIO_ACCOUNT_SID: VALID_ACCOUNT_SID,
          // Missing API key sid/secret and from number.
        },
        makeDeps(),
      ),
    ).toBeNull();
  });

  it("sends exactly one Twilio HTTP request with a brand-prefixed, URL-free, order-specific body", async () => {
    const fetchMock = stubTwilioHttp({
      status: 201,
      json: { sid: TEST_MESSAGE_SID, status: "queued", error_code: null },
    });
    const deps = makeDeps({
      findOrderById: vi.fn(async () =>
        ({
          pickup: { address: "台北市信義區市府路1號" },
          timingMode: "on_demand",
          reservationWindowStart: null,
        }) as unknown as OwnedOrderRecord,
      ),
    });
    const delivery = createVoiceBookingResultDelivery(
      COMPLETE_TWILIO_ENV,
      deps,
    )!;
    expect(delivery.provider).toBe("twilio");

    const result = await delivery.deliver(baseMessage());
    expect(result).toEqual({
      status: "delivered",
      providerMessageId: TEST_MESSAGE_SID,
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      `https://api.twilio.com/2010-04-01/Accounts/${VALID_ACCOUNT_SID}/Messages.json`,
    );
    const form = new URLSearchParams(init!.body as string);
    expect(form.get("To")).toBe("+886912345678");
    expect(form.get("From")).toBe(VALID_E164_FROM);
    const body = form.get("Body")!;
    expect(body.startsWith("[智行叫車]")).toBe(true);
    expect(body).not.toMatch(/https?:\/\//i);
    expect(body).toContain("台北市信義區市府路1號");
  });

  it("throws (fail-closed into the runner's retry/terminal path) when the caller phone is unavailable", async () => {
    stubTwilioHttp({ status: 500, json: {} });
    const deps = makeDeps({ findCallerPhone: vi.fn(async () => null) });
    const delivery = createVoiceBookingResultDelivery(
      COMPLETE_TWILIO_ENV,
      deps,
    )!;
    await expect(delivery.deliver(baseMessage())).rejects.toThrow();
  });

  it("throws when the caller phone is an unrecognized format, never guessing a number", async () => {
    const deps = makeDeps({ findCallerPhone: vi.fn(async () => "not-a-phone") });
    const delivery = createVoiceBookingResultDelivery(
      COMPLETE_TWILIO_ENV,
      deps,
    )!;
    await expect(delivery.deliver(baseMessage())).rejects.toThrow();
  });

  it("throws without leaking the raw phone number when Twilio rejects the send", async () => {
    stubTwilioHttp({
      status: 400,
      json: { code: 21608, message: "unverified number" },
    });
    const deps = makeDeps();
    const delivery = createVoiceBookingResultDelivery(
      COMPLETE_TWILIO_ENV,
      deps,
    )!;
    await expect(delivery.deliver(baseMessage())).rejects.toSatisfy(
      (err: unknown) => {
        const message = (err as Error).message;
        return (
          !message.includes("0912345678") &&
          !message.includes("+886912345678")
        );
      },
    );
  });

  it("builds a rejected-booking body without looking up an order", async () => {
    const fetchMock = stubTwilioHttp({
      status: 201,
      json: { sid: TEST_MESSAGE_SID, status: "queued", error_code: null },
    });
    const deps = makeDeps();
    const delivery = createVoiceBookingResultDelivery(
      COMPLETE_TWILIO_ENV,
      deps,
    )!;
    const result = await delivery.deliver(
      baseMessage({
        orderId: null,
        bookingStatus: "rejected",
        errorCode: "BOOKING_REQUIREMENTS_INVALID",
      }),
    );
    expect(result.status).toBe("delivered");
    expect(deps.findOrderById).not.toHaveBeenCalled();
    const [, init] = fetchMock.mock.calls[0]!;
    const body = new URLSearchParams(init!.body as string).get("Body")!;
    expect(body).toContain("BOOKING_REQUIREMENTS_INVALID");
  });
});
