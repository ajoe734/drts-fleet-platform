/**
 * PAX-PRODUCT-ORDER-ECPAY-STAGE-20261123 — end-to-end ECPay Stage acceptance
 * through the real product passenger session, binding controller/service,
 * same product order, trip completion outbox, electronic receipt, and payment
 * ledger on an isolated GitHub-hosted PostgreSQL database.
 *
 * Prior run 41964622331 (PAX-PSP-SANDBOX-EVIDENCE-20261101) verified the
 * EcpayPaymentProvider adapter directly. This suite reuses the same ECPay Stage
 * merchant and serial concurrency group (`pax-psp-ecpay-stage-sandbox`) while
 * driving the full product chain:
 *
 * 1. Passenger session (`PassengerAccountService`) -> browser calls
 *    `GET /api/passenger-app/payment-methods?binding_session=1` on the mounted
 *    `PaymentMethodController` (`GetTokenbyBindingCard`).
 * 2. Browser mounts ECPay Stage WEB JS SDK, types Stage test card
 *    `4311-9522-2222-2222` in ECPay's iframe, and clicks `#drts-bind-card-btn`
 *    (`綁定卡片`), which calls `getBindCardPayToken` and
 *    `POST /api/passenger-app/payment-methods` (`CreateBindCard`), persisting
 *    `operation='bind', outcome='action_required'` in
 *    `passenger.payment_idempotency_keys` and revealing
 *    `#drts-3ds-verify-link` (`前往付款商安全驗證`).
 * 3. Browser clicks `#drts-3ds-verify-link` (`前往付款商安全驗證`), completes
 *    Stage 3DS OTP `1234`, and submits ECPay's `OrderResultURL` form POST.
 *    Because the runner is not reachable from the public internet at
 *    `smarttransport.tw`, Playwright intercepts the browser's real encrypted
 *    `OrderResultURL` form POST and forwards the unmodified body to the mounted
 *    `POST /api/passenger-app/payment-methods/ecpay/order-result` controller
 *    (`runner_intercepted_browser_order_result_forwarded_to_mounted_controller`).
 * 4. `PaymentMethodController.verifyOrderResult` ->
 *    `PaymentMethodService.verifyNotification` verifies the envelope, calls
 *    `cancelBindingAuthorization` (`DoAction N`), seals `BindCardID` with
 *    `PaymentTokenCipher` (AES-256-GCM), and commits the bound card in
 *    `passenger.psp_tokens` (`last4='2222'`, `card_type='VISA'`,
 *    `is_default=true`, `status='active'`) and `outcome='completed'` in
 *    `passenger.payment_idempotency_keys`.
 * 5. Idempotency replay checks on `/ecpay/order-result`, `/ecpay/callback`
 *    (`1|OK`), and `/3ds-complete` confirm `passenger.psp_tokens` remains 1 row.
 * 6. Passenger quotes a fare (`PassengerFareService.quote`) and creates a ride
 *    via `POST /api/passenger-app/rides` (`PassengerBookingController.createRide`)
 *    referencing the bound `paymentMethodId` (verifying booking idempotency
 *    replay and unsettled card removal `409 pending_payment_block`).
 * 7. Driver task completion for that same `orderId` commits
 *    `ops.driver_completion_outbox` (`multi_taxi_certificate`) and triggers
 *    `CertificateSupportService.writeCompletedTrip` +
 *    `PaymentChargeService.onTripCompleted`, which decrypts `BindCardID` from
 *    `passenger.psp_tokens`, calls `/Merchant/CreatePaymentWithCardID`
 *    (`Need3D=0`, NT$85 / `amount_minor=8500`), and commits a single ledger
 *    entry in both `passenger.payment_charge_records` and
 *    `billing.multi_taxi_passenger_payments` (`payment_id='pax-payment:'+orderId`,
 *    `status='captured'`, `attempt_count=1`).
 * 8. Verifies `GET /api/passenger-app/rides/:orderId` payment projection,
 *    electronic receipt downloads/HTML (`VISA ••••2222`)/PDF (`%PDF-1.7`), and
 *    capture idempotency replay (`onTripCompleted` + `processOrder` make 0
 *    extra ECPay calls).
 * 9. Calls `POST /api/passenger-app/platform/rides/:orderId/refund` on
 *    `PaymentRefundController`, preserving Stage's actual `QueryTrade` /
 *    `DoAction` outcome and DB state while documenting simulated refund scope.
 * 10. In `finally`, calls `DELETE /api/passenger-app/payment-methods/:id` on
 *     `PaymentMethodController` (`/Merchant/DeleteMemberBindCard`), verifying
 *     `passenger.psp_tokens.status='removed'` and `token_envelope=null` while
 *     preserving order and ledger history (with direct `provider.unbind`
 *     fallback if needed).
 *
 * The steps themselves live in `harness.ts` (01 to 06, browser) and
 * `product-order-harness.ts` (06b to 10, product), because
 * `ecpay-stage-scenarios.spec.ts` runs the same ones.
 */
import { expect, test } from "@playwright/test";
import {
  EVIDENCE_SCHEMA,
  STAGE_TEST_CARD,
  maskInLog,
  writeEvidence,
  type SandboxEvidence,
} from "./evidence";
import { bindStageCardInBrowser } from "./harness";
import {
  captureCompletedRide,
  openStageFlow,
  refundCapturedRide,
  refundSection,
  stageRunSettingsFromEnv,
  unbindStageCard,
  verifyBoundCard,
} from "./product-order-harness";

const TASK_ID = "PAX-PRODUCT-ORDER-ECPAY-STAGE-20261123";
const SYNTHETIC_EMAIL = "pax-psp-sandbox@example.com";

test.describe.configure({ mode: "serial", retries: 0 });

test("ECPay Stage: product session, 3DS bind controller, same product order, capture ledger, receipt, refund & unbind", async ({
  page,
}) => {
  const settings = stageRunSettingsFromEnv();
  const flow = await openStageFlow({
    taskId: TASK_ID,
    settings,
    passengerEmail: SYNTHETIC_EMAIL,
    expect,
    runStep: (name, body) => test.step(name, body),
  });
  const { facts, recorder } = flow;

  const evidence: SandboxEvidence = {
    schema: EVIDENCE_SCHEMA,
    taskId: TASK_ID,
    acceptanceKey: "hosted_same_product_order_stage_binding_capture_and_ledger",
    candidateSha: settings.candidateSha,
    runUrl: settings.runUrl,
    runId: settings.runId,
    runAttempt: settings.runAttempt,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    environment: flow.environment,
    callbackDelivery: {},
    productOrder: {},
    paymentOutcome: {},
    productFindings: flow.productFindings,
    steps: recorder.steps,
    calls: flow.calls,
    screenshots: flow.screenshots,
    refund: {},
    acceptance: {},
  };

  try {
    await bindStageCardInBrowser(flow, { page, expect });
    await verifyBoundCard(flow);
    await captureCompletedRide(flow);
    await refundCapturedRide(flow);
  } finally {
    if (facts.paymentMethodId || facts.bindCardId) {
      try {
        await unbindStageCard(flow);
      } catch {
        // recorded in the step; final acceptance below fails the test
      }
    } else {
      recorder.skipped(
        "10_unbind_stage_card",
        "no BindCardID was issued in this run",
      );
    }

    await flow.ctx.close();

    evidence.callbackDelivery = flow.sections.callbackDelivery;
    evidence.productOrder = flow.sections.productOrder;
    evidence.paymentOutcome = flow.sections.paymentOutcome;
    evidence.refund = refundSection(flow);

    const hostedSameProductOrderSatisfied =
      facts.bindCardId !== null &&
      facts.paymentMethodId !== null &&
      facts.threeDPerformed &&
      facts.callbackVerifiedByController &&
      facts.bindingIdempotencyVerified &&
      facts.productOrderId !== null &&
      facts.productPaymentId === `pax-payment:${facts.productOrderId}` &&
      facts.bookingIdempotencyVerified &&
      facts.unsettledDeleteBlocked409 &&
      facts.captureCompleted &&
      facts.captureIdempotencyVerified &&
      facts.ledgerSingleEntryVerified &&
      facts.receiptVerified &&
      facts.refundRecorded &&
      facts.unbound === true &&
      facts.unboundViaController;

    evidence.acceptance = {
      bind_completed:
        facts.bindCardId !== null && facts.paymentMethodId !== null,
      three_d_performed: facts.threeDPerformed,
      callback_verified_by_product_controller:
        facts.callbackVerifiedByController,
      binding_idempotency_verified: facts.bindingIdempotencyVerified,
      same_product_order_created: facts.productOrderId !== null,
      booking_idempotency_verified: facts.bookingIdempotencyVerified,
      unsettled_card_delete_blocked_409: facts.unsettledDeleteBlocked409,
      capture_completed: facts.captureCompleted,
      capture_idempotency_verified: facts.captureIdempotencyVerified,
      dual_ledger_single_entry_verified: facts.ledgerSingleEntryVerified,
      electronic_receipt_verified: facts.receiptVerified,
      refund_recorded: facts.refundRecorded,
      stage_card_unbound: facts.unbound,
      stage_card_unbound_via_product_controller: facts.unboundViaController,
      hosted_same_product_order_stage_binding_capture_and_ledger:
        hostedSameProductOrderSatisfied,
      satisfied: hostedSameProductOrderSatisfied,
    };
    evidence.finishedAt = new Date().toISOString();
    writeEvidence(flow.redactor, evidence);
  }

  expect(
    evidence.acceptance
      .hosted_same_product_order_stage_binding_capture_and_ledger,
    "see evidence.json / summary.md",
  ).toBe(true);
  expect(evidence.acceptance.satisfied, "see evidence.json / summary.md").toBe(
    true,
  );
});

// Masks emitted early so even Playwright's own failure output stays clean.
maskInLog(STAGE_TEST_CARD.number);
