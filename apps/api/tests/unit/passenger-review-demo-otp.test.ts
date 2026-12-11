import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ReviewDemoController } from "../../src/modules/passenger-app/review-demo/review-demo.controller";
import type { PassengerOtpService } from "../../src/modules/passenger-app/otp/passenger-otp.service";
import type { ReviewSmsPort } from "../../src/modules/passenger-app/review-demo/review-sms.port";
import type { PassengerAccountService } from "../../src/modules/passenger-app/account/passenger-account.service";
import type { PassengerBookingService } from "../../src/modules/passenger-app/booking/passenger-booking.service";
import type { PaymentChargeService } from "../../src/modules/passenger-app/payment/payment-charge.service";
import type { DatabaseService } from "../../src/common/db/database.service";
import type { RequestIdentity } from "../../src/common/auth/auth.types";
import { ApiRequestError } from "../../src/common/api-envelope";

const REQUEST = { headers: {}, socket: { remoteAddress: "127.0.0.1" } };

function controller(otpRequest: ReturnType<typeof vi.fn>) {
  const otp = { request: otpRequest } as unknown as PassengerOtpService;
  const sms = {
    collect: vi.fn().mockReturnValue("123456"),
  } as unknown as ReviewSmsPort;
  const accounts = {} as unknown as PassengerAccountService;
  const bookings = {} as unknown as PassengerBookingService;
  const charges = {} as unknown as PaymentChargeService;
  const database = {} as unknown as DatabaseService;
  return {
    sut: new ReviewDemoController(
      otp,
      sms,
      accounts,
      bookings,
      charges,
      database,
    ),
    sms,
  };
}

describe("ReviewDemoController POST otp", () => {
  const originalEnabled = process.env.PAX_REVIEW_DEMO_ENABLED;
  const originalDrtsEnv = process.env.DRTS_ENV;

  beforeEach(() => {
    process.env.PAX_REVIEW_DEMO_ENABLED = "true";
    process.env.DRTS_ENV = "test";
  });

  afterEach(() => {
    process.env.PAX_REVIEW_DEMO_ENABLED = originalEnabled;
    process.env.DRTS_ENV = originalDrtsEnv;
  });

  it("defaults to purpose login and never forwards identity-derived state beyond what the service already ignores", async () => {
    const otpRequest = vi
      .fn()
      .mockResolvedValue({ success: true, challenge: "c1", message: "ok" });
    const { sut, sms } = controller(otpRequest);

    const response = await sut.requestOtp(
      { target: "0900000012" },
      REQUEST,
      null,
    );

    expect(otpRequest).toHaveBeenCalledWith(
      { provider: "phone", purpose: "login", target: "0900000012" },
      null,
      "127.0.0.1",
    );
    expect(sms.collect).toHaveBeenCalledWith("+886900000012");
    expect(response.data).toEqual({
      success: true,
      challenge: "c1",
      message: "ok",
      code: "123456",
      simulatedDelivery: true,
    });
  });

  it("requests the real verify_contact_phone OTP, bound to the authenticated passenger identity", async () => {
    const otpRequest = vi
      .fn()
      .mockResolvedValue({ success: true, challenge: "c2", message: "ok" });
    const { sut } = controller(otpRequest);
    const identity = {
      realm: "passenger",
      sessionId: "session-1",
    } as unknown as RequestIdentity;

    await sut.requestOtp(
      { target: "0900000034", purpose: "verify_contact_phone" },
      REQUEST,
      identity,
    );

    expect(otpRequest).toHaveBeenCalledWith(
      {
        provider: "phone",
        purpose: "verify_contact_phone",
        target: "0900000034",
      },
      identity,
      "127.0.0.1",
    );
  });

  it("rejects an unknown purpose before ever calling the OTP service", async () => {
    const otpRequest = vi.fn();
    const { sut } = controller(otpRequest);

    await expect(
      sut.requestOtp(
        { target: "0900000012", purpose: "link" },
        REQUEST,
        null,
      ),
    ).rejects.toBeInstanceOf(ApiRequestError);
    expect(otpRequest).not.toHaveBeenCalled();
  });

  it("rejects a non-synthetic target regardless of purpose", async () => {
    const otpRequest = vi.fn();
    const { sut } = controller(otpRequest);

    await expect(
      sut.requestOtp(
        { target: "0912345678", purpose: "verify_contact_phone" },
        REQUEST,
        null,
      ),
    ).rejects.toBeInstanceOf(ApiRequestError);
    expect(otpRequest).not.toHaveBeenCalled();
  });

  it("accepts the bureau-shared-run-reserved block 0900000100-0900000999 (PAX-BUREAU-SYNTHETIC-POOL-20261209)", async () => {
    const otpRequest = vi
      .fn()
      .mockResolvedValue({ success: true, challenge: "c3", message: "ok" });
    const { sut, sms } = controller(otpRequest);

    await sut.requestOtp({ target: "0900000100" }, REQUEST, null);
    await sut.requestOtp({ target: "0900000999" }, REQUEST, null);

    expect(otpRequest).toHaveBeenNthCalledWith(
      1,
      { provider: "phone", purpose: "login", target: "0900000100" },
      null,
      "127.0.0.1",
    );
    expect(otpRequest).toHaveBeenNthCalledWith(
      2,
      { provider: "phone", purpose: "login", target: "0900000999" },
      null,
      "127.0.0.1",
    );
    expect(sms.collect).toHaveBeenCalledWith("+886900000100");
    expect(sms.collect).toHaveBeenCalledWith("+886900000999");
  });

  it("rejects a fourth digit past the reserved block (0900001000) and other out-of-range lengths", async () => {
    const otpRequest = vi.fn();
    const { sut } = controller(otpRequest);

    for (const target of ["0900001000", "090000099", "09000000"]) {
      await expect(
        sut.requestOtp({ target }, REQUEST, null),
      ).rejects.toBeInstanceOf(ApiRequestError);
    }
    expect(otpRequest).not.toHaveBeenCalled();
  });

  it("rejects stray body fields", async () => {
    const otpRequest = vi.fn();
    const { sut } = controller(otpRequest);

    await expect(
      sut.requestOtp(
        { target: "0900000012", purpose: "login", extra: "x" },
        REQUEST,
        null,
      ),
    ).rejects.toBeInstanceOf(ApiRequestError);
    expect(otpRequest).not.toHaveBeenCalled();
  });
});
