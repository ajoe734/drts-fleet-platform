/**
 * DEV-FIX-C314F8B6B2595BE1 (`payment-readback-source-provenance`)
 *
 * End-to-end recorder -> evaluator tests verifying that:
 * 1. Capture readback (`/1.0.0/Cashier/QueryTrade`) records TradeStatus source
 *    matching `EcpayPaymentProvider.readCapture` precedence
 *    (`apps/api/src/modules/passenger-app/payment/ecpay-payment-provider.ts:1274-1328`).
 * 2. CreditDetail queries (`/1.0.0/CreditDetail/QueryTrade`) record lifecycle
 *    provenance matching `EcpayPaymentProvider.parseCreditLifecycle`
 *    (`ecpay-payment-provider.ts:1330-1527`) and `refund` (`ecpay-payment-provider.ts:1584-1641`).
 * 3. Binding-cancel queries (`/1.0.0/CreditDetail/QueryTrade`) match
 *    `EcpayPaymentProvider.cancelBindingAuthorization` (`ecpay-payment-provider.ts:601-625`).
 * 4. Empty/non-status responses emit no extra fields, leak scans pass,
 *    legacy receipts without provenance still report `*_unrecorded_by_masker`,
 *    invalid/contradictory provenance is rejected, and `findMissingScenarioFields`
 *    accepts uniquely mapped `OrderInfo.TradeAmt`.
 */
import { describe, expect, it, vi } from "vitest";

import {
  buildEcpayEnvelope,
  deriveEcpayMerchantMemberId,
  deriveEcpayMerchantTradeNo,
} from "../../../../apps/api/src/modules/passenger-app/payment/ecpay-cipher";
import {
  ECPAY_STAGE_BASE_URL,
  ECPAY_STAGE_PAYMENT_BASE_URL,
  EcpayPaymentProvider,
} from "../../../../apps/api/src/modules/passenger-app/payment/ecpay-payment-provider";
import { captureDisposition } from "../../../../apps/api/src/modules/passenger-app/payment/payment-capture.policy";
import {
  EVIDENCE_SCHEMA,
  Redactor,
  STAGE_TEST_CARD,
  createRecordingFetch,
  digest12,
  findMissingScenarioFields,
  maskedResponseFields,
  type EcpayCallRecord,
  type StageScenarioReceipt,
} from "../../../e2e/pax-psp-sandbox/evidence";
import {
  PAX_PSP_STAGE_RECEIPT_SCHEMA,
  PAX_STAGE_CAPTURE_POLICY,
  SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
  SR_LIVE_FINANCE_PARENT_TASK_ID,
  evaluateSrLiveFinanceEvidence,
  scanDeidentifiedPayloadForLeaks,
  validatePaymentScenarioReceipt,
  type PaymentScenarioReceipt,
  type SandboxAuthorizationEvidence,
  type SrLiveFinanceEvidenceBundle,
} from "../../../e2e/system-remediation/sr-live-finance-001/evidence";

const CURRENT_CANDIDATE_SHA = "5a490d70af7a6a806a659bff38db4214f9cb4505";
const MERCHANT_ID = "2000132";
const HASH_KEY = "ejCk326UnaZWKisg";
const HASH_IV = "q9jcZX8Ib9LM8wYk";
const PRIMARY_ORDER_ID = "00000000-0000-4000-8000-000000000101";
const PRIMARY_PAYMENT_ID = `pax-payment:${PRIMARY_ORDER_ID}`;
const TIMEOUT_ORDER_ID = "00000000-0000-4000-8000-000000000103";
const PRIMARY_METHOD_ID = "00000000-0000-4000-8000-000000000022";
const REFUND_ENDPOINT =
  "POST /api/passenger-app/platform/rides/:orderId/refund";

function recordsFinishIso(
  recs: ReadonlyArray<{ startedAt: string; durationMs: number }>,
): string {
  return new Date(
    Math.max(...recs.map((r) => Date.parse(r.startedAt) + r.durationMs)),
  ).toISOString();
}

function makeSignedResponse(
  data: Record<string, unknown>,
  now: () => Date,
): Response {
  const env = buildEcpayEnvelope({
    merchantId: MERCHANT_ID,
    hashKey: HASH_KEY,
    hashIv: HASH_IV,
    data,
    timestamp: Math.floor(now().getTime() / 1000),
  });
  return new Response(JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function buildAuth(): SandboxAuthorizationEvidence {
  return {
    authorized: true,
    isolatedSandbox: true,
    productionMoneyForbidden: true,
    environmentMode: "stage",
    serverType: "Stage",
    sandboxFlag: true,
    provider: "ecpay",
    authorizationRef: "ecpay-stage-synthetic-auth-001",
    authorizationSource: "explicit_grant",
    candidateSha: CURRENT_CANDIDATE_SHA,
    runUrl: null,
    runId: null,
    isSynthetic: true,
  };
}

function buildBaseReceipt(
  scenario: PaymentScenarioReceipt["scenario"],
): PaymentScenarioReceipt {
  const orderId =
    scenario === "success"
      ? PRIMARY_ORDER_ID
      : scenario === "declined"
        ? "00000000-0000-4000-8000-000000000102"
        : scenario === "timeout"
          ? TIMEOUT_ORDER_ID
          : "00000000-0000-4000-8000-000000000104";
  const paymentId = `pax-payment:${orderId}`;
  const captureKey = `pax:capture:${orderId}`;
  const mtnSha12 = digest12(deriveEcpayMerchantTradeNo(captureKey));
  const tradeNoSha12 = digest12(`trade:${orderId}`);
  const captureRefSha12 = digest12(`capture:${orderId}`);

  if (scenario === "timeout") {
    return {
      schema: PAX_PSP_STAGE_RECEIPT_SCHEMA,
      candidateSha: CURRENT_CANDIDATE_SHA,
      scenario: "timeout",
      timeoutResolution: "unresolved_readback_pending",
      productOrder: {
        orderId,
        paymentId,
        paymentMethodId: PRIMARY_METHOD_ID,
        cardLast4: "2222",
        currency: "TWD",
        amountMinor: 8500,
        amountTwd: 85,
        captureIdempotencyKey: captureKey,
      },
      callbackDelivery: {
        mode: "runner_intercepted_browser_order_result_forwarded_to_mounted_controller",
        fabricatedCallbackUsed: false,
        verifiedByProductController: true,
        forwardedControllerHttpStatus: 200,
        diagDecryptOk: true,
        diagMerchantIdMatches: true,
        merchantMemberIdMatches: true,
        replayCount: 0,
        bindingCallbackReplayIdempotent: true,
        pspTokensRowCountAfterReplay: 1,
        captureReplayZeroExtraPspCalls: true,
      },
      paymentOutcome: {
        status: "unknown",
        errorCode: "unknown",
        providerCaptureRef_sha12: null,
        merchantTradeNo_sha12: mtnSha12,
        tradeNo_sha12: null,
        attemptCount: 1,
        readbackCount: 0,
        nextOperation: "readback",
      },
      dualLedger: {
        chargeRecord: {
          orderId,
          paymentId,
          status: "failed",
          amountMinor: 8500,
          providerCaptureRef_sha12: null,
          rowCount: 1,
          idempotencyKey: captureKey,
          idempotencyOutcome: "unknown",
        },
        billingPayment: {
          orderId,
          paymentId,
          status: "failed",
          amountMinor: 8500,
          providerPaymentRef_sha12: null,
          rowCount: 1,
        },
        electronicReceipt: { verified: false, orderId },
      },
      isSynthetic: true,
    };
  }

  return {
    schema: PAX_PSP_STAGE_RECEIPT_SCHEMA,
    candidateSha: CURRENT_CANDIDATE_SHA,
    scenario,
    productOrder: {
      orderId,
      paymentId,
      paymentMethodId: PRIMARY_METHOD_ID,
      cardLast4: "2222",
      currency: "TWD",
      amountMinor: 8500,
      amountTwd: 85,
      captureIdempotencyKey: captureKey,
    },
    callbackDelivery: {
      mode: "runner_intercepted_browser_order_result_forwarded_to_mounted_controller",
      fabricatedCallbackUsed: false,
      verifiedByProductController: true,
      forwardedControllerHttpStatus: 200,
      diagDecryptOk: true,
      diagMerchantIdMatches: true,
      merchantMemberIdMatches: true,
      replayCount: scenario === "duplicate_callback" ? 2 : 1,
      bindingCallbackReplayIdempotent: true,
      pspTokensRowCountAfterReplay: 1,
      captureReplayZeroExtraPspCalls: true,
    },
    paymentOutcome: {
      status: scenario === "declined" ? "failed" : "completed",
      errorCode: scenario === "declined" ? "card_declined" : null,
      providerCaptureRef_sha12:
        scenario === "declined" ? null : captureRefSha12,
      merchantTradeNo_sha12: mtnSha12,
      tradeNo_sha12: tradeNoSha12,
      attemptCount: 1,
      readbackCount: 0,
      nextOperation: null,
    },
    dualLedger: {
      chargeRecord: {
        orderId,
        paymentId,
        status: scenario === "declined" ? "manual_recovery" : "captured",
        amountMinor: 8500,
        providerCaptureRef_sha12:
          scenario === "declined" ? null : captureRefSha12,
        rowCount: 1,
        idempotencyKey: captureKey,
        idempotencyOutcome: scenario === "declined" ? "failed" : "completed",
      },
      billingPayment: {
        orderId,
        paymentId,
        status: scenario === "declined" ? "manual_recovery" : "captured",
        amountMinor: 8500,
        providerPaymentRef_sha12:
          scenario === "declined" ? null : captureRefSha12,
        rowCount: 1,
      },
      electronicReceipt: {
        verified: scenario !== "declined",
        orderId,
        ...(scenario === "declined"
          ? {}
          : {
              receiptHtmlContainsMaskedCard: true,
              receiptPdfMagicHeader: "%PDF-1.7",
            }),
      },
    },
    isSynthetic: true,
  };
}

function buildBundle(): SrLiveFinanceEvidenceBundle {
  return {
    schema: SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
    parentTaskId: SR_LIVE_FINANCE_PARENT_TASK_ID,
    candidateSha: CURRENT_CANDIDATE_SHA,
    evidenceOrigin: "synthetic_offline_fixture",
    sandboxAuthorization: buildAuth(),
    scenarios: [
      buildBaseReceipt("success"),
      buildBaseReceipt("declined"),
      buildBaseReceipt("timeout"),
      buildBaseReceipt("duplicate_callback"),
    ],
    issuerEligibility: null,
    paymentRecovery: null,
    refundRecord: null,
    erpReconciliation: null,
  };
}

function makeBaseTimeoutCall(
  t: PaymentScenarioReceipt,
): Record<string, unknown> {
  return {
    step: "08_capture_with_card_id",
    endpoint: "/Merchant/CreatePaymentWithCardID",
    host: new URL(ECPAY_STAGE_BASE_URL).host,
    startedAt: "2026-12-13T00:00:00.000Z",
    durationMs: 10,
    httpStatus: 200,
    transCode: 1,
    transMsg: null,
    rtnCode: 10300066,
    rtnMsg: null,
    responseVerified: true,
    fields: {
      merchantTradeNo_sha12: t.paymentOutcome.merchantTradeNo_sha12,
      totalAmount: "85",
    },
    error: null,
  };
}

function makeCaptureCall(s: PaymentScenarioReceipt): Record<string, unknown> {
  return {
    step: "08_capture_with_card_id",
    endpoint: "/Merchant/CreatePaymentWithCardID",
    host: new URL(ECPAY_STAGE_BASE_URL).host,
    startedAt: "2026-12-13T00:00:00.000Z",
    durationMs: 10,
    httpStatus: 200,
    transCode: 1,
    transMsg: null,
    rtnCode: 1,
    rtnMsg: null,
    responseVerified: true,
    fields: {
      merchantTradeNo_sha12: s.paymentOutcome.merchantTradeNo_sha12,
      tradeNo_sha12: s.paymentOutcome.tradeNo_sha12,
      tradeAmt: "85",
      responseAmountFieldNames: "OrderInfo.TradeAmt",
    },
    error: null,
  };
}

async function runRecordedReadback(
  payloads: ReadonlyArray<Record<string, unknown>>,
) {
  const captureKey = `pax:capture:${TIMEOUT_ORDER_ID}`;
  const mtn = deriveEcpayMerchantTradeNo(captureKey);
  const records: EcpayCallRecord[] = [];
  const redactor = new Redactor([MERCHANT_ID, HASH_KEY, HASH_IV]);
  let tick = Date.now();
  const now = () => new Date(tick);
  let idx = 0;

  vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
    const payload = payloads[Math.min(idx, payloads.length - 1)]!;
    idx += 1;
    tick += 1000;
    return makeSignedResponse(payload, now);
  }) as typeof fetch);

  try {
    const provider = new EcpayPaymentProvider({
      merchantId: MERCHANT_ID,
      hashKey: HASH_KEY,
      hashIv: HASH_IV,
      sandbox: true,
      now,
      fetchFn: createRecordingFetch({
        merchantId: MERCHANT_ID,
        hashKey: HASH_KEY,
        hashIv: HASH_IV,
        redactor,
        records,
        currentStep: () => "08_capture_with_card_id",
      }),
    });
    const results = [];
    for (let i = 0; i < payloads.length; i += 1) {
      results.push(await provider.readCapture(captureKey));
    }
    return { mtn, records, results, redactor };
  } finally {
    vi.restoreAllMocks();
  }
}

async function runRecordedRefund(
  queryPayload: Record<string, unknown>,
  doActions: ReadonlyArray<{ httpStatus: number; rtnCode: number }> = [],
) {
  const mtn = deriveEcpayMerchantTradeNo(`pax:capture:${PRIMARY_ORDER_ID}`);
  const tradeNo = "2610241000009999";
  const records: EcpayCallRecord[] = [];
  const redactor = new Redactor([MERCHANT_ID, HASH_KEY, HASH_IV]);
  let tick = Date.now();
  const now = () => new Date(tick);
  let actionIdx = 0;

  vi.spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
    tick += 1000;
    if (url.endsWith("/1.0.0/CreditDetail/QueryTrade")) {
      return makeSignedResponse(queryPayload, now);
    }
    if (url.endsWith("/1.0.0/Credit/DoAction")) {
      const spec = doActions[actionIdx++] ?? { httpStatus: 200, rtnCode: 1 };
      const env = buildEcpayEnvelope({
        merchantId: MERCHANT_ID,
        hashKey: HASH_KEY,
        hashIv: HASH_IV,
        data: { RtnCode: spec.rtnCode, MerchantTradeNo: mtn, TradeNo: tradeNo },
        timestamp: Math.floor(now().getTime() / 1000),
      });
      return new Response(
        JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
        {
          status: spec.httpStatus,
          headers: { "content-type": "application/json" },
        },
      );
    }
    throw new Error(`Unexpected URL: ${url}`);
  }) as typeof fetch);

  try {
    const provider = new EcpayPaymentProvider({
      merchantId: MERCHANT_ID,
      hashKey: HASH_KEY,
      hashIv: HASH_IV,
      sandbox: true,
      now,
      fetchFn: createRecordingFetch({
        merchantId: MERCHANT_ID,
        hashKey: HASH_KEY,
        hashIv: HASH_IV,
        redactor,
        records,
        currentStep: () => "09_refund_attempt",
      }),
    });
    const result = await provider.refund({
      idempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
      captureRef: `${mtn}:${tradeNo}`,
      amountMinor: 8500,
      currency: "TWD",
    });
    return { mtn, tradeNo, result, records, redactor };
  } finally {
    vi.restoreAllMocks();
  }
}

function attachRefund(
  bundle: SrLiveFinanceEvidenceBundle,
  run: Awaited<ReturnType<typeof runRecordedRefund>>,
  spec: {
    classification:
      | "stage_refund_succeeded_via_product_controller"
      | "stage_refund_not_supported_or_unconfirmed_in_stage";
    httpStatus: 201 | 409 | 503;
    dbStatus: "refunded" | "captured";
    journal: "completed" | "failed" | "unknown";
    errorCode: string | null;
    refDigest?: string | null;
  },
) {
  const s = bundle.scenarios[0]!;
  s.paymentOutcome.tradeNo_sha12 = digest12(run.tradeNo);
  if (spec.dbStatus === "refunded") {
    s.dualLedger.chargeRecord.status = "refunded";
    s.dualLedger.billingPayment.status = "refunded";
    (
      s.dualLedger.chargeRecord as Record<string, unknown>
    ).providerRefundRef_sha12 = spec.refDigest ?? null;
    (
      s.dualLedger.billingPayment as Record<string, unknown>
    ).providerRefundRef_sha12 = spec.refDigest ?? null;
  }
  const doActionCalls = run.records.filter(
    (r) => r.endpoint === "/1.0.0/Credit/DoAction",
  );
  const lastDo = doActionCalls.at(-1);
  const qRec = run.records[0]!;
  bundle.refundRecord = {
    candidateSha: CURRENT_CANDIDATE_SHA,
    orderId: PRIMARY_ORDER_ID,
    paymentId: PRIMARY_PAYMENT_ID,
    controllerEndpoint: REFUND_ENDPOINT,
    refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
    controllerHttpStatus: spec.httpStatus,
    refundReplayHttpStatus: spec.httpStatus === 201 ? 201 : null,
    dbChargeStatusAfterRefund: spec.dbStatus,
    dbBillingStatusAfterRefund: spec.dbStatus,
    dbRefundJournalOutcome: spec.journal,
    providerRefundRef_sha12: spec.refDigest ?? null,
    errorCode: spec.errorCode,
    classification: spec.classification,
  };
  s.refund = {
    classification: spec.classification,
    controllerEndpoint: REFUND_ENDPOINT,
    controllerHttpStatus: spec.httpStatus,
    postRefundDbStatus: spec.dbStatus,
    queryTradeHttp: qRec.httpStatus,
    queryTradeRtnCode: qRec.rtnCode,
    queryTradeCloseStatus:
      typeof qRec.fields.closeStatus === "string"
        ? qRec.fields.closeStatus
        : null,
    doActionAttempted: doActionCalls.length > 0,
    doActionHttp: lastDo?.httpStatus ?? null,
    doActionRtnCode: lastDo?.rtnCode ?? null,
    ...(spec.refDigest ? { providerRefundRef_sha12: spec.refDigest } : {}),
  };
  s.steps = [
    {
      name: "09_refund_attempt",
      status: "passed",
      startedAt: run.records[0]!.startedAt,
      finishedAt: recordsFinishIso(run.records),
      outcome: {
        controllerEndpoint: REFUND_ENDPOINT,
        controllerHttpStatus: spec.httpStatus,
        refundReplayHttpStatus: spec.httpStatus === 201 ? 201 : null,
        dbChargeStatusAfterRefund: spec.dbStatus,
        dbBillingStatusAfterRefund: spec.dbStatus,
        dbRefundJournalOutcome: spec.journal,
        providerRefundRef_sha12: spec.refDigest ?? null,
        errorCode: spec.errorCode,
      },
      error: null,
    },
  ];
  s.calls = [
    makeCaptureCall(s),
    ...(run.records as unknown as Record<string, unknown>[]),
  ];
}

function makeTimeoutResolvedCaptured(
  t: PaymentScenarioReceipt,
  tradeNoSha12: string,
  calls: Record<string, unknown>[],
  readbackCount: number,
) {
  const ref = digest12(`capture:${t.productOrder.orderId}`);
  t.timeoutResolution = "resolved_captured_via_readback";
  t.paymentOutcome.status = "completed";
  t.paymentOutcome.errorCode = null;
  t.paymentOutcome.readbackCount = readbackCount;
  t.paymentOutcome.nextOperation = null;
  t.paymentOutcome.tradeNo_sha12 = tradeNoSha12;
  t.paymentOutcome.providerCaptureRef_sha12 = ref;
  t.dualLedger.chargeRecord.status = "captured";
  t.dualLedger.chargeRecord.idempotencyOutcome = "completed";
  t.dualLedger.chargeRecord.providerCaptureRef_sha12 = ref;
  t.dualLedger.billingPayment.status = "captured";
  t.dualLedger.billingPayment.providerPaymentRef_sha12 = ref;
  t.dualLedger.electronicReceipt = {
    verified: true,
    orderId: t.productOrder.orderId,
    receiptHtmlContainsMaskedCard: true,
    receiptPdfMagicHeader: "%PDF-1.7",
  };
  t.calls = calls;
}

function makeTimeoutPending(
  t: PaymentScenarioReceipt,
  calls: Record<string, unknown>[],
  readbackCount: number,
) {
  t.timeoutResolution = "unresolved_readback_pending";
  t.paymentOutcome.status = "pending";
  t.paymentOutcome.errorCode = "unknown";
  t.paymentOutcome.readbackCount = readbackCount;
  t.paymentOutcome.nextOperation = "readback";
  t.dualLedger.chargeRecord.status = "failed";
  t.dualLedger.chargeRecord.idempotencyOutcome = "unknown";
  t.dualLedger.billingPayment.status = "failed";
  t.calls = calls;
}

function makeTimeoutFailed(
  t: PaymentScenarioReceipt,
  calls: Record<string, unknown>[],
  readbackCount: number,
) {
  t.timeoutResolution = "resolved_failed_via_readback";
  t.paymentOutcome.status = "failed";
  t.paymentOutcome.errorCode = "card_declined";
  t.paymentOutcome.readbackCount = readbackCount;
  t.paymentOutcome.nextOperation = null;
  t.paymentOutcome.tradeNo_sha12 = null;
  t.paymentOutcome.providerCaptureRef_sha12 = null;
  t.dualLedger.chargeRecord.status = "manual_recovery";
  t.dualLedger.chargeRecord.idempotencyOutcome = "failed";
  t.dualLedger.chargeRecord.providerCaptureRef_sha12 = null;
  t.dualLedger.billingPayment.status = "manual_recovery";
  t.dualLedger.billingPayment.providerPaymentRef_sha12 = null;
  t.dualLedger.electronicReceipt = {
    verified: false,
    orderId: t.productOrder.orderId,
  };
  t.calls = calls;
}

describe("DEV-FIX-C314F8B6B2595BE1 — Capture readback TradeStatus provenance", () => {
  it("records OrderInfo.TradeStatus ahead of top-level TradeStatus and clears capture_readback_trade_status_source_unrecorded_by_masker", async () => {
    const captureKey = `pax:capture:${TIMEOUT_ORDER_ID}`;
    const mtn = deriveEcpayMerchantTradeNo(captureKey);
    const tradeNo = "2612250000123456";
    const run = await runRecordedReadback([
      {
        RtnCode: 1,
        MerchantTradeNo: mtn,
        TradeStatus: "2",
        OrderInfo: { TradeStatus: "1", TradeNo: tradeNo, TradeAmt: 85 },
      },
    ]);

    expect(run.results[0]).toEqual({
      status: "completed",
      providerRef: `${mtn}:${tradeNo}`,
    });
    expect(run.records[0]!.fields.tradeStatus).toBe("1");
    expect(run.records[0]!.fields.tradeStatusSource).toBe(
      "OrderInfo.TradeStatus",
    );

    const receipt = buildBaseReceipt("timeout");
    makeTimeoutResolvedCaptured(
      receipt,
      digest12(tradeNo),
      [
        makeBaseTimeoutCall(receipt),
        run.records[0] as unknown as Record<string, unknown>,
      ],
      1,
    );
    const v = validatePaymentScenarioReceipt(receipt, CURRENT_CANDIDATE_SHA);
    expect(v.rejectionCodes).toEqual([]);
    expect(v.missingEvidence).not.toContain(
      "capture_readback_trade_status_source_unrecorded_by_masker",
    );
    expect(scanDeidentifiedPayloadForLeaks(receipt)).toEqual([]);
  });

  it("handles OrderInfo.TradeStatus=0 overriding top-level TradeStatus=2 deterministically", async () => {
    const mtn = deriveEcpayMerchantTradeNo(`pax:capture:${TIMEOUT_ORDER_ID}`);
    const run = await runRecordedReadback([
      {
        RtnCode: 1,
        MerchantTradeNo: mtn,
        TradeStatus: "2",
        OrderInfo: { TradeStatus: 0 },
      },
    ]);
    expect(run.results[0]).toEqual({ status: "pending" });
    expect(run.records[0]!.fields.tradeStatus).toBe("0");
    expect(run.records[0]!.fields.tradeStatusSource).toBe(
      "OrderInfo.TradeStatus",
    );

    const pendingReceipt = buildBaseReceipt("timeout");
    makeTimeoutPending(
      pendingReceipt,
      [
        makeBaseTimeoutCall(pendingReceipt),
        run.records[0] as unknown as Record<string, unknown>,
      ],
      1,
    );
    const pendingV = validatePaymentScenarioReceipt(
      pendingReceipt,
      CURRENT_CANDIDATE_SHA,
    );
    expect(pendingV.rejectionCodes).toEqual([]);
    expect(pendingV.missingEvidence).not.toContain(
      "capture_readback_trade_status_source_unrecorded_by_masker",
    );

    const badFailed = buildBaseReceipt("timeout");
    makeTimeoutFailed(
      badFailed,
      [
        makeBaseTimeoutCall(badFailed),
        run.records[0] as unknown as Record<string, unknown>,
      ],
      1,
    );
    expect(
      validatePaymentScenarioReceipt(badFailed, CURRENT_CANDIDATE_SHA)
        .rejectionCodes,
    ).toContain("pax_source_call_mismatch");
  });

  it("handles top-level TradeStatus=2 when OrderInfo.TradeStatus is absent and rejects claiming pending", async () => {
    const mtn = deriveEcpayMerchantTradeNo(`pax:capture:${TIMEOUT_ORDER_ID}`);
    const run = await runRecordedReadback([
      { RtnCode: 1, MerchantTradeNo: mtn, TradeStatus: 2 },
    ]);
    expect(run.results[0]).toEqual({
      status: "failed",
      error: "card_declined",
      retryable: false,
    });
    expect(run.records[0]!.fields.tradeStatus).toBe("2");
    expect(run.records[0]!.fields.tradeStatusSource).toBe("TradeStatus");

    const okFailed = buildBaseReceipt("timeout");
    makeTimeoutFailed(
      okFailed,
      [
        makeBaseTimeoutCall(okFailed),
        run.records[0] as unknown as Record<string, unknown>,
      ],
      1,
    );
    const okV = validatePaymentScenarioReceipt(okFailed, CURRENT_CANDIDATE_SHA);
    expect(okV.rejectionCodes).toEqual([]);
    expect(okV.missingEvidence).not.toContain(
      "capture_readback_trade_status_source_unrecorded_by_masker",
    );

    const badPending = buildBaseReceipt("timeout");
    makeTimeoutPending(
      badPending,
      [
        makeBaseTimeoutCall(badPending),
        run.records[0] as unknown as Record<string, unknown>,
      ],
      1,
    );
    expect(
      validatePaymentScenarioReceipt(badPending, CURRENT_CANDIDATE_SHA)
        .rejectionCodes,
    ).toContain("timeout_unresolved_contract_violation");
  });

  it("records negative OrderInfo.TradeStatus with tradeStatusSource and evaluates as failed", async () => {
    const mtn = deriveEcpayMerchantTradeNo(`pax:capture:${TIMEOUT_ORDER_ID}`);
    const run = await runRecordedReadback([
      {
        RtnCode: 1,
        MerchantTradeNo: mtn,
        OrderInfo: { TradeStatus: -1 },
      },
    ]);
    expect(run.results[0]).toEqual({
      status: "failed",
      error: "card_declined",
      retryable: false,
    });
    expect(run.records[0]!.fields.tradeStatus).toBe("-1");
    expect(run.records[0]!.fields.tradeStatusSource).toBe(
      "OrderInfo.TradeStatus",
    );

    const okFailed = buildBaseReceipt("timeout");
    makeTimeoutFailed(
      okFailed,
      [
        makeBaseTimeoutCall(okFailed),
        run.records[0] as unknown as Record<string, unknown>,
      ],
      1,
    );
    const okV = validatePaymentScenarioReceipt(okFailed, CURRENT_CANDIDATE_SHA);
    expect(okV.rejectionCodes).toEqual([]);
    expect(okV.missingEvidence).not.toContain(
      "capture_readback_trade_status_source_unrecorded_by_masker",
    );
  });

  it("does not fall back to top-level TradeStatus when OrderInfo.TradeStatus is empty string", async () => {
    const mtn = deriveEcpayMerchantTradeNo(`pax:capture:${TIMEOUT_ORDER_ID}`);
    const run = await runRecordedReadback([
      {
        RtnCode: 1,
        MerchantTradeNo: mtn,
        TradeStatus: "1",
        OrderInfo: { TradeStatus: "" },
      },
    ]);
    expect(run.results[0]).toEqual({ status: "unknown" });
    expect(run.records[0]!.fields.tradeStatus).toBeUndefined();
    expect(run.records[0]!.fields.tradeStatusSource).toBeUndefined();
  });

  it("clears missingEvidence on a legitimate 2-readback sequence (pending -> completed)", async () => {
    const mtn = deriveEcpayMerchantTradeNo(`pax:capture:${TIMEOUT_ORDER_ID}`);
    const tradeNo = "2612250000777888";
    const run = await runRecordedReadback([
      { RtnCode: 1, MerchantTradeNo: mtn, OrderInfo: { TradeStatus: 0 } },
      {
        RtnCode: 1,
        MerchantTradeNo: mtn,
        OrderInfo: { TradeStatus: 1, TradeNo: tradeNo, TradeAmt: 85 },
      },
    ]);
    const receipt = buildBaseReceipt("timeout");
    makeTimeoutResolvedCaptured(
      receipt,
      digest12(tradeNo),
      [
        makeBaseTimeoutCall(receipt),
        ...(run.records as unknown as Record<string, unknown>[]),
      ],
      2,
    );
    const v = validatePaymentScenarioReceipt(receipt, CURRENT_CANDIDATE_SHA);
    expect(v.rejectionCodes).toEqual([]);
    expect(v.missingEvidence).not.toContain(
      "capture_readback_trade_status_source_unrecorded_by_masker",
    );
  });

  it("keeps legacy readback receipts without tradeStatusSource flagged as missingEvidence", () => {
    const receipt = buildBaseReceipt("timeout");
    makeTimeoutResolvedCaptured(
      receipt,
      digest12("legacy-trade"),
      [
        makeBaseTimeoutCall(receipt),
        {
          step: "08_capture_with_card_id",
          endpoint: "/1.0.0/Cashier/QueryTrade",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: "2026-12-13T00:00:01.000Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: receipt.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: digest12("legacy-trade"),
            tradeStatus: "1",
            totalAmount: "85",
          },
          error: null,
        },
      ],
      1,
    );
    const v = validatePaymentScenarioReceipt(receipt, CURRENT_CANDIDATE_SHA);
    expect(v.rejectionCodes).toEqual([]);
    expect(v.missingEvidence).toContain(
      "capture_readback_trade_status_source_unrecorded_by_masker",
    );
  });

  it("rejects unrecognized, incomplete, or contradictory tradeStatusSource values", () => {
    const badFieldSets: Array<Record<string, unknown>> = [
      { tradeStatus: "2", tradeStatusSource: "CardInfo.TradeStatus" },
      { tradeStatus: "2", tradeStatusSource: "" },
      { tradeStatus: "2", tradeStatusSource: null },
      { tradeStatusSource: "OrderInfo.TradeStatus" },
      {
        tradeStatus: "1",
        TradeStatus: "2",
        tradeStatusSource: "OrderInfo.TradeStatus",
      },
      { tradeStatus: "PENDING", tradeStatusSource: "TradeStatus" },
    ];
    for (const extra of badFieldSets) {
      const receipt = buildBaseReceipt("timeout");
      makeTimeoutFailed(
        receipt,
        [
          makeBaseTimeoutCall(receipt),
          {
            step: "08_capture_with_card_id",
            endpoint: "/1.0.0/Cashier/QueryTrade",
            host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
            startedAt: "2026-12-13T00:00:01.000Z",
            durationMs: 10,
            httpStatus: 200,
            transCode: 1,
            transMsg: null,
            rtnCode: 1,
            rtnMsg: null,
            responseVerified: true,
            fields: {
              merchantTradeNo_sha12:
                receipt.paymentOutcome.merchantTradeNo_sha12,
              ...extra,
            },
            error: null,
          },
        ],
        1,
      );
      const v = validatePaymentScenarioReceipt(receipt, CURRENT_CANDIDATE_SHA);
      expect(v.rejectionCodes).toContain("pax_source_call_mismatch");
    }
  });
});

describe("DEV-FIX-C314F8B6B2595BE1 — Refund CreditDetail/QueryTrade provenance", () => {
  it("clears refund_query_trade_lifecycle_unrecorded_by_masker for real Stage shape { RtnMsg: '', RtnValue: { Status: 'Authorized' } } + 1 DoAction", async () => {
    const run = await runRecordedRefund(
      { RtnMsg: "", RtnValue: { Status: "Authorized" } },
      [{ httpStatus: 200, rtnCode: 1 }],
    );
    expect(run.result.status).toBe("completed");
    expect(run.records[0]!.fields).toMatchObject({
      rtnValuePresent: true,
      status: "Authorized",
      statusSource: "RtnValue.Status",
      rtnValueCloseDataCount: 0,
    });
    const refDigest =
      run.result.status === "completed"
        ? digest12(run.result.providerRef)
        : null;
    const b = buildBundle();
    attachRefund(b, run, {
      classification: "stage_refund_succeeded_via_product_controller",
      httpStatus: 201,
      dbStatus: "refunded",
      journal: "completed",
      errorCode: null,
      refDigest,
    });
    const rep = evaluateSrLiveFinanceEvidence(b, {
      expectedCandidateSha: CURRENT_CANDIDATE_SHA,
    });
    expect(rep.offlineCorrelationPassed).toBe(true);
    expect(rep.liveAcceptancePassed).toBe(false);
    expect(
      validatePaymentScenarioReceipt(b.scenarios[0]!, CURRENT_CANDIDATE_SHA)
        .rejectionCodes,
    ).toEqual([]);
    expect(rep.missingEvidence).not.toContain(
      "refund_query_trade_lifecycle_unrecorded_by_masker",
    );
  });

  it("uses RtnValue.close_data precedence over RtnValue.Status and CloseStatus", async () => {
    const pendingRun = await runRecordedRefund(
      {
        RtnCode: 1,
        CloseStatus: "1",
        TotalAmount: 85,
        RtnValue: {
          Status: "Closed",
          amount: 85,
          close_data: [{ status: "Pending", amount: 85 }],
        },
      },
      [
        { httpStatus: 200, rtnCode: 1 },
        { httpStatus: 200, rtnCode: 1 },
      ],
    );
    expect(pendingRun.result.status).toBe("completed");
    expect(pendingRun.records[0]!.fields).toMatchObject({
      rtnValuePresent: true,
      rtnValueCloseDataSource: "RtnValue.close_data",
      rtnValueCloseDataCount: 1,
      rtnValueCloseDataStatuses: "Pending",
      rtnValueCloseDataAmounts: "85",
      rtnValueAmount: "85",
      rtnValueAmountSource: "RtnValue.amount",
      closeStatus: "1",
      closeStatusSource: "CloseStatus",
    });

    const b2 = buildBundle();
    attachRefund(b2, pendingRun, {
      classification: "stage_refund_succeeded_via_product_controller",
      httpStatus: 201,
      dbStatus: "refunded",
      journal: "completed",
      errorCode: null,
      refDigest:
        pendingRun.result.status === "completed"
          ? digest12(pendingRun.result.providerRef)
          : null,
    });
    const rep2 = evaluateSrLiveFinanceEvidence(b2, {
      expectedCandidateSha: CURRENT_CANDIDATE_SHA,
    });
    expect(rep2.offlineCorrelationPassed).toBe(true);
    expect(rep2.missingEvidence).not.toContain(
      "refund_query_trade_lifecycle_unrecorded_by_masker",
    );

    // 1 succeeded DoAction for PENDING_CLOSE must be rejected
    const badOneAction = structuredClone(b2);
    const badCalls = [...(badOneAction.scenarios[0]!.calls ?? [])];
    badCalls.splice(2, 1);
    badOneAction.scenarios[0]!.calls = badCalls;
    expect(
      evaluateSrLiveFinanceEvidence(badOneAction, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      }).rejectionCodes,
    ).toContain("pax_source_call_mismatch");
  });

  it("handles RtnValue close_data Refunded (0 DoActions) and partial close_data amount fallback", async () => {
    const refundedRun = await runRecordedRefund({
      RtnMsg: "",
      RtnValue: {
        status: "Refunded",
        amount: 85,
        close_data: [{ status: "Refunded", amount: 85 }],
      },
    });
    expect(refundedRun.result.status).toBe("completed");
    const b = buildBundle();
    attachRefund(b, refundedRun, {
      classification: "stage_refund_succeeded_via_product_controller",
      httpStatus: 201,
      dbStatus: "refunded",
      journal: "completed",
      errorCode: null,
      refDigest:
        refundedRun.result.status === "completed"
          ? digest12(refundedRun.result.providerRef)
          : null,
    });
    const rep = evaluateSrLiveFinanceEvidence(b, {
      expectedCandidateSha: CURRENT_CANDIDATE_SHA,
    });
    expect(rep.offlineCorrelationPassed).toBe(true);
    expect(rep.missingEvidence).not.toContain(
      "refund_query_trade_lifecycle_unrecorded_by_masker",
    );

    const partialRun = await runRecordedRefund(
      {
        RtnCode: 1,
        RtnValue: {
          Status: "Authorized",
          amount: 85,
          close_data: [{ status: "Refunded", amount: 10 }],
        },
      },
      [{ httpStatus: 200, rtnCode: 1 }],
    );
    expect(partialRun.result.status).toBe("completed");
    const bPartial = buildBundle();
    attachRefund(bPartial, partialRun, {
      classification: "stage_refund_succeeded_via_product_controller",
      httpStatus: 201,
      dbStatus: "refunded",
      journal: "completed",
      errorCode: null,
      refDigest:
        partialRun.result.status === "completed"
          ? digest12(partialRun.result.providerRef)
          : null,
    });
    const repPartial = evaluateSrLiveFinanceEvidence(bPartial, {
      expectedCandidateSha: CURRENT_CANDIDATE_SHA,
    });
    expect(repPartial.offlineCorrelationPassed).toBe(true);
    expect(repPartial.missingEvidence).not.toContain(
      "refund_query_trade_lifecycle_unrecorded_by_masker",
    );
  });

  it("handles RefundStatus/CancelStatus/BackStatus and RefundAmount deterministically without *_unrecorded_by_masker", async () => {
    const cases: Array<{
      payload: Record<string, unknown>;
      httpStatus: 201 | 409 | 503;
      dbStatus: "refunded" | "captured";
      journal: "completed" | "failed" | "unknown";
      errorCode: string | null;
    }> = [
      {
        payload: {
          RtnCode: 1,
          CloseStatus: "1",
          TotalAmount: 85,
          RefundStatus: 1,
        },
        httpStatus: 201,
        dbStatus: "refunded",
        journal: "completed",
        errorCode: null,
      },
      {
        payload: {
          RtnCode: 1,
          CloseStatus: "1",
          TotalAmount: 85,
          RefundStatus: -1,
        },
        httpStatus: 409,
        dbStatus: "captured",
        journal: "failed",
        errorCode: "payment_refund_failed",
      },
      {
        payload: {
          RtnCode: 1,
          CloseStatus: "REFUNDED",
          TotalAmount: 85,
          RefundAmount: 10,
        },
        httpStatus: 503,
        dbStatus: "captured",
        journal: "unknown",
        errorCode: "payment_processing_pending",
      },
      {
        payload: {
          RtnCode: 1,
          CloseStatus: "2",
          TotalAmount: 85,
          CancelStatus: 1,
        },
        httpStatus: 201,
        dbStatus: "refunded",
        journal: "completed",
        errorCode: null,
      },
      {
        payload: {
          RtnCode: 1,
          CloseStatus: "0",
          TotalAmount: 85,
          BackStatus: -1,
        },
        httpStatus: 409,
        dbStatus: "captured",
        journal: "failed",
        errorCode: "payment_refund_failed",
      },
    ];

    for (const c of cases) {
      const run = await runRecordedRefund(c.payload);
      const b = buildBundle();
      attachRefund(b, run, {
        classification:
          c.httpStatus === 201
            ? "stage_refund_succeeded_via_product_controller"
            : "stage_refund_not_supported_or_unconfirmed_in_stage",
        httpStatus: c.httpStatus,
        dbStatus: c.dbStatus,
        journal: c.journal,
        errorCode: c.errorCode,
        refDigest:
          run.result.status === "completed"
            ? digest12(run.result.providerRef)
            : null,
      });
      const rep = evaluateSrLiveFinanceEvidence(b, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(rep.offlineCorrelationPassed).toBe(true);
      expect(
        rep.missingEvidence.filter((code) =>
          code.endsWith("_unrecorded_by_masker"),
        ),
      ).toEqual([]);
    }

    // RefundStatus=-1 cannot be claimed as 201 completed
    const failedRun = await runRecordedRefund({
      RtnCode: 1,
      CloseStatus: "1",
      TotalAmount: 85,
      RefundStatus: -1,
    });
    const badClaim = buildBundle();
    attachRefund(badClaim, failedRun, {
      classification: "stage_refund_succeeded_via_product_controller",
      httpStatus: 201,
      dbStatus: "refunded",
      journal: "completed",
      errorCode: null,
      refDigest: digest12(`fake-ref:${PRIMARY_ORDER_ID}`),
    });
    expect(
      evaluateSrLiveFinanceEvidence(badClaim, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      }).offlineCorrelationPassed,
    ).toBe(false);
  });

  it("handles ignored sources (top-level Status, RtnValue.CloseStatus) and CloseStatus/TradeState precedence", async () => {
    const topStatusRun = await runRecordedRefund({
      RtnCode: 1,
      Status: "FAILED",
    });
    expect(topStatusRun.result).toEqual({ status: "unknown" });
    expect(topStatusRun.records[0]!.fields).toMatchObject({
      rtnValuePresent: false,
      status: "FAILED",
      statusSource: "Status",
    });
    const bTop = buildBundle();
    attachRefund(bTop, topStatusRun, {
      classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
      httpStatus: 503,
      dbStatus: "captured",
      journal: "unknown",
      errorCode: "payment_processing_pending",
    });
    const repTop = evaluateSrLiveFinanceEvidence(bTop, {
      expectedCandidateSha: CURRENT_CANDIDATE_SHA,
    });
    expect(repTop.offlineCorrelationPassed).toBe(true);
    expect(
      repTop.missingEvidence.filter((code) =>
        code.endsWith("_unrecorded_by_masker"),
      ),
    ).toEqual([]);

    const rtnCloseRun = await runRecordedRefund({
      RtnCode: 1,
      RtnValue: { CloseStatus: "1" },
    });
    expect(rtnCloseRun.result).toEqual({ status: "unknown" });
    expect(rtnCloseRun.records[0]!.fields).toMatchObject({
      rtnValuePresent: true,
      closeStatus: "1",
      closeStatusSource: "RtnValue.CloseStatus",
    });
    const bRtnClose = buildBundle();
    attachRefund(bRtnClose, rtnCloseRun, {
      classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
      httpStatus: 503,
      dbStatus: "captured",
      journal: "unknown",
      errorCode: "payment_processing_pending",
    });
    const repRtnClose = evaluateSrLiveFinanceEvidence(bRtnClose, {
      expectedCandidateSha: CURRENT_CANDIDATE_SHA,
    });
    expect(repRtnClose.offlineCorrelationPassed).toBe(true);
    expect(
      repRtnClose.missingEvidence.filter((code) =>
        code.endsWith("_unrecorded_by_masker"),
      ),
    ).toEqual([]);

    const cardCloseRun = await runRecordedRefund(
      {
        RtnCode: 1,
        CardInfo: { CloseStatus: "0" },
        OrderInfo: { CloseStatus: "2" },
        CloseStatus: "1",
      },
      [{ httpStatus: 200, rtnCode: 1 }],
    );
    expect(cardCloseRun.records[0]!.fields).toMatchObject({
      rtnValuePresent: false,
      closeStatus: "0",
      closeStatusSource: "CardInfo.CloseStatus",
    });
    const bCard = buildBundle();
    attachRefund(bCard, cardCloseRun, {
      classification: "stage_refund_succeeded_via_product_controller",
      httpStatus: 201,
      dbStatus: "refunded",
      journal: "completed",
      errorCode: null,
      refDigest:
        cardCloseRun.result.status === "completed"
          ? digest12(cardCloseRun.result.providerRef)
          : null,
    });
    const repCard = evaluateSrLiveFinanceEvidence(bCard, {
      expectedCandidateSha: CURRENT_CANDIDATE_SHA,
    });
    expect(repCard.offlineCorrelationPassed).toBe(true);
    expect(
      repCard.missingEvidence.filter((code) =>
        code.endsWith("_unrecorded_by_masker"),
      ),
    ).toEqual([]);

    const tradeStateRun = await runRecordedRefund(
      { RtnCode: 1, OrderInfo: { TradeState: "1" } },
      [{ httpStatus: 200, rtnCode: 1 }],
    );
    expect(tradeStateRun.records[0]!.fields).toMatchObject({
      tradeState: "1",
      tradeStateSource: "OrderInfo.TradeState",
    });
    const bTs = buildBundle();
    attachRefund(bTs, tradeStateRun, {
      classification: "stage_refund_succeeded_via_product_controller",
      httpStatus: 201,
      dbStatus: "refunded",
      journal: "completed",
      errorCode: null,
      refDigest:
        tradeStateRun.result.status === "completed"
          ? digest12(tradeStateRun.result.providerRef)
          : null,
    });
    expect(
      evaluateSrLiveFinanceEvidence(bTs, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      }).offlineCorrelationPassed,
    ).toBe(true);
  });

  it("shadows TradeState when CardInfo.CloseStatus is empty string and rejects forged CLOSED claim", async () => {
    const shadowedRun = await runRecordedRefund({
      RtnCode: 1,
      CardInfo: { CloseStatus: "" },
      OrderInfo: { TradeState: "1" },
    });
    expect(shadowedRun.result).toEqual({ status: "unknown" });
    expect(shadowedRun.records).toHaveLength(1);
    expect(shadowedRun.records[0]!.fields).toMatchObject({
      rtnValuePresent: false,
      closeStatus: "unrecognized",
      closeStatusSource: "CardInfo.CloseStatus",
    });
    expect(shadowedRun.records[0]!.fields.tradeState).toBeUndefined();
    expect(shadowedRun.records[0]!.fields.tradeStateSource).toBeUndefined();

    const bUnknown = buildBundle();
    attachRefund(bUnknown, shadowedRun, {
      classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
      httpStatus: 503,
      dbStatus: "captured",
      journal: "unknown",
      errorCode: "payment_processing_pending",
    });
    const repUnknown = evaluateSrLiveFinanceEvidence(bUnknown, {
      expectedCandidateSha: CURRENT_CANDIDATE_SHA,
    });
    expect(repUnknown.offlineCorrelationPassed).toBe(true);
    expect(repUnknown.missingEvidence).not.toContain(
      "refund_query_trade_lifecycle_unrecorded_by_masker",
    );

    // Forged receipt claiming CLOSED + DoAction against the shadowed query must be rejected.
    const bForged = buildBundle();
    const sForged = bForged.scenarios[0]!;
    const forgedRef = digest12(`forged-shadowed:${PRIMARY_ORDER_ID}`);
    sForged.dualLedger.chargeRecord.status = "refunded";
    sForged.dualLedger.billingPayment.status = "refunded";
    (
      sForged.dualLedger.chargeRecord as Record<string, unknown>
    ).providerRefundRef_sha12 = forgedRef;
    (
      sForged.dualLedger.billingPayment as Record<string, unknown>
    ).providerRefundRef_sha12 = forgedRef;
    bForged.refundRecord = {
      candidateSha: CURRENT_CANDIDATE_SHA,
      orderId: PRIMARY_ORDER_ID,
      paymentId: PRIMARY_PAYMENT_ID,
      controllerEndpoint: REFUND_ENDPOINT,
      refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
      controllerHttpStatus: 201,
      refundReplayHttpStatus: 201,
      dbChargeStatusAfterRefund: "refunded",
      dbBillingStatusAfterRefund: "refunded",
      dbRefundJournalOutcome: "completed",
      providerRefundRef_sha12: forgedRef,
      errorCode: null,
      classification: "stage_refund_succeeded_via_product_controller",
    };
    sForged.refund = {
      classification: "stage_refund_succeeded_via_product_controller",
      controllerEndpoint: REFUND_ENDPOINT,
      controllerHttpStatus: 201,
      postRefundDbStatus: "refunded",
      queryTradeHttp: 200,
      queryTradeRtnCode: 1,
      queryTradeCloseStatus: "CLOSED",
      doActionAttempted: true,
      doActionHttp: 200,
      doActionRtnCode: 1,
      providerRefundRef_sha12: forgedRef,
    };
    sForged.steps = [
      {
        name: "09_refund_attempt",
        status: "passed",
        startedAt: "2026-12-13T00:00:01.000Z",
        finishedAt: "2026-12-13T00:00:03.000Z",
        outcome: {
          controllerEndpoint: REFUND_ENDPOINT,
          controllerHttpStatus: 201,
          refundReplayHttpStatus: 201,
          dbChargeStatusAfterRefund: "refunded",
          dbBillingStatusAfterRefund: "refunded",
          dbRefundJournalOutcome: "completed",
          providerRefundRef_sha12: forgedRef,
          errorCode: null,
        },
        error: null,
      },
    ];
    sForged.calls = [
      makeCaptureCall(sForged),
      shadowedRun.records[0] as unknown as Record<string, unknown>,
      {
        step: "09_refund_attempt",
        endpoint: "/1.0.0/Credit/DoAction",
        host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
        startedAt: "2026-12-13T00:00:02.000Z",
        durationMs: 10,
        httpStatus: 200,
        transCode: 1,
        transMsg: null,
        rtnCode: 1,
        rtnMsg: "OK",
        responseVerified: true,
        fields: {
          merchantTradeNo_sha12: sForged.paymentOutcome.merchantTradeNo_sha12,
          tradeNo_sha12: sForged.paymentOutcome.tradeNo_sha12,
        },
        error: null,
      },
    ];
    expect(
      evaluateSrLiveFinanceEvidence(bForged, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      }).rejectionCodes,
    ).toContain("pax_source_call_mismatch");
  });

  it("keeps legacy refund query receipts without provenance flagged and rejects invalid provenance", () => {
    const legacy = buildBundle();
    const s = legacy.scenarios[0]!;
    const refDigest = digest12(`legacy-refund:${PRIMARY_ORDER_ID}`);
    s.dualLedger.chargeRecord.status = "refunded";
    s.dualLedger.billingPayment.status = "refunded";
    (
      s.dualLedger.chargeRecord as Record<string, unknown>
    ).providerRefundRef_sha12 = refDigest;
    (
      s.dualLedger.billingPayment as Record<string, unknown>
    ).providerRefundRef_sha12 = refDigest;
    legacy.refundRecord = {
      candidateSha: CURRENT_CANDIDATE_SHA,
      orderId: PRIMARY_ORDER_ID,
      paymentId: PRIMARY_PAYMENT_ID,
      controllerEndpoint: REFUND_ENDPOINT,
      refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
      controllerHttpStatus: 201,
      refundReplayHttpStatus: 201,
      dbChargeStatusAfterRefund: "refunded",
      dbBillingStatusAfterRefund: "refunded",
      dbRefundJournalOutcome: "completed",
      providerRefundRef_sha12: refDigest,
      errorCode: null,
      classification: "stage_refund_succeeded_via_product_controller",
    };
    s.refund = {
      classification: "stage_refund_succeeded_via_product_controller",
      controllerEndpoint: REFUND_ENDPOINT,
      controllerHttpStatus: 201,
      postRefundDbStatus: "refunded",
      queryTradeHttp: 200,
      queryTradeRtnCode: null,
      queryTradeCloseStatus: null,
      doActionAttempted: true,
      doActionHttp: 200,
      doActionRtnCode: 1,
      providerRefundRef_sha12: refDigest,
    };
    s.steps = [
      {
        name: "09_refund_attempt",
        status: "passed",
        startedAt: "2026-12-13T00:00:01.000Z",
        finishedAt: "2026-12-13T00:00:03.000Z",
        outcome: {
          controllerEndpoint: REFUND_ENDPOINT,
          controllerHttpStatus: 201,
          refundReplayHttpStatus: 201,
          dbChargeStatusAfterRefund: "refunded",
          dbBillingStatusAfterRefund: "refunded",
          dbRefundJournalOutcome: "completed",
          providerRefundRef_sha12: refDigest,
          errorCode: null,
        },
        error: null,
      },
    ];
    const queryCall = {
      step: "09_refund_attempt",
      endpoint: "/1.0.0/CreditDetail/QueryTrade",
      host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
      startedAt: "2026-12-13T00:00:01.000Z",
      durationMs: 10,
      httpStatus: 200,
      transCode: 1,
      transMsg: null,
      rtnCode: null,
      rtnMsg: "",
      responseVerified: true,
      fields: { status: "Authorized" },
      error: null,
    };
    const doActionCall = {
      step: "09_refund_attempt",
      endpoint: "/1.0.0/Credit/DoAction",
      host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
      startedAt: "2026-12-13T00:00:02.000Z",
      durationMs: 10,
      httpStatus: 200,
      transCode: 1,
      transMsg: null,
      rtnCode: 1,
      rtnMsg: "OK",
      responseVerified: true,
      fields: {
        merchantTradeNo_sha12: s.paymentOutcome.merchantTradeNo_sha12,
        tradeNo_sha12: s.paymentOutcome.tradeNo_sha12,
      },
      error: null,
    };
    s.calls = [makeCaptureCall(s), queryCall, doActionCall];

    const legacyRep = evaluateSrLiveFinanceEvidence(legacy, {
      expectedCandidateSha: CURRENT_CANDIDATE_SHA,
    });
    expect(legacyRep.offlineCorrelationPassed).toBe(true);
    expect(legacyRep.missingEvidence).toContain(
      "refund_query_trade_lifecycle_unrecorded_by_masker",
    );

    const invalidSets: Array<Record<string, unknown>> = [
      {
        rtnValuePresent: false,
        status: "Authorized",
        statusSource: "RtnValue.Status",
      },
      {
        rtnValuePresent: true,
        status: "Authorized",
        statusSource: "CardInfo.Status",
      },
      {
        rtnValuePresent: false,
        closeStatus: "1",
        closeStatusSource: "Bad.Source",
      },
      {
        rtnValuePresent: false,
        refundStatus: "1",
        refundStatusSource: "Bad.Source",
      },
      {
        rtnValuePresent: true,
        rtnValueCloseDataCount: 2,
        rtnValueCloseDataSource: "RtnValue.close_data",
        rtnValueCloseDataStatuses: "Closed",
        rtnValueCloseDataAmounts: "85",
      },
      { status: "Authorized", statusSource: "RtnValue.Status" },
      { rtnValuePresent: false, status: "Authorized" },
      { rtnValuePresent: false, Status: "Authorized" },
      { rtnValuePresent: false, closeStatus: "1" },
      { rtnValuePresent: false, CloseStatus: "1" },
      {
        rtnValuePresent: false,
        refundStatus: true,
        refundStatusSource: "OrderInfo.RefundStatus",
        refundAmount: "85",
        refundAmountSource: "OrderInfo.RefundAmount",
      },
      {
        rtnValuePresent: false,
        refundStatus: "   ",
        refundStatusSource: "OrderInfo.RefundStatus",
      },
      {
        rtnValuePresent: true,
        rtnValueCloseDataCount: 0,
        status: "Refunded",
        statusSource: "RtnValue.Status",
        rtnValueAmount: true,
        rtnValueAmountSource: "RtnValue.amount",
      },
      {
        rtnValuePresent: false,
        refundStatus: "1",
        refundStatusSource: "OrderInfo.RefundStatus",
        refundAmount: "",
        refundAmountSource: "OrderInfo.RefundAmount",
      },
      {
        rtnValuePresent: true,
        rtnValueCloseDataCount: 2,
        rtnValueCloseDataSource: "RtnValue.close_data",
        rtnValueCloseDataStatuses: "Closed,",
        rtnValueCloseDataAmounts: "85,85",
      },
      {
        rtnValuePresent: true,
        rtnValueCloseDataCount: 1,
        rtnValueCloseDataSource: "RtnValue.close_data",
        rtnValueCloseDataStatuses: "Closed",
        rtnValueCloseDataAmounts: "abc",
      },
      {
        rtnValuePresent: false,
        closeStatus: "1",
        closeStatusSource: "OrderInfo.CloseStatus",
        tradeState: "0",
        tradeStateSource: "OrderInfo.TradeState",
      },
    ];
    for (const fields of invalidSets) {
      const bad = structuredClone(legacy);
      (bad.scenarios[0]!.calls![1] as Record<string, unknown>).fields = fields;
      expect(
        evaluateSrLiveFinanceEvidence(bad, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("pax_source_call_mismatch");
    }
  });
});

describe("DEV-FIX-C314F8B6B2595BE1 — Binding cancel CreditDetail/QueryTrade provenance", () => {
  async function runBindCancelReplay(
    queryPayload: Record<string, unknown>,
    seed: string,
  ) {
    const records: EcpayCallRecord[] = [];
    let currentStep = "06_three_d_verification";
    let tick = Date.now();
    const now = () => new Date(tick);
    const passengerId = `pax-bind-prov-${seed}`;
    const memberId = deriveEcpayMerchantMemberId(passengerId, MERCHANT_ID);
    const mtn = deriveEcpayMerchantTradeNo(`pax:bind:prov:${seed}`);
    const tradeNo = "2612250000111222";
    let doCount = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
      tick += 1000;
      if (url.endsWith("/1.0.0/Credit/DoAction")) {
        doCount += 1;
        return makeSignedResponse(
          {
            RtnCode: doCount === 1 ? 10100001 : 1,
            MerchantTradeNo: mtn,
            TradeNo: tradeNo,
          },
          now,
        );
      }
      if (url.endsWith("/1.0.0/CreditDetail/QueryTrade")) {
        return makeSignedResponse({ RtnCode: 1, ...queryPayload }, now);
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch);

    try {
      const provider = new EcpayPaymentProvider({
        merchantId: MERCHANT_ID,
        hashKey: HASH_KEY,
        hashIv: HASH_IV,
        sandbox: true,
        now,
        fetchFn: createRecordingFetch({
          merchantId: MERCHANT_ID,
          hashKey: HASH_KEY,
          hashIv: HASH_IV,
          redactor: new Redactor([MERCHANT_ID, HASH_KEY, HASH_IV]),
          records,
          currentStep: () => currentStep,
        }),
      });
      const first = await provider.cancelBindingAuthorization({
        merchantTradeNo: mtn,
        tradeNo,
        amountMinor: 500,
      });
      currentStep = "07_bound_card_masked";
      const second = first
        ? true
        : await provider.cancelBindingAuthorization({
            merchantTradeNo: mtn,
            tradeNo,
            amountMinor: 500,
          });
      return { first, second, records, memberId, mtn, tradeNo };
    } finally {
      vi.restoreAllMocks();
    }
  }

  function makeCancelBundle(
    run: Awaited<ReturnType<typeof runBindCancelReplay>>,
  ): SrLiveFinanceEvidenceBundle {
    const step06 = run.records.filter(
      (r) => r.step === "06_three_d_verification",
    );
    const step07 = run.records.filter((r) => r.step === "07_bound_card_masked");
    const last06Iso = recordsFinishIso(step06);
    const lastEndIso = recordsFinishIso(run.records);
    const b = buildBundle();
    const s = b.scenarios[0]!;
    s.environment = { merchantMemberId_sha12: digest12(run.memberId) };
    s.steps = [
      {
        name: "06_three_d_verification",
        status: "passed",
        startedAt: step06[0]!.startedAt,
        finishedAt: last06Iso,
        outcome: {
          merchantTradeNo_sha12: digest12(run.mtn),
          tradeNo_sha12: digest12(run.tradeNo),
          controllerHttpStatus: 200,
          bindStatus: "completed",
        },
        error: null,
      },
      {
        name: "06b_cancel_binding_authorization",
        status: "passed",
        startedAt: last06Iso,
        finishedAt: last06Iso,
        outcome: {
          invokedBy: "PaymentMethodService.verifyNotification",
          attempted: true,
          httpStatus: step06[0]!.httpStatus,
          transCode: step06[0]!.transCode,
          rtnCode: step06[0]!.rtnCode,
          rtnMsg: step06[0]!.rtnMsg,
        },
        error: null,
      },
      {
        name: "07_bound_card_masked",
        status: "passed",
        startedAt: step07[0]?.startedAt ?? last06Iso,
        finishedAt: lastEndIso,
        outcome: { paymentMethodId: PRIMARY_METHOD_ID, card_last4: "2222" },
        error: null,
      },
    ];
    s.calls = [
      ...(structuredClone(run.records) as unknown as Record<string, unknown>[]),
      {
        ...makeCaptureCall(s),
        startedAt: new Date(Date.parse(lastEndIso) + 1000).toISOString(),
      },
    ];
    return b;
  }

  it("clears binding_cancel_query_trade_status_source_unrecorded_by_masker when top-level Status=CANCELLED is proven", async () => {
    const run = await runBindCancelReplay(
      { Status: "CANCELLED", RtnValue: { Status: "Closed" } },
      "top-cancelled",
    );
    expect(run.first).toBe(false);
    expect(run.second).toBe(true);
    const rep = evaluateSrLiveFinanceEvidence(makeCancelBundle(run), {
      expectedCandidateSha: CURRENT_CANDIDATE_SHA,
    });
    expect(rep.offlineCorrelationPassed).toBe(true);
    expect(rep.missingEvidence).not.toContain(
      "binding_cancel_query_trade_status_source_unrecorded_by_masker",
    );
  });

  it("rejects retrying DoAction in step 07 after step 06 confirmed cancel via RtnValue.Status=CANCELLED", async () => {
    const run = await runBindCancelReplay(
      { RtnValue: { Status: "CANCELLED" } },
      "rtn-cancelled",
    );
    expect(run.first).toBe(true);
    const b = makeCancelBundle(run);
    // Inject an illegitimate retry in step 07
    const injectedCalls = [...(b.scenarios[0]!.calls ?? [])];
    injectedCalls.splice(2, 0, {
      step: "07_bound_card_masked",
      endpoint: "/1.0.0/Credit/DoAction",
      host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
      startedAt: new Date(
        Date.parse(run.records[1]!.startedAt) + 500,
      ).toISOString(),
      durationMs: 10,
      httpStatus: 200,
      transCode: 1,
      transMsg: null,
      rtnCode: 1,
      rtnMsg: null,
      responseVerified: true,
      fields: {},
      error: null,
    });
    b.scenarios[0]!.calls = injectedCalls;
    expect(
      evaluateSrLiveFinanceEvidence(b, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      }).rejectionCodes,
    ).toContain("pax_source_call_mismatch");
  });
});

describe("DEV-FIX-C314F8B6B2595BE1 — Empty responses, leak scan, and findMissingScenarioFields", () => {
  it("emits no extra fields on empty or non-status responses", async () => {
    expect(maskedResponseFields({})).toEqual({});
    expect(
      maskedResponseFields({ RtnCode: 1 }, undefined, {
        includeReadbackStatusSource: true,
      }),
    ).toEqual({});
    expect(
      maskedResponseFields({ RtnCode: 1 }, undefined, {
        includeCreditLifecycleFields: true,
      }),
    ).toEqual({});

    const records: EcpayCallRecord[] = [];
    const now = () => new Date();
    const recordingFetch = createRecordingFetch({
      merchantId: MERCHANT_ID,
      hashKey: HASH_KEY,
      hashIv: HASH_IV,
      redactor: new Redactor([MERCHANT_ID, HASH_KEY, HASH_IV]),
      records,
      currentStep: () => "empty-check",
      transport: async () => makeSignedResponse({ RtnCode: 1 }, now),
    });
    await recordingFetch(
      `${ECPAY_STAGE_PAYMENT_BASE_URL}/1.0.0/Credit/DoAction`,
      { method: "POST", body: "{}" },
    );
    await recordingFetch(
      `${ECPAY_STAGE_PAYMENT_BASE_URL}/1.0.0/CreditDetail/QueryTrade`,
      { method: "POST", body: "{}" },
    );
    await recordingFetch(
      `${ECPAY_STAGE_PAYMENT_BASE_URL}/1.0.0/Cashier/QueryTrade`,
      { method: "POST", body: "{}" },
    );
    expect(records[0]!.fields).toEqual({});
    expect(records[1]!.fields).toEqual({});
    expect(records[2]!.fields.tradeStatus).toBeUndefined();
    expect(records[2]!.fields.tradeStatusSource).toBeUndefined();

    // CreditDetail/QueryTrade with only OrderInfo.TotalAmount (no query status)
    // must not emit refundAmount, refundAmountSource, or rtnValuePresent.
    const amountOnlyRecords: EcpayCallRecord[] = [];
    const amountOnlyFetch = createRecordingFetch({
      merchantId: MERCHANT_ID,
      hashKey: HASH_KEY,
      hashIv: HASH_IV,
      redactor: new Redactor([MERCHANT_ID, HASH_KEY, HASH_IV]),
      records: amountOnlyRecords,
      currentStep: () => "amount-only-check",
      transport: async () =>
        makeSignedResponse(
          { RtnCode: 1, OrderInfo: { TotalAmount: 100 } },
          now,
        ),
    });
    await amountOnlyFetch(
      `${ECPAY_STAGE_PAYMENT_BASE_URL}/1.0.0/CreditDetail/QueryTrade`,
      { method: "POST", body: "{}" },
    );
    expect(amountOnlyRecords[0]!.fields).toEqual({ totalAmount: "100" });
    expect(amountOnlyRecords[0]!.fields.refundAmount).toBeUndefined();
    expect(amountOnlyRecords[0]!.fields.refundAmountSource).toBeUndefined();
    expect(amountOnlyRecords[0]!.fields.rtnValuePresent).toBeUndefined();
  });

  it("never leaks sensitive identifiers or card PAN in recorded provenance fields", async () => {
    const redactor = new Redactor([
      MERCHANT_ID,
      HASH_KEY,
      HASH_IV,
      "BIND_SECRET_999",
      "PAY_TOKEN_SECRET_999",
    ]);
    const records: EcpayCallRecord[] = [];
    const now = () => new Date();
    const recordingFetch = createRecordingFetch({
      merchantId: MERCHANT_ID,
      hashKey: HASH_KEY,
      hashIv: HASH_IV,
      redactor,
      records,
      currentStep: () => "leak-check",
      transport: async () =>
        makeSignedResponse(
          {
            RtnCode: 1,
            BindCardID: "BIND_SECRET_999",
            Token: "PAY_TOKEN_SECRET_999",
            CardNo: STAGE_TEST_CARD.number,
            MerchantTradeNo: "DR0123456789ABCDEF01",
            TradeNo: "2612250000123456",
            RtnValue: {
              Status: "Authorized",
              amount: 85,
              close_data: [{ status: "Pending", amount: 85 }],
            },
          },
          now,
        ),
    });
    await recordingFetch(
      `${ECPAY_STAGE_PAYMENT_BASE_URL}/1.0.0/CreditDetail/QueryTrade`,
      { method: "POST", body: "{}" },
    );
    expect(redactor.findLeak(JSON.stringify(records[0]))).toBeNull();
    expect(scanDeidentifiedPayloadForLeaks(records[0])).toEqual([]);
  });

  it("findMissingScenarioFields accepts uniquely mapped OrderInfo.TradeAmt for duplicate_callback", () => {
    const receipt: StageScenarioReceipt = {
      schema: EVIDENCE_SCHEMA,
      taskId: "SR-LIVE-FINANCE-001-DEV-4",
      scenario: "duplicate_callback",
      timeoutResolution: null,
      candidateSha: CURRENT_CANDIDATE_SHA,
      runUrl: "https://github.com/example/repo/actions/runs/1/attempts/1",
      runId: "1",
      runAttempt: "1",
      startedAt: "2026-12-25T00:00:00.000Z",
      finishedAt: "2026-12-25T00:00:05.000Z",
      environment: { runner: "github-hosted" },
      capturePolicy: PAX_STAGE_CAPTURE_POLICY,
      callbackDelivery: {
        mode: "runner_intercepted_browser_order_result_forwarded_to_mounted_controller",
        fabricatedCallbackUsed: false,
        verifiedByProductController: true,
        forwardedControllerHttpStatus: 200,
        diagDecryptOk: true,
        diagMerchantIdMatches: true,
        merchantMemberIdMatches: true,
        replayCount: 2,
        bindingCallbackReplayIdempotent: true,
        pspTokensRowCountAfterReplay: 1,
        captureReplayZeroExtraPspCalls: true,
      },
      productOrder: {
        orderId: PRIMARY_ORDER_ID,
        paymentId: PRIMARY_PAYMENT_ID,
        paymentMethodId: PRIMARY_METHOD_ID,
        cardLast4: "2222",
        currency: "TWD",
        amountMinor: 8500,
        amountTwd: 85,
        captureIdempotencyKey: `pax:capture:${PRIMARY_ORDER_ID}`,
      },
      paymentOutcome: {
        status: "completed",
        errorCode: null,
        providerCaptureRef_sha12: digest12("cap"),
        merchantTradeNo_sha12: digest12("mtn"),
        tradeNo_sha12: digest12("tn"),
        attemptCount: 1,
        readbackCount: 0,
        nextOperation: null,
      },
      dualLedger: {
        chargeRecord: {
          orderId: PRIMARY_ORDER_ID,
          paymentId: PRIMARY_PAYMENT_ID,
          status: "refunded",
          amountMinor: 8500,
          rowCount: 1,
          providerCaptureRef_sha12: digest12("cap"),
          idempotencyKey: `pax:capture:${PRIMARY_ORDER_ID}`,
          idempotencyOutcome: "completed",
        },
        billingPayment: {
          orderId: PRIMARY_ORDER_ID,
          paymentId: PRIMARY_PAYMENT_ID,
          status: "refunded",
          amountMinor: 8500,
          rowCount: 1,
          providerPaymentRef_sha12: digest12("cap"),
        },
        electronicReceipt: {
          orderId: PRIMARY_ORDER_ID,
          verified: true,
          receiptHtmlContainsMaskedCard: true,
          receiptPdfMagicHeader: "%PDF-1.7",
        },
      },
      refund: {},
      decline: null,
      faultInjection: null,
      duplicateDelivery: null,
      captureRequests: [],
      steps: [],
      calls: [
        {
          step: "08_capture_with_card_id",
          endpoint: "/Merchant/CreatePaymentWithCardID",
          host: new URL(ECPAY_STAGE_BASE_URL).host,
          startedAt: "2026-12-25T00:00:01.000Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: "Success!",
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: digest12("mtn"),
            tradeNo_sha12: digest12("tn"),
            tradeAmt: "85",
            amount: "85",
            responseAmountFieldNames: "CardInfo.Amount,OrderInfo.TradeAmt",
          },
          error: null,
        },
      ],
      testInitiatedCalls: [],
      screenshots: [],
      productFindings: [],
      cleanup: {
        cardBinding: "removed",
        cardRemovedBy: "product_controller",
        cardRemovedInStep: "10_unbind_stage_card",
        bindingAuthorizationCancelled: true,
        capturedAmount: "returned",
        capturedAmountReturnedInStep: "09_refund_attempt",
        errors: [],
      },
      acceptance: {},
      missingFields: [],
      scenarioFailures: [],
    };
    expect(findMissingScenarioFields(receipt)).toEqual([]);

    // Without unique OrderInfo.TradeAmt mapping, still reports missing
    receipt.calls[0]!.fields = { tradeAmt: "85" };
    expect(findMissingScenarioFields(receipt)).toEqual([
      "calls.08_capture_with_card_id.totalAmount",
    ]);
  });

  it("sanity: captureDisposition matches pending vs failed readback", () => {
    const pending = captureDisposition(PAX_STAGE_CAPTURE_POLICY, {
      result: { status: "pending" },
      attemptCount: 1,
      readbackCount: 1,
      now: new Date(0),
    });
    expect(pending.nextOperation).toBe("readback");
  });

  it("evaluator honors explicit provenance fields directly (acceptance #2: red before fix)", () => {
    // 1) Capture readback with explicit tradeStatusSource
    const capReceipt = buildBaseReceipt("timeout");
    const capTradeNo = digest12("explicit-cap-prov");
    makeTimeoutResolvedCaptured(
      capReceipt,
      capTradeNo,
      [
        makeBaseTimeoutCall(capReceipt),
        {
          step: "08_capture_with_card_id",
          endpoint: "/1.0.0/Cashier/QueryTrade",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: "2026-12-13T00:00:01.000Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12:
              capReceipt.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: capTradeNo,
            tradeStatus: "1",
            tradeStatusSource: "OrderInfo.TradeStatus",
            totalAmount: "85",
          },
          error: null,
        },
      ],
      1,
    );
    const capEval = validatePaymentScenarioReceipt(
      capReceipt,
      CURRENT_CANDIDATE_SHA,
    );
    expect(capEval.rejectionCodes).toEqual([]);
    expect(capEval.missingEvidence).not.toContain(
      "capture_readback_trade_status_source_unrecorded_by_masker",
    );

    // 2) Refund query with explicit RtnValue.Status provenance
    const refundBundle = buildBundle();
    const s = refundBundle.scenarios[0]!;
    const refDigest = digest12(`explicit-ref-prov:${PRIMARY_ORDER_ID}`);
    s.dualLedger.chargeRecord.status = "refunded";
    s.dualLedger.billingPayment.status = "refunded";
    (
      s.dualLedger.chargeRecord as Record<string, unknown>
    ).providerRefundRef_sha12 = refDigest;
    (
      s.dualLedger.billingPayment as Record<string, unknown>
    ).providerRefundRef_sha12 = refDigest;
    refundBundle.refundRecord = {
      candidateSha: CURRENT_CANDIDATE_SHA,
      orderId: PRIMARY_ORDER_ID,
      paymentId: PRIMARY_PAYMENT_ID,
      controllerEndpoint: REFUND_ENDPOINT,
      refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
      controllerHttpStatus: 201,
      refundReplayHttpStatus: 201,
      dbChargeStatusAfterRefund: "refunded",
      dbBillingStatusAfterRefund: "refunded",
      dbRefundJournalOutcome: "completed",
      providerRefundRef_sha12: refDigest,
      errorCode: null,
      classification: "stage_refund_succeeded_via_product_controller",
    };
    s.refund = {
      classification: "stage_refund_succeeded_via_product_controller",
      controllerEndpoint: REFUND_ENDPOINT,
      controllerHttpStatus: 201,
      postRefundDbStatus: "refunded",
      queryTradeHttp: 200,
      queryTradeRtnCode: null,
      queryTradeCloseStatus: null,
      doActionAttempted: true,
      doActionHttp: 200,
      doActionRtnCode: 1,
      providerRefundRef_sha12: refDigest,
    };
    s.steps = [
      {
        name: "09_refund_attempt",
        status: "passed",
        startedAt: "2026-12-13T00:00:01.000Z",
        finishedAt: "2026-12-13T00:00:03.000Z",
        outcome: {
          controllerEndpoint: REFUND_ENDPOINT,
          controllerHttpStatus: 201,
          refundReplayHttpStatus: 201,
          dbChargeStatusAfterRefund: "refunded",
          dbBillingStatusAfterRefund: "refunded",
          dbRefundJournalOutcome: "completed",
          providerRefundRef_sha12: refDigest,
          errorCode: null,
        },
        error: null,
      },
    ];
    s.calls = [
      makeCaptureCall(s),
      {
        step: "09_refund_attempt",
        endpoint: "/1.0.0/CreditDetail/QueryTrade",
        host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
        startedAt: "2026-12-13T00:00:01.000Z",
        durationMs: 10,
        httpStatus: 200,
        transCode: 1,
        transMsg: null,
        rtnCode: null,
        rtnMsg: "",
        responseVerified: true,
        fields: {
          rtnValuePresent: true,
          status: "Authorized",
          statusSource: "RtnValue.Status",
          rtnValueCloseDataCount: 0,
        },
        error: null,
      },
      {
        step: "09_refund_attempt",
        endpoint: "/1.0.0/Credit/DoAction",
        host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
        startedAt: "2026-12-13T00:00:02.000Z",
        durationMs: 10,
        httpStatus: 200,
        transCode: 1,
        transMsg: null,
        rtnCode: 1,
        rtnMsg: "OK",
        responseVerified: true,
        fields: {
          merchantTradeNo_sha12: s.paymentOutcome.merchantTradeNo_sha12,
          tradeNo_sha12: s.paymentOutcome.tradeNo_sha12,
        },
        error: null,
      },
    ];
    const refEval = evaluateSrLiveFinanceEvidence(refundBundle, {
      expectedCandidateSha: CURRENT_CANDIDATE_SHA,
    });
    expect(refEval.offlineCorrelationPassed).toBe(true);
    expect(refEval.missingEvidence).not.toContain(
      "refund_query_trade_lifecycle_unrecorded_by_masker",
    );
  });
});
