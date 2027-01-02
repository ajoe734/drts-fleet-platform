import { Inject, Injectable, Optional } from "@nestjs/common";
import { OnEvent } from "@nestjs/event-emitter";
import { ApiRequestError } from "../../../common/api-envelope";
import {
  OWNED_MOBILITY_MULTI_TAXI_TRIP_COMPLETED_EVENT,
  type OwnedMobilityMultiTaxiTripCompletedEvent,
} from "../../owned-mobility/owned-mobility-events";
import { PAYMENT_RUNTIME } from "./payment-method.service";
import { paymentMethodId } from "./payment-method.service";
import type { PaymentRuntime } from "./payment-runtime.config";
import {
  PAYMENT_CAPTURE_POLICY,
  captureDisposition,
  validatePaymentCapturePolicy,
  type PaymentCapturePolicy,
} from "./payment-capture.policy";
import {
  PaymentChargeRepository,
  type PaymentChargeSession,
  type StoredCharge,
} from "./payment-charge.repository";
import type { MoneyResult } from "./payment-provider.port";

@Injectable()
export class PaymentChargeService {
  private readonly policy: PaymentCapturePolicy | null;

  constructor(
    private readonly repository: PaymentChargeRepository,
    @Inject(PAYMENT_RUNTIME) private readonly runtime: PaymentRuntime,
    @Optional()
    @Inject(PAYMENT_CAPTURE_POLICY)
    policy?: PaymentCapturePolicy | null,
  ) {
    // No invented financial schedule. Missing policy leaves durable obligations
    // unpaid and never presents money; explicit malformed policy fails startup.
    this.policy = policy == null ? null : validatePaymentCapturePolicy(policy);
  }

  @OnEvent(OWNED_MOBILITY_MULTI_TAXI_TRIP_COMPLETED_EVENT, {
    async: true,
    suppressErrors: false,
  })
  async onTripCompleted(
    event: OwnedMobilityMultiTaxiTripCompletedEvent,
  ): Promise<void> {
    if (!event) {
      throw new ApiRequestError(
        400,
        "payment_completion_invalid",
        "Completed trip payment fields are invalid.",
      );
    }
    // Only formal V0113 UUID orders can belong to a first-party account.
    // Legacy guest demo IDs must not acquire a new listener failure.
    if (
      typeof event.orderId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        event.orderId,
      )
    )
      return;
    const orderId = paymentMethodId(event.orderId);
    await this.repository.withOrder(orderId, async (session) => {
      const charge = await session.initialize({ ...event, orderId });
      if (charge) await this.execute(session, charge, new Date());
    });
  }

  reviewPaymentProvider(): "fake" | "ecpay" | "unavailable" {
    if (!this.runtime.provider.available || !this.runtime.cipher)
      return "unavailable";
    if (this.runtime.provider.name === "fake") return "fake";
    if (
      this.runtime.stageReview &&
      this.runtime.provider.name === "ecpay" &&
      this.runtime.provider.sandbox === true
    )
      return "ecpay";
    return "unavailable";
  }

  get deferEcpay(): boolean {
    return (
      this.runtime.provider.name === "fake" && this.runtime.deferEcpay === true
    );
  }

  isCaptureConfigured(): boolean {
    return (
      this.policy !== null &&
      this.runtime.provider.available &&
      this.runtime.cipher !== null
    );
  }

  isRecoveryNoticeConfigured(): boolean {
    return this.repository.isRecoveryNoticeConfigured();
  }

  async processRecoveryNotice(orderId: string): Promise<void> {
    if (!this.isRecoveryNoticeConfigured()) return;
    await this.repository.withOrder(paymentMethodId(orderId), (session) =>
      session.enqueueRecoveryNotice(),
    );
  }

  async beginManualRecovery(
    orderId: string,
    paymentId: string,
  ): Promise<boolean> {
    return this.repository.withOrder(
      paymentMethodId(orderId),
      async (session) => {
        const charge = await session.load();
        if (!charge) return false;
        if (
          charge.paymentId !== paymentId ||
          !["failed", "manual_recovery"].includes(charge.status)
        ) {
          throw new ApiRequestError(
            409,
            "payment_state_conflict",
            "Payment cannot enter manual recovery.",
          );
        }
        if (charge.status !== "manual_recovery") {
          const claim = await session.begin(charge, "settle");
          await session.finish(claim, {
            status: "manual_recovery",
            error: charge.lastError ?? "unknown",
            nextOperation: null,
            retryAt: null,
            requestRecoveryNotice: true,
          });
        }
        return true;
      },
    );
  }

  /** Existing durable state, not another completion payload, owns retries. The
   * future hosted drain and Ops adapter use the same one-order executor.
   */
  async processOrder(orderId: string, now = new Date()): Promise<void> {
    if (!Number.isFinite(now.getTime()))
      throw new Error("payment_clock_invalid");
    await this.repository.withOrder(
      paymentMethodId(orderId),
      async (session) => {
        const charge = await session.load();
        if (charge) await this.execute(session, charge, now);
      },
    );
  }

  private async execute(
    session: PaymentChargeSession,
    charge: StoredCharge,
    now: Date,
  ): Promise<void> {
    // A Stage trip can finish as the last Stage revision drains. Preserve
    // the original operation for that provider, including unknown readbacks.
    if (charge.provider === "ecpay" && this.deferEcpay) return;
    const policy = this.policy;
    // load()/initialize() verify the original method against the booking owner,
    // billing row and journal. A retry must use that method's original PSP.
    const runtime: PaymentRuntime =
      charge.provider === "fake" &&
      this.runtime.provider.name === "ecpay" &&
      this.runtime.provider.sandbox === true &&
      this.runtime.stageReview?.priorCapture
        ? this.runtime.stageReview.priorCapture
        : this.runtime;
    if (
      !policy ||
      !runtime.provider.available ||
      !runtime.cipher ||
      !["not_selected", "failed"].includes(charge.status) ||
      (charge.retryAt && Date.parse(charge.retryAt) > now.getTime())
    )
      return;
    const operation = charge.nextOperation;
    if (!operation) return;
    // A crash leaves nextOperation=readback even if the initial COMMIT response
    // was lost. Never re-present that operation as another capture.
    const exhausted =
      operation === "readback"
        ? charge.readbackCount >= policy.unknownReadbackDelaysMs.length
        : charge.attemptCount >= 1 + policy.retryDelaysMs.length;
    const claim = await session.begin(charge, exhausted ? "settle" : operation);
    let result: MoneyResult =
      exhausted && operation === "capture"
        ? { status: "failed", error: "unavailable", retryable: false }
        : { status: "unknown" };
    if (!exhausted) {
      try {
        if (claim.provider !== runtime.provider.name) {
          // Never ask another PSP to acknowledge this provider's operation.
          result =
            operation === "readback"
              ? { status: "unknown" }
              : { status: "failed", error: "invalid_method", retryable: false };
        } else if (operation === "readback") {
          // Reading an old operation does not require a still-active card.
          result = await runtime.provider.readCapture(claim.key);
        } else if (
          !claim.methodActive ||
          !claim.tokenEnvelope ||
          claim.provider !== runtime.provider.name
        ) {
          result = {
            status: "failed",
            error: "invalid_method",
            retryable: false,
          };
        } else if (
          claim.provider === "ecpay" &&
          (typeof session.getPriorFailureForMethod === "function" ||
            typeof session.hasPriorDeclineForMethod === "function")
        ) {
          const priorError: "card_declined" | "invalid_method" | null =
            typeof session.getPriorFailureForMethod === "function"
              ? await session.getPriorFailureForMethod(
                  claim.passengerId,
                  claim.methodId,
                )
              : (await session.hasPriorDeclineForMethod(
                    claim.passengerId,
                    claim.methodId,
                  ))
                ? "card_declined"
                : null;
          if (priorError !== null) {
            // Durable cross-instance ECPay prohibition: never re-authorize a
            // bound card that has already failed authorization or become
            // invalid/unbound on a prior order.
            result = {
              status: "failed",
              error: priorError,
              retryable: false,
            };
          } else if (
            runtime.stageReview &&
            runtime.provider.sandbox === true &&
            claim.attemptCount === 1 &&
            (await session.isReviewRetryMethod(
              claim.passengerId,
              claim.methodId,
            ))
          ) {
            // Explicit shared rehearsal B: a pre-send outage, never a declined
            // or unknown PSP acknowledgement. Only Stage can confirm payment
            // when the unchanged retry policy next permits a capture.
            result = {
              status: "failed",
              error: "unavailable",
              retryable: true,
            };
          } else {
            const token = runtime.cipher.decrypt(
              claim.tokenEnvelope,
              claim.passengerId,
              claim.methodId,
            );
            result = await runtime.provider.capture({
              idempotencyKey: claim.key,
              token,
              amountMinor: claim.amountMinor,
              currency: "TWD",
              ...(runtime.provider.capturePassengerContext
                ? { passengerId: claim.passengerId }
                : {}),
              ...(runtime.provider.captureAttemptMetadata
                ? { attemptCount: claim.attemptCount }
                : {}),
            });
          }
        } else {
          const token = runtime.cipher.decrypt(
            claim.tokenEnvelope,
            claim.passengerId,
            claim.methodId,
          );
          result = await runtime.provider.capture({
            idempotencyKey: claim.key,
            token,
            amountMinor: claim.amountMinor,
            currency: "TWD",
            ...(runtime.provider.capturePassengerContext
              ? { passengerId: claim.passengerId }
              : {}),
            ...(runtime.provider.captureAttemptMetadata
              ? { attemptCount: claim.attemptCount }
              : {}),
          });
        }
      } catch {
        // Thrown exceptions (including raw PSP/crypto messages) are unknown;
        // never exposed, logged, or treated as definitive decline.
        result = { status: "unknown" };
      }
    }
    let decision;
    try {
      decision = captureDisposition(policy, {
        result,
        attemptCount: claim.attemptCount,
        readbackCount: claim.readbackCount,
        now,
      });
    } catch {
      // Malformed/accepted responses cannot assert captured. Preserve original
      // operation for bounded readback, just like a lost acknowledgement.
      decision = captureDisposition(policy, {
        result: { status: "unknown" },
        attemptCount: claim.attemptCount,
        readbackCount: claim.readbackCount,
        now,
      });
    }
    await session.finish(claim, decision);
  }
}
