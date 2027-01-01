import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Req,
} from "@nestjs/common";
import {
  ApiRequestError,
  toApiSuccessEnvelope,
} from "../../../common/api-envelope";
import {
  CurrentIdentity,
  OpenRoute,
  RequireRealms,
} from "../../../common/auth/auth.decorators";
import type { RequestIdentity } from "../../../common/auth/auth.types";
import { DatabaseService } from "../../../common/db/database.service";
import { PassengerAccountService } from "../account/passenger-account.service";
import { PassengerBookingService } from "../booking/passenger-booking.service";
import { PassengerOtpService } from "../otp/passenger-otp.service";
import {
  otpClientIp,
  type OtpHttpRequest,
} from "../otp/passenger-otp.controller";
import { PaymentChargeService } from "../payment/payment-charge.service";
import {
  activePaymentProviderName,
  PAYMENT_RUNTIME,
} from "../payment/payment-method.service";
import type { PaymentRuntime } from "../payment/payment-runtime.config";
import { assertNoUnpaidPassengerRides } from "../payment/unpaid-payment.guard";
import { PassengerTrialTripService } from "./passenger-trial-trip.service";
import { reviewDemoEnabled } from "./review-demo.config";
import { ReviewSmsPort } from "./review-sms.port";
import { ReviewSupplyService } from "./review-supply.service";

@Controller("ops/review-demo")
export class ReviewDemoOpsController {
  constructor(
    private readonly supply: ReviewSupplyService,
    private readonly trialTrips: PassengerTrialTripService,
  ) {}

  @Get("config")
  @RequireRealms("ops", "platform", "system")
  config() {
    return toApiSuccessEnvelope({ enabled: reviewDemoEnabled(process.env) });
  }

  @Post("prepare")
  @RequireRealms("ops", "platform", "system")
  async prepare() {
    if (!reviewDemoEnabled(process.env))
      throw new ApiRequestError(404, "not_found", "Rehearsal is not enabled.");
    const prepared = await this.supply.prepare();
    // The self-serve trial's test pairs sit on the same review authorization.
    // The rehearsal's "pause supply" only controls pax-review-*, so an idle
    // trial pair left online (e.g. by a cancelled trial ride) would quietly
    // serve the no-supply branch. Idle trial pairs belong offline anyway.
    const trialSupply = await this.trialTrips.releaseIdleSupply();
    return toApiSuccessEnvelope({ ...prepared, trialSupply });
  }
}

@Controller("passenger-app/review-demo")
export class ReviewDemoController {
  constructor(
    private readonly otp: PassengerOtpService,
    private readonly sms: ReviewSmsPort,
    private readonly accounts: PassengerAccountService,
    private readonly bookings: PassengerBookingService,
    private readonly charges: PaymentChargeService,
    private readonly database: DatabaseService,
    @Inject(PAYMENT_RUNTIME) private readonly payment?: PaymentRuntime,
  ) {}

  private enabled() {
    if (!reviewDemoEnabled(process.env))
      throw new ApiRequestError(404, "not_found", "Rehearsal is not enabled.");
  }

  @Get("config")
  @OpenRoute()
  config() {
    const enabled = reviewDemoEnabled(process.env);
    const provider = activePaymentProviderName(this.payment);
    return toApiSuccessEnvelope({
      enabled,
      ...(enabled && {
        paymentProvider:
          provider === "fake" ||
          (provider === "ecpay" && this.payment?.stageReview)
            ? provider
            : null,
      }),
      opsUrl: process.env.PAX_REVIEW_OPS_URL || "",
    });
  }

  @Post("otp")
  @OpenRoute()
  async requestOtp(
    @Body() body: unknown,
    @Req() request: OtpHttpRequest,
    @CurrentIdentity() identity: RequestIdentity | null = null,
  ) {
    this.enabled();
    const fields = body as { target?: unknown; purpose?: unknown } | null;
    const target = fields?.target;
    const purpose = fields?.purpose ?? "login";
    if (
      typeof target !== "string" ||
      !/^0900000[0-9]{3}$/.test(target) ||
      (purpose !== "login" && purpose !== "verify_contact_phone") ||
      Object.keys(body as object).some(
        (key) => key !== "target" && key !== "purpose",
      )
    )
      throw new ApiRequestError(
        400,
        "validation_error",
        "Choose a rehearsal phone.",
      );
    // Use the ordinary OTP entry, not an account/session shortcut. For
    // "login" the service ignores identity; "verify_contact_phone" relies on
    // the same session binding (and unauthorized() rejection) as the real
    // /passenger-app/auth/otp/request path.
    const result = await this.otp.request(
      { provider: "phone", purpose, target },
      identity,
      otpClientIp(
        request,
        Number(process.env.PASSENGER_OTP_TRUSTED_PROXY_HOPS ?? 0),
      ),
    );
    return toApiSuccessEnvelope({
      ...result,
      code: this.sms.collect(`+886${target.slice(1)}`),
      simulatedDelivery: true,
    });
  }

  /** Whether booking would admit this account now. The trial signs in with a
   * random synthetic phone, and one whose earlier test charge ended in
   * manual_recovery can never book again, so the trial picks another phone.
   * Read only; booking still runs the same guard under the account lock.
   */
  @Get("trial/readiness")
  @RequireRealms("passenger")
  async trialReadiness(@CurrentIdentity() identity: RequestIdentity | null) {
    this.enabled();
    const { account } = await this.accounts.getMe(identity);
    try {
      await this.database.withTransaction((client) =>
        assertNoUnpaidPassengerRides(
          client,
          account.drtsPassengerId,
          "booking",
        ),
      );
    } catch (error) {
      if (
        error instanceof ApiRequestError &&
        error.code === "pending_payment_block"
      )
        return toApiSuccessEnvelope({ canBook: false });
      throw error;
    }
    return toApiSuccessEnvelope({ canBook: true });
  }

  @Post("rides/:id/retry-payment")
  @RequireRealms("passenger")
  async retryPayment(
    @CurrentIdentity() identity: RequestIdentity | null,
    @Param("id") id: string,
  ) {
    this.enabled();
    const { account } = await this.accounts.getMe(identity);
    // The normal read checks durable ownership before the existing executor.
    await this.bookings.getRide(account.drtsPassengerId, id);
    await this.charges.processOrder(id);
    return toApiSuccessEnvelope(
      await this.bookings.getRide(account.drtsPassengerId, id),
    );
  }

  @Get("rides/:id/record")
  @RequireRealms("passenger")
  async record(
    @CurrentIdentity() identity: RequestIdentity | null,
    @Param("id") id: string,
  ) {
    this.enabled();
    const { account } = await this.accounts.getMe(identity);
    const ride = await this.bookings.getRide(account.drtsPassengerId, id);
    // Read actual persisted trip/charge facts only, after the ordinary account
    // and booking ownership check. Never manufacture a formal receipt row.
    const trip = await this.database.query<{ record: Record<string, unknown> }>(
      `SELECT record FROM ops.phase1_driver_tasks WHERE order_id=$1 AND status='completed' ORDER BY updated_at DESC LIMIT 1`,
      [id],
    );
    const charge = await this.database.query(
      `SELECT payment_id,status,attempt_count,retry_at,last_error_code FROM passenger.payment_charge_records WHERE order_id=$1 AND drts_passenger_id=$2`,
      [id, account.drtsPassengerId],
    );
    const consent = await this.database.query(
      "SELECT contact_requested,complaint_case_no FROM passenger.rating_consents WHERE order_id=$1 AND drts_passenger_id=$2",
      [id, account.drtsPassengerId],
    );
    const actual = trip.rows[0]?.record;
    return toApiSuccessEnvelope({
      notice:
        "演練紀錄・非正式憑證。車司資格、GPS 及通知為模擬。付款為測試紀錄，未實際扣款。",
      ride,
      trip: actual
        ? {
            taskId: actual.taskId,
            actualDistanceKm: actual.actualDistanceKm,
            actualDurationSec: actual.actualDurationSec,
            startedAt: actual.startedAt,
            completedAt: actual.completedAt,
          }
        : null,
      charge: charge.rows[0] ?? null,
      consent: consent.rows[0] ?? null,
    });
  }
}
