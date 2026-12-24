import type { RequestOtpResponse } from "@drts/contracts";
import { describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import type { PassengerOtpService } from "../../../apps/api/src/modules/passenger-app/otp/passenger-otp.service";
import {
  availableVoiceIdentityMethods,
  deliverVoiceIdentityOtp,
} from "../../../apps/api/src/modules/voice-booking/voice-identity-otp-delivery";

const destination = "+12025550101";
const challenge = Buffer.alloc(32, 0xfb).toString("base64url");
const receipt = { success: true, challenge, message: "provider-only message" };

function offlineOtp() {
  return {
    providers: vi.fn<PassengerOtpService["providers"]>().mockReturnValue({
      providers: ["phone"],
    }),
    request: vi.fn<PassengerOtpService["request"]>().mockResolvedValue(receipt),
  };
}

function expectSingleSmsRequest(otp: ReturnType<typeof offlineOtp>) {
  expect(otp.request.mock.calls).toStrictEqual([
    [
      { provider: "phone", purpose: "login", target: destination },
      null,
      "127.0.0.1",
    ],
  ]);
}

describe("voice identity OTP delivery", () => {
  it("projects only SMS and returns the actual provider challenge unchanged", async () => {
    const otp = offlineOtp();
    otp.providers.mockReturnValue({ providers: ["email", "phone"] });
    expect(availableVoiceIdentityMethods(otp)).toEqual(["sms_otp"]);
    expect(otp.request).not.toHaveBeenCalled();

    await expect(
      deliverVoiceIdentityOtp(otp, "sms_otp", destination),
    ).resolves.toStrictEqual({
      ok: true,
      method: "sms_otp",
      challenge,
    });
    expect(otp.providers).toHaveBeenCalledTimes(2);
    expectSingleSmsRequest(otp);
  });

  it.each(["voice_otp", "callback_otp", "agent_assisted"] as const)(
    "never substitutes SMS for %s even when phone is available",
    async (method) => {
      const otp = offlineOtp();
      expect(availableVoiceIdentityMethods(otp)).toEqual(["sms_otp"]);
      await expect(
        deliverVoiceIdentityOtp(otp, method, destination),
      ).resolves.toStrictEqual({
        ok: false,
        reason: "unsupported_method",
      });
      expect(otp.request).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      scenario: "email only",
      probe: () => ({ providers: ["email" as const] }),
    },
    { scenario: "no providers", probe: () => ({ providers: [] }) },
    {
      scenario: "provider exception",
      probe: () => {
        throw new Error("private provider detail");
      },
    },
  ])("hides and refuses SMS with $scenario", async ({ probe }) => {
    const otp = offlineOtp();
    otp.providers.mockImplementation(probe);
    expect(availableVoiceIdentityMethods(otp)).toEqual([]);
    await expect(
      deliverVoiceIdentityOtp(otp, "sms_otp", destination),
    ).resolves.toStrictEqual({
      ok: false,
      reason: "sms_unavailable",
    });
    expect(otp.providers).toHaveBeenCalledTimes(2);
    expect(otp.request).not.toHaveBeenCalled();
  });

  it("does not advertise or attempt delivery without an OTP service", async () => {
    expect(availableVoiceIdentityMethods(undefined)).toEqual([]);
    await expect(
      deliverVoiceIdentityOtp(undefined, "sms_otp", destination),
    ).resolves.toStrictEqual({
      ok: false,
      reason: "sms_unavailable",
    });
  });

  it("rechecks availability if phone disappears after projection", async () => {
    const otp = offlineOtp();
    expect(availableVoiceIdentityMethods(otp)).toEqual(["sms_otp"]);
    otp.providers.mockReturnValue({ providers: ["email"] });
    await expect(
      deliverVoiceIdentityOtp(otp, "sms_otp", destination),
    ).resolves.toStrictEqual({
      ok: false,
      reason: "sms_unavailable",
    });
    expect(otp.request).not.toHaveBeenCalled();
  });

  it.each([
    {
      error: new ApiRequestError(400, "validation_error", "invalid target"),
      reason: "request_rejected",
    },
    { error: new Error("private provider detail"), reason: "request_failed" },
  ])(
    "reports $reason without retrying or exposing the exception",
    async ({ error, reason }) => {
      const otp = offlineOtp();
      otp.request.mockRejectedValue(error);
      await expect(
        deliverVoiceIdentityOtp(otp, "sms_otp", destination),
      ).resolves.toStrictEqual({
        ok: false,
        reason,
      });
      expectSingleSmsRequest(otp);
    },
  );

  it("rejects a failed receipt even if it contains a valid challenge", async () => {
    const otp = offlineOtp();
    otp.request.mockResolvedValue({ ...receipt, success: false });
    await expect(
      deliverVoiceIdentityOtp(otp, "sms_otp", destination),
    ).resolves.toStrictEqual({
      ok: false,
      reason: "request_failed",
    });
    expectSingleSmsRequest(otp);
  });

  it.each([
    { scenario: "missing", fields: {} },
    { scenario: "empty", fields: { challenge: "" } },
    { scenario: "blank", fields: { challenge: " ".repeat(43) } },
    { scenario: "local reference", fields: { challenge: "chal_local_ref" } },
    { scenario: "too long", fields: { challenge: "A".repeat(44) } },
    { scenario: "invalid alphabet", fields: { challenge: "+".repeat(43) } },
  ])(
    "never creates a replacement challenge ($scenario)",
    async ({ fields }) => {
      const otp = offlineOtp();
      // The old handler fabricated a challenge even for an incomplete receipt.
      otp.request.mockResolvedValue({
        success: true,
        message: "",
        ...fields,
      } as RequestOtpResponse);
      await expect(
        deliverVoiceIdentityOtp(otp, "sms_otp", destination),
      ).resolves.toStrictEqual({
        ok: false,
        reason: "invalid_challenge",
      });
      expectSingleSmsRequest(otp);
    },
  );
});
