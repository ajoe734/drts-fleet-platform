import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PassengerJwtService } from "../../../apps/api/src/common/auth/passenger-jwt.service";
import { PassengerAccountService } from "../../../apps/api/src/modules/passenger-app/account/passenger-account.service";
import { PassengerOtpService } from "../../../apps/api/src/modules/passenger-app/otp/passenger-otp.service";
import type { SmsPort } from "../../../apps/api/src/modules/passenger-app/otp/sms.port";
import {
  availableVoiceIdentityMethods,
  deliverVoiceIdentityOtp,
} from "../../../apps/api/src/modules/voice-booking/voice-identity-otp-delivery";
import { MemoryPassengerStore } from "../pax-account-session-20261009/memory-store";
import { MemoryOtpStore } from "../pax-otp-20261009/memory-store";

const destination = "+12025550101";
const now = "2026-12-20T12:00:00.000Z";
const expiresAt = "2026-12-20T12:05:00.000Z";

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(now), toFake: ["Date"] });
  vi.stubEnv("JWT_SECRET", "unit-only-session-key");
  vi.stubEnv("JWT_KEY_RING_JSON", "");
  vi.stubEnv("JWT_PRIVATE_KEY", "");
  vi.stubEnv("JWT_PUBLIC_KEY", "");
  vi.stubEnv("JWT_ALGORITHM", "HS256");
  vi.stubEnv("JWT_ALGORITHMS", "HS256");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function fixture() {
  const store = new MemoryOtpStore();
  const passengers = new MemoryPassengerStore();
  const accounts = new PassengerAccountService(
    passengers,
    new PassengerJwtService(),
  );
  const sms = {
    availability: vi.fn<SmsPort["availability"]>().mockReturnValue("available"),
    sendOtp: vi.fn<SmsPort["sendOtp"]>().mockResolvedValue({ status: "sent" }),
  };
  const otp = new PassengerOtpService(store, accounts, null, sms, {
    pepper: "unit-only-pepper-with-at-least-32-characters",
    fromEmail: "",
    ipHourlyLimit: 20,
    trustedProxyHops: 0,
  });
  return { otp, sms, store, passengers };
}

describe("voice identity delivery through PassengerOtpService", () => {
  it("projects phone as SMS and verifies the single delivered code and challenge only once", async () => {
    const { otp, sms, store, passengers } = fixture();
    expect(otp.providers().providers).toEqual(["phone"]);
    expect(availableVoiceIdentityMethods(otp)).toEqual(["sms_otp"]);
    expect(sms.sendOtp).not.toHaveBeenCalled();
    expect(store.records.size).toBe(0);

    const delivery = await deliverVoiceIdentityOtp(otp, "sms_otp", destination);
    expect(delivery).toStrictEqual({
      ok: true,
      method: "sms_otp",
      challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
    if (!delivery.ok) throw new Error("expected an SMS challenge");
    expect(sms.sendOtp).toHaveBeenCalledExactlyOnceWith(
      destination,
      expect.stringMatching(/^[0-9]{6}$/),
      expiresAt,
    );
    expect(store.records.size).toBe(1);
    const [record] = store.records.values();
    expect(record).toMatchObject({
      provider: "phone",
      purpose: "login",
      expiresAt,
      consumedAt: null,
      invalidatedAt: null,
    });

    const proof = {
      provider: "phone" as const,
      target: destination,
      code: sms.sendOtp.mock.calls[0]![1],
      challenge: delivery.challenge,
    };
    await expect(otp.verify(proof, null)).resolves.toMatchObject({
      result: "logged_in",
    });
    expect(store.records.get(record!.challengeHash)?.consumedAt).toBe(now);
    await expect(otp.verify(proof, null)).rejects.toMatchObject({
      code: "invalid_code",
    });
    expect(passengers.sessions.size).toBe(1);
  });

  it("refuses a previously projected SMS method when the port becomes unavailable", async () => {
    const { otp, sms, store } = fixture();
    expect(availableVoiceIdentityMethods(otp)).toEqual(["sms_otp"]);
    sms.availability.mockReturnValue("not_configured");

    await expect(
      deliverVoiceIdentityOtp(otp, "sms_otp", destination),
    ).resolves.toStrictEqual({ ok: false, reason: "sms_unavailable" });
    expect(otp.providers().providers).toEqual([]);
    expect(availableVoiceIdentityMethods(otp)).toEqual([]);
    expect(sms.sendOtp).not.toHaveBeenCalled();
    expect(store.records.size).toBe(0);
  });

  it.each(["voice_otp", "callback_otp", "agent_assisted"] as const)(
    "rejects %s without sending SMS or storing a challenge",
    async (method) => {
      const { otp, sms, store } = fixture();
      expect(availableVoiceIdentityMethods(otp)).toEqual(["sms_otp"]);

      await expect(
        deliverVoiceIdentityOtp(otp, method, destination),
      ).resolves.toStrictEqual({ ok: false, reason: "unsupported_method" });
      expect(sms.sendOtp).not.toHaveBeenCalled();
      expect(store.records.size).toBe(0);
    },
  );

  it.each(["failed", "not_configured", "throws"] as const)(
    "invalidates the stored challenge and withholds it on SMS failure (%s)",
    async (outcome) => {
      const { otp, sms, store } = fixture();
      if (outcome === "throws") {
        sms.sendOtp.mockRejectedValue(new Error("private SMS provider error"));
      } else {
        sms.sendOtp.mockResolvedValue({ status: outcome });
      }
      expect(availableVoiceIdentityMethods(otp)).toEqual(["sms_otp"]);

      await expect(
        deliverVoiceIdentityOtp(otp, "sms_otp", destination),
      ).resolves.toStrictEqual({ ok: false, reason: "request_failed" });
      expect(sms.sendOtp).toHaveBeenCalledExactlyOnceWith(
        destination,
        expect.stringMatching(/^[0-9]{6}$/),
        expiresAt,
      );
      expect([...store.records.values()]).toMatchObject([
        {
          provider: "phone",
          purpose: "login",
          consumedAt: null,
          invalidatedAt: now,
        },
      ]);
    },
  );
});
