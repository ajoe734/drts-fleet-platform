import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deriveEcpayMerchantTradeNo } from "../../../../apps/api/src/modules/passenger-app/payment/ecpay-cipher";
import {
  SR_LIVE_FINANCE_REQUIRED_ACCEPTANCE_KEYS,
  evaluateSrLiveFinanceEvidence,
  type SrLiveFinanceEvidenceBundle,
} from "../../../e2e/system-remediation/sr-live-finance-001/evidence";
import {
  loadAndEvaluateFinanceEvidenceFromEnv,
  type SrLiveFinanceLoadResult,
} from "../../../e2e/system-remediation/sr-live-finance-001/load-evidence";
import {
  convertStageReceipt,
  isStageReceipt,
} from "../../../e2e/system-remediation/sr-live-finance-001/stage-receipt";

type Json = Record<string, any>;

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const CANDIDATE_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const RUN_ID = "10000000001";
const ORDER_ID = "00000000-0000-4000-8000-000000000101";
const METHOD_ID = "00000000-0000-4000-8000-000000000022";
const CAPTURE_KEY = `pax:capture:${ORDER_ID}`;
const REFUND_ENDPOINT =
  "POST /api/passenger-app/platform/rides/:orderId/refund";
const KEYS = SR_LIVE_FINANCE_REQUIRED_ACCEPTANCE_KEYS;

function sha12(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

const CAPTURE_TRADE = {
  merchantTradeNo_sha12: sha12(deriveEcpayMerchantTradeNo(CAPTURE_KEY)),
  tradeNo_sha12: sha12("capture-trade"),
};
const BINDING_TRADE = {
  merchantTradeNo_sha12: sha12("binding-merchant-trade"),
  tradeNo_sha12: sha12("binding-trade"),
};
const MEMBER = sha12("merchant-member");
const BIND_CARD = sha12("bind-card");
const CAPTURE_REF = sha12("capture-ref");

/**
 * Smallest de-identified copy of the real Stage `evidence.json`. Field names,
 * value types and every non-identifying value follow the recorded files; ids,
 * digests, SHA, run id and times are replaced.
 */
function buildStageReceipt(): Json {
  let second = 0;
  const at = () =>
    new Date(Date.UTC(2026, 0, 1, 0, 0, (second += 1))).toISOString();
  const step = (name: string, outcome: Json) => ({
    name,
    status: "passed",
    startedAt: at(),
    finishedAt: at(),
    outcome,
    error: null,
  });
  const call = (
    stepName: string,
    host: "ecpg-stage" | "ecpayment-stage",
    endpoint: string,
    fields: Json,
    startedAt: string,
    rtnCode: number | null = 1,
  ) => ({
    step: stepName,
    endpoint,
    host: `${host}.ecpay.com.tw`,
    startedAt,
    durationMs: 100,
    httpStatus: 200,
    transCode: 1,
    transMsg: "Success!",
    rtnCode,
    rtnMsg: rtnCode === null ? "" : "Success!",
    responseVerified: true,
    fields,
    error: null,
  });

  const steps = [
    step("05_create_bind_card", {
      controllerEndpoint: "POST /api/passenger-app/payment-methods",
      httpStatus: 201,
      status: "action_required",
      operationKey_present: false,
      threeDUrl_host: "cc-stage.ecpay.com.tw",
      db_bind_journal_outcome: "action_required",
      db_psp_tokens_count_before_3ds: 0,
    }),
    step("06_three_d_verification", {
      orderResultMethod: "POST",
      diag_merchantId_matches: true,
      diag_decrypt_ok: true,
      merchantMemberId_sha12: MEMBER,
      merchantMemberId_matches: true,
      ...BINDING_TRADE,
      controllerEndpoint:
        "POST /api/passenger-app/payment-methods/ecpay/order-result",
      controllerHttpStatus: 200,
      bindStatus: "completed",
      paymentMethodId: METHOD_ID,
      card_last4: "2222",
    }),
    step("07_bound_card_masked", {
      paymentMethodId: METHOD_ID,
      bindCardId_sha12: BIND_CARD,
      card_last4: "2222",
      last4_matches_test_card: true,
      cipher_roundtrip: true,
      bindingCallbackReplayIdempotent: true,
      pspTokensRowCountAfterReplay: 1,
    }),
    step("08_capture_with_card_id", {
      orderId: ORDER_ID,
      orderPaymentMethodId: METHOD_ID,
      bookingReplayIdempotent: true,
      unsettledCardDeleteBlocked409: true,
      outboxStatus: "delivered",
      outboxAttempts: 1,
      paymentId: `pax-payment:${ORDER_ID}`,
      status: "captured",
      amountTwd: 85,
      amountMinor: 8500,
      attemptCount: 1,
      need3D: 0,
      ...CAPTURE_TRADE,
      providerCaptureRef_sha12: CAPTURE_REF,
      billingLedgerMatchesChargeRecord: true,
      captureReplayZeroExtraEcpayCalls: true,
      receiptHtmlContainsMaskedCard: true,
      receiptPdfHeader: "%PDF-1.7",
    }),
    step("09_refund_attempt", {
      controllerEndpoint: REFUND_ENDPOINT,
      controllerHttpStatus: 201,
      providerRefundRef_sha12: sha12("refund-ref"),
      refundReplayHttpStatus: 201,
      dbChargeStatusAfterRefund: "refunded",
      dbBillingStatusAfterRefund: "refunded",
      dbRefundJournalOutcome: "completed",
      errorCode: null,
    }),
    step("10_unbind_stage_card", {
      controllerEndpoint: "DELETE /api/passenger-app/payment-methods/:id",
      controllerHttpStatus: 200,
      controllerRemoved: true,
      dbTokenStatus: "removed",
      unbound: true,
      bindCardId_sha12: BIND_CARD,
    }),
  ];
  const startOf = (name: string) =>
    steps.find((entry) => entry.name === name)!.startedAt;
  const capture = "08_capture_with_card_id";
  const refund = "09_refund_attempt";

  return {
    schema: "pax-psp-sandbox-evidence/v1",
    taskId: "PAX-PRODUCT-ORDER-ECPAY-STAGE-20261123",
    acceptanceKey: "hosted_same_product_order_stage_binding_capture_and_ledger",
    candidateSha: CANDIDATE_SHA,
    runUrl: `https://github.com/ajoe734/drts-fleet-platform/actions/runs/${RUN_ID}/attempts/1`,
    runId: RUN_ID,
    runAttempt: "1",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:01:00.000Z",
    environment: {
      provider: "ecpay",
      serverType: "Stage",
      baseUrl: "https://ecpg-stage.ecpay.com.tw",
      paymentBaseUrl: "https://ecpayment-stage.ecpay.com.tw",
      runner: "github-hosted",
      merchantMemberId_sha12: MEMBER,
      testCard_last4: "2222",
      chargeAmountTwd: 85,
      chargeAmountMinor: 8500,
      isolatedPostgresDatabase: true,
      sharedDevDemoPreservedOnSim: true,
    },
    callbackDelivery: {
      mode: "runner_intercepted_browser_order_result_forwarded_to_mounted_controller",
      interceptedMethod: "POST",
      interceptedPath: "/api/passenger-app/payment-methods/ecpay/order-result",
      forwardedControllerEndpoint:
        "POST /api/passenger-app/payment-methods/ecpay/order-result",
      forwardedControllerHttpStatus: 200,
      fabricatedCallbackUsed: false,
    },
    productOrder: {
      orderId: ORDER_ID,
      paymentId: `pax-payment:${ORDER_ID}`,
      paymentMethodId: METHOD_ID,
      sameOrderAndPaymentLinked: true,
      chargeRecordStatus: "captured",
      chargeRecordAttemptCount: 1,
      chargeRecordAmountMinor: 8500,
      billingLedgerStatus: "captured",
      billingLedgerAmountMinor: 8500,
      chargeRecordsRowCount: 1,
      billingPaymentsRowCount: 1,
      providerCaptureRef_sha12: CAPTURE_REF,
      providerCaptureRefMatchesBillingRef: true,
      captureIdempotencyKey: CAPTURE_KEY,
      captureIdempotencyOutcome: "completed",
      captureReplayZeroExtraPspCalls: true,
      receiptDownloadsHttpStatus: 200,
      receiptHtmlHttpStatus: 200,
      receiptHtmlPaymentMethodDisplay: "VISA ••••2222",
      receiptPdfHttpStatus: 200,
      receiptPdfMagicHeader: "%PDF-1.7",
    },
    productFindings: [],
    steps,
    calls: [
      call(
        capture,
        "ecpg-stage",
        "/Merchant/CreatePaymentWithCardID",
        { ...CAPTURE_TRADE, tradeStatus: "1", card_last4: "2222" },
        startOf(capture),
      ),
      call(
        refund,
        "ecpayment-stage",
        "/1.0.0/CreditDetail/QueryTrade",
        { status: "Authorized" },
        startOf(refund),
        null,
      ),
      call(
        refund,
        "ecpayment-stage",
        "/1.0.0/Credit/DoAction",
        CAPTURE_TRADE,
        startOf(refund),
      ),
      call(
        "10_unbind_stage_card",
        "ecpg-stage",
        "/Merchant/DeleteMemberBindCard",
        {},
        startOf("10_unbind_stage_card"),
      ),
    ],
    screenshots: ["screenshots/04-order-result-captured.png"],
    refund: {
      controllerEndpoint: REFUND_ENDPOINT,
      controllerHttpStatus: 201,
      postRefundDbStatus: "refunded",
      queryTradeHttp: 200,
      queryTradeRtnCode: null,
      queryTradeCloseStatus: null,
      queryTradeTradeStatus: null,
      doActionAttempted: true,
      doActionHttp: 200,
      doActionRtnCode: 1,
      classification: "stage_refund_succeeded_via_product_controller",
    },
    acceptance: {
      bind_completed: true,
      three_d_performed: true,
      callback_verified_by_product_controller: true,
      binding_idempotency_verified: true,
      same_product_order_created: true,
      booking_idempotency_verified: true,
      unsettled_card_delete_blocked_409: true,
      capture_completed: true,
      capture_idempotency_verified: true,
      dual_ledger_single_entry_verified: true,
      electronic_receipt_verified: true,
      refund_recorded: true,
      stage_card_unbound: true,
      stage_card_unbound_via_product_controller: true,
      hosted_same_product_order_stage_binding_capture_and_ledger: true,
      satisfied: true,
    },
  };
}

const NEVER_RECORDED = [
  "productOrder.currency",
  "callbackDelivery.replayCount",
  "paymentOutcome.status",
  "paymentOutcome.errorCode",
  "paymentOutcome.readbackCount",
  "paymentOutcome.nextOperation",
  "calls.08_capture_with_card_id.totalAmount",
];
const gap = (field: string) => `stage_receipt_field_missing:${field}`;

let workDir: string;
let fileCounter = 0;
beforeAll(() => {
  workDir = mkdtempSync(path.join(tmpdir(), "sr-live-finance-stage-"));
});
afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function writeEvidence(content: unknown): string {
  fileCounter += 1;
  const file = path.join(workDir, `evidence-${fileCounter}.json`);
  writeFileSync(file, JSON.stringify(content));
  return file;
}

function load(
  receipt: unknown,
  sha: string | undefined = CANDIDATE_SHA,
): SrLiveFinanceLoadResult {
  return loadAndEvaluateFinanceEvidenceFromEnv({
    DRTS_LIVE_FINANCE_EVIDENCE_PATH: writeEvidence(receipt),
    ...(sha ? { DRTS_LIVE_FINANCE_CANDIDATE_SHA: sha } : {}),
  } as unknown as NodeJS.ProcessEnv);
}

function edited(edit: (receipt: Json) => void): Json {
  const receipt = buildStageReceipt();
  edit(receipt);
  return receipt;
}

function stepOutcome(receipt: Json, name: string): Json {
  return receipt.steps.find((entry: Json) => entry.name === name).outcome;
}

function scenarioOf(receipt: Json): Json {
  const { bundle } = convertStageReceipt(receipt, CANDIDATE_SHA);
  expect(bundle.scenarios).toHaveLength(1);
  return bundle.scenarios[0] as unknown as Json;
}

function expectNothingAccepted(result: SrLiveFinanceLoadResult): void {
  expect(result.passed).toBe(false);
  for (const key of KEYS) {
    expect(result.gates[key].status).not.toBe("satisfied");
    expect(result.gates[key].codes.length).toBeGreaterThan(0);
  }
}

function expectOtherScenariosMissing(result: SrLiveFinanceLoadResult): void {
  for (const scenario of [
    "declined",
    "timeout",
    "duplicate_callback",
  ] as const) {
    expect(result.items.scenarios[scenario]).toEqual({
      status: "missing",
      codes: [`missing_scenario:${scenario}`],
    });
    expect(result.gates.payment_recovery_reconciliation.codes).toContain(
      `missing_scenario:${scenario}`,
    );
  }
}

describe("SR-LIVE-FINANCE-001-DEV-3 Stage receipt: reading it", () => {
  it("is unreadable as a bundle and itemised once converted", () => {
    const receipt = buildStageReceipt();

    // What the entry did before: the raw file went straight to the evaluator.
    const before = evaluateSrLiveFinanceEvidence(
      receipt as unknown as SrLiveFinanceEvidenceBundle,
      { expectedCandidateSha: CANDIDATE_SHA },
    );
    expect(before.rejectionCodes).toEqual(
      expect.arrayContaining([
        "invalid_bundle_schema",
        "invalid_parent_task_id",
        "invalid_evidence_origin",
      ]),
    );
    expect(before.missingEvidence).toContain("missing_scenario:success");
    expect(before.scenarioResults.success.present).toBe(false);

    const after = load(receipt);
    expectNothingAccepted(after);
    expect(after.inputCodes).toEqual([]);
    for (const code of [
      "invalid_bundle_schema",
      "invalid_parent_task_id",
      "invalid_evidence_origin",
      "synthetic_data_cannot_satisfy_live_acceptance",
      "deidentification_leak_detected",
    ]) {
      expect(after.rejectionCodes).not.toContain(code);
    }
    expect(after.missingEvidence).not.toContain("missing_scenario:success");
    expect(after.items.scenarios.success.status).toBe("rejected");
    expect(after.items.scenarios.success.codes).toEqual(
      expect.arrayContaining(NEVER_RECORDED.map(gap)),
    );
  });

  it("fills only the success scenario from one successful capture", () => {
    const result = load(buildStageReceipt());

    expectOtherScenariosMissing(result);
    expect(result.items).toMatchObject({
      issuerEligibility: "missing_issuer_contract_or_evidence",
      paymentRecovery: "missing_payment_recovery_evidence",
      erpReconciliation: "missing_erp_contract_or_receipt",
    });
    expect(result.gates.authorized_financial_sandbox.codes).toContain(
      "missing_sandbox_authorization",
    );
  });

  it("fills no scenario when the receipt records no capture", () => {
    for (const receipt of [
      edited((r) => delete r.acceptance.capture_completed),
      edited((r) => (r.productOrder.chargeRecordStatus = "failed")),
      edited((r) => delete r.productOrder),
    ]) {
      const result = load(receipt);
      expectNothingAccepted(result);
      expectOtherScenariosMissing(result);
      expect(result.items.scenarios.success.status).toBe("missing");
    }
  });

  it("leaves a regular evidence bundle to the evaluator", () => {
    expect(isStageReceipt({ schema: "sr-live-finance-001-evidence/v1" })).toBe(
      false,
    );
    for (const value of [null, [buildStageReceipt()], "text", {}]) {
      expect(isStageReceipt(value)).toBe(false);
    }
  });
});

describe("SR-LIVE-FINANCE-001-DEV-3 Stage receipt: moving fields", () => {
  it("lists what the recorder never saves and leaves it out", () => {
    const receipt = buildStageReceipt();
    const { missingScenarioFields, missingRefundFields } = convertStageReceipt(
      receipt,
      CANDIDATE_SHA,
    );
    expect(missingScenarioFields).toEqual(NEVER_RECORDED);
    expect(missingRefundFields).toEqual(["refundRecord.refundIdempotencyKey"]);

    const scenario = scenarioOf(receipt);
    expect(scenario.productOrder).not.toHaveProperty("currency");
    expect(scenario.callbackDelivery).not.toHaveProperty("replayCount");
    expect(Object.keys(scenario.paymentOutcome).sort()).toEqual([
      "attemptCount",
      "merchantTradeNo_sha12",
      "providerCaptureRef_sha12",
      "tradeNo_sha12",
    ]);
  });

  // Each source gets a value found nowhere else, so a default, a constant or a
  // value taken from another field would show up as a different result.
  it.each<[target: string, set: (receipt: Json, value: unknown) => void]>([
    ["productOrder.orderId", (r, v) => (r.productOrder.orderId = v)],
    ["productOrder.paymentId", (r, v) => (r.productOrder.paymentId = v)],
    [
      "productOrder.paymentMethodId",
      (r, v) => (r.productOrder.paymentMethodId = v),
    ],
    [
      "productOrder.cardLast4",
      (r, v) => (stepOutcome(r, "07_bound_card_masked").card_last4 = v),
    ],
    [
      "productOrder.amountMinor",
      (r, v) => (stepOutcome(r, "08_capture_with_card_id").amountMinor = v),
    ],
    [
      "productOrder.amountTwd",
      (r, v) => (stepOutcome(r, "08_capture_with_card_id").amountTwd = v),
    ],
    [
      "productOrder.captureIdempotencyKey",
      (r, v) => (r.productOrder.captureIdempotencyKey = v),
    ],
    ["callbackDelivery.mode", (r, v) => (r.callbackDelivery.mode = v)],
    [
      "callbackDelivery.fabricatedCallbackUsed",
      (r, v) => (r.callbackDelivery.fabricatedCallbackUsed = v),
    ],
    [
      "callbackDelivery.verifiedByProductController",
      (r, v) => (r.acceptance.callback_verified_by_product_controller = v),
    ],
    [
      "callbackDelivery.forwardedControllerHttpStatus",
      (r, v) => (r.callbackDelivery.forwardedControllerHttpStatus = v),
    ],
    [
      "callbackDelivery.diagDecryptOk",
      (r, v) => (stepOutcome(r, "06_three_d_verification").diag_decrypt_ok = v),
    ],
    [
      "callbackDelivery.diagMerchantIdMatches",
      (r, v) =>
        (stepOutcome(r, "06_three_d_verification").diag_merchantId_matches = v),
    ],
    [
      "callbackDelivery.merchantMemberIdMatches",
      (r, v) =>
        (stepOutcome(r, "06_three_d_verification").merchantMemberId_matches =
          v),
    ],
    [
      "callbackDelivery.bindingCallbackReplayIdempotent",
      (r, v) =>
        (stepOutcome(
          r,
          "07_bound_card_masked",
        ).bindingCallbackReplayIdempotent = v),
    ],
    [
      "callbackDelivery.pspTokensRowCountAfterReplay",
      (r, v) =>
        (stepOutcome(r, "07_bound_card_masked").pspTokensRowCountAfterReplay =
          v),
    ],
    [
      "callbackDelivery.captureReplayZeroExtraPspCalls",
      (r, v) => (r.productOrder.captureReplayZeroExtraPspCalls = v),
    ],
    [
      "paymentOutcome.providerCaptureRef_sha12",
      (r, v) =>
        (stepOutcome(r, "08_capture_with_card_id").providerCaptureRef_sha12 =
          v),
    ],
    [
      "paymentOutcome.merchantTradeNo_sha12",
      (r, v) =>
        (stepOutcome(r, "08_capture_with_card_id").merchantTradeNo_sha12 = v),
    ],
    [
      "paymentOutcome.tradeNo_sha12",
      (r, v) => (stepOutcome(r, "08_capture_with_card_id").tradeNo_sha12 = v),
    ],
    [
      "paymentOutcome.attemptCount",
      (r, v) => (stepOutcome(r, "08_capture_with_card_id").attemptCount = v),
    ],
    ["dualLedger.chargeRecord.orderId", (r, v) => (r.productOrder.orderId = v)],
    [
      "dualLedger.chargeRecord.paymentId",
      (r, v) => (r.productOrder.paymentId = v),
    ],
    [
      "dualLedger.chargeRecord.status",
      (r, v) =>
        (stepOutcome(r, "09_refund_attempt").dbChargeStatusAfterRefund = v),
    ],
    [
      "dualLedger.chargeRecord.amountMinor",
      (r, v) => (r.productOrder.chargeRecordAmountMinor = v),
    ],
    [
      "dualLedger.chargeRecord.providerCaptureRef_sha12",
      (r, v) => (r.productOrder.providerCaptureRef_sha12 = v),
    ],
    [
      "dualLedger.chargeRecord.rowCount",
      (r, v) => (r.productOrder.chargeRecordsRowCount = v),
    ],
    [
      "dualLedger.chargeRecord.idempotencyKey",
      (r, v) => (r.productOrder.captureIdempotencyKey = v),
    ],
    [
      "dualLedger.chargeRecord.idempotencyOutcome",
      (r, v) => (r.productOrder.captureIdempotencyOutcome = v),
    ],
    [
      "dualLedger.billingPayment.orderId",
      (r, v) => (r.productOrder.orderId = v),
    ],
    [
      "dualLedger.billingPayment.paymentId",
      (r, v) => (r.productOrder.paymentId = v),
    ],
    [
      "dualLedger.billingPayment.status",
      (r, v) =>
        (stepOutcome(r, "09_refund_attempt").dbBillingStatusAfterRefund = v),
    ],
    [
      "dualLedger.billingPayment.amountMinor",
      (r, v) => (r.productOrder.billingLedgerAmountMinor = v),
    ],
    [
      "dualLedger.billingPayment.providerPaymentRef_sha12",
      (r, v) => (r.productOrder.providerCaptureRef_sha12 = v),
    ],
    [
      "dualLedger.billingPayment.rowCount",
      (r, v) => (r.productOrder.billingPaymentsRowCount = v),
    ],
    [
      "dualLedger.electronicReceipt.orderId",
      (r, v) => (r.productOrder.orderId = v),
    ],
    [
      "dualLedger.electronicReceipt.verified",
      (r, v) => (r.acceptance.electronic_receipt_verified = v),
    ],
    [
      "dualLedger.electronicReceipt.receiptHtmlContainsMaskedCard",
      (r, v) =>
        (stepOutcome(
          r,
          "08_capture_with_card_id",
        ).receiptHtmlContainsMaskedCard = v),
    ],
    [
      "dualLedger.electronicReceipt.receiptPdfMagicHeader",
      (r, v) => (r.productOrder.receiptPdfMagicHeader = v),
    ],
  ])("moves %s as recorded and lists it when absent", (target, set) => {
    const marked = scenarioOf(edited((r) => set(r, "marker-value")));
    expect(marked).toHaveProperty(target, "marker-value");

    for (const absent of [null, undefined]) {
      const receipt = edited((r) => set(r, absent));
      const { missingScenarioFields } = convertStageReceipt(
        receipt,
        CANDIDATE_SHA,
      );
      expect(missingScenarioFields).toContain(target);
      expect(load(receipt).items.scenarios.success.codes).toContain(
        gap(target),
      );
    }
  });

  it("uses a shared value for the billing side only while the receipt says it matches", () => {
    const unlinked = edited(
      (r) => (r.productOrder.sameOrderAndPaymentLinked = false),
    );
    expect(
      convertStageReceipt(unlinked, CANDIDATE_SHA).missingScenarioFields,
    ).toEqual(
      expect.arrayContaining([
        "dualLedger.chargeRecord.orderId",
        "dualLedger.chargeRecord.paymentId",
        "dualLedger.billingPayment.orderId",
        "dualLedger.billingPayment.paymentId",
      ]),
    );

    const unmatched = edited(
      (r) => delete r.productOrder.providerCaptureRefMatchesBillingRef,
    );
    expect(
      convertStageReceipt(unmatched, CANDIDATE_SHA).missingScenarioFields,
    ).toContain("dualLedger.billingPayment.providerPaymentRef_sha12");
  });

  it("keeps the pre-refund ledger status when no refund was attempted", () => {
    const scenario = scenarioOf(
      edited((r) => {
        r.steps = r.steps.filter((s: Json) => s.name !== "09_refund_attempt");
        r.acceptance.refund_recorded = false;
      }),
    );
    expect(scenario.dualLedger.chargeRecord.status).toBe("captured");
    expect(scenario.dualLedger.billingPayment.status).toBe("captured");
  });

  it("does not guess between two steps with the same name", () => {
    const receipt = edited((r) =>
      r.steps.push({ ...r.steps[3], outcome: { amountMinor: 1 } }),
    );
    expect(
      convertStageReceipt(receipt, CANDIDATE_SHA).missingScenarioFields,
    ).toContain("productOrder.amountMinor");
  });

  // The product's bind response carries no operation key, so every real receipt
  // holds `operationKey_present: false`. The values filled in here are invented:
  // they show that only the unrecorded fields keep `success` from correlating.
  function completedBundle(
    edit: (scenario: Json) => void = () => {},
  ): SrLiveFinanceEvidenceBundle {
    const { bundle } = convertStageReceipt(buildStageReceipt(), CANDIDATE_SHA);
    const scenario = bundle.scenarios[0] as unknown as Json;
    scenario.productOrder.currency = "TWD";
    scenario.callbackDelivery.replayCount = 1;
    Object.assign(scenario.paymentOutcome, {
      status: "completed",
      errorCode: null,
      readbackCount: 0,
      nextOperation: null,
    });
    scenario.calls[0].fields.totalAmount = "85";
    edit(scenario);
    return {
      ...bundle,
      refundRecord: {
        candidateSha: CANDIDATE_SHA,
        orderId: ORDER_ID,
        paymentId: `pax-payment:${ORDER_ID}`,
        refundIdempotencyKey: `pax:refund:${ORDER_ID}`,
        classification: "stage_refund_succeeded_via_product_controller",
        ...stepOutcome(scenario, "09_refund_attempt"),
      },
    } as unknown as SrLiveFinanceEvidenceBundle;
  }
  const evaluateCompleted = (edit?: (scenario: Json) => void) =>
    evaluateSrLiveFinanceEvidence(completedBundle(edit), {
      expectedCandidateSha: CANDIDATE_SHA,
    });
  const bindStep = (scenario: Json): Json =>
    scenario.steps.find((entry: Json) => entry.name === "05_create_bind_card");

  it("correlates a real successful receipt once the unrecorded fields are filled", () => {
    const report = evaluateCompleted((scenario) =>
      expect(bindStep(scenario).outcome.operationKey_present).toBe(false),
    );
    expect(report.scenarioResults.success).toMatchObject({
      valid: true,
      rejectionCodes: [],
    });

    // The refund still only counts as a refund.
    expect(report.refundClassification).toMatchObject({
      category: "stage_refund_receipt_recorded",
      canSubstituteForRetryCapture: false,
      canSubstituteForIssuerEligibility: false,
      canSubstituteForErpReconciliation: false,
    });
    expect(report.liveAcceptancePassed).toBe(false);
    expect(report.missingEvidence).toEqual(
      expect.arrayContaining([
        "payment_recovery_receipt_missing",
        "issuer_eligibility_receipt_missing",
        "erp_reconciliation_receipt_missing",
      ]),
    );
  });

  it("still accepts a bind response that carries an operation key", () => {
    const report = evaluateCompleted(
      (scenario) => (bindStep(scenario).outcome.operationKey_present = true),
    );
    expect(report.scenarioResults.success).toMatchObject({
      valid: true,
      rejectionCodes: [],
    });
  });

  it.each<[value: unknown]>([
    [null],
    ["false"],
    ["true"],
    [""],
    [0],
    [1],
    [[]],
    [{}],
  ])("refuses the non-boolean operationKey_present %j", (value) => {
    const report = evaluateCompleted(
      (scenario) => (bindStep(scenario).outcome.operationKey_present = value),
    );
    expect(report.scenarioResults.success).toMatchObject({
      valid: false,
      rejectionCodes: ["pax_source_step_mismatch"],
    });
  });

  it.each<[label: string, edit: (step: Json) => void, codes: string[]]>([
    [
      "that failed",
      (step) => (step.status = "failed"),
      ["pax_source_step_mismatch"],
    ],
    [
      "sent to another endpoint",
      (step) =>
        (step.outcome.controllerEndpoint =
          "POST /api/passenger-app/payment-methods/binding-session"),
      ["pax_source_step_mismatch"],
    ],
    [
      "answered with another HTTP status",
      (step) => (step.outcome.httpStatus = 200),
      ["pax_source_step_mismatch"],
    ],
    [
      "sent to another 3DS host",
      (step) => (step.outcome.threeDUrl_host = "cc.ecpay.com.tw"),
      [
        "production_or_non_isolated_environment_rejected",
        "pax_environment_isolation_mismatch",
      ],
    ],
  ])("still refuses a bind step %s", (_label, edit, codes) => {
    const report = evaluateCompleted((scenario) => {
      edit(bindStep(scenario));
      expect(bindStep(scenario).outcome.operationKey_present).toBe(false);
    });
    expect(report.scenarioResults.success.valid).toBe(false);
    expect(report.scenarioResults.success.rejectionCodes).toEqual(codes);
  });
});

describe("SR-LIVE-FINANCE-001-DEV-3 Stage receipt: refusals", () => {
  function expectRefused(
    result: SrLiveFinanceLoadResult,
    code: SrLiveFinanceLoadResult["inputCodes"][number],
  ): void {
    expectNothingAccepted(result);
    expect(result.state).toBe("rejected");
    expect(result.inputCodes).toEqual([code]);
    expect(result.items.scenarios.success).toEqual({
      status: "missing",
      codes: ["missing_scenario:success"],
    });
    expectOtherScenariosMissing(result);
    for (const key of KEYS) {
      expect(result.gates[key].status).toBe("rejected");
      expect(result.gates[key].codes).toContain(code);
    }
  }

  it("refuses a receipt recorded for another candidate SHA", () => {
    expect(load(buildStageReceipt(), CANDIDATE_SHA).inputCodes).toEqual([]);

    const result = load(buildStageReceipt(), OTHER_SHA);
    expectRefused(result, "stage_receipt_candidate_sha_mismatch");
    expect(result.rejectionCodes).toContain(
      "cross_version_candidate_sha_mismatch",
    );
    expect(JSON.stringify(result)).not.toContain(CANDIDATE_SHA);
    expect(JSON.stringify(result)).not.toContain(OTHER_SHA);

    for (const sha of [CANDIDATE_SHA.slice(0, 12), null, undefined]) {
      expectRefused(
        load(edited((r) => (r.candidateSha = sha))),
        "stage_receipt_candidate_sha_mismatch",
      );
    }
  });

  it("never takes the expected SHA from the receipt", () => {
    const result = load(buildStageReceipt(), "");
    expectNothingAccepted(result);
    expect(result.state).toBe("missing_input");
    expect(result.inputCodes).toEqual(["candidate_sha_not_provided"]);
  });

  it.each<[label: string, edit: (receipt: Json) => void]>([
    [
      "that is not satisfied",
      (r) => {
        r.acceptance.satisfied = false;
        r.acceptance.hosted_same_product_order_stage_binding_capture_and_ledger = false;
      },
    ],
    ["without an acceptance result", (r) => (r.acceptance = {})],
    ["with a failed step", (r) => (r.steps[3].status = "failed")],
    ["with a step error", (r) => (r.steps[3].error = "capture_timeout")],
    ["that never finished", (r) => (r.finishedAt = null)],
    ["without steps", (r) => (r.steps = [])],
  ])("refuses a run %s", (_label, edit) => {
    expectRefused(load(edited(edit)), "stage_receipt_run_not_successful");
  });

  it("refuses a file the recorder withheld after its leak scan", () => {
    const withheld = {
      error: "artifact_withheld_leak_detected",
      kind: "registered_secret",
    };
    const result = load(withheld);
    expectRefused(result, "stage_receipt_withheld_leak_detected");
    expect(JSON.stringify(result)).not.toContain(withheld.kind);

    // The marker wins even if the rest looks like a successful receipt.
    expectRefused(
      load({ ...buildStageReceipt(), ...withheld }),
      "stage_receipt_withheld_leak_detected",
    );
  });

  it("scans the parts it does not move for leaks", () => {
    const planted = "4000 0000 0000 0002";
    const result = load(
      edited((r) => r.productFindings.push({ symptom: planted })),
    );
    expectNothingAccepted(result);
    expect(result.rejectionCodes).toContain("deidentification_leak_detected");
    for (const key of KEYS) {
      expect(result.gates[key].status).toBe("rejected");
    }
    expect(JSON.stringify(result)).not.toContain(planted);
  });

  it("does not count a run that cannot be traced as live", () => {
    const result = load(
      edited((r) => {
        r.runUrl = null;
        r.runId = null;
        r.environment.runner = null;
      }),
    );
    expectNothingAccepted(result);
    expect(result.rejectionCodes).toContain("invalid_evidence_origin");
    expect(result.gates.live_candidate_sha.codes).toEqual(
      expect.arrayContaining(
        ["runUrl", "runId", "environment.runner"].map(gap),
      ),
    );
  });
});

describe("SR-LIVE-FINANCE-001-DEV-3 Stage receipt: a refund is only a refund", () => {
  it("leaves retry_capture, issuer and ERP exactly as missing as without it", () => {
    const withRefund = load(buildStageReceipt());
    const withoutRefund = load(
      edited((r) => {
        r.steps = r.steps.filter((s: Json) => s.name !== "09_refund_attempt");
        r.calls = r.calls.filter((c: Json) => c.step !== "09_refund_attempt");
        delete r.refund;
        r.acceptance.refund_recorded = false;
      }),
    );

    for (const result of [withRefund, withoutRefund]) {
      expect(result.items).toMatchObject({
        issuerEligibility: "missing_issuer_contract_or_evidence",
        paymentRecovery: "missing_payment_recovery_evidence",
        erpReconciliation: "missing_erp_contract_or_receipt",
      });
      expect(result.gates.payment_recovery_reconciliation.codes).toEqual(
        expect.arrayContaining([
          "payment_recovery_receipt_missing",
          "erp_reconciliation_receipt_missing",
        ]),
      );
    }
    expect(withRefund.gates.issuer_eligibility_receipts).toEqual(
      withoutRefund.gates.issuer_eligibility_receipts,
    );
    expect(withRefund.gates.payment_recovery_reconciliation.codes).toContain(
      gap("refundRecord.refundIdempotencyKey"),
    );
    expect(
      withoutRefund.gates.payment_recovery_reconciliation.codes,
    ).not.toContain(gap("refundRecord.refundIdempotencyKey"));

    const { bundle } = convertStageReceipt(buildStageReceipt(), CANDIDATE_SHA);
    expect(bundle).toMatchObject({
      sandboxAuthorization: null,
      issuerEligibility: null,
      paymentRecovery: null,
      refundRecord: null,
      erpReconciliation: null,
    });
  });
});

describe("SR-LIVE-FINANCE-001-DEV-3 Stage receipt: acceptance entry", () => {
  it("fails all four cases and lists each item without repeating the receipt", () => {
    const file = writeEvidence(buildStageReceipt());
    // GITHUB_ACTIONS makes Playwright copy the PR diff, which can contain this
    // file, into its report; the "must not contain" checks would then match it.
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => name !== "CANDIDATE_SHA" && name !== "GITHUB_ACTIONS",
      ),
    );
    const child = spawnSync(
      process.execPath,
      [
        createRequire(import.meta.url).resolve("@playwright/test/cli"),
        "test",
        "-c",
        "playwright.system-remediation.config.ts",
        "sr-live-finance-001/live-finance.spec.ts",
        "--reporter=json",
        "--workers=2",
        `--output=${path.join(workDir, "playwright-output")}`,
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: {
          ...inherited,
          DRTS_LIVE_FINANCE_EVIDENCE_PATH: file,
          DRTS_LIVE_FINANCE_CANDIDATE_SHA: CANDIDATE_SHA,
        } as NodeJS.ProcessEnv,
        timeout: 110_000,
        maxBuffer: 16 * 1024 * 1024,
      },
    );

    expect(child.status).toBe(1);
    expect(JSON.parse(child.stdout)).toMatchObject({
      errors: [],
      stats: { expected: 0, skipped: 0, unexpected: 4 },
    });
    for (const line of [
      "scenario success: rejected",
      "scenario declined: missing",
      "scenario timeout: missing",
      "scenario duplicate_callback: missing",
      "issuer eligibility: missing_issuer_contract_or_evidence",
      "payment recovery: missing_payment_recovery_evidence",
      "refund: not_recorded",
      "ERP reconciliation: missing_erp_contract_or_receipt",
      gap("callbackDelivery.replayCount"),
    ]) {
      expect(child.stdout).toContain(line);
    }
    for (const value of [file, ORDER_ID, CANDIDATE_SHA, CAPTURE_REF]) {
      expect(`${child.stdout}\n${child.stderr}`).not.toContain(value);
    }
  }, 120_000);
});

describe("PAX-PAYMENT-CORE-20261009-DEV-2 Stage receipt: newly recorded fields & nullable handling", () => {
  const REFUND_KEY = `pax:refund:${ORDER_ID}`;

  function buildRecordedStageReceipt(): Json {
    const receipt = buildStageReceipt();
    receipt.productOrder.currency = "TWD";
    receipt.callbackDelivery.replayCount = 3;
    receipt.paymentOutcome = {
      status: "completed",
      errorCode: null,
      readbackCount: 0,
      nextOperation: null,
    };
    const refundStep = stepOutcome(receipt, "09_refund_attempt");
    refundStep.refundIdempotencyKey = REFUND_KEY;
    receipt.refund.refundIdempotencyKey = REFUND_KEY;
    return receipt;
  }

  function recordedEdited(edit: (receipt: Json) => void): Json {
    const receipt = buildRecordedStageReceipt();
    edit(receipt);
    return receipt;
  }

  it.each<[target: string, set: (receipt: Json, value: unknown) => void]>([
    ["productOrder.currency", (r, v) => (r.productOrder.currency = v)],
    [
      "callbackDelivery.replayCount",
      (r, v) => (r.callbackDelivery.replayCount = v),
    ],
    ["paymentOutcome.status", (r, v) => (r.paymentOutcome.status = v)],
    [
      "paymentOutcome.readbackCount",
      (r, v) => (r.paymentOutcome.readbackCount = v),
    ],
  ])(
    "moves %s as recorded and lists it when null or undefined",
    (target, set) => {
      const marked = scenarioOf(recordedEdited((r) => set(r, "marker-value")));
      expect(marked).toHaveProperty(target, "marker-value");

      for (const absent of [null, undefined]) {
        const receipt = recordedEdited((r) => set(r, absent));
        const { missingScenarioFields } = convertStageReceipt(
          receipt,
          CANDIDATE_SHA,
        );
        expect(missingScenarioFields).toContain(target);
        expect(load(receipt).items.scenarios.success.codes).toContain(
          gap(target),
        );
      }
    },
  );

  it.each<[field: "errorCode" | "nextOperation", nonNullValue: string]>([
    ["errorCode", "card_declined"],
    ["nextOperation", "readback"],
  ])(
    "distinguishes recorded null from omitted undefined for paymentOutcome.%s",
    (field, nonNullValue) => {
      const target = `paymentOutcome.${field}`;

      const withNull = buildRecordedStageReceipt();
      expect(withNull.paymentOutcome[field]).toBeNull();
      const nullConversion = convertStageReceipt(withNull, CANDIDATE_SHA);
      expect(nullConversion.missingScenarioFields).not.toContain(target);
      expect(
        (nullConversion.bundle.scenarios[0] as unknown as Json).paymentOutcome,
      ).toHaveProperty(field, null);

      const withOmitted = recordedEdited((r) => delete r.paymentOutcome[field]);
      const omittedConversion = convertStageReceipt(withOmitted, CANDIDATE_SHA);
      expect(omittedConversion.missingScenarioFields).toContain(target);
      expect(
        (omittedConversion.bundle.scenarios[0] as unknown as Json)
          .paymentOutcome,
      ).not.toHaveProperty(field);

      const withValue = recordedEdited(
        (r) => (r.paymentOutcome[field] = nonNullValue),
      );
      const valueConversion = convertStageReceipt(withValue, CANDIDATE_SHA);
      expect(valueConversion.missingScenarioFields).not.toContain(target);
      expect(
        (valueConversion.bundle.scenarios[0] as unknown as Json).paymentOutcome,
      ).toHaveProperty(field, nonNullValue);
    },
  );

  it("moves refundRecord only when refundIdempotencyKey and all required fields are recorded", () => {
    const receipt = buildRecordedStageReceipt();
    const converted = convertStageReceipt(receipt, CANDIDATE_SHA);
    expect(converted.missingRefundFields).toEqual([]);
    expect(converted.bundle.refundRecord).toEqual({
      candidateSha: CANDIDATE_SHA,
      orderId: ORDER_ID,
      paymentId: `pax-payment:${ORDER_ID}`,
      controllerEndpoint: REFUND_ENDPOINT,
      refundIdempotencyKey: REFUND_KEY,
      controllerHttpStatus: 201,
      refundReplayHttpStatus: 201,
      dbChargeStatusAfterRefund: "refunded",
      dbBillingStatusAfterRefund: "refunded",
      dbRefundJournalOutcome: "completed",
      providerRefundRef_sha12: sha12("refund-ref"),
      errorCode: null,
      classification: "stage_refund_succeeded_via_product_controller",
    });

    const loaded = load(receipt);
    expect(loaded.items.refund).toBe("stage_refund_receipt_recorded");
    expect(loaded.items).toMatchObject({
      issuerEligibility: "missing_issuer_contract_or_evidence",
      paymentRecovery: "missing_payment_recovery_evidence",
      erpReconciliation: "missing_erp_contract_or_receipt",
    });
    expectNothingAccepted(loaded);

    for (const absent of [null, undefined]) {
      const missingKey = recordedEdited((r) => {
        stepOutcome(r, "09_refund_attempt").refundIdempotencyKey = absent;
        r.refund.refundIdempotencyKey = absent;
      });
      const conv = convertStageReceipt(missingKey, CANDIDATE_SHA);
      expect(conv.bundle.refundRecord).toBeNull();
      expect(conv.missingRefundFields).toContain(
        "refundRecord.refundIdempotencyKey",
      );
    }

    const omittedErrorCode = recordedEdited(
      (r) => delete stepOutcome(r, "09_refund_attempt").errorCode,
    );
    const errConv = convertStageReceipt(omittedErrorCode, CANDIDATE_SHA);
    expect(errConv.bundle.refundRecord).toBeNull();
    expect(errConv.missingRefundFields).toContain("refundRecord.errorCode");
  });

  it("accepts DEV-2 capture receipt fields (CardInfo.Amount,OrderInfo.TradeAmt) without renaming tradeAmt to totalAmount", () => {
    const receipt = recordedEdited((r) => {
      Object.assign(r.calls[0].fields, {
        responseAmountFieldNames: "CardInfo.Amount,OrderInfo.TradeAmt",
        amount: "85",
        tradeAmt: "85",
      });
    });

    const conv = convertStageReceipt(receipt, CANDIDATE_SHA);
    expect(conv.missingScenarioFields).toEqual([]);
    expect(conv.missingRefundFields).toEqual([]);
    const scenario = conv.bundle.scenarios[0] as unknown as Json;
    expect(scenario.calls[0].fields.totalAmount).toBeUndefined();
    expect(scenario.calls[0].fields.tradeAmt).toBe("85");
    expect(scenario.calls[0].fields.amount).toBe("85");
    expect(scenario.calls[0].fields.responseAmountFieldNames).toBe(
      "CardInfo.Amount,OrderInfo.TradeAmt",
    );

    const loaded = load(receipt);
    expect(loaded.rejectionCodes).not.toContain(
      "deidentification_leak_detected",
    );
    expect(loaded.rejectionCodes).not.toContain("ledger_amount_mismatch");
    expect(loaded.missingEvidence).not.toContain(
      gap("calls.08_capture_with_card_id.totalAmount"),
    );
    expect(loaded.items.scenarios.success).toEqual({
      status: "correlated_offline",
      codes: [],
    });
    expect(loaded.items.refund).toBe("stage_refund_receipt_recorded");
    expectNothingAccepted(loaded);
  });

  it("accepts OrderInfo.TradeAmt alone as the capture response amount", () => {
    const receipt = recordedEdited((r) => {
      Object.assign(r.calls[0].fields, {
        responseAmountFieldNames: "OrderInfo.TradeAmt",
        tradeAmt: "85",
      });
    });

    const conv = convertStageReceipt(receipt, CANDIDATE_SHA);
    expect(conv.missingScenarioFields).toEqual([]);
    expect(conv.missingRefundFields).toEqual([]);
    const loaded = load(receipt);
    expect(loaded.rejectionCodes).not.toContain("ledger_amount_mismatch");
    expect(loaded.items.scenarios.success).toEqual({
      status: "correlated_offline",
      codes: [],
    });
    expectNothingAccepted(loaded);
  });

  it.each<[label: string, fields: Record<string, unknown>]>([
    [
      "OrderInfo.TradeAmt mismatched",
      {
        responseAmountFieldNames: "OrderInfo.TradeAmt",
        tradeAmt: "99",
      },
    ],
    [
      "CardInfo.Amount and OrderInfo.TradeAmt both mismatched",
      {
        responseAmountFieldNames: "CardInfo.Amount,OrderInfo.TradeAmt",
        tradeAmt: "99",
        amount: "99",
      },
    ],
  ])("rejects mismatched capture amount: %s", (_label, fields) => {
    const receipt = recordedEdited((r) => {
      Object.assign(r.calls[0].fields, fields);
    });
    const conv = convertStageReceipt(receipt, CANDIDATE_SHA);
    expect(conv.missingScenarioFields).toEqual([]);
    const loaded = load(receipt);
    expect(loaded.items.scenarios.success.status).toBe("rejected");
    expect(loaded.items.scenarios.success.codes).toContain(
      "ledger_amount_mismatch",
    );
    expectNothingAccepted(loaded);
  });

  it.each<[label: string, fields: Record<string, unknown>]>([
    [
      "tradeAmt vs amount conflict",
      {
        responseAmountFieldNames: "CardInfo.Amount,OrderInfo.TradeAmt",
        tradeAmt: "85",
        amount: "99",
      },
    ],
    [
      "totalAmount vs tradeAmt conflict",
      {
        responseAmountFieldNames: "OrderInfo.TotalAmount,OrderInfo.TradeAmt",
        totalAmount: "85",
        tradeAmt: "99",
      },
    ],
    [
      "totalAmount vs amount conflict",
      {
        responseAmountFieldNames: "CardInfo.Amount,OrderInfo.TotalAmount",
        totalAmount: "85",
        amount: "99",
      },
    ],
  ])("rejects contradictory capture amount fields: %s", (_label, fields) => {
    const receipt = recordedEdited((r) => {
      Object.assign(r.calls[0].fields, fields);
    });
    const conv = convertStageReceipt(receipt, CANDIDATE_SHA);
    expect(conv.missingScenarioFields).toEqual([]);
    const loaded = load(receipt);
    expect(loaded.items.scenarios.success.status).toBe("rejected");
    expect(loaded.items.scenarios.success.codes).toContain(
      "ledger_amount_mismatch",
    );
    expectNothingAccepted(loaded);
  });

  it.each<[label: string, fields: Record<string, unknown>]>([
    [
      "tradeAmt decimal 85.5",
      { responseAmountFieldNames: "OrderInfo.TradeAmt", tradeAmt: "85.5" },
    ],
    [
      "tradeAmt text 85元",
      { responseAmountFieldNames: "OrderInfo.TradeAmt", tradeAmt: "85元" },
    ],
    [
      "tradeAmt text abc",
      { responseAmountFieldNames: "OrderInfo.TradeAmt", tradeAmt: "abc" },
    ],
    [
      "tradeAmt empty string",
      { responseAmountFieldNames: "OrderInfo.TradeAmt", tradeAmt: "" },
    ],
    [
      "amount decimal 85.5 alongside valid tradeAmt",
      {
        responseAmountFieldNames: "CardInfo.Amount,OrderInfo.TradeAmt",
        tradeAmt: "85",
        amount: "85.5",
      },
    ],
    [
      "amount text abc alongside valid tradeAmt",
      {
        responseAmountFieldNames: "CardInfo.Amount,OrderInfo.TradeAmt",
        tradeAmt: "85",
        amount: "abc",
      },
    ],
  ])("rejects decimal or non-numeric capture amount: %s", (_label, fields) => {
    const receipt = recordedEdited((r) => {
      Object.assign(r.calls[0].fields, fields);
    });
    const loaded = load(receipt);
    expect(loaded.items.scenarios.success.status).toBe("rejected");
    expect(loaded.items.scenarios.success.codes).toContain(
      "ledger_amount_mismatch",
    );
    expectNothingAccepted(loaded);
  });

  it.each<[label: string, responseAmountFieldNames: unknown]>([
    ["undefined", undefined],
    ["none", "none"],
    ["CardInfo.Amount only", "CardInfo.Amount"],
    ["Other.TradeAmt", "Other.TradeAmt"],
    ["duplicate TradeAmt paths", "TradeAmt,OrderInfo.TradeAmt"],
  ])(
    "rejects tradeAmt without unique OrderInfo.TradeAmt provenance (%s)",
    (_label, responseAmountFieldNames) => {
      const receipt = recordedEdited((r) => {
        r.calls[0].fields.tradeAmt = "85";
        if (responseAmountFieldNames !== undefined) {
          r.calls[0].fields.responseAmountFieldNames = responseAmountFieldNames;
        }
      });
      const conv = convertStageReceipt(receipt, CANDIDATE_SHA);
      expect(conv.missingScenarioFields).toContain(
        "calls.08_capture_with_card_id.totalAmount",
      );
      const loaded = load(receipt);
      expect(loaded.items.scenarios.success.status).toBe("rejected");
      expect(loaded.items.scenarios.success.codes).toContain(
        "ledger_amount_mismatch",
      );
      expect(loaded.items.scenarios.success.codes).toContain(
        gap("calls.08_capture_with_card_id.totalAmount"),
      );
      expectNothingAccepted(loaded);
    },
  );

  it.each<[label: string, responseAmountFieldNames: unknown]>([
    ["CardInfo.Amount", "CardInfo.Amount"],
    [
      "ambiguous CardInfo.Amount,OrderInfo.Amount",
      "CardInfo.Amount,OrderInfo.Amount",
    ],
    ["undefined", undefined],
  ])(
    "rejects capture call with only amount (%s)",
    (_label, responseAmountFieldNames) => {
      const receipt = recordedEdited((r) => {
        r.calls[0].fields.amount = "85";
        if (responseAmountFieldNames !== undefined) {
          r.calls[0].fields.responseAmountFieldNames = responseAmountFieldNames;
        }
      });
      const conv = convertStageReceipt(receipt, CANDIDATE_SHA);
      expect(conv.missingScenarioFields).toContain(
        "calls.08_capture_with_card_id.totalAmount",
      );
      const loaded = load(receipt);
      expect(loaded.items.scenarios.success.status).toBe("rejected");
      expect(loaded.items.scenarios.success.codes).toContain(
        "ledger_amount_mismatch",
      );
      expect(loaded.items.scenarios.success.codes).toContain(
        gap("calls.08_capture_with_card_id.totalAmount"),
      );
      expectNothingAccepted(loaded);
    },
  );

  it("ignores ambiguous Amount when OrderInfo.TradeAmt uniquely verifies the capture amount", () => {
    const receipt = recordedEdited((r) => {
      Object.assign(r.calls[0].fields, {
        responseAmountFieldNames:
          "CardInfo.Amount,OrderInfo.Amount,OrderInfo.TradeAmt",
        tradeAmt: "85",
        amount: "99",
      });
    });
    const conv = convertStageReceipt(receipt, CANDIDATE_SHA);
    expect(conv.missingScenarioFields).toEqual([]);
    const loaded = load(receipt);
    expect(loaded.items.scenarios.success).toEqual({
      status: "correlated_offline",
      codes: [],
    });
    expectNothingAccepted(loaded);
  });

  it("correlates success and refund with zero missing fields once all recorded fields and totalAmount exist", () => {
    for (const withFieldNames of [true, false]) {
      const receipt = recordedEdited((r) => {
        r.calls[0].fields.totalAmount = "85";
        if (withFieldNames) {
          r.calls[0].fields.responseAmountFieldNames = "OrderInfo.TotalAmount";
        }
      });
      const conv = convertStageReceipt(receipt, CANDIDATE_SHA);
      expect(conv.missingScenarioFields).toEqual([]);
      expect(conv.missingRefundFields).toEqual([]);

      const report = evaluateSrLiveFinanceEvidence(conv.bundle, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(report.scenarioResults.success).toMatchObject({
        valid: true,
        rejectionCodes: [],
      });
      expect(report.refundClassification.category).toBe(
        "stage_refund_receipt_recorded",
      );
      expect(report.liveAcceptancePassed).toBe(false);
    }
  });
});
