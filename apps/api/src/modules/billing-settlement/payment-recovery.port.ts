import { Inject, Injectable } from "@nestjs/common";
import { PaymentChargeService } from "../passenger-app/payment/payment-charge.service";

import type { PassengerPaymentStatus } from "@drts/contracts";

export const PAYMENT_RECOVERY_ACTIONS = [
  "retry_capture",
  "begin_manual_recovery",
] as const;

export type PaymentRecoveryAction = (typeof PAYMENT_RECOVERY_ACTIONS)[number];

export type PaymentRecoverySubject = {
  paymentId: string;
  orderId: string;
  status: PassengerPaymentStatus;
  amountMinor: number | null;
  currency: string;
  attemptCount: number;
};

export type PaymentRecoveryResult = {
  status: "accepted" | "completed";
  /** The passenger core already wrote both authorities and attempt counters. */
  passengerLedgerManaged?: true;
};

/** No operator re-presentation policy exists: who may charge a card again, how
 * often, and after which decline. The PSP itself is connected. */
export const PAYMENT_RECAPTURE_POLICY_NOT_APPROVED =
  "payment_recapture_policy_not_approved";

export interface PaymentRecoveryPort {
  isAvailable(action: PaymentRecoveryAction): boolean;
  /** Reason code while an action waits for a policy decision. It holds for
   * every payment status and operator, so it is reported before either. */
  policyHoldReasonCode(action: PaymentRecoveryAction): string | null;
  /** Whether this deployment runs a payment's pending capture or readback. */
  runsPendingOperations(): boolean;
  recover(
    action: PaymentRecoveryAction,
    payment: PaymentRecoverySubject,
    context: {
      actorId: string;
      idempotencyKey: string;
      requestId?: string;
      reason?: string;
    },
  ): Promise<PaymentRecoveryResult>;
}

export const PAYMENT_RECOVERY_PORT = Symbol("PAYMENT_RECOVERY_PORT");

@Injectable()
export class UnavailablePaymentRecoveryPort implements PaymentRecoveryPort {
  isAvailable() {
    return false;
  }

  policyHoldReasonCode() {
    return null;
  }

  runsPendingOperations() {
    return false;
  }

  async recover(): Promise<PaymentRecoveryResult> {
    throw new Error("Payment recovery adapter is not provisioned.");
  }
}

/**
 * Internal handoff only, with no charge core behind it: it neither captures
 * nor runs pending operations. The module wires the passenger-core adapter
 * below instead.
 *
 * `begin_manual_recovery` has no external side effect: it only records that
 * an operator is taking the failed payment outside the automated system for
 * manual reconciliation. `BillingSettlementRepository
 * .completeMultiTaxiPaymentRecoveryCommand` already persists that as
 * `multi_taxi_passenger_payments.status = 'manual_recovery'` regardless of
 * which port is wired, so accepting it here does not fabricate a provider
 * outcome -- it only confirms the handoff the caller asked for.
 */
@Injectable()
export class PlatformManualPaymentRecoveryPort implements PaymentRecoveryPort {
  isAvailable(action: PaymentRecoveryAction): boolean {
    return action === "begin_manual_recovery";
  }

  policyHoldReasonCode() {
    return null;
  }

  runsPendingOperations() {
    return false;
  }

  async recover(action: PaymentRecoveryAction): Promise<PaymentRecoveryResult> {
    if (action !== "begin_manual_recovery") {
      throw new Error("Payment recovery adapter is not provisioned.");
    }
    return { status: "accepted" };
  }
}

/** First-party manual recovery goes through the same fenced charge writer and
 * durable notice as automatic exhaustion. Legacy guest/partner payments keep
 * their existing internal manual handoff; neither path invents a PSP capture.
 *
 * `retry_capture` stays closed although the PSP adapter exists: the charge
 * worker already spends the approved retry budget, and charging a card again on
 * an operator's request needs its own policy, which is not approved.
 */
@Injectable()
export class PassengerCoreManualPaymentRecoveryPort implements PaymentRecoveryPort {
  constructor(private readonly passengerPayments: PaymentChargeService) {}

  isAvailable(action: PaymentRecoveryAction): boolean {
    return action === "begin_manual_recovery";
  }

  policyHoldReasonCode(action: PaymentRecoveryAction): string | null {
    return action === "retry_capture"
      ? PAYMENT_RECAPTURE_POLICY_NOT_APPROVED
      : null;
  }

  /** Same condition that starts the charge worker's capture polling. */
  runsPendingOperations(): boolean {
    return this.passengerPayments.isCaptureConfigured();
  }

  async recover(
    action: PaymentRecoveryAction,
    payment: PaymentRecoverySubject,
  ): Promise<PaymentRecoveryResult> {
    if (action !== "begin_manual_recovery")
      throw new Error("Payment recovery adapter is not provisioned.");
    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (
      uuid.test(payment.orderId) &&
      (await this.passengerPayments.beginManualRecovery(
        payment.orderId,
        payment.paymentId,
      ))
    ) {
      return { status: "accepted", passengerLedgerManaged: true };
    }
    return { status: "accepted" };
  }
}

export const InjectPaymentRecoveryPort = () => Inject(PAYMENT_RECOVERY_PORT);
