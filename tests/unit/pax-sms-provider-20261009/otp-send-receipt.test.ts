import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestOtpCommand } from "@drts/contracts";
import { PassengerJwtService } from "../../../apps/api/src/common/auth/passenger-jwt.service";
import { PassengerAccountService } from "../../../apps/api/src/modules/passenger-app/account/passenger-account.service";
import { NotificationDeliveryService } from "../../../apps/api/src/modules/notification-delivery/notification-delivery.service";
import type { OutgoingMailMessage } from "../../../apps/api/src/modules/notification-delivery/notification-delivery.types";
import {
  PassengerOtpService,
  type OtpOptions,
} from "../../../apps/api/src/modules/passenger-app/otp/passenger-otp.service";
import {
  createSmsPortFromEnv,
  type SmsPort,
  type SmsSendResult,
  type TwilioHttpTransport,
} from "../../../apps/api/src/modules/passenger-app/otp/sms.port";
import { ReviewSmsPort } from "../../../apps/api/src/modules/passenger-app/review-demo/review-sms.port";
import { MemoryPassengerStore } from "../pax-account-session-20261009/memory-store";
import { MemoryOtpStore } from "../pax-otp-20261009/memory-store";

const { Logger } = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
)("@nestjs/common") as {
  Logger: {
    prototype: {
      log(message: unknown, ...optionalParams: unknown[]): void;
      warn(message: unknown, ...optionalParams: unknown[]): void;
      error(message: unknown, ...optionalParams: unknown[]): void;
      debug(message: unknown, ...optionalParams: unknown[]): void;
    };
  };
};

const PEPPER = "unit-only-pepper-with-at-least-32-characters";
const IP = "203.0.113.42";
const TEST_PHONE = "+886912345678";
const TEST_PHONE_LOCAL = "0912345678";
const SYNTHETIC_REVIEW_PHONE = "+886900000012";
const TEST_EMAIL = "passenger@example.test";

const VALID_TWILIO_ACCOUNT_SID = `AC${"1a2b3c4d".repeat(4)}`;
const VALID_TWILIO_API_KEY_SID = `SK${"5e6f7081".repeat(4)}`;
const VALID_TWILIO_API_KEY_SECRET = "TwilioUnitSecretValue1234567890abcd";
const TEST_TWILIO_MESSAGE_SID = `SM${"abcdef01".repeat(4)}`;

const VALID_MITAKE_USERNAME = "mitake_unit_user";
const VALID_MITAKE_PASSWORD = "MitakeUnitSecretPassword#2026";

const SMS_RECEIPT_EVENT = "passenger_otp_sms_send";
const ALLOWED_RECEIPT_KEYS = [
  "event",
  "otpId",
  "purpose",
  "status",
  "provider",
  "messageSid",
  "deliveryStatus",
  "failureCategory",
  "providerStatusCode",
  "httpStatus",
  "maskedTarget",
] as const;

type LoggerMethod = "log" | "warn" | "error" | "debug";

interface CapturedLog {
  level: LoggerMethod;
  raw: string;
  args: unknown[];
}

function spyNestLogger() {
  const captured: CapturedLog[] = [];
  const spies: Record<LoggerMethod, ReturnType<typeof vi.spyOn>> = {
    log: vi
      .spyOn(Logger.prototype, "log")
      .mockImplementation((message: unknown, ...rest: unknown[]) => {
        captured.push({
          level: "log",
          raw: typeof message === "string" ? message : JSON.stringify(message),
          args: [message, ...rest],
        });
      }),
    warn: vi
      .spyOn(Logger.prototype, "warn")
      .mockImplementation((message: unknown, ...rest: unknown[]) => {
        captured.push({
          level: "warn",
          raw: typeof message === "string" ? message : JSON.stringify(message),
          args: [message, ...rest],
        });
      }),
    error: vi
      .spyOn(Logger.prototype, "error")
      .mockImplementation((message: unknown, ...rest: unknown[]) => {
        captured.push({
          level: "error",
          raw: typeof message === "string" ? message : JSON.stringify(message),
          args: [message, ...rest],
        });
      }),
    debug: vi
      .spyOn(Logger.prototype, "debug")
      .mockImplementation((message: unknown, ...rest: unknown[]) => {
        captured.push({
          level: "debug",
          raw: typeof message === "string" ? message : JSON.stringify(message),
          args: [message, ...rest],
        });
      }),
  };

  function receiptEntries(): Array<{
    level: LoggerMethod;
    payload: Record<string, unknown>;
    raw: string;
  }> {
    const out: Array<{
      level: LoggerMethod;
      payload: Record<string, unknown>;
      raw: string;
    }> = [];
    for (const entry of captured) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(entry.raw);
      } catch {
        continue;
      }
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        (parsed as Record<string, unknown>).event === SMS_RECEIPT_EVENT
      ) {
        const record = parsed as Record<string, unknown>;
        for (const key of Object.keys(record)) {
          expect(ALLOWED_RECEIPT_KEYS).toContain(key);
        }
        out.push({ level: entry.level, payload: record, raw: entry.raw });
      }
    }
    return out;
  }

  return {
    captured,
    spies,
    receiptEntries,
    serializedAll: () => JSON.stringify(captured.map((entry) => entry.args)),
  };
}

function createFixture(sms: SmsPort) {
  const store = new MemoryOtpStore();
  const accountStore = new MemoryPassengerStore();
  const jwt = new PassengerJwtService();
  const accounts = new PassengerAccountService(accountStore, jwt);
  const sentEmails: OutgoingMailMessage[] = [];
  const outbox = {
    transaction: vi.fn(async () => {
      throw new Error("platform must not persist codes");
    }),
  };
  const mailTransport = {
    provider: "unit-smtp",
    send: vi.fn(async (message: OutgoingMailMessage) => {
      sentEmails.push(message);
      return {
        provider: "unit-smtp",
        response: "accepted",
        providerMessageId: null,
        acceptedAt: new Date().toISOString(),
      };
    }),
  };
  const delivery = new NotificationDeliveryService(outbox, {
    ...mailTransport,
    sendPlatform: mailTransport.send,
  });
  const options: OtpOptions = {
    pepper: PEPPER,
    fromEmail: "sender@example.test",
    ipHourlyLimit: 20,
    trustedProxyHops: 0,
  };
  const service = new PassengerOtpService(
    store,
    accounts,
    delivery,
    sms,
    options,
  );
  const request = (
    command: RequestOtpCommand = {
      provider: "phone",
      purpose: "login",
      target: TEST_PHONE,
    },
    ip = IP,
  ) => service.request(command, null, ip);

  return { store, service, request, sentEmails };
}

function extractOtpCode(smsBody: string): string {
  const match = /^\[智行叫車\] 您的驗證碼是 ([0-9]{6})/.exec(smsBody);
  if (!match?.[1]) {
    throw new Error("expected_otp_code_in_sms_body");
  }
  return match[1];
}

function twilioEnv(): NodeJS.ProcessEnv {
  return {
    TWILIO_ACCOUNT_SID: VALID_TWILIO_ACCOUNT_SID,
    TWILIO_API_KEY_SID: VALID_TWILIO_API_KEY_SID,
    TWILIO_API_KEY_SECRET: VALID_TWILIO_API_KEY_SECRET,
    TWILIO_FROM_NUMBER: "SmartTaxi",
    PASSENGER_OTP_PEPPER: PEPPER,
  };
}

function mitakeEnv(): NodeJS.ProcessEnv {
  return {
    MITAKE_USERNAME: VALID_MITAKE_USERNAME,
    MITAKE_PASSWORD: VALID_MITAKE_PASSWORD,
    PASSENGER_OTP_PEPPER: PEPPER,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-23T14:00:00Z"));
  vi.stubEnv("JWT_SECRET", "unit-only-session-key");
  vi.stubEnv("JWT_KEY_RING_JSON", "");
  vi.stubEnv("JWT_PRIVATE_KEY", "");
  vi.stubEnv("JWT_PUBLIC_KEY", "");
  vi.stubEnv("JWT_ALGORITHM", "HS256");
  vi.stubEnv("JWT_ALGORITHMS", "HS256");
  vi.stubEnv("MITAKE_USERNAME", "");
  vi.stubEnv("MITAKE_PASSWORD", "");
  vi.stubEnv("TWILIO_ACCOUNT_SID", "");
  vi.stubEnv("TWILIO_API_KEY_SID", "");
  vi.stubEnv("TWILIO_API_KEY_SECRET", "");
  vi.stubEnv("TWILIO_FROM_NUMBER", "");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("PassengerOtpService SMS send receipt logging", () => {
  it("logs a masked allowlisted receipt on Twilio success with no secrets or OTP leaked", async () => {
    const logger = spyNestLogger();
    let sentCode = "";
    const transport: TwilioHttpTransport = vi.fn(async (_url, init) => {
      const body = new URLSearchParams(init.body).get("Body") ?? "";
      sentCode = extractOtpCode(body);
      return {
        status: 201,
        text: async () =>
          JSON.stringify({
            sid: TEST_TWILIO_MESSAGE_SID,
            status: "queued",
            error_code: null,
          }),
      };
    });

    const sms = createSmsPortFromEnv(twilioEnv(), transport, () => Date.now());
    const f = createFixture(sms);
    const response = await f.request({
      provider: "phone",
      purpose: "login",
      target: TEST_PHONE_LOCAL,
    });

    expect(response).toEqual({
      success: true,
      challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      message: "若可接收驗證碼，請於 5 分鐘內完成驗證。",
    });
    expect(sentCode).toMatch(/^[0-9]{6}$/);

    const [record] = [...f.store.records.values()];
    const entries = logger.receiptEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.level).toBe("log");
    expect(entries[0]!.payload).toEqual({
      event: SMS_RECEIPT_EVENT,
      otpId: record!.otpId,
      purpose: "login",
      status: "sent",
      provider: "twilio",
      messageSid: TEST_TWILIO_MESSAGE_SID,
      deliveryStatus: "queued",
      httpStatus: 201,
      maskedTarget: "+886 912-***-678",
    });
    expect(entries[0]!.payload).not.toHaveProperty("failureCategory");
    expect(entries[0]!.payload).not.toHaveProperty("providerStatusCode");

    const allLogs = logger.serializedAll();
    for (const forbidden of [
      sentCode,
      TEST_PHONE,
      TEST_PHONE_LOCAL,
      response.challenge,
      "智行叫車",
      "您的驗證碼",
      VALID_TWILIO_ACCOUNT_SID,
      VALID_TWILIO_API_KEY_SID,
      VALID_TWILIO_API_KEY_SECRET,
      "Basic",
    ]) {
      expect(allLogs).not.toContain(forbidden);
    }
  });

  it("logs a masked allowlisted failure receipt on Twilio failure and invalidates OTP", async () => {
    const logger = spyNestLogger();
    let sentCode = "";
    const transport: TwilioHttpTransport = vi.fn(async (_url, init) => {
      const body = new URLSearchParams(init.body).get("Body") ?? "";
      sentCode = extractOtpCode(body);
      return {
        status: 401,
        text: async () =>
          JSON.stringify({
            code: 20003,
            message: "Permission Denied: secret_twilio_detail",
          }),
      };
    });

    const sms = createSmsPortFromEnv(twilioEnv(), transport, () => Date.now());
    const f = createFixture(sms);
    await expect(f.request()).rejects.toMatchObject({
      status: 503,
      code: "unavailable",
    });

    const [record] = [...f.store.records.values()];
    expect(record!.invalidatedAt).not.toBeNull();
    expect(sentCode).toMatch(/^[0-9]{6}$/);

    const entries = logger.receiptEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.level).toBe("warn");
    expect(entries[0]!.payload).toEqual({
      event: SMS_RECEIPT_EVENT,
      otpId: record!.otpId,
      purpose: "login",
      status: "failed",
      provider: "twilio",
      failureCategory: "credential_error",
      providerStatusCode: "20003",
      httpStatus: 401,
      maskedTarget: "+886 912-***-678",
    });

    const allLogs = logger.serializedAll();
    for (const forbidden of [
      sentCode,
      TEST_PHONE,
      TEST_PHONE_LOCAL,
      "secret_twilio_detail",
      "Permission Denied",
      "智行叫車",
      "您的驗證碼",
      VALID_TWILIO_ACCOUNT_SID,
      VALID_TWILIO_API_KEY_SID,
      VALID_TWILIO_API_KEY_SECRET,
    ]) {
      expect(allLogs).not.toContain(forbidden);
    }
  });

  it("logs a masked allowlisted receipt on Mitake success with no secrets or OTP leaked", async () => {
    const logger = spyNestLogger();
    let sentCode = "";
    let safeMsgId = "";
    const transport: TwilioHttpTransport = vi.fn(async (_url, init) => {
      const smbody = new URLSearchParams(init.body).get("smbody") ?? "";
      sentCode = extractOtpCode(smbody);
      safeMsgId = "0892448417".includes(sentCode) ? "9911223344" : "0892448417";
      return {
        status: 200,
        text: async () =>
          `[1]\r\nmsgid=${safeMsgId}\r\nstatuscode=1\r\nAccountPoint=297\r\n`,
      };
    });

    const sms = createSmsPortFromEnv(mitakeEnv(), transport, () => Date.now());
    const f = createFixture(sms);
    const response = await f.request();

    expect(response.success).toBe(true);
    const [record] = [...f.store.records.values()];
    const entries = logger.receiptEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.level).toBe("log");
    expect(entries[0]!.payload).toEqual({
      event: SMS_RECEIPT_EVENT,
      otpId: record!.otpId,
      purpose: "login",
      status: "sent",
      provider: "mitake",
      messageSid: safeMsgId,
      deliveryStatus: "sent",
      providerStatusCode: "1",
      httpStatus: 200,
      maskedTarget: "+886 912-***-678",
    });

    expect(entries[0]!.payload).not.toHaveProperty("accountPoint");
    expect(entries[0]!.payload).not.toHaveProperty("AccountPoint");

    const allLogs = logger.serializedAll();
    for (const forbidden of [
      sentCode,
      TEST_PHONE,
      TEST_PHONE_LOCAL,
      response.challenge,
      VALID_MITAKE_USERNAME,
      VALID_MITAKE_PASSWORD,
      "AccountPoint",
      "accountPoint",
      "智行叫車",
      "您的驗證碼",
    ]) {
      expect(allLogs).not.toContain(forbidden);
    }
    expect(allLogs.split(record!.otpId).join("<otpId>")).not.toContain("297");
  });

  it.each([
    ["e", "credential_error"],
    ["*", "temporary_failure"],
  ] as const)(
    "logs a masked failure receipt on Mitake statuscode=%s (%s)",
    async (statuscode, expectedCategory) => {
      const logger = spyNestLogger();
      let sentCode = "";
      const transport: TwilioHttpTransport = vi.fn(async (_url, init) => {
        const smbody = new URLSearchParams(init.body).get("smbody") ?? "";
        sentCode = extractOtpCode(smbody);
        return {
          status: 200,
          text: async () => `[1]\r\nstatuscode=${statuscode}\r\n`,
        };
      });

      const sms = createSmsPortFromEnv(mitakeEnv(), transport, () =>
        Date.now(),
      );
      const f = createFixture(sms);
      await expect(f.request()).rejects.toMatchObject({
        status: 503,
        code: "unavailable",
      });

      const [record] = [...f.store.records.values()];
      expect(record!.invalidatedAt).not.toBeNull();
      const entries = logger.receiptEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0]!.level).toBe("warn");
      expect(entries[0]!.payload).toEqual({
        event: SMS_RECEIPT_EVENT,
        otpId: record!.otpId,
        purpose: "login",
        status: "failed",
        provider: "mitake",
        failureCategory: expectedCategory,
        providerStatusCode: statuscode,
        httpStatus: 200,
        maskedTarget: "+886 912-***-678",
      });

      const allLogs = logger.serializedAll();
      for (const forbidden of [
        sentCode,
        TEST_PHONE,
        TEST_PHONE_LOCAL,
        VALID_MITAKE_USERNAME,
        VALID_MITAKE_PASSWORD,
        "智行叫車",
        "您的驗證碼",
      ]) {
        expect(allLogs).not.toContain(forbidden);
      }
    },
  );

  it("omits provider tokens echoing the OTP code, invalid/overlong chars, and extra unallowlisted fields", async () => {
    // Subcase A: real MitakeSmsAdapter echoing OTP inside msgid
    {
      const logger = spyNestLogger();
      let sentCode = "";
      const transport: TwilioHttpTransport = vi.fn(async (_url, init) => {
        const smbody = new URLSearchParams(init.body).get("smbody") ?? "";
        sentCode = extractOtpCode(smbody);
        return {
          status: 200,
          text: async () => `[1]\nmsgid=MTK${sentCode}\nstatuscode=1\n`,
        };
      });

      const sms = createSmsPortFromEnv(mitakeEnv(), transport, () =>
        Date.now(),
      );
      const f = createFixture(sms);
      const response = await f.request();
      expect(response.success).toBe(true);

      const entries = logger.receiptEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0]!.payload.provider).toBe("mitake");
      expect(entries[0]!.payload.status).toBe("sent");
      expect(entries[0]!.payload.providerStatusCode).toBe("1");
      expect(entries[0]!.payload.maskedTarget).toBe("+886 912-***-678");
      expect("messageSid" in entries[0]!.payload).toBe(false);
      expect(logger.serializedAll()).not.toContain(sentCode);
    }

    vi.restoreAllMocks();

    // Subcase B: fake SmsPort returning invalid/overlong strings, raw phone, OTP, and extra fields
    {
      const logger = spyNestLogger();
      let sentCode = "";
      const fakeSms: SmsPort = {
        availability: () => "available",
        sendOtp: vi.fn(async (_target: string, code: string) => {
          sentCode = code;
          return {
            status: "sent",
            provider: "mitake",
            messageSid: `bad\nid ${"x".repeat(80)}`,
            providerStatusCode: code,
            maskedTarget: TEST_PHONE,
            extraSecret: "DO_NOT_LOG",
            rawBody: code,
          } as unknown as SmsSendResult;
        }),
      };

      const f = createFixture(fakeSms);
      const response = await f.request();
      expect(response.success).toBe(true);

      const entries = logger.receiptEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0]!.payload).not.toHaveProperty("messageSid");
      expect(entries[0]!.payload).not.toHaveProperty("providerStatusCode");
      expect(entries[0]!.payload.maskedTarget).toBe("+886 912-***-678");

      const allLogs = logger.serializedAll();
      for (const forbidden of [
        sentCode,
        "DO_NOT_LOG",
        "extraSecret",
        "rawBody",
        TEST_PHONE,
        TEST_PHONE_LOCAL,
      ]) {
        expect(allLogs).not.toContain(forbidden);
      }
    }
  });

  it.each([
    ["+886912345678", "+886912345678"],
    ["886912345678", "886912345678"],
    ["0912345678", "0912345678"],
    ["X912345678", "X912345678"],
    ["0912-345-678", "0912-345-678"],
  ] as const)(
    "omits messageSid when Mitake msgid embeds full phone variant %s",
    async (_label, embeddedMsgId) => {
      const logger = spyNestLogger();
      let sentCode = "";
      const transport: TwilioHttpTransport = vi.fn(async (_url, init) => {
        const smbody = new URLSearchParams(init.body).get("smbody") ?? "";
        sentCode = extractOtpCode(smbody);
        return {
          status: 200,
          text: async () => `[1]\r\nmsgid=${embeddedMsgId}\r\nstatuscode=1\r\n`,
        };
      });

      const sms = createSmsPortFromEnv(mitakeEnv(), transport, () =>
        Date.now(),
      );
      const f = createFixture(sms);
      const response = await f.request();
      expect(response.success).toBe(true);

      const entries = logger.receiptEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0]!.level).toBe("log");
      expect(entries[0]!.payload).toEqual({
        event: SMS_RECEIPT_EVENT,
        otpId: [...f.store.records.values()][0]!.otpId,
        purpose: "login",
        status: "sent",
        provider: "mitake",
        deliveryStatus: "sent",
        providerStatusCode: "1",
        httpStatus: 200,
        maskedTarget: "+886 912-***-678",
      });
      expect(entries[0]!.payload).not.toHaveProperty("messageSid");

      const allLogs = logger.serializedAll();
      for (const forbidden of [
        embeddedMsgId,
        "912345678",
        TEST_PHONE,
        TEST_PHONE_LOCAL,
        sentCode,
      ]) {
        expect(allLogs).not.toContain(forbidden);
      }
    },
  );

  it("logs failed/unknown receipt without raw exception text while preserving 503, invalidation, and cooldown", async () => {
    const logger = spyNestLogger();
    let capturedCode = "";
    const throwingSms: SmsPort = {
      availability: () => "available",
      sendOtp: vi.fn(async (target: string, code: string) => {
        capturedCode = code;
        throw new Error(
          `BOOM secret=${code} phone=${target} token=SK_RAW_SECRET`,
        );
      }),
    };

    const f = createFixture(throwingSms);
    await expect(f.request()).rejects.toMatchObject({
      status: 503,
      code: "unavailable",
    });

    const [record] = [...f.store.records.values()];
    expect(record!.invalidatedAt).not.toBeNull();

    // Immediate retry must stay blocked by cooldown.
    await expect(f.request()).rejects.toMatchObject({
      status: 429,
      code: "too_many_requests",
    });

    const entries = logger.receiptEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.level).toBe("warn");
    expect(entries[0]!.payload).toEqual({
      event: SMS_RECEIPT_EVENT,
      otpId: record!.otpId,
      purpose: "login",
      status: "failed",
      provider: null,
      failureCategory: "unknown",
      maskedTarget: "+886 912-***-678",
    });

    const allLogs = logger.serializedAll();
    for (const forbidden of [
      "BOOM",
      capturedCode,
      "SK_RAW_SECRET",
      TEST_PHONE,
      TEST_PHONE_LOCAL,
    ]) {
      expect(allLogs).not.toContain(forbidden);
    }
  });

  it("logs provider as null for ReviewSmsPort synthetic inbox sends", async () => {
    const logger = spyNestLogger();
    const reviewSms = new ReviewSmsPort();
    const f = createFixture(reviewSms);

    const response = await f.request({
      provider: "phone",
      purpose: "login",
      target: SYNTHETIC_REVIEW_PHONE,
    });
    expect(response.success).toBe(true);
    expect(reviewSms.collect(SYNTHETIC_REVIEW_PHONE)).toMatch(/^[0-9]{6}$/);

    const [record] = [...f.store.records.values()];
    const entries = logger.receiptEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.level).toBe("log");
    expect(entries[0]!.payload).toEqual({
      event: SMS_RECEIPT_EVENT,
      otpId: record!.otpId,
      purpose: "login",
      status: "sent",
      provider: null,
      maskedTarget: "+886 900-***-012",
    });
    expect(entries[0]!.payload).not.toHaveProperty("messageSid");
    expect(entries[0]!.payload).not.toHaveProperty("deliveryStatus");

    const allLogs = logger.serializedAll();
    expect(allLogs).not.toContain("twilio");
    expect(allLogs).not.toContain("mitake");
    expect(allLogs).not.toContain(SYNTHETIC_REVIEW_PHONE);
  });

  it("never lets logger errors alter send outcome and leaves API response and Email OTP flow unchanged", async () => {
    // Subcase A: logger.log throws on successful SMS send
    {
      vi.spyOn(Logger.prototype, "log").mockImplementation(() => {
        throw new Error("logger_sink_down");
      });
      let sentCode = "";
      const transport: TwilioHttpTransport = vi.fn(async (_url, init) => {
        const body = new URLSearchParams(init.body).get("Body") ?? "";
        sentCode = extractOtpCode(body);
        return {
          status: 201,
          text: async () =>
            JSON.stringify({
              sid: TEST_TWILIO_MESSAGE_SID,
              status: "queued",
              error_code: null,
            }),
        };
      });
      const sms = createSmsPortFromEnv(twilioEnv(), transport, () =>
        Date.now(),
      );
      const f = createFixture(sms);
      const response = await f.request();
      expect(response).toEqual({
        success: true,
        challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        message: "若可接收驗證碼，請於 5 分鐘內完成驗證。",
      });
      const [record] = [...f.store.records.values()];
      expect(record!.invalidatedAt).toBeNull();

      const verifyResult = await f.service.verify(
        {
          provider: "phone",
          target: TEST_PHONE,
          code: sentCode,
          challenge: response.challenge,
        },
        null,
        "vitest-agent",
      );
      expect(verifyResult.result).toBe("logged_in");
    }

    vi.restoreAllMocks();

    // Subcase B: logger.warn throws on failed SMS send
    {
      vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {
        throw new Error("logger_sink_down");
      });
      const transport: TwilioHttpTransport = vi.fn(async () => ({
        status: 401,
        text: async () => JSON.stringify({ code: 20003, message: "Denied" }),
      }));
      const sms = createSmsPortFromEnv(twilioEnv(), transport, () =>
        Date.now(),
      );
      const f = createFixture(sms);
      await expect(f.request()).rejects.toMatchObject({
        status: 503,
        code: "unavailable",
      });
      const [record] = [...f.store.records.values()];
      expect(record!.invalidatedAt).not.toBeNull();
    }

    vi.restoreAllMocks();

    // Subcase C: Email OTP flow unchanged and emits no SMS send receipt
    {
      const logger = spyNestLogger();
      const reviewSms = new ReviewSmsPort();
      const f = createFixture(reviewSms);
      const response = await f.request({
        provider: "email",
        purpose: "login",
        target: TEST_EMAIL,
      });
      expect(response).toEqual({
        success: true,
        challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        message: "若可接收驗證碼，請於 5 分鐘內完成驗證。",
      });
      expect(f.sentEmails).toHaveLength(1);
      expect(logger.receiptEntries()).toHaveLength(0);
    }
  });
});
