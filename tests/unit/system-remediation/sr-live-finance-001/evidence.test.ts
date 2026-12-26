import { createHash } from "node:crypto";
import util from "node:util";
import { describe, expect, it, vi } from "vitest";
import type {
  PartnerChannelEntryRecord,
  PartnerEligibilityIntegrationContractRecord,
  PassengerPaymentStatus,
} from "@drts/contracts";

import { ApiRequestError } from "../../../../apps/api/src/common/api-envelope";
import type { BootstrapRequestIdentity } from "../../../../apps/api/src/common/auth";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { BillingSettlementController } from "../../../../apps/api/src/modules/billing-settlement/billing-settlement.controller";
import type { BillingSettlementRepository } from "../../../../apps/api/src/modules/billing-settlement/billing-settlement.repository";
import { BillingSettlementService } from "../../../../apps/api/src/modules/billing-settlement/billing-settlement.service";
import {
  PassengerCoreManualPaymentRecoveryPort,
  PlatformManualPaymentRecoveryPort,
  UnavailablePaymentRecoveryPort,
} from "../../../../apps/api/src/modules/billing-settlement/payment-recovery.port";
import {
  buildEcpayEnvelope,
  deriveEcpayMerchantMemberId,
  deriveEcpayMerchantTradeNo,
  normalizeEcpayEnvelopeInput,
  normalizeEcpayPhone,
  verifyAndUnwrapEcpayEnvelope,
} from "../../../../apps/api/src/modules/passenger-app/payment/ecpay-cipher";
import {
  ECPAY_PROD_BASE_URL,
  ECPAY_PROD_PAYMENT_BASE_URL,
  ECPAY_STAGE_BASE_URL,
  ECPAY_STAGE_PAYMENT_BASE_URL,
  EcpayPaymentProvider,
  minorUnitsToWholeTwd,
} from "../../../../apps/api/src/modules/passenger-app/payment/ecpay-payment-provider";
import { paymentCapturePolicyFromEnv } from "../../../../apps/api/src/modules/passenger-app/payment/payment-capture.config";
import { captureDisposition } from "../../../../apps/api/src/modules/passenger-app/payment/payment-capture.policy";
import type { PassengerAccountService } from "../../../../apps/api/src/modules/passenger-app/account/passenger-account.service";
import type { PaymentChargeRepository } from "../../../../apps/api/src/modules/passenger-app/payment/payment-charge.repository";
import { PaymentChargeService } from "../../../../apps/api/src/modules/passenger-app/payment/payment-charge.service";
import { PaymentMethodController } from "../../../../apps/api/src/modules/passenger-app/payment/payment-method.controller";
import { PaymentMethodRepository } from "../../../../apps/api/src/modules/passenger-app/payment/payment-method.repository";
import {
  PaymentMethodService,
  paymentMethodId,
} from "../../../../apps/api/src/modules/passenger-app/payment/payment-method.service";
import type { PaymentRuntime } from "../../../../apps/api/src/modules/passenger-app/payment/payment-runtime.config";
import type { PaymentRefundRepository } from "../../../../apps/api/src/modules/passenger-app/payment/payment-refund.repository";
import { PaymentRefundService } from "../../../../apps/api/src/modules/passenger-app/payment/payment-refund.service";
import { PaymentTokenCipher } from "../../../../apps/api/src/modules/passenger-app/payment/payment-token-cipher";
import {
  BANK_CARD_INLINE_ELIGIBILITY_ADAPTER_CODE,
  BankCardInlineEligibilityAdapter,
} from "../../../../apps/api/src/modules/tenant-partner/bank-card-inline-eligibility.adapter";
import {
  REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE,
  ReferenceTokenEligibilityAdapter,
} from "../../../../apps/api/src/modules/tenant-partner/reference-token-eligibility.adapter";
import {
  Redactor,
  STAGE_TEST_CARD,
  createRecordingFetch,
  describeCallbackBodyShape,
  diagnoseEnvelopeVerification,
  digest12,
  type EcpayCallRecord,
} from "../../../e2e/pax-psp-sandbox/evidence";
import {
  PAX_PSP_STAGE_RECEIPT_SCHEMA,
  PAX_STAGE_CAPTURE_POLICY,
  PAYMENT_RECOVERY_POST_SUCCESS_HTTP_STATUS,
  SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
  SR_LIVE_FINANCE_PARENT_TASK_ID,
  SR_LIVE_FINANCE_REQUIRED_ACCEPTANCE_KEYS,
  classifyErpReconciliationEvidence,
  classifyIssuerEligibilityEvidence,
  classifyPaymentRecoveryEvidence,
  classifyRefundEvidence,
  evaluateSrLiveFinanceEvidence,
  scanDeidentifiedPayloadForLeaks,
  validatePaymentScenarioReceipt,
  validateSandboxAuthorization,
  type ErpReconciliationEvidence,
  type IssuerEligibilityEvidence,
  type PaymentRecoveryEvidence,
  type PaymentScenarioReceipt,
  type RefundRecordEvidence,
  type SandboxAuthorizationEvidence,
  type SrLiveFinanceEvidenceBundle,
} from "../../../e2e/system-remediation/sr-live-finance-001/evidence";

const CURRENT_CANDIDATE_SHA = "5a490d70af7a6a806a659bff38db4214f9cb4505";
const HISTORICAL_2C0AC440_SHA = "2c0ac4409e9c501c02aa812f7065045786d51397";

const PRIMARY_ORDER_ID = "00000000-0000-4000-8000-000000000101";
const PRIMARY_PAYMENT_ID = `pax-payment:${PRIMARY_ORDER_ID}`;
const TIMEOUT_ORDER_ID = "00000000-0000-4000-8000-000000000103";
const TIMEOUT_PAYMENT_ID = `pax-payment:${TIMEOUT_ORDER_ID}`;
const PRIMARY_METHOD_ID = "00000000-0000-4000-8000-000000000022";

const PLATFORM_IDENTITY = {
  authMode: "jwt",
  actorType: "staff",
  actorId: "platform-admin-001",
  realm: "platform",
  tenantId: null,
  roleFamilies: [],
  roles: [],
  scopes: ["billing:write"],
  requestId: null,
} as unknown as BootstrapRequestIdentity;

function getReflectMetadata(key: string, target: object): unknown {
  const reflect = Reflect as unknown as {
    getMetadata?: (metadataKey: string, metadataTarget: object) => unknown;
  };
  return reflect.getMetadata?.(key, target);
}

function syntheticDigest12(label: string): string {
  return createHash("sha256").update(label, "utf8").digest("hex").slice(0, 12);
}

function recordsFinishIso(
  recs: ReadonlyArray<{ startedAt: string; durationMs: number }>,
): string {
  return new Date(
    Math.max(...recs.map((r) => Date.parse(r.startedAt) + r.durationMs)),
  ).toISOString();
}

function buildSyntheticAuth(
  overrides: Partial<SandboxAuthorizationEvidence> = {},
): SandboxAuthorizationEvidence {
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
    ...overrides,
  };
}

function buildScenarioReceipt(
  scenario: PaymentScenarioReceipt["scenario"],
  overrides: Partial<PaymentScenarioReceipt> = {},
): PaymentScenarioReceipt {
  const orderId =
    scenario === "success"
      ? PRIMARY_ORDER_ID
      : scenario === "declined"
        ? "00000000-0000-4000-8000-000000000102"
        : scenario === "timeout"
          ? "00000000-0000-4000-8000-000000000103"
          : "00000000-0000-4000-8000-000000000104";
  const paymentId = `pax-payment:${orderId}`;
  const captureKey = `pax:capture:${orderId}`;
  const captureRefDigest = syntheticDigest12(`capture:${orderId}`);
  const expectedMerchantTradeNoSha12 = digest12(
    deriveEcpayMerchantTradeNo(captureKey),
  );

  if (scenario === "declined") {
    const disposition = captureDisposition(
      {
        retryDelaysMs: [],
        retryDefinitiveDeclines: false,
        unknownReadbackDelaysMs: [],
      },
      {
        result: { status: "failed", error: "card_declined", retryable: false },
        attemptCount: 1,
        readbackCount: 0,
        now: new Date("2026-12-13T00:00:00.000Z"),
      },
    );
    return {
      schema: PAX_PSP_STAGE_RECEIPT_SCHEMA,
      candidateSha: CURRENT_CANDIDATE_SHA,
      scenario: "declined",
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
        status: "failed",
        errorCode: disposition.error,
        providerCaptureRef_sha12: null,
        merchantTradeNo_sha12: expectedMerchantTradeNoSha12,
        tradeNo_sha12: syntheticDigest12(`trade:${orderId}`),
        attemptCount: 1,
        readbackCount: 0,
        nextOperation: disposition.nextOperation,
      },
      dualLedger: {
        chargeRecord: {
          orderId,
          paymentId,
          status: disposition.status,
          amountMinor: 8500,
          providerCaptureRef_sha12: null,
          rowCount: 1,
          idempotencyKey: captureKey,
          idempotencyOutcome: "failed",
        },
        billingPayment: {
          orderId,
          paymentId,
          status: disposition.status,
          amountMinor: 8500,
          providerPaymentRef_sha12: null,
          rowCount: 1,
        },
        electronicReceipt: {
          verified: false,
          orderId,
        },
      },
      isSynthetic: true,
      ...overrides,
    };
  }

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
        merchantTradeNo_sha12: expectedMerchantTradeNoSha12,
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
        electronicReceipt: {
          verified: false,
          orderId,
        },
      },
      isSynthetic: true,
      ...overrides,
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
      status: "completed",
      errorCode: null,
      providerCaptureRef_sha12: captureRefDigest,
      merchantTradeNo_sha12: expectedMerchantTradeNoSha12,
      tradeNo_sha12: syntheticDigest12(`trade:${orderId}`),
      attemptCount: 1,
      readbackCount: 0,
      nextOperation: null,
    },
    dualLedger: {
      chargeRecord: {
        orderId,
        paymentId,
        status: "captured",
        amountMinor: 8500,
        providerCaptureRef_sha12: captureRefDigest,
        rowCount: 1,
        idempotencyKey: captureKey,
        idempotencyOutcome: "completed",
      },
      billingPayment: {
        orderId,
        paymentId,
        status: "captured",
        amountMinor: 8500,
        providerPaymentRef_sha12: captureRefDigest,
        rowCount: 1,
      },
      electronicReceipt: {
        verified: true,
        orderId,
        receiptHtmlContainsMaskedCard: true,
        receiptPdfMagicHeader: "%PDF-1.7",
      },
    },
    isSynthetic: true,
    ...overrides,
  };
}

function buildSyntheticBundle(
  overrides: Partial<SrLiveFinanceEvidenceBundle> = {},
): SrLiveFinanceEvidenceBundle {
  return {
    schema: SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
    parentTaskId: SR_LIVE_FINANCE_PARENT_TASK_ID,
    candidateSha: CURRENT_CANDIDATE_SHA,
    evidenceOrigin: "synthetic_offline_fixture",
    sandboxAuthorization: buildSyntheticAuth(),
    scenarios: [
      buildScenarioReceipt("success"),
      buildScenarioReceipt("declined"),
      buildScenarioReceipt("timeout"),
      buildScenarioReceipt("duplicate_callback"),
    ],
    issuerEligibility: null,
    paymentRecovery: null,
    refundRecord: null,
    erpReconciliation: null,
    ...overrides,
  };
}

function buildPartnerEntry(
  overrides: Partial<PartnerChannelEntryRecord> = {},
): PartnerChannelEntryRecord {
  return {
    partnerId: "partner-bank-001",
    partnerCode: "BANK_DEMO",
    partnerType: "bank_partner",
    programId: "program-airport-001",
    programCode: "AIRPORT",
    tenantId: "tenant-demo-001",
    bankCode: "812",
    entrySlug: "bank-demo-fixture",
    displayName: "Bank Demo Fixture",
    businessDispatchSubtype: "credit_card_airport_transfer",
    authMode: "partner_api_key",
    eligibilityMode: "bank_card_inline",
    entryHost: null,
    entryPath: null,
    themeAccent: null,
    brandingMetadata: null,
    eligibilityContract: null,
    status: "active",
    activeFlag: true,
    revokedAt: null,
    revokedBy: null,
    revokeReason: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    auditMetadata: {
      source: "test_fixture",
      requestId: null,
      createdBy: null,
      updatedBy: null,
    },
    ...overrides,
  };
}

function buildEligibilityContract(
  overrides: Partial<PartnerEligibilityIntegrationContractRecord> = {},
): PartnerEligibilityIntegrationContractRecord {
  return {
    contractId: "contract-fixture-001",
    adapterCode: BANK_CARD_INLINE_ELIGIBILITY_ADAPTER_CODE,
    adapterKind: "issuer_card_lookup",
    adapterVersion: "v1",
    eligibilityMode: "bank_card_inline",
    decisionTtlSeconds: 3600,
    retryPolicy: null,
    manualFallbackPolicy: null,
    sensitiveDataPolicy: null,
    notes: [],
    ...overrides,
  };
}

function buildPaymentRepositoryDouble(
  action: "retry_capture" | "begin_manual_recovery",
  options: {
    orderId?: string;
    status?: PassengerPaymentStatus;
    isEnabled?: boolean;
  } = {},
) {
  const targetOrderId = options.orderId ?? PRIMARY_ORDER_ID;
  const targetPaymentId = `pax-payment:${targetOrderId}`;
  const payment = {
    paymentId: targetPaymentId,
    orderId: targetOrderId,
    tripId: null,
    providerPaymentRef: null,
    status: options.status ?? ("failed" as const),
    amountMinor: 8500,
    currency: "TWD",
    attemptCount: 1,
    availableActions: [
      { action: "retry_capture", enabled: true, riskLevel: "high" as const },
      {
        action: "begin_manual_recovery",
        enabled: true,
        riskLevel: "medium" as const,
      },
    ],
    recoveryState: null,
    lastRecoveryAction: null,
    updatedAt: "2026-12-13T00:00:00.000Z",
  };

  const commands = new Map<
    string,
    {
      state: "processing" | "accepted" | "completed" | "failed";
      receipt: unknown;
    }
  >();

  const claimSpy = vi.fn(
    async (input: {
      recoveryCommandId: string;
      paymentId: string;
      idempotencyKey: string;
    }) => {
      commands.set(input.idempotencyKey, {
        state: "processing",
        receipt: null,
      });
      return {
        claimed: true,
        command: {
          recoveryCommandId: input.recoveryCommandId,
          paymentId: input.paymentId,
          orderId: payment.orderId,
          action,
          idempotencyKey: input.idempotencyKey,
          state: "processing" as const,
          receipt: null,
          createdAt: "2026-12-13T00:00:00.000Z",
          updatedAt: "2026-12-13T00:00:00.000Z",
        },
      };
    },
  );

  const completeSpy = vi.fn(
    async (input: { state: "accepted" | "completed"; receipt: unknown }) => {
      for (const [key, value] of commands) {
        if (value.state === "processing") {
          commands.set(key, { state: input.state, receipt: input.receipt });
          break;
        }
      }
    },
  );

  const repository = {
    isEnabled: () => options.isEnabled ?? true,
    findMultiTaxiPaymentException: vi.fn(async () => payment),
    findMultiTaxiPaymentRecoveryCommand: vi.fn(
      async (paymentId: string, cmdAction: string, idempotencyKey: string) => {
        const existing = commands.get(idempotencyKey);
        if (!existing) return null;
        return {
          recoveryCommandId: "recovery-cmd-001",
          paymentId,
          orderId: payment.orderId,
          action: cmdAction,
          idempotencyKey,
          state: existing.state,
          receipt: existing.receipt,
          createdAt: "2026-12-13T00:00:00.000Z",
          updatedAt: "2026-12-13T00:00:00.000Z",
        };
      },
    ),
    claimMultiTaxiPaymentRecoveryCommand: claimSpy,
    completeMultiTaxiPaymentRecoveryCommand: completeSpy,
    failMultiTaxiPaymentRecoveryCommand: vi.fn(async () => undefined),
  } as unknown as BillingSettlementRepository;

  return { repository, claimSpy, completeSpy };
}

describe("SR-LIVE-FINANCE-001-DEV — Offline Financial Sandbox Evidence Regression", () => {
  describe("A. Same-version correlation & synthetic data non-live guard", () => {
    it("passes offline correlation for a valid 4-scenario synthetic bundle but NEVER passes live acceptance", () => {
      const bundle = buildSyntheticBundle();
      const report = evaluateSrLiveFinanceEvidence(bundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });

      expect(report.parentTaskId).toBe(SR_LIVE_FINANCE_PARENT_TASK_ID);
      expect(report.leakFindings).toEqual([]);
      expect(report.isSynthetic).toBe(true);
      expect(report.offlineCorrelationPassed).toBe(true);
      expect(report.liveAcceptancePassed).toBe(false);
      expect(report.rejectionCodes).toContain(
        "synthetic_data_cannot_satisfy_live_acceptance",
      );
      expect(report.missingEvidence).toContain(
        "issuer_vendor_contract_undefined_in_repo",
      );
      expect(report.missingEvidence).toContain(
        "erp_provider_contract_undefined_in_repo",
      );

      for (const key of SR_LIVE_FINANCE_REQUIRED_ACCEPTANCE_KEYS) {
        expect(report.gates[key].satisfied).toBe(false);
        expect(report.gates[key].status).toBe("rejected");
        expect(report.gates[key].reasons).toContain(
          "synthetic_data_cannot_satisfy_live_acceptance",
        );
      }
    });

    it("refuses live acceptance even when evidenceOrigin claims live_sandbox_run if any synthetic/localhost indicator is present", () => {
      const spoofed = buildSyntheticBundle({
        evidenceOrigin: "live_sandbox_run",
        sandboxAuthorization: buildSyntheticAuth({
          isSynthetic: false,
          runUrl: "http://localhost:3000/runs/1",
          runId: "local-1",
        }),
      });
      const report = evaluateSrLiveFinanceEvidence(spoofed, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });

      expect(report.isSynthetic).toBe(true);
      expect(report.liveAcceptancePassed).toBe(false);
      expect(report.gates.authorized_financial_sandbox.satisfied).toBe(false);
    });

    it("rejects cross-version receipts (e.g., historical 2c0ac440 evaluated against current candidate SHA)", () => {
      const staleScenario = buildScenarioReceipt("success", {
        candidateSha: HISTORICAL_2C0AC440_SHA,
      });
      const report = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            staleScenario,
            buildScenarioReceipt("declined"),
            buildScenarioReceipt("timeout"),
            buildScenarioReceipt("duplicate_callback"),
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );

      expect(report.offlineCorrelationPassed).toBe(false);
      expect(report.liveAcceptancePassed).toBe(false);
      expect(report.scenarioResults.success.valid).toBe(false);
      expect(report.scenarioResults.success.rejectionCodes).toContain(
        "cross_version_candidate_sha_mismatch",
      );
      expect(report.gates.live_candidate_sha.status).toBe("rejected");
      expect(report.gates.live_candidate_sha.reasons).toContain(
        "cross_version_candidate_sha_mismatch",
      );
    });

    it("rejects short/non-40-hex candidate SHA values", () => {
      const report = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({ candidateSha: "2c0ac440" }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );

      expect(report.offlineCorrelationPassed).toBe(false);
      expect(report.rejectionCodes).toContain(
        "cross_version_candidate_sha_mismatch",
      );
    });
  });

  describe("B. Isolated sandbox authorization fail-closed", () => {
    it("rejects production environment, timeout-as-authorization, fake providers, and placeholder authorization refs", () => {
      const cases: Array<{
        patch: Partial<SandboxAuthorizationEvidence>;
        expectedCode: string;
      }> = [
        {
          patch: { authorized: false },
          expectedCode: "sandbox_not_authorized",
        },
        {
          patch: { isolatedSandbox: false },
          expectedCode: "sandbox_isolation_required",
        },
        {
          patch: { productionMoneyForbidden: false },
          expectedCode: "sandbox_isolation_required",
        },
        {
          patch: { environmentMode: "production" },
          expectedCode: "production_or_non_isolated_environment_rejected",
        },
        {
          patch: { serverType: "Prod" },
          expectedCode: "production_or_non_isolated_environment_rejected",
        },
        {
          patch: { sandboxFlag: false },
          expectedCode: "production_or_non_isolated_environment_rejected",
        },
        {
          patch: { authorizationSource: "timeout_fallback" },
          expectedCode: "timeout_cannot_substitute_authorization",
        },
        {
          patch: { provider: "fake" },
          expectedCode: "non_real_payment_provider_rejected",
        },
        {
          patch: { authorizationRef: "TBD" },
          expectedCode: "missing_authorization_ref",
        },
      ];

      for (const { patch, expectedCode } of cases) {
        const report = evaluateSrLiveFinanceEvidence(
          buildSyntheticBundle({
            sandboxAuthorization: buildSyntheticAuth(patch),
          }),
          { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
        );
        expect(report.offlineCorrelationPassed).toBe(false);
        expect(report.rejectionCodes).toContain(expectedCode);
      }
    });
  });

  describe("C. Payment scenarios (success, declined, timeout, duplicate_callback) & dual-ledger invariants", () => {
    it("rejects timeout scenarios that infer capture without readback", () => {
      const badTimeout = buildScenarioReceipt("timeout", {
        timeoutResolution: "unresolved_readback_pending",
        paymentOutcome: {
          status: "completed",
          errorCode: null,
          providerCaptureRef_sha12: syntheticDigest12("bad-timeout"),
          merchantTradeNo_sha12: syntheticDigest12("mtn-bad-timeout"),
          tradeNo_sha12: syntheticDigest12("trade-bad-timeout"),
          attemptCount: 1,
          readbackCount: 0,
          nextOperation: null,
        },
      });
      const report = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            buildScenarioReceipt("success"),
            buildScenarioReceipt("declined"),
            badTimeout,
            buildScenarioReceipt("duplicate_callback"),
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );

      expect(report.offlineCorrelationPassed).toBe(false);
      expect(report.scenarioResults.timeout.valid).toBe(false);
      expect(report.scenarioResults.timeout.rejectionCodes).toContain(
        "timeout_inferred_capture_forbidden",
      );
    });

    it("accepts timeout resolved via explicit readback with zero extra capture calls", () => {
      const orderId = "00000000-0000-4000-8000-000000000103";
      const captureDigest = syntheticDigest12(`readback-capture:${orderId}`);
      const resolvedTimeout = buildScenarioReceipt("timeout", {
        timeoutResolution: "resolved_captured_via_readback",
        paymentOutcome: {
          status: "completed",
          errorCode: null,
          providerCaptureRef_sha12: captureDigest,
          merchantTradeNo_sha12: digest12(
            deriveEcpayMerchantTradeNo(`pax:capture:${orderId}`),
          ),
          tradeNo_sha12: syntheticDigest12(`trade:${orderId}`),
          attemptCount: 1,
          readbackCount: 1,
          nextOperation: null,
        },
        dualLedger: {
          chargeRecord: {
            orderId,
            paymentId: `pax-payment:${orderId}`,
            status: "captured",
            amountMinor: 8500,
            providerCaptureRef_sha12: captureDigest,
            rowCount: 1,
            idempotencyKey: `pax:capture:${orderId}`,
            idempotencyOutcome: "completed",
          },
          billingPayment: {
            orderId,
            paymentId: `pax-payment:${orderId}`,
            status: "captured",
            amountMinor: 8500,
            providerPaymentRef_sha12: captureDigest,
            rowCount: 1,
          },
          electronicReceipt: {
            verified: true,
            orderId,
            receiptHtmlContainsMaskedCard: true,
            receiptPdfMagicHeader: "%PDF-1.7",
          },
        },
      });

      const report = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            buildScenarioReceipt("success"),
            buildScenarioReceipt("declined"),
            resolvedTimeout,
            buildScenarioReceipt("duplicate_callback"),
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );

      expect(report.scenarioResults.timeout.valid).toBe(true);
      expect(report.offlineCorrelationPassed).toBe(true);
    });

    it("rejects duplicate callback causing duplicate ledger rows or extra PSP capture calls", () => {
      const baseDup = buildScenarioReceipt("duplicate_callback");
      const badDup = buildScenarioReceipt("duplicate_callback", {
        callbackDelivery: {
          ...baseDup.callbackDelivery,
          captureReplayZeroExtraPspCalls: false,
          pspTokensRowCountAfterReplay: 2,
        },
        dualLedger: {
          ...baseDup.dualLedger,
          billingPayment: {
            ...baseDup.dualLedger.billingPayment,
            rowCount: 2,
          },
        },
      });

      const report = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            buildScenarioReceipt("success"),
            buildScenarioReceipt("declined"),
            buildScenarioReceipt("timeout"),
            badDup,
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );

      expect(report.offlineCorrelationPassed).toBe(false);
      expect(report.scenarioResults.duplicate_callback.valid).toBe(false);
      expect(
        report.scenarioResults.duplicate_callback.rejectionCodes,
      ).toContain("duplicate_callback_ledger_duplication");
      expect(
        report.scenarioResults.duplicate_callback.rejectionCodes,
      ).toContain("duplicate_ledger_entry_detected");
    });

    it("rejects fabricated callbacks and declined receipts that claim captured ledger", () => {
      const baseDeclined = buildScenarioReceipt("declined");
      const badDeclined = buildScenarioReceipt("declined", {
        callbackDelivery: {
          ...baseDeclined.callbackDelivery,
          fabricatedCallbackUsed: true,
          mode: "fabricated",
        },
        dualLedger: {
          ...baseDeclined.dualLedger,
          chargeRecord: {
            ...baseDeclined.dualLedger.chargeRecord,
            status: "captured",
          },
        },
      });

      const report = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            buildScenarioReceipt("success"),
            badDeclined,
            buildScenarioReceipt("timeout"),
            buildScenarioReceipt("duplicate_callback"),
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );

      expect(report.offlineCorrelationPassed).toBe(false);
      expect(report.scenarioResults.declined.rejectionCodes).toContain(
        "fabricated_callback_rejected",
      );
      expect(report.scenarioResults.declined.rejectionCodes).toContain(
        "ledger_status_mismatch",
      );
      expect(report.scenarioResults.declined.rejectionCodes).toContain(
        "declined_scenario_contract_violation",
      );
    });
  });

  describe("D. Cross-order correlation & missing-evidence rejection", () => {
    it("rejects cross-order mismatches between productOrder, dualLedger, refund, and recovery records", () => {
      const baseSuccess = buildScenarioReceipt("success");
      const mismatchedSuccess = buildScenarioReceipt("success", {
        dualLedger: {
          ...baseSuccess.dualLedger,
          billingPayment: {
            ...baseSuccess.dualLedger.billingPayment,
            orderId: "00000000-0000-4000-8000-000000000999",
            amountMinor: 9900,
          },
        },
      });

      const mismatchedRefund: RefundRecordEvidence = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: "00000000-0000-4000-8000-000000000999",
        paymentId: "pax-payment:00000000-0000-4000-8000-000000000999",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        refundIdempotencyKey: "pax:refund:00000000-0000-4000-8000-000000000999",
        controllerHttpStatus: 201,
        refundReplayHttpStatus: 201,
        dbChargeStatusAfterRefund: "refunded",
        dbBillingStatusAfterRefund: "refunded",
        dbRefundJournalOutcome: "completed",
        providerRefundRef_sha12: syntheticDigest12("refund-mismatch"),
        errorCode: null,
        classification: "stage_refund_succeeded_via_product_controller",
        isSynthetic: true,
      };

      const report = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            mismatchedSuccess,
            buildScenarioReceipt("declined"),
            buildScenarioReceipt("timeout"),
            buildScenarioReceipt("duplicate_callback"),
          ],
          refundRecord: mismatchedRefund,
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );

      expect(report.offlineCorrelationPassed).toBe(false);
      expect(report.rejectionCodes).toContain(
        "cross_order_correlation_mismatch",
      );
      expect(report.rejectionCodes).toContain("ledger_amount_mismatch");
      expect(report.refundClassification.category).toBe(
        "rejected_invalid_refund_receipt",
      );
    });

    it("fails closed with explicit missing-evidence gaps when scenarios or issuer/ERP contracts are absent", () => {
      const partial = buildSyntheticBundle({
        scenarios: [buildScenarioReceipt("success")],
      });
      const report = evaluateSrLiveFinanceEvidence(partial, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });

      expect(report.liveAcceptancePassed).toBe(false);
      expect(report.missingEvidence).toContain("missing_scenario:declined");
      expect(report.missingEvidence).toContain("missing_scenario:timeout");
      expect(report.missingEvidence).toContain(
        "missing_scenario:duplicate_callback",
      );
      expect(report.issuerClassification.category).toBe(
        "missing_issuer_contract_or_evidence",
      );
      expect(report.erpClassification.category).toBe(
        "missing_erp_contract_or_receipt",
      );
    });
  });

  describe("E. Real product contracts (#3703, C075, audit-recovery-providers-20261002, 2c0ac440, C074/C113)", () => {
    it("distinguishes #3703 issuer demo heuristic and strict fail-closed from a real issuer sandbox receipt", async () => {
      const devBankAdapter = new BankCardInlineEligibilityAdapter({
        DRTS_ENV: "development",
      });
      const devBankOut = await devBankAdapter.verify({
        entry: buildPartnerEntry(),
        contract: buildEligibilityContract(),
        command: { entrySlug: "bank-demo-fixture", cardLast4: "2468" },
      });
      const devBankEvidence: IssuerEligibilityEvidence = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        adapterCode: BANK_CARD_INLINE_ELIGIBILITY_ADAPTER_CODE,
        verificationStatus: devBankOut.verificationStatus,
        decisionSource: devBankOut.decisionSource,
        verificationReasonCode: devBankOut.verificationReasonCode,
        issuerAuthorizationRef_sha12: devBankOut.issuerAuthorizationRef
          ? syntheticDigest12(devBankOut.issuerAuthorizationRef)
          : null,
        referenceTokenHash: devBankOut.referenceTokenHash,
        upstreamHttpStatus: devBankOut.upstreamHttpStatus,
        issuerVendorContractStatus: "undefined_in_repo",
        liveUpstreamConfirmed: false,
        isSynthetic: true,
      };
      const devClassification = classifyIssuerEligibilityEvidence(
        devBankEvidence,
        CURRENT_CANDIDATE_SHA,
        PRIMARY_ORDER_ID,
      );
      expect(devClassification.category).toBe("demo_heuristic");
      expect(devClassification.canSatisfyLiveGate).toBe(false);

      const strictRefAdapter = new ReferenceTokenEligibilityAdapter({
        DRTS_ENV: "staging",
      });
      const strictRefOut = await strictRefAdapter.verify({
        entry: buildPartnerEntry({ eligibilityMode: "reference_required" }),
        contract: buildEligibilityContract({
          adapterCode: REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE,
          adapterKind: "issuer_reference_lookup",
          eligibilityMode: "reference_required",
        }),
        command: {
          entrySlug: "bank-demo-fixture",
          referenceToken: "synthetic-token-001",
        },
      });
      const strictClassification = classifyIssuerEligibilityEvidence(
        {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          adapterCode: REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE,
          verificationStatus: strictRefOut.verificationStatus,
          decisionSource: strictRefOut.decisionSource,
          verificationReasonCode: strictRefOut.verificationReasonCode,
          issuerAuthorizationRef_sha12: null,
          referenceTokenHash: strictRefOut.referenceTokenHash,
          upstreamHttpStatus: strictRefOut.upstreamHttpStatus,
          issuerVendorContractStatus: "undefined_in_repo",
          liveUpstreamConfirmed: false,
          isSynthetic: true,
        },
        CURRENT_CANDIDATE_SHA,
        PRIMARY_ORDER_ID,
      );
      expect(strictClassification.category).toBe(
        "strict_mode_unconfigured_fail_closed",
      );
      expect(strictClassification.canSatisfyLiveGate).toBe(false);
      expect(strictClassification.missingEvidence).toContain(
        "issuer_vendor_contract_undefined_in_repo",
      );

      // Even if someone claims liveUpstreamConfirmed=true on the demo-only repo adapter, reject it
      const spoofedDemoAdapter = classifyIssuerEligibilityEvidence(
        {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          adapterCode: BANK_CARD_INLINE_ELIGIBILITY_ADAPTER_CODE,
          verificationStatus: "eligible",
          decisionSource: "issuer_realtime",
          verificationReasonCode: "CARD_PROGRAM_MATCHED",
          issuerAuthorizationRef_sha12: syntheticDigest12("spoofed-issuer"),
          referenceTokenHash: null,
          upstreamHttpStatus: 200,
          issuerVendorContractStatus: "contracted_and_verified",
          liveUpstreamConfirmed: true,
        },
        CURRENT_CANDIDATE_SHA,
        PRIMARY_ORDER_ID,
      );
      expect(spoofedDemoAdapter.category).toBe(
        "rejected_invalid_issuer_receipt",
      );
      expect(spoofedDemoAdapter.canSatisfyLiveGate).toBe(false);
    });

    it("recognizes the actual recapture policy denial without treating it as a retry", async () => {
      const { repository, claimSpy, completeSpy } =
        buildPaymentRepositoryDouble("retry_capture");
      const port = new PassengerCoreManualPaymentRecoveryPort(
        {} as PaymentChargeService,
      );
      const service = new BillingSettlementService(
        new AuditNotificationService(),
        repository,
        undefined,
        port,
      );
      const idempotencyKey = `idem-retry-${PRIMARY_ORDER_ID}`;
      const error = await service
        .executeMultiTaxiPaymentRecovery(
          PRIMARY_ORDER_ID,
          "retry_capture",
          undefined,
          PLATFORM_IDENTITY,
          { idempotencyKey },
        )
        .then(
          () => null,
          (e: ApiRequestError) => e,
        );
      expect(error).toMatchObject({
        status: 409,
        response: { error: { code: "payment_recapture_policy_not_approved" } },
      });
      expect(claimSpy).not.toHaveBeenCalled();
      expect(completeSpy).not.toHaveBeenCalled();
      const rejection: PaymentRecoveryEvidence = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        paymentId: PRIMARY_PAYMENT_ID,
        action: "retry_capture",
        idempotencyKey,
        providerAdapterName: port.constructor.name,
        pspContractProvisioned: true,
        httpStatus: 409,
        resultStatus: "rejected",
        errorCode: port.policyHoldReasonCode("retry_capture"),
        resultingLedgerStatus: "failed",
        providerCaptureRef_sha12: null,
        idempotentReplayVerified: false,
      };
      const judge = (patch: Partial<PaymentRecoveryEvidence>) =>
        classifyPaymentRecoveryEvidence(
          { ...rejection, ...patch },
          CURRENT_CANDIDATE_SHA,
          PRIMARY_ORDER_ID,
          PRIMARY_PAYMENT_ID,
          { priorPaymentStatus: "failed" },
        );
      expect(judge({})).toEqual({
        category: "retry_capture_policy_hold",
        canSatisfyLiveRetryCapture: false,
        rejectionCodes: [],
        missingEvidence: ["payment_recapture_policy_not_approved"],
      });
      const invalid: Partial<PaymentRecoveryEvidence>[] = [
        { httpStatus: 201 },
        { resultStatus: "completed" },
        { action: "begin_manual_recovery" },
        { providerAdapterName: "UnavailablePaymentRecoveryPort" },
        { pspContractProvisioned: false },
        { resultingLedgerStatus: "captured" },
        { providerCaptureRef_sha12: syntheticDigest12("unexpected-capture") },
        { candidateSha: "b".repeat(40) },
        { paymentId: TIMEOUT_PAYMENT_ID },
      ];
      for (const patch of invalid) {
        const classified = judge(patch);
        expect(classified.canSatisfyLiveRetryCapture).toBe(false);
        expect(classified.rejectionCodes.length).toBeGreaterThan(0);
      }
    });

    it("distinguishes unprovisioned retry_capture denial and internal manual recovery from external PSP retry_capture", async () => {
      const audit = new AuditNotificationService();
      const { repository: retryRepo } =
        buildPaymentRepositoryDouble("retry_capture");
      const retryService = new BillingSettlementService(
        audit,
        retryRepo,
        undefined,
        new PlatformManualPaymentRecoveryPort(),
      );

      let capturedErrorCode: string | null = null;
      let capturedHttpStatus = 500;
      try {
        await retryService.executeMultiTaxiPaymentRecovery(
          PRIMARY_ORDER_ID,
          "retry_capture",
          undefined,
          PLATFORM_IDENTITY,
          { idempotencyKey: `idem-retry-${PRIMARY_ORDER_ID}` },
        );
      } catch (err: unknown) {
        const apiErr = err as {
          status?: number;
          response?: { error?: { code?: string } };
        };
        capturedHttpStatus = apiErr.status ?? 500;
        capturedErrorCode = apiErr.response?.error?.code ?? null;
      }

      const retryDenialEvidence: PaymentRecoveryEvidence = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        paymentId: PRIMARY_PAYMENT_ID,
        action: "retry_capture",
        idempotencyKey: `idem-retry-${PRIMARY_ORDER_ID}`,
        providerAdapterName: "PlatformManualPaymentRecoveryPort",
        pspContractProvisioned: false,
        httpStatus: capturedHttpStatus,
        resultStatus: "rejected",
        errorCode: capturedErrorCode,
        resultingLedgerStatus: "failed",
        providerCaptureRef_sha12: null,
        idempotentReplayVerified: true,
        isSynthetic: true,
      };
      const retryDenialClass = classifyPaymentRecoveryEvidence(
        retryDenialEvidence,
        CURRENT_CANDIDATE_SHA,
        PRIMARY_ORDER_ID,
        PRIMARY_PAYMENT_ID,
      );
      expect(retryDenialClass.category).toBe(
        "unprovisioned_retry_capture_denial",
      );
      expect(retryDenialClass.canSatisfyLiveRetryCapture).toBe(false);

      const { repository: manualRepo } = buildPaymentRepositoryDouble(
        "begin_manual_recovery",
      );
      const manualService = new BillingSettlementService(
        audit,
        manualRepo,
        undefined,
        new PlatformManualPaymentRecoveryPort(),
      );
      const manualOut = await manualService.executeMultiTaxiPaymentRecovery(
        PRIMARY_ORDER_ID,
        "begin_manual_recovery",
        undefined,
        PLATFORM_IDENTITY,
        { idempotencyKey: `idem-manual-${PRIMARY_ORDER_ID}` },
      );
      const manualClass = classifyPaymentRecoveryEvidence(
        {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          paymentId: PRIMARY_PAYMENT_ID,
          action: "begin_manual_recovery",
          idempotencyKey: `idem-manual-${PRIMARY_ORDER_ID}`,
          providerAdapterName: "PlatformManualPaymentRecoveryPort",
          pspContractProvisioned: false,
          httpStatus: PAYMENT_RECOVERY_POST_SUCCESS_HTTP_STATUS,
          resultStatus:
            manualOut.status === "accepted" ? "accepted" : "rejected",
          errorCode: null,
          resultingLedgerStatus: "manual_recovery",
          providerCaptureRef_sha12: null,
          idempotentReplayVerified: true,
          isSynthetic: true,
        },
        CURRENT_CANDIDATE_SHA,
        PRIMARY_ORDER_ID,
        PRIMARY_PAYMENT_ID,
      );
      expect(manualClass.category).toBe("internal_manual_recovery_handoff");
      expect(manualClass.canSatisfyLiveRetryCapture).toBe(false);

      // Fabricated retry_capture claiming completed on manual-only adapter must be rejected
      const fabricatedRetry = classifyPaymentRecoveryEvidence(
        {
          ...retryDenialEvidence,
          httpStatus: 200,
          resultStatus: "completed",
          errorCode: null,
          resultingLedgerStatus: "captured",
          providerCaptureRef_sha12: syntheticDigest12("fake-retry"),
        },
        CURRENT_CANDIDATE_SHA,
        PRIMARY_ORDER_ID,
        PRIMARY_PAYMENT_ID,
      );
      expect(fabricatedRetry.category).toBe(
        "rejected_fabricated_retry_capture",
      );
      expect(fabricatedRetry.rejectionCodes).toContain(
        "fabricated_retry_capture_rejected",
      );
    });

    it("ensures 2c0ac440 Stage refund record never substitutes for retry_capture, issuer, or ERP receipts", () => {
      const stageRefund: RefundRecordEvidence = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        paymentId: PRIMARY_PAYMENT_ID,
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
        controllerHttpStatus: 201,
        refundReplayHttpStatus: 201,
        dbChargeStatusAfterRefund: "refunded",
        dbBillingStatusAfterRefund: "refunded",
        dbRefundJournalOutcome: "completed",
        providerRefundRef_sha12: syntheticDigest12("stage-refund-001"),
        errorCode: null,
        classification: "stage_refund_succeeded_via_product_controller",
      };

      const refundClass = classifyRefundEvidence(
        stageRefund,
        CURRENT_CANDIDATE_SHA,
        PRIMARY_ORDER_ID,
        PRIMARY_PAYMENT_ID,
      );
      expect(refundClass.category).toBe("stage_refund_receipt_recorded");
      expect(refundClass.canSubstituteForRetryCapture).toBe(false);
      expect(refundClass.canSubstituteForIssuerEligibility).toBe(false);
      expect(refundClass.canSubstituteForErpReconciliation).toBe(false);

      // Even a live_sandbox_run bundle with valid Stage refund + 4 scenarios still fails liveAcceptancePassed without real issuer/retry_capture/ERP
      const liveLikeWithoutExternalContracts: SrLiveFinanceEvidenceBundle = {
        schema: SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
        parentTaskId: SR_LIVE_FINANCE_PARENT_TASK_ID,
        candidateSha: CURRENT_CANDIDATE_SHA,
        evidenceOrigin: "live_sandbox_run",
        sandboxAuthorization: buildSyntheticAuth({
          isSynthetic: false,
          authorizationRef: "ecpay-stage-grant-20261213",
          runUrl:
            "https://github.com/ajoe734/drts-fleet-platform/actions/runs/999999999",
          runId: "999999999",
        }),
        scenarios: [
          buildScenarioReceipt("success", { isSynthetic: false }),
          buildScenarioReceipt("declined", { isSynthetic: false }),
          buildScenarioReceipt("timeout", { isSynthetic: false }),
          buildScenarioReceipt("duplicate_callback", { isSynthetic: false }),
        ],
        issuerEligibility: null,
        paymentRecovery: null,
        refundRecord: stageRefund,
        erpReconciliation: null,
      };
      const report = evaluateSrLiveFinanceEvidence(
        liveLikeWithoutExternalContracts,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );

      expect(report.isSynthetic).toBe(false);
      expect(report.offlineCorrelationPassed).toBe(true);
      expect(report.gates.authorized_financial_sandbox.satisfied).toBe(false);
      expect(report.gates.authorized_financial_sandbox.status).toBe(
        "missing_evidence",
      );
      expect(report.gates.live_candidate_sha.satisfied).toBe(false);
      expect(report.gates.live_candidate_sha.status).toBe("missing_evidence");
      expect(report.gates.issuer_eligibility_receipts.satisfied).toBe(false);
      expect(report.gates.payment_recovery_reconciliation.satisfied).toBe(
        false,
      );
      expect(report.liveAcceptancePassed).toBe(false);
    });

    it("distinguishes internal C074 reconciliation issue from external C113 ERP receipt", async () => {
      const service = new BillingSettlementService(
        new AuditNotificationService(),
      );
      const issue = await service.createReconciliationIssue({
        issueType: "partner_sponsor_mismatch",
        summary: "Offline regression reconciliation check",
        openedBy: "fin-ops-lead-01",
        orderId: PRIMARY_ORDER_ID,
        comment: "Internal issue only; no external ERP vendor contract exists.",
      });

      const erpEvidence: ErpReconciliationEvidence = {
        kind: "internal_c074_reconciliation_issue",
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        erpContractStatus: "undefined_in_repo",
        internalIssueId: issue.issueId,
        internalIssueType: issue.issueType,
        internalIssueStatus: issue.status,
        isSynthetic: true,
      };
      const erpClass = classifyErpReconciliationEvidence(
        erpEvidence,
        CURRENT_CANDIDATE_SHA,
        PRIMARY_ORDER_ID,
      );

      expect(erpClass.category).toBe("internal_reconciliation_issue_only");
      expect(erpClass.canSatisfyLiveErpGate).toBe(false);
      expect(erpClass.missingEvidence).toContain(
        "erp_provider_contract_undefined_in_repo",
      );
    });
  });

  describe("F. De-identification & secret/PII fail-closed leak scanner", () => {
    it("rejects raw PANs, forbidden secret keys, invalid *_sha12 digests, and raw PII without echoing secrets", () => {
      const rawPan = "4311952222222222";
      const dashedPan = "4311-9522-2222-2222";
      const rawNationalId = "A123456789";
      const rawPhone = "0912-345-678";
      const rawEmail = "real-passenger@gmail.com";
      const rawBearer = "Bearer super-secret-jwt-token-value";

      const dirtyPayload = {
        notes: `Card ${rawPan} and ${dashedPan} belonging to ${rawNationalId} / ${rawPhone} (${rawEmail})`,
        authHeader: rawBearer,
        BindCardID: "RAW_BIND_CARD_ID_999",
        HashKey: "pwFHCqoQZGmho4w6",
        providerCaptureRef_sha12: "not-12-hex",
      };

      const findings = scanDeidentifiedPayloadForLeaks(dirtyPayload);
      const kinds = findings.map((f) => f.kind);

      expect(kinds).toContain("raw_card_pan");
      expect(kinds).toContain("raw_pii_identifier");
      expect(kinds).toContain("bearer_or_private_key");
      expect(kinds).toContain("forbidden_secret_field");
      expect(kinds).toContain("invalid_digest12_field");

      const serializedFindings = JSON.stringify(findings);
      expect(serializedFindings).not.toContain(rawPan);
      expect(serializedFindings).not.toContain(dashedPan);
      expect(serializedFindings).not.toContain(rawNationalId);
      expect(serializedFindings).not.toContain(rawPhone);
      expect(serializedFindings).not.toContain(rawEmail);
      expect(serializedFindings).not.toContain("super-secret-jwt-token-value");
      expect(serializedFindings).not.toContain("RAW_BIND_CARD_ID_999");

      // Also verify evaluateSrLiveFinanceEvidence fails closed on leak
      const leakyBundle = buildSyntheticBundle({
        sandboxAuthorization: buildSyntheticAuth({
          authorizationRef: rawPan,
        }),
      });
      const report = evaluateSrLiveFinanceEvidence(leakyBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(report.offlineCorrelationPassed).toBe(false);
      expect(report.liveAcceptancePassed).toBe(false);
      expect(report.rejectionCodes).toContain("deidentification_leak_detected");
      expect(JSON.stringify(report)).not.toContain(rawPan);
    });
  });

  describe("G. Finding 1 — Synthetic/self-reported fixtures & undefined contracts never pass live acceptance", () => {
    it("blocks live acceptance for fixture-issuer, fixture-psp (HTTP 503), fixture-erp, and unverified authorizationSource", () => {
      const stageRefund: RefundRecordEvidence = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        paymentId: PRIMARY_PAYMENT_ID,
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
        controllerHttpStatus: 201,
        refundReplayHttpStatus: 201,
        dbChargeStatusAfterRefund: "refunded",
        dbBillingStatusAfterRefund: "refunded",
        dbRefundJournalOutcome: "completed",
        providerRefundRef_sha12: syntheticDigest12("stage-refund-f1"),
        errorCode: null,
        classification: "stage_refund_succeeded_via_product_controller",
      };

      const forgedLiveBundle: SrLiveFinanceEvidenceBundle = {
        schema: SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
        parentTaskId: SR_LIVE_FINANCE_PARENT_TASK_ID,
        candidateSha: CURRENT_CANDIDATE_SHA,
        evidenceOrigin: "live_sandbox_run",
        sandboxAuthorization: buildSyntheticAuth({
          isSynthetic: false,
          authorizationSource: "unverified",
          authorizationRef: "ecpay-stage-grant-20261213",
          runUrl:
            "https://github.com/ajoe734/drts-fleet-platform/actions/runs/999999999",
          runId: "999999999",
        }),
        scenarios: [
          buildScenarioReceipt("success", { isSynthetic: false }),
          buildScenarioReceipt("declined", { isSynthetic: false }),
          buildScenarioReceipt("timeout", { isSynthetic: false }),
          buildScenarioReceipt("duplicate_callback", { isSynthetic: false }),
        ],
        issuerEligibility: {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          adapterCode: "fixture-issuer",
          verificationStatus: "eligible",
          decisionSource: "issuer_realtime",
          verificationReasonCode: "CARD_PROGRAM_MATCHED",
          issuerAuthorizationRef_sha12: syntheticDigest12(
            "fixture-issuer-auth",
          ),
          referenceTokenHash: null,
          upstreamHttpStatus: 200,
          issuerVendorContractStatus: "contracted_and_verified",
          liveUpstreamConfirmed: true,
        },
        paymentRecovery: {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: TIMEOUT_ORDER_ID,
          paymentId: TIMEOUT_PAYMENT_ID,
          action: "retry_capture",
          idempotencyKey: `retry-${TIMEOUT_ORDER_ID}`,
          providerAdapterName: "fixture-psp",
          pspContractProvisioned: true,
          httpStatus: 503,
          resultStatus: "completed",
          errorCode: null,
          resultingLedgerStatus: "captured",
          providerCaptureRef_sha12: syntheticDigest12("fixture-psp-cap"),
          idempotentReplayVerified: true,
        },
        refundRecord: stageRefund,
        erpReconciliation: {
          kind: "external_erp_receipt",
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          erpContractStatus: "contracted_and_verified",
          erpSystemContractRef: "fixture-erp",
          reconciliationReceiptRef_sha12: syntheticDigest12("fixture-erp-rec"),
          ledgerConsistent: true,
        },
      };

      const report = evaluateSrLiveFinanceEvidence(forgedLiveBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });

      expect(report.isSynthetic).toBe(true);
      expect(report.liveAcceptancePassed).toBe(false);
      expect(report.offlineCorrelationPassed).toBe(false);
      expect(report.rejectionCodes).toContain(
        "sandbox_authorization_unverified",
      );
      expect(report.rejectionCodes).toContain(
        "synthetic_data_cannot_satisfy_live_acceptance",
      );
      expect(report.missingEvidence).toContain(
        "issuer_vendor_contract_undefined_in_repo",
      );
      expect(report.missingEvidence).toContain(
        "retry_capture_psp_provider_not_provisioned",
      );
      expect(report.missingEvidence).toContain(
        "erp_provider_contract_undefined_in_repo",
      );
      for (const key of SR_LIVE_FINANCE_REQUIRED_ACCEPTANCE_KEYS) {
        expect(report.gates[key].satisfied).toBe(false);
        expect(report.gates[key].status).toBe("rejected");
      }
    });

    it("keeps undefined repo contracts as missing evidence even with non-synthetic self-reported adapter/contract values", () => {
      const selfReportedBundle: SrLiveFinanceEvidenceBundle = {
        schema: SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
        parentTaskId: SR_LIVE_FINANCE_PARENT_TASK_ID,
        candidateSha: CURRENT_CANDIDATE_SHA,
        evidenceOrigin: "live_sandbox_run",
        sandboxAuthorization: buildSyntheticAuth({
          isSynthetic: false,
          authorizationSource: "explicit_grant",
          authorizationRef: "ecpay-stage-grant-20261213",
          runUrl:
            "https://github.com/ajoe734/drts-fleet-platform/actions/runs/999999999",
          runId: "999999999",
        }),
        scenarios: [
          buildScenarioReceipt("success", { isSynthetic: false }),
          buildScenarioReceipt("declined", { isSynthetic: false }),
          buildScenarioReceipt("timeout", { isSynthetic: false }),
          buildScenarioReceipt("duplicate_callback", { isSynthetic: false }),
        ],
        issuerEligibility: {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          adapterCode: "external-bank-issuer",
          verificationStatus: "eligible",
          decisionSource: "issuer_realtime",
          verificationReasonCode: "CARD_PROGRAM_MATCHED",
          issuerAuthorizationRef_sha12: syntheticDigest12("ext-issuer-auth"),
          referenceTokenHash: null,
          upstreamHttpStatus: 200,
          issuerVendorContractStatus: "contracted_and_verified",
          liveUpstreamConfirmed: true,
        },
        paymentRecovery: {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: TIMEOUT_ORDER_ID,
          paymentId: TIMEOUT_PAYMENT_ID,
          action: "retry_capture",
          idempotencyKey: `retry-ext-${TIMEOUT_ORDER_ID}`,
          providerAdapterName: "external-psp-retry",
          pspContractProvisioned: true,
          httpStatus: PAYMENT_RECOVERY_POST_SUCCESS_HTTP_STATUS,
          resultStatus: "completed",
          errorCode: null,
          resultingLedgerStatus: "captured",
          providerCaptureRef_sha12: syntheticDigest12("ext-psp-cap"),
          idempotentReplayVerified: true,
        },
        refundRecord: null,
        erpReconciliation: {
          kind: "external_erp_receipt",
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          erpContractStatus: "contracted_and_verified",
          erpSystemContractRef: "external-erp-v1",
          reconciliationReceiptRef_sha12: syntheticDigest12("ext-erp-rec"),
          ledgerConsistent: true,
        },
      };

      const report = evaluateSrLiveFinanceEvidence(selfReportedBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });

      expect(report.isSynthetic).toBe(false);
      expect(report.liveAcceptancePassed).toBe(false);
      expect(report.missingEvidence).toContain(
        "issuer_vendor_contract_undefined_in_repo",
      );
      expect(report.missingEvidence).toContain(
        "retry_capture_psp_provider_not_provisioned",
      );
      expect(report.missingEvidence).toContain(
        "erp_provider_contract_undefined_in_repo",
      );
      expect(report.missingEvidence).toContain(
        "external_live_sandbox_authorization_unverified_offline",
      );
      expect(report.missingEvidence).toContain(
        "external_live_run_sha_unverified_offline",
      );
      for (const key of SR_LIVE_FINANCE_REQUIRED_ACCEPTANCE_KEYS) {
        expect(report.gates[key].satisfied).toBe(false);
        expect(report.gates[key].status).toBe("missing_evidence");
      }
    });

    it("rejects isSynthetic=true across issuer, payment recovery, and ERP classifiers and rejects retry_capture HTTP 503 completion", () => {
      const issuerSynth = classifyIssuerEligibilityEvidence(
        {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          adapterCode: "external-bank-issuer",
          verificationStatus: "eligible",
          decisionSource: "issuer_realtime",
          verificationReasonCode: "CARD_PROGRAM_MATCHED",
          issuerAuthorizationRef_sha12: syntheticDigest12("s-iss"),
          referenceTokenHash: null,
          upstreamHttpStatus: 200,
          issuerVendorContractStatus: "contracted_and_verified",
          liveUpstreamConfirmed: true,
          isSynthetic: true,
        },
        CURRENT_CANDIDATE_SHA,
        PRIMARY_ORDER_ID,
      );
      expect(issuerSynth.canSatisfyLiveGate).toBe(false);
      expect(issuerSynth.rejectionCodes).toContain(
        "synthetic_data_cannot_satisfy_live_acceptance",
      );

      const recoverySynth = classifyPaymentRecoveryEvidence(
        {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          paymentId: PRIMARY_PAYMENT_ID,
          action: "retry_capture",
          idempotencyKey: `retry-${PRIMARY_ORDER_ID}`,
          providerAdapterName: "external-psp-retry",
          pspContractProvisioned: true,
          httpStatus: PAYMENT_RECOVERY_POST_SUCCESS_HTTP_STATUS,
          resultStatus: "completed",
          errorCode: null,
          resultingLedgerStatus: "captured",
          providerCaptureRef_sha12: syntheticDigest12("s-psp"),
          idempotentReplayVerified: true,
          isSynthetic: true,
        },
        CURRENT_CANDIDATE_SHA,
        PRIMARY_ORDER_ID,
        PRIMARY_PAYMENT_ID,
      );
      expect(recoverySynth.canSatisfyLiveRetryCapture).toBe(false);
      expect(recoverySynth.rejectionCodes).toContain(
        "synthetic_data_cannot_satisfy_live_acceptance",
      );

      const recovery503Completed = classifyPaymentRecoveryEvidence(
        {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          paymentId: PRIMARY_PAYMENT_ID,
          action: "retry_capture",
          idempotencyKey: `retry-${PRIMARY_ORDER_ID}`,
          providerAdapterName: "external-psp-retry",
          pspContractProvisioned: true,
          httpStatus: 503,
          resultStatus: "completed",
          errorCode: null,
          resultingLedgerStatus: "captured",
          providerCaptureRef_sha12: syntheticDigest12("s-psp-503"),
          idempotentReplayVerified: true,
        },
        CURRENT_CANDIDATE_SHA,
        PRIMARY_ORDER_ID,
        PRIMARY_PAYMENT_ID,
      );
      expect(recovery503Completed.category).toBe(
        "rejected_fabricated_retry_capture",
      );
      expect(recovery503Completed.canSatisfyLiveRetryCapture).toBe(false);
      expect(recovery503Completed.rejectionCodes).toContain(
        "invalid_retry_capture_receipt",
      );

      const erpSynth = classifyErpReconciliationEvidence(
        {
          kind: "external_erp_receipt",
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          erpContractStatus: "contracted_and_verified",
          erpSystemContractRef: "external-erp-v1",
          reconciliationReceiptRef_sha12: syntheticDigest12("s-erp"),
          ledgerConsistent: true,
          isSynthetic: true,
        },
        CURRENT_CANDIDATE_SHA,
        PRIMARY_ORDER_ID,
      );
      expect(erpSynth.canSatisfyLiveErpGate).toBe(false);
      expect(erpSynth.rejectionCodes).toContain(
        "synthetic_data_cannot_satisfy_live_acceptance",
      );
    });
  });

  describe("H. Finding 2 — Missing evidence rejection & runtime structure/type validation", () => {
    it("fails offlineCorrelationPassed when sandboxAuthorization is null or scenarios are incomplete", () => {
      const report = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          sandboxAuthorization: null,
          scenarios: [buildScenarioReceipt("success")],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );

      expect(report.offlineCorrelationPassed).toBe(false);
      expect(report.liveAcceptancePassed).toBe(false);
      expect(report.rejectionCodes).toContain("missing_sandbox_authorization");
      expect(report.rejectionCodes).toContain("incomplete_payment_scenarios");
      expect(report.missingEvidence).toContain("missing_scenario:declined");
      expect(report.missingEvidence).toContain("missing_scenario:timeout");
      expect(report.missingEvidence).toContain(
        "missing_scenario:duplicate_callback",
      );
    });

    it("rejects unverified or missing authorizationSource", () => {
      const unverifiedAuth = validateSandboxAuthorization(
        buildSyntheticAuth({ authorizationSource: "unverified" }),
        CURRENT_CANDIDATE_SHA,
        "synthetic_offline_fixture",
      );
      expect(unverifiedAuth.valid).toBe(false);
      expect(unverifiedAuth.rejectionCodes).toContain(
        "sandbox_authorization_unverified",
      );

      const omittedAuth = validateSandboxAuthorization(
        buildSyntheticAuth({ authorizationSource: undefined }),
        CURRENT_CANDIDATE_SHA,
        "synthetic_offline_fixture",
      );
      expect(omittedAuth.valid).toBe(false);
      expect(omittedAuth.rejectionCodes).toContain(
        "sandbox_authorization_unverified",
      );
    });

    it("rejects omitted rowCount, replayCount, readbackCount, or dualLedger with concrete codes instead of passing or throwing TypeError", () => {
      const missingRowCount = buildScenarioReceipt("success");
      delete (
        missingRowCount.dualLedger.chargeRecord as unknown as Record<
          string,
          unknown
        >
      ).rowCount;
      const rowRes = validatePaymentScenarioReceipt(
        missingRowCount,
        CURRENT_CANDIDATE_SHA,
      );
      expect(rowRes.valid).toBe(false);
      expect(rowRes.rejectionCodes).toContain("missing_ledger_row_count");

      const missingReplayCount = buildScenarioReceipt("duplicate_callback");
      delete (
        missingReplayCount.callbackDelivery as unknown as Record<
          string,
          unknown
        >
      ).replayCount;
      const replayRes = validatePaymentScenarioReceipt(
        missingReplayCount,
        CURRENT_CANDIDATE_SHA,
      );
      expect(replayRes.valid).toBe(false);
      expect(replayRes.rejectionCodes).toContain(
        "missing_or_invalid_replay_count",
      );

      const orderId = "00000000-0000-4000-8000-000000000103";
      const capDigest = syntheticDigest12(`rb-missing:${orderId}`);
      const missingReadbackCount = buildScenarioReceipt("timeout", {
        timeoutResolution: "resolved_captured_via_readback",
        paymentOutcome: {
          status: "completed",
          errorCode: null,
          providerCaptureRef_sha12: capDigest,
          merchantTradeNo_sha12: digest12(
            deriveEcpayMerchantTradeNo(`pax:capture:${orderId}`),
          ),
          tradeNo_sha12: syntheticDigest12(`trade:${orderId}`),
          attemptCount: 1,
          readbackCount: 1,
          nextOperation: null,
        },
        dualLedger: {
          chargeRecord: {
            orderId,
            paymentId: `pax-payment:${orderId}`,
            status: "captured",
            amountMinor: 8500,
            providerCaptureRef_sha12: capDigest,
            rowCount: 1,
            idempotencyKey: `pax:capture:${orderId}`,
            idempotencyOutcome: "completed",
          },
          billingPayment: {
            orderId,
            paymentId: `pax-payment:${orderId}`,
            status: "captured",
            amountMinor: 8500,
            providerPaymentRef_sha12: capDigest,
            rowCount: 1,
          },
          electronicReceipt: {
            verified: true,
            orderId,
            receiptHtmlContainsMaskedCard: true,
            receiptPdfMagicHeader: "%PDF-1.7",
          },
        },
      });
      delete (missingReadbackCount.paymentOutcome as Record<string, unknown>)
        .readbackCount;
      const rbRes = validatePaymentScenarioReceipt(
        missingReadbackCount,
        CURRENT_CANDIDATE_SHA,
      );
      expect(rbRes.valid).toBe(false);
      expect(rbRes.rejectionCodes).toContain("invalid_readback_count");

      const missingDualLedger = buildScenarioReceipt("success");
      delete (missingDualLedger as unknown as Record<string, unknown>)
        .dualLedger;
      const dualRes = validatePaymentScenarioReceipt(
        missingDualLedger,
        CURRENT_CANDIDATE_SHA,
      );
      expect(dualRes.valid).toBe(false);
      expect(dualRes.rejectionCodes).toContain("missing_dual_ledger_evidence");
    });
  });

  describe("I. Finding 3 — Same-order merchantTradeNo_sha12, tradeNo_sha12, attempt/replay counts, and receipt fields", () => {
    it("rejects merchantTradeNo_sha12 derived from a different order captureIdempotencyKey", () => {
      const base = buildScenarioReceipt("success");
      const otherOrderMtn = buildScenarioReceipt("success", {
        paymentOutcome: {
          ...base.paymentOutcome,
          merchantTradeNo_sha12: digest12(
            deriveEcpayMerchantTradeNo(
              "pax:capture:00000000-0000-4000-8000-000000000999",
            ),
          ),
        },
      });
      const res = validatePaymentScenarioReceipt(
        otherOrderMtn,
        CURRENT_CANDIDATE_SHA,
      );
      expect(res.valid).toBe(false);
      expect(res.rejectionCodes).toContain(
        "merchant_trade_no_correlation_mismatch",
      );
    });

    it("rejects null merchantTradeNo_sha12 on success", () => {
      const base = buildScenarioReceipt("success");
      const nullMtn = buildScenarioReceipt("success", {
        paymentOutcome: {
          ...base.paymentOutcome,
          merchantTradeNo_sha12: null,
        },
      });
      const res = validatePaymentScenarioReceipt(
        nullMtn,
        CURRENT_CANDIDATE_SHA,
      );
      expect(res.valid).toBe(false);
      expect(res.rejectionCodes).toContain(
        "merchant_trade_no_correlation_mismatch",
      );
    });

    it("rejects null tradeNo_sha12 on success", () => {
      const base = buildScenarioReceipt("success");
      const nullTrade = buildScenarioReceipt("success", {
        paymentOutcome: {
          ...base.paymentOutcome,
          tradeNo_sha12: null,
        },
      });
      const res = validatePaymentScenarioReceipt(
        nullTrade,
        CURRENT_CANDIDATE_SHA,
      );
      expect(res.valid).toBe(false);
      expect(res.rejectionCodes).toContain(
        "missing_or_invalid_trade_no_digest",
      );
    });

    it("rejects attemptCount=0 on success", () => {
      const base = buildScenarioReceipt("success");
      const zeroAttempt = buildScenarioReceipt("success", {
        paymentOutcome: {
          ...base.paymentOutcome,
          attemptCount: 0,
        },
      });
      const res = validatePaymentScenarioReceipt(
        zeroAttempt,
        CURRENT_CANDIDATE_SHA,
      );
      expect(res.valid).toBe(false);
      expect(res.rejectionCodes).toContain("invalid_capture_attempt_count");
    });

    it("rejects duplicate_callback when attemptCount > 1", () => {
      const base = buildScenarioReceipt("duplicate_callback");
      const extraAttempt = buildScenarioReceipt("duplicate_callback", {
        paymentOutcome: {
          ...base.paymentOutcome,
          attemptCount: 2,
        },
      });
      const res = validatePaymentScenarioReceipt(
        extraAttempt,
        CURRENT_CANDIDATE_SHA,
      );
      expect(res.valid).toBe(false);
      expect(res.rejectionCodes).toContain(
        "duplicate_callback_extra_capture_attempt",
      );
    });

    it("rejects verified electronic receipt when masked card display is false", () => {
      const base = buildScenarioReceipt("success");
      const unmaskedReceipt = buildScenarioReceipt("success", {
        dualLedger: {
          ...base.dualLedger,
          electronicReceipt: {
            ...base.dualLedger.electronicReceipt,
            verified: true,
            receiptHtmlContainsMaskedCard: false,
          },
        },
      });
      const res = validatePaymentScenarioReceipt(
        unmaskedReceipt,
        CURRENT_CANDIDATE_SHA,
      );
      expect(res.valid).toBe(false);
      expect(res.rejectionCodes).toContain(
        "electronic_receipt_contract_violation",
      );
    });

    it("rejects verified electronic receipt when PDF magic header is invalid", () => {
      const base = buildScenarioReceipt("success");
      const badPdf = buildScenarioReceipt("success", {
        dualLedger: {
          ...base.dualLedger,
          electronicReceipt: {
            ...base.dualLedger.electronicReceipt,
            verified: true,
            receiptPdfMagicHeader: "<html>not-pdf",
          },
        },
      });
      const res = validatePaymentScenarioReceipt(badPdf, CURRENT_CANDIDATE_SHA);
      expect(res.valid).toBe(false);
      expect(res.rejectionCodes).toContain(
        "electronic_receipt_contract_violation",
      );
    });
  });

  describe("J. Finding 4 — Declined & readback state alignment with production captureDisposition", () => {
    it("accepts non-retryable ECPay card_declined disposition (manual_recovery, nextOperation=null) and rejects failed+nextOperation=null", () => {
      const disposition = captureDisposition(
        {
          retryDelaysMs: [],
          retryDefinitiveDeclines: false,
          unknownReadbackDelaysMs: [],
        },
        {
          result: {
            status: "failed",
            error: "card_declined",
            retryable: false,
          },
          attemptCount: 1,
          readbackCount: 0,
          now: new Date("2026-12-13T00:00:00.000Z"),
        },
      );
      expect(disposition.status).toBe("manual_recovery");
      expect(disposition.nextOperation).toBeNull();

      const validDeclined = buildScenarioReceipt("declined");
      expect(
        validatePaymentScenarioReceipt(validDeclined, CURRENT_CANDIDATE_SHA)
          .valid,
      ).toBe(true);

      const invalidFailedNullNext = buildScenarioReceipt("declined", {
        paymentOutcome: {
          ...validDeclined.paymentOutcome,
          nextOperation: null,
        },
        dualLedger: {
          ...validDeclined.dualLedger,
          chargeRecord: {
            ...validDeclined.dualLedger.chargeRecord,
            status: "failed",
          },
          billingPayment: {
            ...validDeclined.dualLedger.billingPayment,
            status: "failed",
          },
        },
      });
      const invalidRes = validatePaymentScenarioReceipt(
        invalidFailedNullNext,
        CURRENT_CANDIDATE_SHA,
      );
      expect(invalidRes.valid).toBe(false);
      expect(invalidRes.rejectionCodes).toContain(
        "declined_scenario_contract_violation",
      );
    });

    it("rejects retryDefinitiveDeclines=true in real paymentCapturePolicyFromEnv for ecpay and rejects declined claiming failed+capture", () => {
      expect(() =>
        paymentCapturePolicyFromEnv(
          {
            PAX_PAYMENT_CAPTURE_ENABLED: "true",
            PAX_PAYMENT_CAPTURE_POLICY: JSON.stringify({
              retryDelaysMs: [60_000],
              retryDefinitiveDeclines: true,
              unknownReadbackDelaysMs: [30_000],
            }),
          },
          {
            provider: { name: "ecpay", available: true },
            cipher: {},
          } as unknown as PaymentRuntime,
        ),
      ).toThrow("payment_capture_configuration_invalid");

      const baseDeclined = buildScenarioReceipt("declined");
      const retryableDeclined = buildScenarioReceipt("declined", {
        paymentOutcome: {
          ...baseDeclined.paymentOutcome,
          errorCode: "card_declined",
          nextOperation: "capture",
        },
        dualLedger: {
          ...baseDeclined.dualLedger,
          chargeRecord: {
            ...baseDeclined.dualLedger.chargeRecord,
            status: "failed",
          },
          billingPayment: {
            ...baseDeclined.dualLedger.billingPayment,
            status: "failed",
          },
        },
      });
      const res = validatePaymentScenarioReceipt(
        retryableDeclined,
        CURRENT_CANDIDATE_SHA,
      );
      expect(res.valid).toBe(false);
      expect(res.rejectionCodes).toContain(
        "declined_scenario_contract_violation",
      );
    });

    it("accepts resolved_failed_via_readback aligned with captureDisposition and rejects idempotencyOutcome=completed", () => {
      const disposition = captureDisposition(
        {
          retryDelaysMs: [],
          retryDefinitiveDeclines: false,
          unknownReadbackDelaysMs: [],
        },
        {
          result: {
            status: "failed",
            error: "card_declined",
            retryable: false,
          },
          attemptCount: 1,
          readbackCount: 1,
          now: new Date("2026-12-13T00:00:00.000Z"),
        },
      );
      expect(disposition.status).toBe("manual_recovery");
      expect(disposition.nextOperation).toBeNull();

      const baseTimeout = buildScenarioReceipt("timeout");
      const validFailedReadback = buildScenarioReceipt("timeout", {
        timeoutResolution: "resolved_failed_via_readback",
        paymentOutcome: {
          ...baseTimeout.paymentOutcome,
          status: "failed",
          errorCode: disposition.error,
          readbackCount: 1,
          nextOperation: disposition.nextOperation,
        },
        dualLedger: {
          ...baseTimeout.dualLedger,
          chargeRecord: {
            ...baseTimeout.dualLedger.chargeRecord,
            status: disposition.status,
            idempotencyOutcome: "failed",
          },
          billingPayment: {
            ...baseTimeout.dualLedger.billingPayment,
            status: disposition.status,
          },
        },
      });
      expect(
        validatePaymentScenarioReceipt(
          validFailedReadback,
          CURRENT_CANDIDATE_SHA,
        ).valid,
      ).toBe(true);

      const completedJournalMismatch = buildScenarioReceipt("timeout", {
        ...validFailedReadback,
        dualLedger: {
          ...validFailedReadback.dualLedger,
          chargeRecord: {
            ...validFailedReadback.dualLedger.chargeRecord,
            idempotencyOutcome: "completed",
          },
        },
      });
      const mismatchRes = validatePaymentScenarioReceipt(
        completedJournalMismatch,
        CURRENT_CANDIDATE_SHA,
      );
      expect(mismatchRes.valid).toBe(false);
      expect(mismatchRes.rejectionCodes).toContain(
        "timeout_readback_failure_contract_violation",
      );

      const failedNullNextMismatch = buildScenarioReceipt("timeout", {
        ...validFailedReadback,
        dualLedger: {
          ...validFailedReadback.dualLedger,
          chargeRecord: {
            ...validFailedReadback.dualLedger.chargeRecord,
            status: "failed",
          },
          billingPayment: {
            ...validFailedReadback.dualLedger.billingPayment,
            status: "failed",
          },
        },
      });
      expect(
        validatePaymentScenarioReceipt(
          failedNullNextMismatch,
          CURRENT_CANDIDATE_SHA,
        ).valid,
      ).toBe(false);
    });

    it("accepts unresolved_readback_pending exhausted to manual_recovery via captureDisposition and rejects manual_recovery+readback", () => {
      const zeroReadbackPolicy = {
        retryDelaysMs: [],
        retryDefinitiveDeclines: false,
        unknownReadbackDelaysMs: [],
      };
      const disposition = captureDisposition(zeroReadbackPolicy, {
        result: { status: "unknown" },
        attemptCount: 1,
        readbackCount: 0,
        now: new Date("2026-12-13T00:00:00.000Z"),
      });
      expect(disposition.status).toBe("manual_recovery");
      expect(disposition.nextOperation).toBeNull();

      const baseTimeout = buildScenarioReceipt("timeout");
      const exhaustedUnresolved = buildScenarioReceipt("timeout", {
        timeoutResolution: "unresolved_readback_pending",
        capturePolicy: zeroReadbackPolicy,
        paymentOutcome: {
          ...baseTimeout.paymentOutcome,
          status: "unknown",
          errorCode: disposition.error,
          nextOperation: disposition.nextOperation,
        },
        dualLedger: {
          ...baseTimeout.dualLedger,
          chargeRecord: {
            ...baseTimeout.dualLedger.chargeRecord,
            status: disposition.status,
            idempotencyOutcome: "unknown",
          },
          billingPayment: {
            ...baseTimeout.dualLedger.billingPayment,
            status: disposition.status,
          },
        },
      });
      expect(
        validatePaymentScenarioReceipt(
          exhaustedUnresolved,
          CURRENT_CANDIDATE_SHA,
        ).valid,
      ).toBe(true);

      const badManualWithReadback = buildScenarioReceipt("timeout", {
        ...exhaustedUnresolved,
        paymentOutcome: {
          ...exhaustedUnresolved.paymentOutcome,
          nextOperation: "readback",
        },
      });
      expect(
        validatePaymentScenarioReceipt(
          badManualWithReadback,
          CURRENT_CANDIDATE_SHA,
        ).valid,
      ).toBe(false);
    });
  });

  describe("K. Finding 5 — De-identification bypasses & non-echoing object key redaction", () => {
    it("detects STAGE_TEST_CARD.number inside runId (string and numeric) without echoing it", () => {
      const stringRunIdFindings = scanDeidentifiedPayloadForLeaks({
        runId: STAGE_TEST_CARD.number,
      });
      expect(stringRunIdFindings.map((f) => f.kind)).toContain("raw_card_pan");
      expect(JSON.stringify(stringRunIdFindings)).not.toContain(
        STAGE_TEST_CARD.number,
      );

      const numericRunIdFindings = scanDeidentifiedPayloadForLeaks({
        runId: Number(STAGE_TEST_CARD.number),
      });
      expect(numericRunIdFindings.map((f) => f.kind)).toContain("raw_card_pan");
      expect(JSON.stringify(numericRunIdFindings)).not.toContain(
        STAGE_TEST_CARD.number,
      );
    });

    it("detects Token, providerPaymentRef, issuerAuthorizationRef, ThreeDURL, and raw ECPay IDs without echoing values", () => {
      const secretPayload = {
        Token: "ecpay-secret-token-value",
        providerPaymentRef: "DR1234567890ABCDEF12:2412130001",
        issuerAuthorizationRef: "ISSUER-AUTH-RAW-999",
        ThreeDURL: "https://payment-stage.ecpay.com.tw/3ds?token=secret",
      };
      const findings = scanDeidentifiedPayloadForLeaks(secretPayload);
      expect(findings.map((f) => f.kind)).toContain("forbidden_secret_field");
      const serialized = JSON.stringify(findings);
      expect(serialized).not.toContain("ecpay-secret-token-value");
      expect(serialized).not.toContain("DR1234567890ABCDEF12");
      expect(serialized).not.toContain("ISSUER-AUTH-RAW-999");
      expect(serialized).not.toContain("payment-stage.ecpay.com.tw");

      const rawDerivedMtn = deriveEcpayMerchantTradeNo(
        `pax:capture:${PRIMARY_ORDER_ID}`,
      );
      const rawEcpayFindings = scanDeidentifiedPayloadForLeaks({
        notes: `raw trade ${rawDerivedMtn} mbr_0123456789abcdef0123456789abcdef`,
      });
      expect(rawEcpayFindings.map((f) => f.kind)).toContain(
        "forbidden_secret_field",
      );
      expect(JSON.stringify(rawEcpayFindings)).not.toContain(rawDerivedMtn);
    });

    it("redacts non-fixed object keys in findings.path so raw PAN keys are never echoed", () => {
      const panKeyPayload = {
        [STAGE_TEST_CARD.number]: {
          providerCaptureRef_sha12: "not-12-hex",
        },
      };
      const findings = scanDeidentifiedPayloadForLeaks(panKeyPayload);
      const kinds = findings.map((f) => f.kind);
      expect(kinds).toContain("raw_card_pan");
      expect(kinds).toContain("invalid_digest12_field");
      expect(findings.some((f) => f.path.includes("[REDACTED_KEY]"))).toBe(
        true,
      );
      expect(JSON.stringify(findings)).not.toContain(STAGE_TEST_CARD.number);
    });
  });

  describe("L. Round-2 Finding 1 — Payment recovery order binding, pre/post status, and 503 DB authority gap", () => {
    it("binds recovery to failed timeout order via real BillingSettlementService and rejects recovery attached to captured success order or unrelated order", async () => {
      const audit = new AuditNotificationService();

      const { repository: timeoutRetryRepo } = buildPaymentRepositoryDouble(
        "retry_capture",
        { orderId: TIMEOUT_ORDER_ID, status: "failed" },
      );
      const timeoutRetryService = new BillingSettlementService(
        audit,
        timeoutRetryRepo,
        undefined,
        new PlatformManualPaymentRecoveryPort(),
      );

      let retryStatus = 500;
      let retryCode: string | null = null;
      try {
        await timeoutRetryService.executeMultiTaxiPaymentRecovery(
          TIMEOUT_ORDER_ID,
          "retry_capture",
          undefined,
          PLATFORM_IDENTITY,
          { idempotencyKey: `idem-retry-${TIMEOUT_ORDER_ID}` },
        );
      } catch (err: unknown) {
        const apiErr = err as {
          status?: number;
          response?: { error?: { code?: string } };
        };
        retryStatus = apiErr.status ?? 500;
        retryCode = apiErr.response?.error?.code ?? null;
      }
      expect(retryStatus).toBe(409);
      expect(retryCode).toBe("payment_recovery_provider_not_provisioned");

      const timeoutRetryRecord: PaymentRecoveryEvidence = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: TIMEOUT_ORDER_ID,
        paymentId: TIMEOUT_PAYMENT_ID,
        action: "retry_capture",
        idempotencyKey: `idem-retry-${TIMEOUT_ORDER_ID}`,
        providerAdapterName: "PlatformManualPaymentRecoveryPort",
        pspContractProvisioned: false,
        httpStatus: retryStatus,
        resultStatus: "rejected",
        errorCode: retryCode,
        resultingLedgerStatus: "failed",
        providerCaptureRef_sha12: null,
        idempotentReplayVerified: true,
        isSynthetic: true,
      };
      const timeoutRetryReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({ paymentRecovery: timeoutRetryRecord }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(timeoutRetryReport.offlineCorrelationPassed).toBe(true);
      expect(timeoutRetryReport.liveAcceptancePassed).toBe(false);
      expect(timeoutRetryReport.paymentRecoveryClassification.category).toBe(
        "unprovisioned_retry_capture_denial",
      );
      expect(timeoutRetryReport.missingEvidence).toContain(
        "retry_capture_psp_provider_not_provisioned",
      );

      const { repository: timeoutManualRepo } = buildPaymentRepositoryDouble(
        "begin_manual_recovery",
        { orderId: TIMEOUT_ORDER_ID, status: "failed" },
      );
      const timeoutManualService = new BillingSettlementService(
        audit,
        timeoutManualRepo,
        undefined,
        new PlatformManualPaymentRecoveryPort(),
      );
      const timeoutManualOut =
        await timeoutManualService.executeMultiTaxiPaymentRecovery(
          TIMEOUT_ORDER_ID,
          "begin_manual_recovery",
          undefined,
          PLATFORM_IDENTITY,
          { idempotencyKey: `idem-manual-${TIMEOUT_ORDER_ID}` },
        );
      expect(timeoutManualOut.status).toBe("accepted");

      const timeoutManualRecord: PaymentRecoveryEvidence = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: TIMEOUT_ORDER_ID,
        paymentId: TIMEOUT_PAYMENT_ID,
        action: "begin_manual_recovery",
        idempotencyKey: `idem-manual-${TIMEOUT_ORDER_ID}`,
        providerAdapterName: "PlatformManualPaymentRecoveryPort",
        pspContractProvisioned: false,
        httpStatus: PAYMENT_RECOVERY_POST_SUCCESS_HTTP_STATUS,
        resultStatus: "accepted",
        errorCode: null,
        resultingLedgerStatus: "manual_recovery",
        providerCaptureRef_sha12: null,
        idempotentReplayVerified: true,
        isSynthetic: true,
      };
      const timeoutManualReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({ paymentRecovery: timeoutManualRecord }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(timeoutManualReport.offlineCorrelationPassed).toBe(true);
      expect(timeoutManualReport.liveAcceptancePassed).toBe(false);
      expect(timeoutManualReport.paymentRecoveryClassification.category).toBe(
        "internal_manual_recovery_handoff",
      );

      for (const action of [
        "retry_capture",
        "begin_manual_recovery",
      ] as const) {
        const { repository: capturedRepo } = buildPaymentRepositoryDouble(
          action,
          { orderId: PRIMARY_ORDER_ID, status: "captured" },
        );
        const capturedService = new BillingSettlementService(
          audit,
          capturedRepo,
          undefined,
          new PlatformManualPaymentRecoveryPort(),
        );
        let capturedErrStatus = 0;
        let capturedErrCode: string | null = null;
        try {
          await capturedService.executeMultiTaxiPaymentRecovery(
            PRIMARY_ORDER_ID,
            action,
            undefined,
            PLATFORM_IDENTITY,
            { idempotencyKey: `idem-captured-${action}-${PRIMARY_ORDER_ID}` },
          );
        } catch (err: unknown) {
          const apiErr = err as {
            status?: number;
            response?: { error?: { code?: string } };
          };
          capturedErrStatus = apiErr.status ?? 0;
          capturedErrCode = apiErr.response?.error?.code ?? null;
        }
        expect(capturedErrStatus).toBe(409);
        expect(capturedErrCode).toBe("payment_recovery_status_not_eligible");
      }

      const misboundCapturedRetry = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          paymentRecovery: {
            ...timeoutRetryRecord,
            orderId: PRIMARY_ORDER_ID,
            paymentId: PRIMARY_PAYMENT_ID,
          },
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(misboundCapturedRetry.offlineCorrelationPassed).toBe(false);
      expect(misboundCapturedRetry.rejectionCodes).toContain(
        "payment_recovery_status_not_eligible",
      );

      const misboundCapturedManual = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          paymentRecovery: {
            ...timeoutManualRecord,
            orderId: PRIMARY_ORDER_ID,
            paymentId: PRIMARY_PAYMENT_ID,
          },
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(misboundCapturedManual.offlineCorrelationPassed).toBe(false);
      expect(misboundCapturedManual.rejectionCodes).toContain(
        "payment_recovery_status_not_eligible",
      );

      const unrelatedOrderReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          paymentRecovery: {
            ...timeoutRetryRecord,
            orderId: "00000000-0000-4000-8000-000000000999",
            paymentId: "pax-payment:00000000-0000-4000-8000-000000000999",
          },
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(unrelatedOrderReport.offlineCorrelationPassed).toBe(false);
      expect(unrelatedOrderReport.rejectionCodes).toContain(
        "cross_order_correlation_mismatch",
      );

      const contradictoryRefReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          paymentRecovery: {
            ...timeoutManualRecord,
            providerCaptureRef_sha12: syntheticDigest12("contradictory-ref"),
          },
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(contradictoryRefReport.offlineCorrelationPassed).toBe(false);
      expect(contradictoryRefReport.rejectionCodes).toContain(
        "payment_recovery_contradictory_capture_ref",
      );

      const contradictoryStateReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          paymentRecovery: {
            ...timeoutRetryRecord,
            resultingLedgerStatus: "captured",
          },
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(contradictoryStateReport.offlineCorrelationPassed).toBe(false);
      expect(contradictoryStateReport.rejectionCodes).toContain(
        "payment_recovery_state_transition_invalid",
      );
    });

    it("separates 503 PAYMENT_RECOVERY_AUTHORITY_UNAVAILABLE as DB authority missing evidence rather than PSP unprovisioned", async () => {
      const audit = new AuditNotificationService();
      const { repository: disabledRepo } = buildPaymentRepositoryDouble(
        "retry_capture",
        { orderId: TIMEOUT_ORDER_ID, status: "failed", isEnabled: false },
      );
      const disabledService = new BillingSettlementService(
        audit,
        disabledRepo,
        undefined,
        new PlatformManualPaymentRecoveryPort(),
      );

      let errStatus = 0;
      let errCode: string | null = null;
      try {
        await disabledService.executeMultiTaxiPaymentRecovery(
          TIMEOUT_ORDER_ID,
          "retry_capture",
          undefined,
          PLATFORM_IDENTITY,
          { idempotencyKey: `idem-503-${TIMEOUT_ORDER_ID}` },
        );
      } catch (err: unknown) {
        const apiErr = err as {
          status?: number;
          response?: { error?: { code?: string } };
        };
        errStatus = apiErr.status ?? 0;
        errCode = apiErr.response?.error?.code ?? null;
      }
      expect(errStatus).toBe(503);
      expect(errCode).toBe("PAYMENT_RECOVERY_AUTHORITY_UNAVAILABLE");

      const authority503Report = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          paymentRecovery: {
            candidateSha: CURRENT_CANDIDATE_SHA,
            orderId: TIMEOUT_ORDER_ID,
            paymentId: TIMEOUT_PAYMENT_ID,
            action: "retry_capture",
            idempotencyKey: `idem-503-${TIMEOUT_ORDER_ID}`,
            providerAdapterName: "PlatformManualPaymentRecoveryPort",
            pspContractProvisioned: false,
            httpStatus: errStatus,
            resultStatus: "rejected",
            errorCode: errCode,
            resultingLedgerStatus: null,
            providerCaptureRef_sha12: null,
            idempotentReplayVerified: true,
            isSynthetic: true,
          },
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(authority503Report.offlineCorrelationPassed).toBe(true);
      expect(authority503Report.liveAcceptancePassed).toBe(false);
      expect(authority503Report.paymentRecoveryClassification.category).toBe(
        "payment_recovery_authority_unavailable",
      );
      expect(
        authority503Report.paymentRecoveryClassification.missingEvidence,
      ).toContain("payment_recovery_db_authority_unavailable");
      expect(
        authority503Report.paymentRecoveryClassification.missingEvidence,
      ).not.toContain("retry_capture_psp_provider_not_provisioned");

      const bad503WithCapture = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          paymentRecovery: {
            candidateSha: CURRENT_CANDIDATE_SHA,
            orderId: TIMEOUT_ORDER_ID,
            paymentId: TIMEOUT_PAYMENT_ID,
            action: "retry_capture",
            idempotencyKey: `idem-503-bad-${TIMEOUT_ORDER_ID}`,
            providerAdapterName: "PlatformManualPaymentRecoveryPort",
            pspContractProvisioned: false,
            httpStatus: 503,
            resultStatus: "rejected",
            errorCode: "PAYMENT_RECOVERY_AUTHORITY_UNAVAILABLE",
            resultingLedgerStatus: "captured",
            providerCaptureRef_sha12: null,
            idempotentReplayVerified: true,
            isSynthetic: true,
          },
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(bad503WithCapture.offlineCorrelationPassed).toBe(false);
      expect(bad503WithCapture.rejectionCodes).toContain(
        "payment_recovery_state_transition_invalid",
      );
    });
  });

  describe("M. Round-2 Finding 2 — Stage success idempotency and cross-scenario mutually exclusive terminal states", () => {
    it("rejects success scenario when replay zero-extra-calls, binding idempotency, token row count, or attemptCount violates Stage contract", () => {
      const mutations: Array<{
        label: string;
        mutate: (receipt: PaymentScenarioReceipt) => void;
        expectedCode: string;
      }> = [
        {
          label: "captureReplayZeroExtraPspCalls=false",
          mutate: (r) => {
            r.callbackDelivery.captureReplayZeroExtraPspCalls = false;
          },
          expectedCode: "capture_replay_extra_psp_call_detected",
        },
        {
          label: "bindingCallbackReplayIdempotent=false",
          mutate: (r) => {
            r.callbackDelivery.bindingCallbackReplayIdempotent = false;
          },
          expectedCode: "binding_callback_replay_not_idempotent",
        },
        {
          label: "pspTokensRowCountAfterReplay=2",
          mutate: (r) => {
            r.callbackDelivery.pspTokensRowCountAfterReplay = 2;
          },
          expectedCode: "invalid_psp_tokens_row_count",
        },
        {
          label: "attemptCount=2",
          mutate: (r) => {
            r.paymentOutcome.attemptCount = 2;
          },
          expectedCode: "invalid_capture_attempt_count",
        },
      ];

      for (const { mutate, expectedCode } of mutations) {
        const success = buildScenarioReceipt("success");
        mutate(success);
        const report = evaluateSrLiveFinanceEvidence(
          buildSyntheticBundle({
            scenarios: [
              success,
              buildScenarioReceipt("declined"),
              buildScenarioReceipt("timeout"),
              buildScenarioReceipt("duplicate_callback"),
            ],
          }),
          { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
        );
        expect(report.scenarioResults.success.valid).toBe(false);
        expect(report.offlineCorrelationPassed).toBe(false);
        expect(report.scenarioResults.success.rejectionCodes).toContain(
          expectedCode,
        );
      }
    });

    it("rejects mutually exclusive terminal states sharing the same order/payment/capture key while allowing consistent duplicate replay", () => {
      const success = buildScenarioReceipt("success");
      const declined = buildScenarioReceipt("declined");
      const conflictingDeclined: PaymentScenarioReceipt = {
        ...declined,
        productOrder: {
          ...declined.productOrder,
          orderId: success.productOrder.orderId,
          paymentId: success.productOrder.paymentId,
          captureIdempotencyKey: success.productOrder.captureIdempotencyKey,
        },
        paymentOutcome: {
          ...declined.paymentOutcome,
          merchantTradeNo_sha12: success.paymentOutcome.merchantTradeNo_sha12,
          tradeNo_sha12: success.paymentOutcome.tradeNo_sha12,
        },
        dualLedger: {
          ...declined.dualLedger,
          chargeRecord: {
            ...declined.dualLedger.chargeRecord,
            orderId: success.dualLedger.chargeRecord.orderId,
            paymentId: success.dualLedger.chargeRecord.paymentId,
            idempotencyKey: success.dualLedger.chargeRecord.idempotencyKey,
          },
          billingPayment: {
            ...declined.dualLedger.billingPayment,
            orderId: success.dualLedger.billingPayment.orderId,
            paymentId: success.dualLedger.billingPayment.paymentId,
          },
          electronicReceipt: {
            ...declined.dualLedger.electronicReceipt,
            orderId: success.dualLedger.electronicReceipt.orderId,
          },
        },
      };

      const conflictReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            success,
            conflictingDeclined,
            buildScenarioReceipt("timeout"),
            buildScenarioReceipt("duplicate_callback"),
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(conflictReport.offlineCorrelationPassed).toBe(false);
      expect(conflictReport.rejectionCodes).toContain(
        "conflicting_terminal_state_for_same_key",
      );
      expect(conflictReport.scenarioResults.success.valid).toBe(false);
      expect(conflictReport.scenarioResults.declined.valid).toBe(false);

      const consistentReplay = buildScenarioReceipt("duplicate_callback", {
        productOrder: { ...success.productOrder },
        paymentOutcome: { ...success.paymentOutcome },
        dualLedger: {
          chargeRecord: { ...success.dualLedger.chargeRecord },
          billingPayment: { ...success.dualLedger.billingPayment },
          electronicReceipt: { ...success.dualLedger.electronicReceipt },
        },
      });
      const consistentReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            success,
            buildScenarioReceipt("declined"),
            buildScenarioReceipt("timeout"),
            consistentReplay,
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(consistentReport.offlineCorrelationPassed).toBe(true);
      expect(consistentReport.liveAcceptancePassed).toBe(false);
    });
  });

  describe("N. Round-2 Finding 3 — ECPay minorUnitsToWholeTwd limits and V0115 UUID enforcement", () => {
    it("rejects non-whole-TWD minor units, amounts exceeding 200,000 TWD, and non-UUID orderId/paymentMethodId while preserving valid boundaries", () => {
      const nonWholeSuccess = buildScenarioReceipt("success");
      delete nonWholeSuccess.productOrder.amountTwd;
      nonWholeSuccess.productOrder.amountMinor = 8501;
      nonWholeSuccess.dualLedger.chargeRecord.amountMinor = 8501;
      nonWholeSuccess.dualLedger.billingPayment.amountMinor = 8501;

      const nonWholeReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            nonWholeSuccess,
            buildScenarioReceipt("declined"),
            buildScenarioReceipt("timeout"),
            buildScenarioReceipt("duplicate_callback"),
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(nonWholeReport.offlineCorrelationPassed).toBe(false);
      expect(nonWholeReport.scenarioResults.success.rejectionCodes).toContain(
        "invalid_ecpay_capture_amount",
      );

      const overMaxSuccess = buildScenarioReceipt("success");
      overMaxSuccess.productOrder.amountMinor = 20_000_100;
      overMaxSuccess.productOrder.amountTwd = 200_001;
      overMaxSuccess.dualLedger.chargeRecord.amountMinor = 20_000_100;
      overMaxSuccess.dualLedger.billingPayment.amountMinor = 20_000_100;

      const overMaxReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            overMaxSuccess,
            buildScenarioReceipt("declined"),
            buildScenarioReceipt("timeout"),
            buildScenarioReceipt("duplicate_callback"),
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(overMaxReport.offlineCorrelationPassed).toBe(false);
      expect(overMaxReport.scenarioResults.success.rejectionCodes).toContain(
        "invalid_ecpay_capture_amount",
      );

      const badMethodUuid = buildScenarioReceipt("success", {
        productOrder: {
          ...buildScenarioReceipt("success").productOrder,
          paymentMethodId: "not-a-uuid",
        },
      });
      const badMethodReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            badMethodUuid,
            buildScenarioReceipt("declined"),
            buildScenarioReceipt("timeout"),
            buildScenarioReceipt("duplicate_callback"),
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(badMethodReport.offlineCorrelationPassed).toBe(false);
      expect(badMethodReport.scenarioResults.success.rejectionCodes).toContain(
        "invalid_product_order_contract",
      );

      const badOrderUuid = buildScenarioReceipt("success", {
        productOrder: {
          ...buildScenarioReceipt("success").productOrder,
          orderId: "not-a-uuid",
          paymentId: "pax-payment:not-a-uuid",
          captureIdempotencyKey: "pax:capture:not-a-uuid",
        },
      });
      const badOrderRes = validatePaymentScenarioReceipt(
        badOrderUuid,
        CURRENT_CANDIDATE_SHA,
      );
      expect(badOrderRes.valid).toBe(false);
      expect(badOrderRes.rejectionCodes).toContain(
        "invalid_product_order_contract",
      );

      const timeout8501 = buildScenarioReceipt("timeout", {
        timeoutResolution: "resolved_captured_via_readback",
        productOrder: {
          ...buildScenarioReceipt("timeout").productOrder,
          amountMinor: 8501,
          amountTwd: undefined,
        },
      });
      const timeout8501Res = validatePaymentScenarioReceipt(
        timeout8501,
        CURRENT_CANDIDATE_SHA,
      );
      expect(timeout8501Res.valid).toBe(false);
      expect(timeout8501Res.rejectionCodes).toContain(
        "invalid_ecpay_capture_amount",
      );

      const minBoundarySuccess = buildScenarioReceipt("success");
      minBoundarySuccess.productOrder.amountMinor = 100;
      minBoundarySuccess.productOrder.amountTwd = 1;
      minBoundarySuccess.dualLedger.chargeRecord.amountMinor = 100;
      minBoundarySuccess.dualLedger.billingPayment.amountMinor = 100;

      const minBoundaryReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            minBoundarySuccess,
            buildScenarioReceipt("declined"),
            buildScenarioReceipt("timeout"),
            buildScenarioReceipt("duplicate_callback"),
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(minBoundaryReport.offlineCorrelationPassed).toBe(true);
      expect(minBoundaryReport.liveAcceptancePassed).toBe(false);

      const maxBoundarySuccess = buildScenarioReceipt("success");
      maxBoundarySuccess.productOrder.amountMinor = 20_000_000;
      maxBoundarySuccess.productOrder.amountTwd = 200_000;
      maxBoundarySuccess.dualLedger.chargeRecord.amountMinor = 20_000_000;
      maxBoundarySuccess.dualLedger.billingPayment.amountMinor = 20_000_000;

      const maxBoundaryReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            maxBoundarySuccess,
            buildScenarioReceipt("declined"),
            buildScenarioReceipt("timeout"),
            buildScenarioReceipt("duplicate_callback"),
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(maxBoundaryReport.offlineCorrelationPassed).toBe(true);
      expect(maxBoundaryReport.liveAcceptancePassed).toBe(false);
    });
  });

  describe("O. Round-2 Finding 4 — Refund replay, contradictory unconfirmed refund, and refunded dual-ledger receipt requirement", () => {
    it("rejects succeeded refund with null replay status, contradictory unconfirmed refund ledger/journal, and refunded dual ledger without refundRecord", () => {
      const baseRefund: RefundRecordEvidence = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        paymentId: PRIMARY_PAYMENT_ID,
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
        controllerHttpStatus: 201,
        refundReplayHttpStatus: 201,
        dbChargeStatusAfterRefund: "refunded",
        dbBillingStatusAfterRefund: "refunded",
        dbRefundJournalOutcome: "completed",
        providerRefundRef_sha12: syntheticDigest12("stage-refund-round2"),
        errorCode: null,
        classification: "stage_refund_succeeded_via_product_controller",
      };

      const nullReplayReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          refundRecord: { ...baseRefund, refundReplayHttpStatus: null },
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(nullReplayReport.offlineCorrelationPassed).toBe(false);
      expect(nullReplayReport.refundClassification.category).toBe(
        "rejected_invalid_refund_receipt",
      );
      expect(nullReplayReport.rejectionCodes).toContain(
        "stage_refund_contract_violation",
      );

      const contradictoryUnconfirmedReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          refundRecord: {
            ...baseRefund,
            classification:
              "stage_refund_not_supported_or_unconfirmed_in_stage",
            controllerHttpStatus: 409,
            refundReplayHttpStatus: null,
            dbChargeStatusAfterRefund: "captured",
            dbBillingStatusAfterRefund: "refunded",
            dbRefundJournalOutcome: "unknown",
            providerRefundRef_sha12: null,
            errorCode: null,
          },
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(contradictoryUnconfirmedReport.offlineCorrelationPassed).toBe(
        false,
      );
      expect(contradictoryUnconfirmedReport.refundClassification.category).toBe(
        "rejected_invalid_refund_receipt",
      );
      expect(contradictoryUnconfirmedReport.rejectionCodes).toContain(
        "stage_refund_ledger_mismatch",
      );

      const honestUnconfirmed409Report = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          refundRecord: {
            ...baseRefund,
            classification:
              "stage_refund_not_supported_or_unconfirmed_in_stage",
            controllerHttpStatus: 409,
            refundReplayHttpStatus: null,
            dbChargeStatusAfterRefund: "captured",
            dbBillingStatusAfterRefund: "captured",
            dbRefundJournalOutcome: "failed",
            providerRefundRef_sha12: null,
            errorCode: "payment_refund_failed",
          },
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(honestUnconfirmed409Report.offlineCorrelationPassed).toBe(true);
      expect(honestUnconfirmed409Report.liveAcceptancePassed).toBe(false);
      expect(honestUnconfirmed409Report.refundClassification.category).toBe(
        "stage_refund_unconfirmed_or_unsupported",
      );

      const honestUnconfirmed503Report = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          refundRecord: {
            ...baseRefund,
            classification:
              "stage_refund_not_supported_or_unconfirmed_in_stage",
            controllerHttpStatus: 503,
            refundReplayHttpStatus: null,
            dbChargeStatusAfterRefund: "captured",
            dbBillingStatusAfterRefund: "captured",
            dbRefundJournalOutcome: "unknown",
            providerRefundRef_sha12: null,
            errorCode: "payment_processing_pending",
          },
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(honestUnconfirmed503Report.offlineCorrelationPassed).toBe(true);
      expect(honestUnconfirmed503Report.liveAcceptancePassed).toBe(false);
      expect(honestUnconfirmed503Report.refundClassification.category).toBe(
        "stage_refund_unconfirmed_or_unsupported",
      );

      const refundedSuccessNoRecord = buildScenarioReceipt("success");
      refundedSuccessNoRecord.dualLedger.chargeRecord.status = "refunded";
      refundedSuccessNoRecord.dualLedger.billingPayment.status = "refunded";

      const missingRefundRecordReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            refundedSuccessNoRecord,
            buildScenarioReceipt("declined"),
            buildScenarioReceipt("timeout"),
            buildScenarioReceipt("duplicate_callback"),
          ],
          refundRecord: null,
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(missingRefundRecordReport.offlineCorrelationPassed).toBe(false);
      expect(missingRefundRecordReport.rejectionCodes).toContain(
        "refunded_ledger_missing_refund_receipt",
      );

      const refundedWithValidRecordReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            refundedSuccessNoRecord,
            buildScenarioReceipt("declined"),
            buildScenarioReceipt("timeout"),
            buildScenarioReceipt("duplicate_callback"),
          ],
          refundRecord: baseRefund,
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(refundedWithValidRecordReport.offlineCorrelationPassed).toBe(true);
      expect(refundedWithValidRecordReport.liveAcceptancePassed).toBe(false);
      expect(refundedWithValidRecordReport.refundClassification.category).toBe(
        "stage_refund_receipt_recorded",
      );
    });
  });

  describe("P. Round-2 Finding 5 — authOutcome.valid respected when live_sandbox_run lacks traceable run provenance", () => {
    it("fails offlineCorrelationPassed when live_sandbox_run omits runId while preserving synthetic_offline_fixture without run provenance", () => {
      const missingRunIdBundle: SrLiveFinanceEvidenceBundle = {
        schema: SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
        parentTaskId: SR_LIVE_FINANCE_PARENT_TASK_ID,
        candidateSha: CURRENT_CANDIDATE_SHA,
        evidenceOrigin: "live_sandbox_run",
        sandboxAuthorization: buildSyntheticAuth({
          isSynthetic: false,
          authorizationRef: "ecpay-stage-grant-20261213",
          runUrl:
            "https://github.com/ajoe734/drts-fleet-platform/actions/runs/999999999",
          runId: null,
        }),
        scenarios: [
          buildScenarioReceipt("success", { isSynthetic: false }),
          buildScenarioReceipt("declined", { isSynthetic: false }),
          buildScenarioReceipt("timeout", { isSynthetic: false }),
          buildScenarioReceipt("duplicate_callback", { isSynthetic: false }),
        ],
        issuerEligibility: null,
        paymentRecovery: null,
        refundRecord: null,
        erpReconciliation: null,
      };
      const authOutcome = validateSandboxAuthorization(
        missingRunIdBundle.sandboxAuthorization,
        CURRENT_CANDIDATE_SHA,
        "live_sandbox_run",
      );
      expect(authOutcome.valid).toBe(false);
      expect(authOutcome.missingEvidence).toContain(
        "missing_traceable_run_provenance",
      );

      const report = evaluateSrLiveFinanceEvidence(missingRunIdBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(report.offlineCorrelationPassed).toBe(false);
      expect(report.liveAcceptancePassed).toBe(false);
      expect(report.missingEvidence).toContain(
        "missing_traceable_run_provenance",
      );

      const syntheticWithoutRun = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle(),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(syntheticWithoutRun.offlineCorrelationPassed).toBe(true);
      expect(syntheticWithoutRun.liveAcceptancePassed).toBe(false);
    });
  });

  describe("Q. Round-2 Finding 6 — Stage secret environment field names rejected without echoing", () => {
    it("rejects PSP_HASH_KEY, PSP_HASH_IV, PSP_MERCHANT_ID, PSP_TOKEN_ENCRYPTION_KEY_NAME, and PSP_API_KEY without echoing values", () => {
      const secretKeys = [
        "PSP_HASH_KEY",
        "PSP_HASH_IV",
        "PSP_MERCHANT_ID",
        "PSP_TOKEN_ENCRYPTION_KEY_NAME",
        "PSP_API_KEY",
      ];

      for (const secretKey of secretKeys) {
        const authWithSecret = {
          ...buildSyntheticAuth(),
          [secretKey]: "SYNTHETIC_ONLY",
        } as SandboxAuthorizationEvidence;

        const leaks = scanDeidentifiedPayloadForLeaks(authWithSecret);
        expect(leaks.map((f) => f.kind)).toContain("forbidden_secret_field");
        expect(JSON.stringify(leaks)).not.toContain("SYNTHETIC_ONLY");

        const report = evaluateSrLiveFinanceEvidence(
          buildSyntheticBundle({ sandboxAuthorization: authWithSecret }),
          { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
        );
        expect(report.offlineCorrelationPassed).toBe(false);
        expect(report.liveAcceptancePassed).toBe(false);
        expect(report.rejectionCodes).toContain(
          "deidentification_leak_detected",
        );
        expect(JSON.stringify(report)).not.toContain("SYNTHETIC_ONLY");
      }
    });
  });

  describe("R. Round-3 Finding 1 — UUID normalization, cross-order capture ref reuse, and cardLast4 consistency", () => {
    it("rejects mutually exclusive terminal states across lowercase vs uppercase UUIDs and mismatched derived keys", () => {
      const lowerOrderId = "00000000-0000-4000-8000-0000000001ab";
      const upperOrderId = "00000000-0000-4000-8000-0000000001AB";
      expect(paymentMethodId(lowerOrderId)).toBe(paymentMethodId(upperOrderId));

      const successBase = buildScenarioReceipt("success");
      const lowerSuccess: PaymentScenarioReceipt = {
        ...successBase,
        productOrder: {
          ...successBase.productOrder,
          orderId: lowerOrderId,
          paymentId: `pax-payment:${lowerOrderId}`,
          captureIdempotencyKey: `pax:capture:${lowerOrderId}`,
        },
        paymentOutcome: {
          ...successBase.paymentOutcome,
          merchantTradeNo_sha12: digest12(
            deriveEcpayMerchantTradeNo(`pax:capture:${lowerOrderId}`),
          ),
        },
        dualLedger: {
          chargeRecord: {
            ...successBase.dualLedger.chargeRecord,
            orderId: lowerOrderId,
            paymentId: `pax-payment:${lowerOrderId}`,
            idempotencyKey: `pax:capture:${lowerOrderId}`,
          },
          billingPayment: {
            ...successBase.dualLedger.billingPayment,
            orderId: lowerOrderId,
            paymentId: `pax-payment:${lowerOrderId}`,
          },
          electronicReceipt: {
            ...successBase.dualLedger.electronicReceipt,
            orderId: lowerOrderId,
          },
        },
      };

      const declinedBase = buildScenarioReceipt("declined");
      const upperDeclinedSynced: PaymentScenarioReceipt = {
        ...declinedBase,
        productOrder: {
          ...declinedBase.productOrder,
          orderId: upperOrderId,
          paymentId: `pax-payment:${upperOrderId}`,
          captureIdempotencyKey: `pax:capture:${upperOrderId}`,
        },
        paymentOutcome: {
          ...declinedBase.paymentOutcome,
          merchantTradeNo_sha12: digest12(
            deriveEcpayMerchantTradeNo(`pax:capture:${upperOrderId}`),
          ),
        },
        dualLedger: {
          chargeRecord: {
            ...declinedBase.dualLedger.chargeRecord,
            orderId: upperOrderId,
            paymentId: `pax-payment:${upperOrderId}`,
            idempotencyKey: `pax:capture:${upperOrderId}`,
          },
          billingPayment: {
            ...declinedBase.dualLedger.billingPayment,
            orderId: upperOrderId,
            paymentId: `pax-payment:${upperOrderId}`,
          },
          electronicReceipt: {
            ...declinedBase.dualLedger.electronicReceipt,
            orderId: upperOrderId,
          },
        },
      };

      const upperReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            lowerSuccess,
            upperDeclinedSynced,
            buildScenarioReceipt("timeout"),
            buildScenarioReceipt("duplicate_callback"),
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(upperReport.offlineCorrelationPassed).toBe(false);
      expect(upperReport.liveAcceptancePassed).toBe(false);
      expect(upperReport.rejectionCodes).toContain(
        "conflicting_terminal_state_for_same_key",
      );

      const upperOrderNormalizedKeysDeclined: PaymentScenarioReceipt = {
        ...declinedBase,
        productOrder: {
          ...declinedBase.productOrder,
          orderId: upperOrderId,
          paymentId: `pax-payment:${lowerOrderId}`,
          captureIdempotencyKey: `pax:capture:${lowerOrderId}`,
        },
        paymentOutcome: {
          ...declinedBase.paymentOutcome,
          merchantTradeNo_sha12: digest12(
            deriveEcpayMerchantTradeNo(`pax:capture:${lowerOrderId}`),
          ),
        },
        dualLedger: {
          chargeRecord: {
            ...declinedBase.dualLedger.chargeRecord,
            orderId: upperOrderId,
            paymentId: `pax-payment:${lowerOrderId}`,
            idempotencyKey: `pax:capture:${lowerOrderId}`,
          },
          billingPayment: {
            ...declinedBase.dualLedger.billingPayment,
            orderId: upperOrderId,
            paymentId: `pax-payment:${lowerOrderId}`,
          },
          electronicReceipt: {
            ...declinedBase.dualLedger.electronicReceipt,
            orderId: upperOrderId,
          },
        },
      };
      const normalizedConflictReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            lowerSuccess,
            upperOrderNormalizedKeysDeclined,
            buildScenarioReceipt("timeout"),
            buildScenarioReceipt("duplicate_callback"),
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(normalizedConflictReport.offlineCorrelationPassed).toBe(false);
      expect(normalizedConflictReport.liveAcceptancePassed).toBe(false);
      expect(normalizedConflictReport.rejectionCodes).toContain(
        "conflicting_terminal_state_for_same_key",
      );
    });

    it("rejects cross-order providerCaptureRef_sha12 reuse and same-method cardLast4 mismatch while preserving consistent replay", () => {
      const success = buildScenarioReceipt("success");
      const dupCopiedRef = buildScenarioReceipt("duplicate_callback");
      dupCopiedRef.paymentOutcome.providerCaptureRef_sha12 =
        success.paymentOutcome.providerCaptureRef_sha12;
      dupCopiedRef.dualLedger.chargeRecord.providerCaptureRef_sha12 =
        success.paymentOutcome.providerCaptureRef_sha12;
      dupCopiedRef.dualLedger.billingPayment.providerPaymentRef_sha12 =
        success.paymentOutcome.providerCaptureRef_sha12;

      const crossOrderRefReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            success,
            buildScenarioReceipt("declined"),
            buildScenarioReceipt("timeout"),
            dupCopiedRef,
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(crossOrderRefReport.offlineCorrelationPassed).toBe(false);
      expect(crossOrderRefReport.liveAcceptancePassed).toBe(false);
      expect(crossOrderRefReport.rejectionCodes).toContain(
        "cross_order_capture_ref_reuse",
      );

      const successMtn = deriveEcpayMerchantTradeNo(
        success.productOrder.captureIdempotencyKey,
      );
      const dupBase = buildScenarioReceipt("duplicate_callback");
      const dupMtn = deriveEcpayMerchantTradeNo(
        dupBase.productOrder.captureIdempotencyKey,
      );
      const refFromSuccess = digest12(`${successMtn}:SYNTHETIC_TRADE_1`);
      const refFromDup = digest12(`${dupMtn}:SYNTHETIC_TRADE_2`);
      expect(refFromSuccess).not.toBe(refFromDup);

      success.paymentOutcome.providerCaptureRef_sha12 = refFromSuccess;
      success.dualLedger.chargeRecord.providerCaptureRef_sha12 = refFromSuccess;
      success.dualLedger.billingPayment.providerPaymentRef_sha12 =
        refFromSuccess;

      dupBase.paymentOutcome.providerCaptureRef_sha12 = refFromSuccess;
      dupBase.dualLedger.chargeRecord.providerCaptureRef_sha12 = refFromSuccess;
      dupBase.dualLedger.billingPayment.providerPaymentRef_sha12 =
        refFromSuccess;

      const reusedDistinctRefReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            success,
            buildScenarioReceipt("declined"),
            buildScenarioReceipt("timeout"),
            dupBase,
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(reusedDistinctRefReport.offlineCorrelationPassed).toBe(false);
      expect(reusedDistinctRefReport.rejectionCodes).toContain(
        "cross_order_capture_ref_reuse",
      );

      const s1 = buildScenarioReceipt("success");
      const badLast4Replay = buildScenarioReceipt("duplicate_callback", {
        productOrder: { ...s1.productOrder, cardLast4: "0000" },
        paymentOutcome: { ...s1.paymentOutcome },
        dualLedger: {
          chargeRecord: { ...s1.dualLedger.chargeRecord },
          billingPayment: { ...s1.dualLedger.billingPayment },
          electronicReceipt: { ...s1.dualLedger.electronicReceipt },
        },
      });
      const badLast4Report = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            s1,
            buildScenarioReceipt("declined"),
            buildScenarioReceipt("timeout"),
            badLast4Replay,
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(badLast4Report.offlineCorrelationPassed).toBe(false);
      expect(badLast4Report.liveAcceptancePassed).toBe(false);
      expect(badLast4Report.rejectionCodes).toContain(
        "payment_method_card_last4_mismatch",
      );
      expect(badLast4Report.rejectionCodes).toContain(
        "conflicting_terminal_state_for_same_key",
      );

      const validSameOrderReplay = buildScenarioReceipt("duplicate_callback", {
        productOrder: { ...s1.productOrder },
        paymentOutcome: { ...s1.paymentOutcome },
        dualLedger: {
          chargeRecord: { ...s1.dualLedger.chargeRecord },
          billingPayment: { ...s1.dualLedger.billingPayment },
          electronicReceipt: { ...s1.dualLedger.electronicReceipt },
        },
      });
      const validReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            s1,
            buildScenarioReceipt("declined"),
            buildScenarioReceipt("timeout"),
            validSameOrderReplay,
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(validReport.offlineCorrelationPassed).toBe(true);
      expect(validReport.liveAcceptancePassed).toBe(false);
    });
  });

  describe("S. Round-3 Finding 2 — Stage success replayCount, submitted transaction amounts, and cross-scenario timeoutResolution", () => {
    it("rejects success with replayCount=0, timeout pending with out-of-range/non-whole amounts, and non-timeout timeoutResolution while preserving valid local decline", () => {
      const zeroReplaySuccess = buildScenarioReceipt("success");
      zeroReplaySuccess.callbackDelivery.replayCount = 0;
      const zeroReplayReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            zeroReplaySuccess,
            buildScenarioReceipt("declined"),
            buildScenarioReceipt("timeout"),
            buildScenarioReceipt("duplicate_callback"),
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(zeroReplayReport.offlineCorrelationPassed).toBe(false);
      expect(zeroReplayReport.liveAcceptancePassed).toBe(false);
      expect(zeroReplayReport.scenarioResults.success.rejectionCodes).toContain(
        "missing_success_callback_replay",
      );

      expect(minorUnitsToWholeTwd(8501)).toBeNull();
      expect(minorUnitsToWholeTwd(20_000_100)).toBeNull();

      for (const badMinor of [8501, 20_000_100]) {
        const pendingTimeoutBadAmount = buildScenarioReceipt("timeout");
        delete pendingTimeoutBadAmount.productOrder.amountTwd;
        pendingTimeoutBadAmount.paymentOutcome.status = "pending";
        pendingTimeoutBadAmount.paymentOutcome.readbackCount = 0;
        pendingTimeoutBadAmount.productOrder.amountMinor = badMinor;
        pendingTimeoutBadAmount.dualLedger.chargeRecord.amountMinor = badMinor;
        pendingTimeoutBadAmount.dualLedger.billingPayment.amountMinor =
          badMinor;

        const badAmountReport = evaluateSrLiveFinanceEvidence(
          buildSyntheticBundle({
            scenarios: [
              buildScenarioReceipt("success"),
              buildScenarioReceipt("declined"),
              pendingTimeoutBadAmount,
              buildScenarioReceipt("duplicate_callback"),
            ],
          }),
          { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
        );
        expect(badAmountReport.offlineCorrelationPassed).toBe(false);
        expect(badAmountReport.liveAcceptancePassed).toBe(false);
        expect(
          badAmountReport.scenarioResults.timeout.rejectionCodes,
        ).toContain("invalid_ecpay_capture_amount");
      }

      const validPendingTimeout = buildScenarioReceipt("timeout");
      validPendingTimeout.paymentOutcome.status = "pending";
      validPendingTimeout.paymentOutcome.readbackCount = 0;
      const validLocalDeclined = buildScenarioReceipt("declined");
      delete validLocalDeclined.productOrder.amountTwd;
      validLocalDeclined.productOrder.amountMinor = 8501;
      validLocalDeclined.dualLedger.chargeRecord.amountMinor = 8501;
      validLocalDeclined.dualLedger.billingPayment.amountMinor = 8501;
      validLocalDeclined.paymentOutcome.tradeNo_sha12 = null;

      const validPendingAndLocalDeclineReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            buildScenarioReceipt("success"),
            validLocalDeclined,
            validPendingTimeout,
            buildScenarioReceipt("duplicate_callback"),
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(validPendingAndLocalDeclineReport.offlineCorrelationPassed).toBe(
        true,
      );
      expect(validPendingAndLocalDeclineReport.liveAcceptancePassed).toBe(
        false,
      );

      const contradictoryTimeoutResSuccess = buildScenarioReceipt("success", {
        timeoutResolution: "resolved_failed_via_readback",
      });
      const contradictoryTimeoutResReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          scenarios: [
            contradictoryTimeoutResSuccess,
            buildScenarioReceipt("declined"),
            buildScenarioReceipt("timeout"),
            buildScenarioReceipt("duplicate_callback"),
          ],
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(contradictoryTimeoutResReport.offlineCorrelationPassed).toBe(
        false,
      );
      expect(contradictoryTimeoutResReport.liveAcceptancePassed).toBe(false);
      expect(
        contradictoryTimeoutResReport.scenarioResults.success.rejectionCodes,
      ).toContain("unexpected_timeout_resolution_for_scenario");
    });
  });

  describe("T. Round-3 Finding 3 — Refund HTTP/errorCode/journal tuple validation", () => {
    it("rejects mismatched unconfirmed refund HTTP/errorCode/journal tuples while preserving honest 409, 503 pending, and pre-beginRefund 503 unavailable", () => {
      const baseUnconfirmed: RefundRecordEvidence = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        paymentId: PRIMARY_PAYMENT_ID,
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
        controllerHttpStatus: 409,
        refundReplayHttpStatus: null,
        dbChargeStatusAfterRefund: "captured",
        dbBillingStatusAfterRefund: "captured",
        dbRefundJournalOutcome: "failed",
        providerRefundRef_sha12: null,
        errorCode: "payment_refund_failed",
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
      };

      const badTuples: Partial<RefundRecordEvidence>[] = [
        {
          controllerHttpStatus: 409,
          dbRefundJournalOutcome: "failed",
          errorCode: "payment_processing_pending",
        },
        {
          controllerHttpStatus: 503,
          dbRefundJournalOutcome: "unknown",
          errorCode: "payment_refund_failed",
        },
        {
          controllerHttpStatus: 409,
          dbRefundJournalOutcome: null,
          errorCode: "payment_refund_failed",
        },
        {
          controllerHttpStatus: 503,
          dbRefundJournalOutcome: null,
          errorCode: "payment_processing_pending",
        },
        {
          controllerHttpStatus: 503,
          dbRefundJournalOutcome: "unknown",
          errorCode: "payment_provider_unavailable",
        },
      ];

      for (const patch of badTuples) {
        const report = evaluateSrLiveFinanceEvidence(
          buildSyntheticBundle({
            refundRecord: { ...baseUnconfirmed, ...patch },
          }),
          { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
        );
        expect(report.offlineCorrelationPassed).toBe(false);
        expect(report.liveAcceptancePassed).toBe(false);
        expect(report.refundClassification.category).toBe(
          "rejected_invalid_refund_receipt",
        );
        expect(report.rejectionCodes).toContain(
          "stage_refund_contract_violation",
        );
      }

      const preBeginUnavailableReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          refundRecord: {
            ...baseUnconfirmed,
            controllerHttpStatus: 503,
            dbRefundJournalOutcome: null,
            errorCode: "payment_provider_unavailable",
          },
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(preBeginUnavailableReport.offlineCorrelationPassed).toBe(true);
      expect(preBeginUnavailableReport.liveAcceptancePassed).toBe(false);
      expect(preBeginUnavailableReport.refundClassification.category).toBe(
        "stage_refund_unconfirmed_or_unsupported",
      );
    });
  });

  describe("U. Round-3 Finding 4 — Parseable runUrl/runId matching and PAX Stage provider/isolation evidence", () => {
    it("rejects mismatched runUrl/runId, bare https://, non-ecpay provider, and null Stage isolation flags while preserving valid live run and synthetic no-run", () => {
      const mismatchedRunIdAuth = validateSandboxAuthorization(
        buildSyntheticAuth({
          isSynthetic: false,
          authorizationRef: "ecpay-stage-grant-20261213",
          runUrl:
            "https://github.com/ajoe734/drts-fleet-platform/actions/runs/999999999/attempts/1",
          runId: "999999998",
        }),
        CURRENT_CANDIDATE_SHA,
        "live_sandbox_run",
      );
      expect(mismatchedRunIdAuth.valid).toBe(false);
      expect(mismatchedRunIdAuth.rejectionCodes).toContain(
        "run_url_run_id_mismatch",
      );

      const bareHttpsAuth = validateSandboxAuthorization(
        buildSyntheticAuth({
          isSynthetic: false,
          authorizationRef: "ecpay-stage-grant-20261213",
          runUrl: "https://",
          runId: "999999999",
        }),
        CURRENT_CANDIDATE_SHA,
        "live_sandbox_run",
      );
      expect(bareHttpsAuth.valid).toBe(false);
      expect(bareHttpsAuth.rejectionCodes).toContain("invalid_run_url");

      const otherProviderAuth = validateSandboxAuthorization(
        buildSyntheticAuth({ provider: "other" }),
        CURRENT_CANDIDATE_SHA,
        "synthetic_offline_fixture",
      );
      expect(otherProviderAuth.valid).toBe(false);
      expect(otherProviderAuth.rejectionCodes).toContain(
        "unsupported_stage_payment_provider",
      );

      const nullStageIsolationAuth = validateSandboxAuthorization(
        buildSyntheticAuth({ serverType: null, sandboxFlag: null }),
        CURRENT_CANDIDATE_SHA,
        "synthetic_offline_fixture",
      );
      expect(nullStageIsolationAuth.valid).toBe(false);
      expect(nullStageIsolationAuth.rejectionCodes).toContain(
        "missing_stage_isolation_evidence",
      );

      const validAttemptUrlReport = evaluateSrLiveFinanceEvidence(
        {
          schema: SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
          parentTaskId: SR_LIVE_FINANCE_PARENT_TASK_ID,
          candidateSha: CURRENT_CANDIDATE_SHA,
          evidenceOrigin: "live_sandbox_run",
          sandboxAuthorization: buildSyntheticAuth({
            isSynthetic: false,
            authorizationRef: "ecpay-stage-grant-20261213",
            runUrl:
              "https://github.com/ajoe734/drts-fleet-platform/actions/runs/999999999/attempts/1",
            runId: "999999999",
          }),
          scenarios: [
            buildScenarioReceipt("success", { isSynthetic: false }),
            buildScenarioReceipt("declined", { isSynthetic: false }),
            buildScenarioReceipt("timeout", { isSynthetic: false }),
            buildScenarioReceipt("duplicate_callback", { isSynthetic: false }),
          ],
          issuerEligibility: null,
          paymentRecovery: null,
          refundRecord: null,
          erpReconciliation: null,
        },
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(validAttemptUrlReport.offlineCorrelationPassed).toBe(true);
      expect(validAttemptUrlReport.liveAcceptancePassed).toBe(false);

      const validSyntheticNoRun = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle(),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(validSyntheticNoRun.offlineCorrelationPassed).toBe(true);
      expect(validSyntheticNoRun.liveAcceptancePassed).toBe(false);
    });
  });

  describe("V. Round-3 Finding 5 — UnavailablePaymentRecoveryPort rejected when claiming manual recovery accepted", () => {
    it("rejects UnavailablePaymentRecoveryPort claiming accepted and preserves PlatformManual and PassengerCoreManual paths", async () => {
      const audit = new AuditNotificationService();
      const { repository: unavailableRepo } = buildPaymentRepositoryDouble(
        "begin_manual_recovery",
        { orderId: TIMEOUT_ORDER_ID, status: "failed" },
      );
      const unavailableService = new BillingSettlementService(
        audit,
        unavailableRepo,
        undefined,
        new UnavailablePaymentRecoveryPort(),
      );

      let errStatus = 0;
      let errCode: string | null = null;
      try {
        await unavailableService.executeMultiTaxiPaymentRecovery(
          TIMEOUT_ORDER_ID,
          "begin_manual_recovery",
          undefined,
          PLATFORM_IDENTITY,
          { idempotencyKey: `idem-unavail-${TIMEOUT_ORDER_ID}` },
        );
      } catch (err: unknown) {
        const apiErr = err as {
          status?: number;
          response?: { error?: { code?: string } };
        };
        errStatus = apiErr.status ?? 0;
        errCode = apiErr.response?.error?.code ?? null;
      }
      expect(errStatus).toBe(409);
      expect(errCode).toBe("payment_recovery_provider_not_provisioned");

      const claimedSuccessUnavailableReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          paymentRecovery: {
            candidateSha: CURRENT_CANDIDATE_SHA,
            orderId: TIMEOUT_ORDER_ID,
            paymentId: TIMEOUT_PAYMENT_ID,
            action: "begin_manual_recovery",
            idempotencyKey: `idem-manual-${TIMEOUT_ORDER_ID}`,
            providerAdapterName: "UnavailablePaymentRecoveryPort",
            pspContractProvisioned: false,
            httpStatus: PAYMENT_RECOVERY_POST_SUCCESS_HTTP_STATUS,
            resultStatus: "accepted",
            errorCode: null,
            resultingLedgerStatus: "manual_recovery",
            providerCaptureRef_sha12: null,
            idempotentReplayVerified: true,
            isSynthetic: true,
          },
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(claimedSuccessUnavailableReport.offlineCorrelationPassed).toBe(
        false,
      );
      expect(claimedSuccessUnavailableReport.liveAcceptancePassed).toBe(false);
      expect(
        claimedSuccessUnavailableReport.paymentRecoveryClassification.category,
      ).toBe("rejected_fabricated_retry_capture");
      expect(claimedSuccessUnavailableReport.rejectionCodes).toContain(
        "unavailable_payment_recovery_adapter_claimed_success",
      );

      const honestDenialUnavailableReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          paymentRecovery: {
            candidateSha: CURRENT_CANDIDATE_SHA,
            orderId: TIMEOUT_ORDER_ID,
            paymentId: TIMEOUT_PAYMENT_ID,
            action: "begin_manual_recovery",
            idempotencyKey: `idem-unavail-${TIMEOUT_ORDER_ID}`,
            providerAdapterName: "UnavailablePaymentRecoveryPort",
            pspContractProvisioned: false,
            httpStatus: errStatus,
            resultStatus: "rejected",
            errorCode: errCode,
            resultingLedgerStatus: "failed",
            providerCaptureRef_sha12: null,
            idempotentReplayVerified: true,
            isSynthetic: true,
          },
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(honestDenialUnavailableReport.offlineCorrelationPassed).toBe(true);
      expect(honestDenialUnavailableReport.liveAcceptancePassed).toBe(false);
      expect(
        honestDenialUnavailableReport.paymentRecoveryClassification.category,
      ).toBe("missing_payment_recovery_evidence");

      const paxCorePort = new PassengerCoreManualPaymentRecoveryPort({
        beginManualRecovery: async () => true,
      } as unknown as PaymentChargeService);
      expect(paxCorePort.isAvailable("begin_manual_recovery")).toBe(true);
      const { repository: paxRepo } = buildPaymentRepositoryDouble(
        "begin_manual_recovery",
        { orderId: TIMEOUT_ORDER_ID, status: "failed" },
      );
      const paxService = new BillingSettlementService(
        audit,
        paxRepo,
        undefined,
        paxCorePort,
      );
      const paxOut = await paxService.executeMultiTaxiPaymentRecovery(
        TIMEOUT_ORDER_ID,
        "begin_manual_recovery",
        undefined,
        PLATFORM_IDENTITY,
        { idempotencyKey: `idem-pax-manual-${TIMEOUT_ORDER_ID}` },
      );
      expect(paxOut.status).toBe("accepted");

      const paxManualReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          paymentRecovery: {
            candidateSha: CURRENT_CANDIDATE_SHA,
            orderId: TIMEOUT_ORDER_ID,
            paymentId: TIMEOUT_PAYMENT_ID,
            action: "begin_manual_recovery",
            idempotencyKey: `idem-pax-manual-${TIMEOUT_ORDER_ID}`,
            providerAdapterName: "PassengerCoreManualPaymentRecoveryPort",
            pspContractProvisioned: false,
            httpStatus: PAYMENT_RECOVERY_POST_SUCCESS_HTTP_STATUS,
            resultStatus: "accepted",
            errorCode: null,
            resultingLedgerStatus: "manual_recovery",
            providerCaptureRef_sha12: null,
            idempotentReplayVerified: true,
            isSynthetic: true,
          },
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(paxManualReport.offlineCorrelationPassed).toBe(true);
      expect(paxManualReport.liveAcceptancePassed).toBe(false);
      expect(paxManualReport.paymentRecoveryClassification.category).toBe(
        "internal_manual_recovery_handoff",
      );
    });
  });

  describe("W. Round-3 Finding 6 — C074 internal reconciliation issue contract and same-version/same-order correlation", () => {
    it("rejects C074 records with empty issueId, invalid type/status, null candidateSha, or null orderId in correlated bundles while preserving valid C074 and standalone general issues", async () => {
      const service = new BillingSettlementService(
        new AuditNotificationService(),
      );
      const issue = await service.createReconciliationIssue({
        issueType: "partner_sponsor_mismatch",
        summary: "Round-3 C074 contract regression check",
        openedBy: "fin-ops-lead-01",
        orderId: PRIMARY_ORDER_ID,
        comment: "Internal issue only; no external ERP vendor contract exists.",
      });

      const validC074: ErpReconciliationEvidence = {
        kind: "internal_c074_reconciliation_issue",
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        erpContractStatus: "undefined_in_repo",
        internalIssueId: issue.issueId,
        internalIssueType: issue.issueType,
        internalIssueStatus: issue.status,
        isSynthetic: true,
      };

      const validBundleReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({ erpReconciliation: validC074 }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(validBundleReport.offlineCorrelationPassed).toBe(true);
      expect(validBundleReport.liveAcceptancePassed).toBe(false);
      expect(validBundleReport.erpClassification.category).toBe(
        "internal_reconciliation_issue_only",
      );

      const mutations: Array<{
        patch: Record<string, unknown>;
        expectedCode: string;
      }> = [
        {
          patch: { internalIssueId: "" },
          expectedCode: "invalid_internal_reconciliation_issue_id",
        },
        {
          patch: { internalIssueType: "wrong" },
          expectedCode: "invalid_internal_reconciliation_issue_type",
        },
        {
          patch: { internalIssueStatus: "wrong" },
          expectedCode: "invalid_internal_reconciliation_issue_status",
        },
        {
          patch: { candidateSha: null },
          expectedCode: "cross_version_candidate_sha_mismatch",
        },
        {
          patch: { orderId: null },
          expectedCode: "cross_order_correlation_mismatch",
        },
      ];

      for (const { patch, expectedCode } of mutations) {
        const mutated = {
          ...validC074,
          ...patch,
        } as unknown as ErpReconciliationEvidence;

        const direct = classifyErpReconciliationEvidence(
          mutated,
          CURRENT_CANDIDATE_SHA,
          PRIMARY_ORDER_ID,
        );
        expect(direct.category).toBe("rejected_invalid_erp_receipt");
        expect(direct.canSatisfyLiveErpGate).toBe(false);
        expect(direct.rejectionCodes).toContain(expectedCode);

        const report = evaluateSrLiveFinanceEvidence(
          buildSyntheticBundle({ erpReconciliation: mutated }),
          { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
        );
        expect(report.offlineCorrelationPassed).toBe(false);
        expect(report.liveAcceptancePassed).toBe(false);
        expect(report.rejectionCodes).toContain(expectedCode);
      }

      const generalIssueStandalone = classifyErpReconciliationEvidence(
        { ...validC074, orderId: null },
        CURRENT_CANDIDATE_SHA,
        null,
      );
      expect(generalIssueStandalone.category).toBe(
        "internal_reconciliation_issue_only",
      );
      expect(generalIssueStandalone.canSatisfyLiveErpGate).toBe(false);
      expect(generalIssueStandalone.missingEvidence).toContain(
        "internal_c074_issue_unlinked_to_order",
      );

      const missingErpReport = evaluateSrLiveFinanceEvidence(
        buildSyntheticBundle({
          erpReconciliation: {
            kind: "missing",
            candidateSha: CURRENT_CANDIDATE_SHA,
            orderId: PRIMARY_ORDER_ID,
            erpContractStatus: "undefined_in_repo",
          },
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(missingErpReport.offlineCorrelationPassed).toBe(true);
      expect(missingErpReport.liveAcceptancePassed).toBe(false);
      expect(missingErpReport.erpClassification.category).toBe(
        "missing_erp_contract_or_receipt",
      );
    });
  });

  describe("X. Round-4 Finding 1 — De-identification binding token fields (BindCardPayToken, provider_token, providerToken)", () => {
    it("rejects BindCardPayToken, provider_token, and providerToken without echoing while preserving payToken_length", () => {
      const secretMarker = "SYNTHETIC_TOKEN_ONLY_012";
      for (const fieldName of [
        "BindCardPayToken",
        "provider_token",
        "providerToken",
      ] as const) {
        const bundle = buildSyntheticBundle();
        (
          bundle.scenarios[0]!.callbackDelivery as unknown as Record<
            string,
            unknown
          >
        )[fieldName] = secretMarker;

        const findings = scanDeidentifiedPayloadForLeaks(bundle);
        expect(findings.map((f) => f.kind)).toContain("forbidden_secret_field");
        expect(JSON.stringify(findings)).not.toContain(secretMarker);

        const report = evaluateSrLiveFinanceEvidence(bundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(report.offlineCorrelationPassed).toBe(false);
        expect(report.liveAcceptancePassed).toBe(false);
        expect(report.rejectionCodes).toContain(
          "deidentification_leak_detected",
        );
        expect(JSON.stringify(report)).not.toContain(secretMarker);
      }

      const deidentifiedBundle = buildSyntheticBundle();
      (
        deidentifiedBundle.scenarios[0]!.callbackDelivery as unknown as Record<
          string,
          unknown
        >
      ).payToken_length = 64;
      (
        deidentifiedBundle.scenarios[0]!.callbackDelivery as unknown as Record<
          string,
          unknown
        >
      ).bindCardId_sha12 = syntheticDigest12("bind-card-id");
      expect(scanDeidentifiedPayloadForLeaks(deidentifiedBundle)).toEqual([]);
      const deidentifiedReport = evaluateSrLiveFinanceEvidence(
        deidentifiedBundle,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(deidentifiedReport.offlineCorrelationPassed).toBe(true);
      expect(deidentifiedReport.liveAcceptancePassed).toBe(false);
    });
  });

  describe("Y. Round-4 Finding 2 — ECPay definitive decline, readback retry prohibition, timeout counts, and PAX Stage readback schedule", () => {
    it("rejects declined and resolved_failed_via_readback claiming failed+capture, timeout attemptCount=2 or replay=false, and PAX Stage readbackCount=2 failed+readback without forcing [0,0] on other policies", () => {
      const validatedStagePolicy = paymentCapturePolicyFromEnv(
        {
          PAX_PAYMENT_CAPTURE_ENABLED: "true",
          PAX_PAYMENT_CAPTURE_POLICY: JSON.stringify(PAX_STAGE_CAPTURE_POLICY),
        },
        {
          provider: { name: "ecpay", available: true },
          cipher: {},
        } as unknown as PaymentRuntime,
      );
      expect(validatedStagePolicy).toEqual(PAX_STAGE_CAPTURE_POLICY);

      const declinedFailedCapture = buildSyntheticBundle();
      declinedFailedCapture.scenarios[1]!.dualLedger.chargeRecord.status =
        "failed";
      declinedFailedCapture.scenarios[1]!.dualLedger.billingPayment.status =
        "failed";
      declinedFailedCapture.scenarios[1]!.paymentOutcome.nextOperation =
        "capture";
      const declinedReport = evaluateSrLiveFinanceEvidence(
        declinedFailedCapture,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(declinedReport.offlineCorrelationPassed).toBe(false);
      expect(declinedReport.liveAcceptancePassed).toBe(false);
      expect(declinedReport.scenarioResults.declined.rejectionCodes).toContain(
        "declined_scenario_contract_violation",
      );

      const resolvedFailedCapture = buildSyntheticBundle();
      resolvedFailedCapture.scenarios[2]!.timeoutResolution =
        "resolved_failed_via_readback";
      resolvedFailedCapture.scenarios[2]!.paymentOutcome.status = "failed";
      resolvedFailedCapture.scenarios[2]!.paymentOutcome.errorCode =
        "card_declined";
      resolvedFailedCapture.scenarios[2]!.paymentOutcome.readbackCount = 1;
      resolvedFailedCapture.scenarios[2]!.paymentOutcome.nextOperation =
        "capture";
      resolvedFailedCapture.scenarios[2]!.dualLedger.chargeRecord.idempotencyOutcome =
        "failed";
      const resolvedFailedReport = evaluateSrLiveFinanceEvidence(
        resolvedFailedCapture,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(resolvedFailedReport.offlineCorrelationPassed).toBe(false);
      expect(resolvedFailedReport.liveAcceptancePassed).toBe(false);
      expect(
        resolvedFailedReport.scenarioResults.timeout.rejectionCodes,
      ).toContain("timeout_readback_failure_contract_violation");

      const timeoutAttempt2 = buildSyntheticBundle();
      timeoutAttempt2.scenarios[2]!.paymentOutcome.attemptCount = 2;
      const attempt2Report = evaluateSrLiveFinanceEvidence(timeoutAttempt2, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(attempt2Report.offlineCorrelationPassed).toBe(false);
      expect(attempt2Report.liveAcceptancePassed).toBe(false);
      expect(attempt2Report.scenarioResults.timeout.rejectionCodes).toContain(
        "invalid_capture_attempt_count",
      );

      const timeoutReplayFalse = buildSyntheticBundle();
      timeoutReplayFalse.scenarios[2]!.callbackDelivery.captureReplayZeroExtraPspCalls = false;
      const replayFalseReport = evaluateSrLiveFinanceEvidence(
        timeoutReplayFalse,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(replayFalseReport.offlineCorrelationPassed).toBe(false);
      expect(replayFalseReport.liveAcceptancePassed).toBe(false);
      expect(
        replayFalseReport.scenarioResults.timeout.rejectionCodes,
      ).toContain("capture_replay_extra_psp_call_detected");

      const stageExhaustedDisposition = captureDisposition(
        PAX_STAGE_CAPTURE_POLICY,
        {
          result: { status: "unknown" },
          attemptCount: 1,
          readbackCount: 2,
          now: new Date("2026-12-13T00:00:00.000Z"),
        },
      );
      expect(stageExhaustedDisposition.status).toBe("manual_recovery");
      expect(stageExhaustedDisposition.nextOperation).toBeNull();

      const stageReadback2Failed = buildSyntheticBundle();
      stageReadback2Failed.scenarios[2]!.paymentOutcome.readbackCount = 2;
      const stageReadback2FailedReport = evaluateSrLiveFinanceEvidence(
        stageReadback2Failed,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(stageReadback2FailedReport.offlineCorrelationPassed).toBe(false);
      expect(stageReadback2FailedReport.liveAcceptancePassed).toBe(false);

      const stageReadback2Manual = buildSyntheticBundle();
      stageReadback2Manual.scenarios[2]!.paymentOutcome.readbackCount = 2;
      stageReadback2Manual.scenarios[2]!.paymentOutcome.nextOperation = null;
      stageReadback2Manual.scenarios[2]!.dualLedger.chargeRecord.status =
        "manual_recovery";
      stageReadback2Manual.scenarios[2]!.dualLedger.billingPayment.status =
        "manual_recovery";
      const stageReadback2ManualReport = evaluateSrLiveFinanceEvidence(
        stageReadback2Manual,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(stageReadback2ManualReport.offlineCorrelationPassed).toBe(true);
      expect(stageReadback2ManualReport.liveAcceptancePassed).toBe(false);

      const longerSchedulePolicy = {
        retryDelaysMs: [0],
        retryDefinitiveDeclines: false,
        unknownReadbackDelaysMs: [1000, 2000, 3000],
      };
      const longerPolicyBundle = buildSyntheticBundle();
      longerPolicyBundle.scenarios[2]!.capturePolicy = longerSchedulePolicy;
      longerPolicyBundle.scenarios[2]!.paymentOutcome.readbackCount = 2;
      const longerPolicyReport = evaluateSrLiveFinanceEvidence(
        longerPolicyBundle,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(longerPolicyReport.offlineCorrelationPassed).toBe(true);
      expect(longerPolicyReport.liveAcceptancePassed).toBe(false);

      const genericSchemaBundle = buildSyntheticBundle();
      genericSchemaBundle.scenarios[2]!.schema =
        SR_LIVE_FINANCE_EVIDENCE_SCHEMA;
      genericSchemaBundle.scenarios[2]!.paymentOutcome.readbackCount = 2;
      const genericSchemaReport = evaluateSrLiveFinanceEvidence(
        genericSchemaBundle,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(genericSchemaReport.offlineCorrelationPassed).toBe(true);
      expect(genericSchemaReport.liveAcceptancePassed).toBe(false);
    });
  });

  describe("Z. Round-4 Finding 3 — Same capture key conflicting readbackCount history", () => {
    it("rejects same-key direct capture (readbackCount=0) paired with timeout readback capture (readbackCount=1)", () => {
      const base = buildSyntheticBundle();
      const clonedTimeout = structuredClone(base.scenarios[0]!);
      clonedTimeout.scenario = "timeout";
      clonedTimeout.timeoutResolution = "resolved_captured_via_readback";
      clonedTimeout.paymentOutcome.readbackCount = 1;
      const bundle = buildSyntheticBundle({
        scenarios: [
          base.scenarios[0]!,
          base.scenarios[1]!,
          clonedTimeout,
          base.scenarios[3]!,
        ],
      });

      const report = evaluateSrLiveFinanceEvidence(bundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(report.offlineCorrelationPassed).toBe(false);
      expect(report.liveAcceptancePassed).toBe(false);
      expect(report.rejectionCodes).toContain(
        "conflicting_terminal_state_for_same_key",
      );
      expect(report.scenarioResults.success.valid).toBe(false);
      expect(report.scenarioResults.timeout.valid).toBe(false);
    });
  });

  describe("AA. Round-4 Finding 4 — PAX Stage pax-psp-sandbox-evidence/v1 source field consistency", () => {
    it("rejects contradictory PAX productOrder and environment fields while preserving consistent PAX Stage receipts", () => {
      const productOrderMutations: Array<{
        patch: Record<string, unknown>;
        expectedCode: string;
      }> = [
        {
          patch: { sameOrderAndPaymentLinked: false },
          expectedCode: "cross_order_correlation_mismatch",
        },
        {
          patch: { providerCaptureRefMatchesBillingRef: false },
          expectedCode: "ledger_provider_ref_mismatch",
        },
        {
          patch: { billingLedgerAmountMinor: 1 },
          expectedCode: "ledger_amount_mismatch",
        },
        {
          patch: { chargeRecordsRowCount: 2 },
          expectedCode: "duplicate_ledger_entry_detected",
        },
        {
          patch: { captureIdempotencyOutcome: "failed" },
          expectedCode: "pax_source_ledger_mismatch",
        },
        {
          patch: { captureReplayZeroExtraPspCalls: false },
          expectedCode: "capture_replay_extra_psp_call_detected",
        },
      ];

      for (const { patch, expectedCode } of productOrderMutations) {
        const bundle = buildSyntheticBundle();
        Object.assign(bundle.scenarios[0]!.productOrder, patch);
        const report = evaluateSrLiveFinanceEvidence(bundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(report.offlineCorrelationPassed).toBe(false);
        expect(report.liveAcceptancePassed).toBe(false);
        expect(report.rejectionCodes).toContain(expectedCode);
      }

      const prodEnvBundle = buildSyntheticBundle();
      prodEnvBundle.scenarios[0]!.environment = {
        provider: "ecpay",
        serverType: "Prod",
        isolatedPostgresDatabase: false,
      };
      const prodEnvReport = evaluateSrLiveFinanceEvidence(prodEnvBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(prodEnvReport.offlineCorrelationPassed).toBe(false);
      expect(prodEnvReport.liveAcceptancePassed).toBe(false);
      expect(prodEnvReport.rejectionCodes).toContain(
        "production_or_non_isolated_environment_rejected",
      );

      const consistentPaxBundle = buildSyntheticBundle();
      const s0 = consistentPaxBundle.scenarios[0]!;
      Object.assign(s0.productOrder, {
        sameOrderAndPaymentLinked: true,
        chargeRecordStatus: s0.dualLedger.chargeRecord.status,
        chargeRecordAttemptCount: s0.paymentOutcome.attemptCount,
        chargeRecordAmountMinor: s0.productOrder.amountMinor,
        billingLedgerStatus: s0.dualLedger.billingPayment.status,
        billingLedgerAmountMinor: s0.productOrder.amountMinor,
        chargeRecordsRowCount: 1,
        billingPaymentsRowCount: 1,
        providerCaptureRef_sha12: s0.paymentOutcome.providerCaptureRef_sha12,
        providerCaptureRefMatchesBillingRef: true,
        captureIdempotencyOutcome: "completed",
        captureReplayZeroExtraPspCalls: true,
        receiptDownloadsHttpStatus: 200,
        receiptHtmlHttpStatus: 200,
        receiptHtmlPaymentMethodDisplay: "VISA ••••2222",
        receiptPdfHttpStatus: 200,
        receiptPdfMagicHeader: "%PDF-1.7",
      });
      s0.environment = {
        provider: "ecpay",
        serverType: "Stage",
        baseUrl: ECPAY_STAGE_BASE_URL,
        paymentBaseUrl: ECPAY_STAGE_PAYMENT_BASE_URL,
        sdkScriptUrl: `${ECPAY_STAGE_BASE_URL}/Scripts/sdk-1.0.0.js`,
        testCard_last4: "2222",
        chargeAmountTwd: 85,
        chargeAmountMinor: 8500,
        isolatedPostgresDatabase: true,
        sharedDevDemoPreservedOnSim: true,
      };
      s0.acceptance = {
        callback_verified_by_product_controller: true,
        binding_idempotency_verified: true,
        same_product_order_created: true,
        capture_completed: true,
        capture_idempotency_verified: true,
        dual_ledger_single_entry_verified: true,
        electronic_receipt_verified: true,
      };
      const consistentReport = evaluateSrLiveFinanceEvidence(
        consistentPaxBundle,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(consistentReport.offlineCorrelationPassed).toBe(true);
      expect(consistentReport.liveAcceptancePassed).toBe(false);
    });
  });

  describe("AB. Round-4 Finding 5 — Manual recovery HTTP 201 controller transport contract", () => {
    it("verifies BillingSettlementController POST metadata (201) and rejects 200/204/299 while preserving both manual ports and 409/503 missing-evidence paths", async () => {
      const handler =
        BillingSettlementController.prototype.executeMultiTaxiPaymentRecovery;
      expect(getReflectMetadata("path", handler)).toBe(
        "payment-exceptions/:orderId/actions/:action",
      );
      // NestJS RequestMethod.POST === 1, no @HttpCode override => 201 Created
      expect(getReflectMetadata("method", handler)).toBe(1);
      expect(getReflectMetadata("__httpCode__", handler)).toBeUndefined();

      const audit = new AuditNotificationService();
      for (const portSpec of [
        {
          adapterName: "PlatformManualPaymentRecoveryPort",
          port: new PlatformManualPaymentRecoveryPort(),
        },
        {
          adapterName: "PassengerCoreManualPaymentRecoveryPort",
          port: new PassengerCoreManualPaymentRecoveryPort({
            beginManualRecovery: async () => true,
          } as unknown as PaymentChargeService),
        },
      ] as const) {
        const { repository } = buildPaymentRepositoryDouble(
          "begin_manual_recovery",
          { orderId: TIMEOUT_ORDER_ID, status: "failed" },
        );
        const controller = new BillingSettlementController(
          new BillingSettlementService(
            audit,
            repository,
            undefined,
            portSpec.port,
          ),
        );
        const envelope = await controller.executeMultiTaxiPaymentRecovery(
          TIMEOUT_ORDER_ID,
          "begin_manual_recovery",
          undefined,
          PLATFORM_IDENTITY,
          `idem-ctrl-${portSpec.adapterName}-${TIMEOUT_ORDER_ID}`,
          "req-ctrl-201-check",
        );
        expect(envelope.data.status).toBe("accepted");

        const valid201 = evaluateSrLiveFinanceEvidence(
          buildSyntheticBundle({
            paymentRecovery: {
              candidateSha: CURRENT_CANDIDATE_SHA,
              orderId: TIMEOUT_ORDER_ID,
              paymentId: TIMEOUT_PAYMENT_ID,
              action: "begin_manual_recovery",
              idempotencyKey: `idem-ctrl-${portSpec.adapterName}-${TIMEOUT_ORDER_ID}`,
              providerAdapterName: portSpec.adapterName,
              pspContractProvisioned: false,
              httpStatus: PAYMENT_RECOVERY_POST_SUCCESS_HTTP_STATUS,
              resultStatus: "accepted",
              errorCode: null,
              resultingLedgerStatus: "manual_recovery",
              providerCaptureRef_sha12: null,
              idempotentReplayVerified: true,
              isSynthetic: true,
            },
          }),
          { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
        );
        expect(valid201.offlineCorrelationPassed).toBe(true);
        expect(valid201.liveAcceptancePassed).toBe(false);
        expect(valid201.paymentRecoveryClassification.category).toBe(
          "internal_manual_recovery_handoff",
        );

        for (const wrongStatus of [200, 204, 299]) {
          const invalidReport = evaluateSrLiveFinanceEvidence(
            buildSyntheticBundle({
              paymentRecovery: {
                candidateSha: CURRENT_CANDIDATE_SHA,
                orderId: TIMEOUT_ORDER_ID,
                paymentId: TIMEOUT_PAYMENT_ID,
                action: "begin_manual_recovery",
                idempotencyKey: `idem-ctrl-${portSpec.adapterName}-${TIMEOUT_ORDER_ID}`,
                providerAdapterName: portSpec.adapterName,
                pspContractProvisioned: false,
                httpStatus: wrongStatus,
                resultStatus: "accepted",
                errorCode: null,
                resultingLedgerStatus: "manual_recovery",
                providerCaptureRef_sha12: null,
                idempotentReplayVerified: true,
                isSynthetic: true,
              },
            }),
            { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
          );
          expect(invalidReport.offlineCorrelationPassed).toBe(false);
          expect(invalidReport.liveAcceptancePassed).toBe(false);
          expect(invalidReport.paymentRecoveryClassification.category).toBe(
            "rejected_fabricated_retry_capture",
          );
          expect(invalidReport.rejectionCodes).toContain(
            "invalid_manual_recovery_receipt",
          );
        }
      }
    });
  });

  describe("AC. Round-5 Finding 1 — Same-order and same-key payer ownership consistency", () => {
    it("rejects mismatched passengerId or merchantMemberId_sha12 on same-order replay while preserving consistent and pure synthetic replays", () => {
      const s = buildScenarioReceipt("success", {
        environment: {
          passengerId: "synthetic-owner-a",
          merchantMemberId_sha12: digest12("member-a"),
        },
      });
      const sameOrderReplay = structuredClone(s);
      sameOrderReplay.scenario = "duplicate_callback";
      sameOrderReplay.callbackDelivery.replayCount = 2;
      const consistentBundle = buildSyntheticBundle({
        scenarios: [
          s,
          buildScenarioReceipt("declined"),
          buildScenarioReceipt("timeout"),
          sameOrderReplay,
        ],
      });

      const consistentReport = evaluateSrLiveFinanceEvidence(consistentBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(consistentReport.offlineCorrelationPassed).toBe(true);
      expect(consistentReport.liveAcceptancePassed).toBe(false);

      const pureSuccess = buildScenarioReceipt("success");
      const pureReplay = structuredClone(pureSuccess);
      pureReplay.scenario = "duplicate_callback";
      pureReplay.callbackDelivery.replayCount = 2;
      const pureSyntheticBundle = buildSyntheticBundle({
        scenarios: [
          pureSuccess,
          buildScenarioReceipt("declined"),
          buildScenarioReceipt("timeout"),
          pureReplay,
        ],
      });
      const pureSyntheticReport = evaluateSrLiveFinanceEvidence(
        pureSyntheticBundle,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(pureSyntheticReport.offlineCorrelationPassed).toBe(true);
      expect(pureSyntheticReport.liveAcceptancePassed).toBe(false);

      const diffPassengerBundle = structuredClone(consistentBundle);
      diffPassengerBundle.scenarios[3]!.environment!.passengerId =
        "synthetic-owner-b";
      const diffPassengerReport = evaluateSrLiveFinanceEvidence(
        diffPassengerBundle,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(diffPassengerReport.offlineCorrelationPassed).toBe(false);
      expect(diffPassengerReport.liveAcceptancePassed).toBe(false);
      expect(diffPassengerReport.rejectionCodes).toContain(
        "payment_owner_mismatch",
      );

      const diffMemberBundle = structuredClone(consistentBundle);
      diffMemberBundle.scenarios[3]!.environment!.merchantMemberId_sha12 =
        digest12("member-b");
      const diffMemberReport = evaluateSrLiveFinanceEvidence(diffMemberBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(diffMemberReport.offlineCorrelationPassed).toBe(false);
      expect(diffMemberReport.liveAcceptancePassed).toBe(false);
      expect(diffMemberReport.rejectionCodes).toContain(
        "payment_owner_mismatch",
      );
    });
  });

  describe("AD. Round-5 Finding 2 — Raw PAX steps and refund reconciliation", () => {
    it("validates 07/08 steps without confusing 06 binding trade numbers, rejects swapped step fields, and detects refund/ledger conflicts", () => {
      const baseBundle = buildSyntheticBundle();
      const s = baseBundle.scenarios[0]!;
      const r = baseBundle.scenarios[3]!;
      s.steps = [
        {
          name: "06_three_d_verification",
          status: "passed",
          startedAt: "2026-12-13T00:00:00.000Z",
          finishedAt: "2026-12-13T00:00:01.000Z",
          outcome: {
            merchantTradeNo_sha12: syntheticDigest12("binding-mtn-06"),
            tradeNo_sha12: syntheticDigest12("binding-trade-06"),
          },
          error: null,
        },
        {
          name: "07_bound_card_masked",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            paymentMethodId: s.productOrder.paymentMethodId,
            card_last4: "2222",
            last4_matches_test_card: true,
            cipher_roundtrip: true,
            bindingCallbackReplayIdempotent: true,
            pspTokensRowCountAfterReplay: 1,
          },
          error: null,
        },
        {
          name: "08_capture_with_card_id",
          status: "passed",
          startedAt: "2026-12-13T00:00:02.000Z",
          finishedAt: "2026-12-13T00:00:03.000Z",
          outcome: {
            orderId: s.productOrder.orderId,
            paymentId: s.productOrder.paymentId,
            status: "captured",
            merchantTradeNo_sha12: s.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: s.paymentOutcome.tradeNo_sha12,
            providerCaptureRef_sha12: s.paymentOutcome.providerCaptureRef_sha12,
          },
          error: null,
        },
      ];

      const validStepsReport = evaluateSrLiveFinanceEvidence(baseBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(validStepsReport.offlineCorrelationPassed).toBe(true);
      expect(validStepsReport.liveAcceptancePassed).toBe(false);

      const stepMutations: Array<{
        mutate: (bundle: SrLiveFinanceEvidenceBundle) => void;
        expectedCode: string;
      }> = [
        {
          mutate: (b) => {
            (
              b.scenarios[0]!.steps![1] as {
                outcome: Record<string, unknown>;
              }
            ).outcome.pspTokensRowCountAfterReplay = 2;
          },
          expectedCode: "invalid_psp_tokens_row_count",
        },
        {
          mutate: (b) => {
            (
              b.scenarios[0]!.steps![2] as {
                outcome: Record<string, unknown>;
              }
            ).outcome.orderId = r.productOrder.orderId;
          },
          expectedCode: "cross_order_correlation_mismatch",
        },
        {
          mutate: (b) => {
            (
              b.scenarios[0]!.steps![2] as {
                outcome: Record<string, unknown>;
              }
            ).outcome.paymentId = r.productOrder.paymentId;
          },
          expectedCode: "cross_order_correlation_mismatch",
        },
        {
          mutate: (b) => {
            (
              b.scenarios[0]!.steps![2] as {
                outcome: Record<string, unknown>;
              }
            ).outcome.merchantTradeNo_sha12 =
              r.paymentOutcome.merchantTradeNo_sha12;
          },
          expectedCode: "merchant_trade_no_correlation_mismatch",
        },
        {
          mutate: (b) => {
            (
              b.scenarios[0]!.steps![2] as {
                outcome: Record<string, unknown>;
              }
            ).outcome.providerCaptureRef_sha12 =
              r.paymentOutcome.providerCaptureRef_sha12;
          },
          expectedCode: "ledger_provider_ref_mismatch",
        },
      ];

      for (const { mutate, expectedCode } of stepMutations) {
        const mutated = structuredClone(baseBundle);
        mutate(mutated);
        const report = evaluateSrLiveFinanceEvidence(mutated, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(report.offlineCorrelationPassed).toBe(false);
        expect(report.liveAcceptancePassed).toBe(false);
        expect(report.rejectionCodes).toContain(expectedCode);
      }

      const stageRefund: RefundRecordEvidence = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        paymentId: PRIMARY_PAYMENT_ID,
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
        controllerHttpStatus: 201,
        refundReplayHttpStatus: 201,
        dbChargeStatusAfterRefund: "refunded",
        dbBillingStatusAfterRefund: "refunded",
        dbRefundJournalOutcome: "completed",
        providerRefundRef_sha12: syntheticDigest12("stage-refund-001"),
        errorCode: null,
        classification: "stage_refund_succeeded_via_product_controller",
      };

      const validCapturePlusRefundBundle = structuredClone(baseBundle);
      validCapturePlusRefundBundle.refundRecord = stageRefund;
      validCapturePlusRefundBundle.scenarios[0]!.refund = {
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 201,
        postRefundDbStatus: "refunded",
        classification: "stage_refund_succeeded_via_product_controller",
      };
      const validCapturePlusRefundReport = evaluateSrLiveFinanceEvidence(
        validCapturePlusRefundBundle,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(validCapturePlusRefundReport.offlineCorrelationPassed).toBe(true);
      expect(validCapturePlusRefundReport.liveAcceptancePassed).toBe(false);

      const conflictingRefundBundle = structuredClone(baseBundle);
      conflictingRefundBundle.refundRecord = stageRefund;
      conflictingRefundBundle.scenarios[0]!.refund = {
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 409,
        postRefundDbStatus: "captured",
        classification:
          "stage_refund_not_supported_or_unconfirmed_in_stage — actual Stage result preserved; full CloseStatus/DoAction refund branches covered in simulated unit/PG suites",
      };
      const conflictingRefundReport = evaluateSrLiveFinanceEvidence(
        conflictingRefundBundle,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(conflictingRefundReport.offlineCorrelationPassed).toBe(false);
      expect(conflictingRefundReport.liveAcceptancePassed).toBe(false);
      expect(conflictingRefundReport.rejectionCodes).toContain(
        "pax_source_refund_mismatch",
      );
    });
  });

  describe("AE. Round-5 Finding 3 — Raw credential, RtnValue.credit_id, and keyRing de-identification", () => {
    it("rejects raw credential, RtnValue.credit_id, and PaymentTokenCipher keyRing without echoing while preserving masked digests/lengths", () => {
      const keyMaterial = Buffer.alloc(32).toString("base64");
      const syntheticKeyRing = JSON.stringify({
        activeKeyId: "fixture",
        keys: { fixture: keyMaterial },
      });
      const cipher = new PaymentTokenCipher(syntheticKeyRing);
      const envelope = cipher.encrypt(
        "SYNTHETIC_TOKEN_ONLY_012",
        "synthetic-owner-a",
        PRIMARY_METHOD_ID,
      );
      expect(
        cipher.decrypt(envelope, "synthetic-owner-a", PRIMARY_METHOD_ID),
      ).toBe("SYNTHETIC_TOKEN_ONLY_012");

      const leakCases: Array<{
        mutate: (bundle: SrLiveFinanceEvidenceBundle) => void;
        secretText: string;
      }> = [
        {
          mutate: (b) => {
            (
              b.scenarios[0]!.callbackDelivery as unknown as Record<
                string,
                unknown
              >
            ).credential = "SYNTHETIC_TOKEN_ONLY_012";
          },
          secretText: "SYNTHETIC_TOKEN_ONLY_012",
        },
        {
          mutate: (b) => {
            (
              b.scenarios[0]!.callbackDelivery as unknown as Record<
                string,
                unknown
              >
            ).RtnValue = { credit_id: 123456 };
          },
          secretText: "123456",
        },
        {
          mutate: (b) => {
            b.scenarios[0]!.environment = { keyRing: syntheticKeyRing };
          },
          secretText: keyMaterial,
        },
      ];

      for (const { mutate, secretText } of leakCases) {
        const bundle = buildSyntheticBundle();
        mutate(bundle);
        const findings = scanDeidentifiedPayloadForLeaks(bundle);
        expect(findings.length).toBeGreaterThan(0);
        expect(findings.some((f) => f.kind === "forbidden_secret_field")).toBe(
          true,
        );
        expect(JSON.stringify(findings)).not.toContain(secretText);

        const report = evaluateSrLiveFinanceEvidence(bundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(report.offlineCorrelationPassed).toBe(false);
        expect(report.liveAcceptancePassed).toBe(false);
        expect(report.rejectionCodes).toContain(
          "deidentification_leak_detected",
        );
        expect(JSON.stringify(report)).not.toContain(secretText);
      }

      const maskedBundle = buildSyntheticBundle();
      (
        maskedBundle.scenarios[0]!.callbackDelivery as unknown as Record<
          string,
          unknown
        >
      ).payToken_length = 24;
      expect(scanDeidentifiedPayloadForLeaks(maskedBundle)).toEqual([]);
      const maskedReport = evaluateSrLiveFinanceEvidence(maskedBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(maskedReport.offlineCorrelationPassed).toBe(true);
      expect(maskedReport.liveAcceptancePassed).toBe(false);
    });
  });

  describe("AF. Round-5 Finding 4 — Electronic receipt masked card display and acceptance.bind_completed", () => {
    it("matches PaymentMethodRepository.findReceiptDisplay format and rejects unmasked display or bind_completed=false", async () => {
      const repo = new PaymentMethodRepository({
        query: async () => ({
          rows: [{ card_type: "VISA", last4: "2222" }],
        }),
      } as never);
      const display = await repo.findReceiptDisplay(
        "synthetic-owner-a",
        PRIMARY_METHOD_ID,
      );
      expect(display).toBe("VISA ••••2222");

      for (const validDisplay of [display!, "測試卡 ••••2222"]) {
        const validBundle = buildSyntheticBundle();
        validBundle.scenarios[0]!.productOrder.receiptHtmlPaymentMethodDisplay =
          validDisplay;
        validBundle.scenarios[0]!.acceptance = { bind_completed: true };
        const report = evaluateSrLiveFinanceEvidence(validBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(report.offlineCorrelationPassed).toBe(true);
        expect(report.liveAcceptancePassed).toBe(false);
      }

      for (const badDisplay of [
        "VISA 2222",
        "2222 / VISA ••••9999",
        "VISA ••••9999",
      ]) {
        const badBundle = buildSyntheticBundle();
        badBundle.scenarios[0]!.productOrder.receiptHtmlPaymentMethodDisplay =
          badDisplay;
        const report = evaluateSrLiveFinanceEvidence(badBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(report.offlineCorrelationPassed).toBe(false);
        expect(report.liveAcceptancePassed).toBe(false);
        expect(report.rejectionCodes).toContain(
          "electronic_receipt_contract_violation",
        );
      }

      const unbindBundle = buildSyntheticBundle();
      unbindBundle.scenarios[0]!.acceptance = { bind_completed: false };
      const unbindReport = evaluateSrLiveFinanceEvidence(unbindBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(unbindReport.offlineCorrelationPassed).toBe(false);
      expect(unbindReport.liveAcceptancePassed).toBe(false);
      expect(unbindReport.rejectionCodes).toContain(
        "pax_source_acceptance_mismatch",
      );
    });
  });

  describe("AG. Round-5 Finding 5 — Receipt provenance self-consistency and runAttempt validation", () => {
    it("rejects scenario runUrl/runId mismatch under synthetic no-run auth and runAttempt mismatch on live_sandbox_run", () => {
      const synthMismatchBundle = buildSyntheticBundle();
      synthMismatchBundle.scenarios[0]!.runUrl =
        "https://github.com/ajoe734/drts-fleet-platform/actions/runs/999999999/attempts/1";
      synthMismatchBundle.scenarios[0]!.runId = "999999998";
      const synthMismatchReport = evaluateSrLiveFinanceEvidence(
        synthMismatchBundle,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(synthMismatchReport.offlineCorrelationPassed).toBe(false);
      expect(synthMismatchReport.liveAcceptancePassed).toBe(false);
      expect(synthMismatchReport.rejectionCodes).toContain(
        "run_url_run_id_mismatch",
      );

      const liveAttemptMismatchBundle: SrLiveFinanceEvidenceBundle = {
        schema: SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
        parentTaskId: SR_LIVE_FINANCE_PARENT_TASK_ID,
        candidateSha: CURRENT_CANDIDATE_SHA,
        evidenceOrigin: "live_sandbox_run",
        sandboxAuthorization: buildSyntheticAuth({
          isSynthetic: false,
          authorizationRef: "ecpay-stage-grant-20261213",
          runUrl:
            "https://github.com/ajoe734/drts-fleet-platform/actions/runs/999999999/attempts/1",
          runId: "999999999",
        }),
        scenarios: [
          buildScenarioReceipt("success", {
            isSynthetic: false,
            runUrl:
              "https://github.com/ajoe734/drts-fleet-platform/actions/runs/999999999/attempts/1",
            runId: "999999999",
            runAttempt: "2",
          }),
          buildScenarioReceipt("declined", { isSynthetic: false }),
          buildScenarioReceipt("timeout", { isSynthetic: false }),
          buildScenarioReceipt("duplicate_callback", { isSynthetic: false }),
        ],
        issuerEligibility: null,
        paymentRecovery: null,
        refundRecord: null,
        erpReconciliation: null,
      };
      const attemptMismatchReport = evaluateSrLiveFinanceEvidence(
        liveAttemptMismatchBundle,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(attemptMismatchReport.offlineCorrelationPassed).toBe(false);
      expect(attemptMismatchReport.liveAcceptancePassed).toBe(false);
      expect(attemptMismatchReport.rejectionCodes).toContain(
        "run_url_run_attempt_mismatch",
      );

      const consistentLiveBundle = structuredClone(liveAttemptMismatchBundle);
      consistentLiveBundle.scenarios[0]!.runAttempt = "1";
      const consistentLiveReport = evaluateSrLiveFinanceEvidence(
        consistentLiveBundle,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(consistentLiveReport.offlineCorrelationPassed).toBe(true);
      expect(consistentLiveReport.liveAcceptancePassed).toBe(false);
    });
  });

  describe("AH. Round-6 Finding 1 — Refund eligibility, 09_refund_attempt status/outcome, and cross-source reconciliation", () => {
    it("rejects refund claims on non-captured scenarios, 09_refund_attempt journal/replay/status mismatches, and missing refund proof while preserving captured refunds", () => {
      const stageRefundSummary = {
        classification: "stage_refund_succeeded_via_product_controller",
        controllerHttpStatus: 201,
        postRefundDbStatus: "refunded",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
      };

      // 1. Declined (manual_recovery) or unresolved timeout (failed) with b.refundRecord=null
      for (const scenarioIdx of [1, 2] as const) {
        const uncapturedBundle = buildSyntheticBundle();
        uncapturedBundle.refundRecord = null;
        uncapturedBundle.scenarios[scenarioIdx]!.refund = {
          ...stageRefundSummary,
        };
        const report = evaluateSrLiveFinanceEvidence(uncapturedBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(report.offlineCorrelationPassed).toBe(false);
        expect(report.liveAcceptancePassed).toBe(false);
        expect(report.rejectionCodes).toContain("refund_target_not_captured");
      }

      // 2. s with refund summary + 09_refund_attempt passed but failed journal or 409 replay (refundRecord=null)
      for (const badOutcome of [
        { dbRefundJournalOutcome: "failed" },
        { refundReplayHttpStatus: 409 },
      ]) {
        const badStepBundle = buildSyntheticBundle();
        badStepBundle.refundRecord = null;
        badStepBundle.scenarios[0]!.refund = { ...stageRefundSummary };
        badStepBundle.scenarios[0]!.steps = [
          {
            name: "09_refund_attempt",
            status: "passed",
            startedAt: "2026-12-13T00:00:00.000Z",
            finishedAt: "2026-12-13T00:00:01.000Z",
            outcome: {
              controllerEndpoint:
                "POST /api/passenger-app/platform/rides/:orderId/refund",
              controllerHttpStatus: 201,
              refundReplayHttpStatus: 201,
              dbChargeStatusAfterRefund: "refunded",
              dbBillingStatusAfterRefund: "refunded",
              dbRefundJournalOutcome: "completed",
              providerRefundRef_sha12: syntheticDigest12("stage-refund-001"),
              errorCode: null,
              ...badOutcome,
            },
            error: null,
          },
        ];
        const report = evaluateSrLiveFinanceEvidence(badStepBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(report.offlineCorrelationPassed).toBe(false);
        expect(report.liveAcceptancePassed).toBe(false);
        expect(report.rejectionCodes).toContain(
          "stage_refund_contract_violation",
        );
      }

      // 3. s with succeeded refund summary only and neither 09_refund_attempt nor refundRecord
      const missingProofBundle = buildSyntheticBundle();
      missingProofBundle.refundRecord = null;
      missingProofBundle.scenarios[0]!.refund = { ...stageRefundSummary };
      const missingProofReport = evaluateSrLiveFinanceEvidence(
        missingProofBundle,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(missingProofReport.offlineCorrelationPassed).toBe(false);
      expect(missingProofReport.liveAcceptancePassed).toBe(false);
      expect(missingProofReport.rejectionCodes).toContain(
        "stage_refund_contract_violation",
      );

      // 4. Valid refundRecord paired with 09_refund_attempt status="failed" and empty outcome
      const failedStepBundle = buildSyntheticBundle();
      failedStepBundle.refundRecord = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        paymentId: PRIMARY_PAYMENT_ID,
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
        controllerHttpStatus: 201,
        refundReplayHttpStatus: 201,
        dbChargeStatusAfterRefund: "refunded",
        dbBillingStatusAfterRefund: "refunded",
        dbRefundJournalOutcome: "completed",
        providerRefundRef_sha12: syntheticDigest12("stage-refund-001"),
        errorCode: null,
        classification: "stage_refund_succeeded_via_product_controller",
      };
      failedStepBundle.scenarios[0]!.steps = [
        {
          name: "09_refund_attempt",
          status: "failed",
          startedAt: "2026-12-13T00:00:00.000Z",
          finishedAt: "2026-12-13T00:00:01.000Z",
          outcome: {},
          error: "refund_step_failed",
        },
      ];
      const failedStepReport = evaluateSrLiveFinanceEvidence(failedStepBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(failedStepReport.offlineCorrelationPassed).toBe(false);
      expect(failedStepReport.liveAcceptancePassed).toBe(false);
      expect(failedStepReport.rejectionCodes).toContain(
        "pax_source_step_mismatch",
      );
      expect(failedStepReport.rejectionCodes).toContain(
        "pax_source_refund_mismatch",
      );

      // 5. Positive control: captured s with complete valid 09_refund_attempt + refund summary (refundRecord=null)
      const validStepRefundBundle = buildSyntheticBundle();
      validStepRefundBundle.refundRecord = null;
      validStepRefundBundle.scenarios[0]!.refund = { ...stageRefundSummary };
      validStepRefundBundle.scenarios[0]!.steps = [
        {
          name: "09_refund_attempt",
          status: "passed",
          startedAt: "2026-12-13T00:00:00.000Z",
          finishedAt: "2026-12-13T00:00:01.000Z",
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/platform/rides/:orderId/refund",
            controllerHttpStatus: 201,
            refundReplayHttpStatus: 201,
            dbChargeStatusAfterRefund: "refunded",
            dbBillingStatusAfterRefund: "refunded",
            dbRefundJournalOutcome: "completed",
            providerRefundRef_sha12: syntheticDigest12("stage-refund-001"),
            errorCode: null,
          },
          error: null,
        },
      ];
      const validStepRefundReport = evaluateSrLiveFinanceEvidence(
        validStepRefundBundle,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(validStepRefundReport.offlineCorrelationPassed).toBe(true);
      expect(validStepRefundReport.liveAcceptancePassed).toBe(false);

      // 6. Positive control: captured s with honest unconfirmed refund (409 / captured)
      const unconfirmedRefundBundle = buildSyntheticBundle();
      unconfirmedRefundBundle.refundRecord = null;
      unconfirmedRefundBundle.scenarios[0]!.refund = {
        classification:
          "stage_refund_not_supported_or_unconfirmed_in_stage — actual Stage result preserved",
        controllerHttpStatus: 409,
        postRefundDbStatus: "captured",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
      };
      unconfirmedRefundBundle.scenarios[0]!.steps = [
        {
          name: "09_refund_attempt",
          status: "passed",
          startedAt: "2026-12-13T00:00:00.000Z",
          finishedAt: "2026-12-13T00:00:01.000Z",
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/platform/rides/:orderId/refund",
            controllerHttpStatus: 409,
            refundReplayHttpStatus: null,
            dbChargeStatusAfterRefund: "captured",
            dbBillingStatusAfterRefund: "captured",
            dbRefundJournalOutcome: "failed",
            providerRefundRef_sha12: null,
            errorCode: "payment_refund_failed",
          },
          error: null,
        },
      ];
      const unconfirmedRefundReport = evaluateSrLiveFinanceEvidence(
        unconfirmedRefundBundle,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(unconfirmedRefundReport.offlineCorrelationPassed).toBe(true);
      expect(unconfirmedRefundReport.liveAcceptancePassed).toBe(false);
    });
  });

  describe("AI. Round-6 Finding 2 — 06_three_d_verification binding outcome reconciliation", () => {
    it("rejects contradicting 06_three_d_verification outcomes alone or with 07 while allowing distinct 06 binding trade numbers", () => {
      const makeStep06 = (outcomeOverrides: Record<string, unknown> = {}) => ({
        name: "06_three_d_verification",
        status: "passed",
        startedAt: "2026-12-13T00:00:00.000Z",
        finishedAt: "2026-12-13T00:00:01.000Z",
        outcome: {
          merchantTradeNo_sha12: syntheticDigest12("binding-mtn-06"),
          tradeNo_sha12: syntheticDigest12("binding-trade-06"),
          merchantMemberId_sha12: syntheticDigest12("member-a"),
          merchantMemberId_matches: true,
          controllerEndpoint:
            "POST /api/passenger-app/payment-methods/ecpay/order-result",
          controllerHttpStatus: 200,
          bindStatus: "completed",
          paymentMethodId: PRIMARY_METHOD_ID,
          card_last4: "2222",
          cardType: "VISA",
          isDefault: true,
          ...outcomeOverrides,
        },
        error: null,
      });
      const makeStep07 = (s: PaymentScenarioReceipt) => ({
        name: "07_bound_card_masked",
        status: "passed",
        startedAt: "2026-12-13T00:00:01.000Z",
        finishedAt: "2026-12-13T00:00:02.000Z",
        outcome: {
          paymentMethodId: s.productOrder.paymentMethodId,
          card_last4: "2222",
          cardType: "VISA",
          isDefault: true,
          last4_matches_test_card: true,
          cipher_roundtrip: true,
          bindingCallbackReplayIdempotent: true,
          pspTokensRowCountAfterReplay: 1,
        },
        error: null,
      });

      for (const withStep07 of [false, true]) {
        const validBundle = buildSyntheticBundle();
        const s = validBundle.scenarios[0]!;
        s.environment = {
          merchantMemberId_sha12: syntheticDigest12("member-a"),
        };
        s.steps = withStep07 ? [makeStep06(), makeStep07(s)] : [makeStep06()];
        const validReport = evaluateSrLiveFinanceEvidence(validBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(validReport.offlineCorrelationPassed).toBe(true);
        expect(validReport.liveAcceptancePassed).toBe(false);

        const mutations: Array<{
          overrides: Record<string, unknown>;
          expectedCode: string;
        }> = [
          {
            overrides: { merchantMemberId_matches: false },
            expectedCode: "callback_controller_verification_failed",
          },
          {
            overrides: { controllerHttpStatus: 409 },
            expectedCode: "callback_controller_verification_failed",
          },
          {
            overrides: { bindStatus: "failed" },
            expectedCode: "callback_controller_verification_failed",
          },
          {
            overrides: {
              paymentMethodId: "00000000-0000-4000-8000-000000000077",
            },
            expectedCode: "cross_order_correlation_mismatch",
          },
          {
            overrides: {
              merchantMemberId_sha12: syntheticDigest12("member-b"),
            },
            expectedCode: "payment_owner_mismatch",
          },
        ];

        for (const { overrides, expectedCode } of mutations) {
          const mutated = buildSyntheticBundle();
          const ms = mutated.scenarios[0]!;
          ms.environment = {
            merchantMemberId_sha12: syntheticDigest12("member-a"),
          };
          ms.steps = withStep07
            ? [makeStep06(overrides), makeStep07(ms)]
            : [makeStep06(overrides)];
          const report = evaluateSrLiveFinanceEvidence(mutated, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          });
          expect(report.offlineCorrelationPassed).toBe(false);
          expect(report.liveAcceptancePassed).toBe(false);
          expect(report.rejectionCodes).toContain(expectedCode);
        }
      }

      const failed06Bundle = buildSyntheticBundle();
      failed06Bundle.scenarios[0]!.steps = [
        {
          ...makeStep06(),
          status: "failed",
        },
      ];
      const failed06Report = evaluateSrLiveFinanceEvidence(failed06Bundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(failed06Report.offlineCorrelationPassed).toBe(false);
      expect(failed06Report.liveAcceptancePassed).toBe(false);
      expect(failed06Report.rejectionCodes).toContain(
        "pax_source_step_mismatch",
      );
    });
  });

  describe("AJ. Round-6 Finding 3 — PAX calls isolation, same-order correlation, replay, and step separation", () => {
    it("enforces Stage host, same-order digest, amount, capture count, and result on calls while distinguishing bind/readback/refund calls", () => {
      const makeCaptureCall = (
        s: PaymentScenarioReceipt,
        overrides: Record<string, unknown> = {},
      ) => ({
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
          totalAmount: "85",
        },
        error: null,
        ...overrides,
      });

      const validBundle = buildSyntheticBundle();
      const s = validBundle.scenarios[0]!;
      const r = validBundle.scenarios[3]!;
      s.calls = [
        {
          step: "06_three_d_verification",
          endpoint: "/1.0.0/Credit/DoAction",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: "2026-12-13T00:00:00.000Z",
          durationMs: 5,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: syntheticDigest12("binding-mtn-06"),
            tradeNo_sha12: syntheticDigest12("binding-trade-06"),
            totalAmount: "5",
          },
          error: null,
        },
        makeCaptureCall(s),
      ];
      const validReport = evaluateSrLiveFinanceEvidence(validBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(validReport.offlineCorrelationPassed).toBe(true);
      expect(validReport.liveAcceptancePassed).toBe(false);

      const callMutations: Array<{
        mutate: (bundle: SrLiveFinanceEvidenceBundle) => void;
        expectedCode: string;
      }> = [
        {
          mutate: (b) => {
            b.scenarios[0]!.calls = [
              makeCaptureCall(b.scenarios[0]!, {
                host: new URL(ECPAY_PROD_BASE_URL).host,
              }),
            ];
          },
          expectedCode: "production_or_non_isolated_environment_rejected",
        },
        {
          mutate: (b) => {
            const c = makeCaptureCall(b.scenarios[0]!);
            c.fields.merchantTradeNo_sha12 =
              r.paymentOutcome.merchantTradeNo_sha12;
            b.scenarios[0]!.calls = [c];
          },
          expectedCode: "merchant_trade_no_correlation_mismatch",
        },
        {
          mutate: (b) => {
            b.scenarios[0]!.calls = [
              makeCaptureCall(b.scenarios[0]!, { rtnCode: 10300066 }),
            ];
          },
          expectedCode: "pax_source_call_mismatch",
        },
        {
          mutate: (b) => {
            const c = makeCaptureCall(b.scenarios[0]!);
            b.scenarios[0]!.calls = [c, structuredClone(c)];
          },
          expectedCode: "capture_replay_extra_psp_call_detected",
        },
        {
          mutate: (b) => {
            const c = makeCaptureCall(b.scenarios[0]!);
            c.fields.totalAmount = "99";
            b.scenarios[0]!.calls = [c];
          },
          expectedCode: "ledger_amount_mismatch",
        },
        {
          mutate: (b) => {
            b.scenarios[0]!.calls = [
              makeCaptureCall(b.scenarios[0]!, {
                endpoint: "/1.0.0/Credit/DoAction",
              }),
            ];
          },
          expectedCode: "pax_source_call_mismatch",
        },
      ];

      for (const { mutate, expectedCode } of callMutations) {
        const mutated = buildSyntheticBundle();
        mutate(mutated);
        const report = evaluateSrLiveFinanceEvidence(mutated, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(report.offlineCorrelationPassed).toBe(false);
        expect(report.liveAcceptancePassed).toBe(false);
        expect(report.rejectionCodes).toContain(expectedCode);
      }

      // Timeout readback via Cashier/QueryTrade on Stage payment host
      const timeoutValid = buildSyntheticBundle();
      const t = timeoutValid.scenarios[2]!;
      t.timeoutResolution = "resolved_captured_via_readback";
      t.paymentOutcome.status = "completed";
      t.paymentOutcome.errorCode = null;
      t.paymentOutcome.readbackCount = 1;
      t.paymentOutcome.nextOperation = null;
      t.paymentOutcome.tradeNo_sha12 = syntheticDigest12("trade:readback");
      t.paymentOutcome.providerCaptureRef_sha12 =
        syntheticDigest12("capture:readback");
      t.dualLedger.chargeRecord.status = "captured";
      t.dualLedger.chargeRecord.idempotencyOutcome = "completed";
      t.dualLedger.chargeRecord.providerCaptureRef_sha12 =
        t.paymentOutcome.providerCaptureRef_sha12;
      t.dualLedger.billingPayment.status = "captured";
      t.dualLedger.billingPayment.providerPaymentRef_sha12 =
        t.paymentOutcome.providerCaptureRef_sha12;
      t.dualLedger.electronicReceipt.verified = true;
      t.dualLedger.electronicReceipt.receiptHtmlContainsMaskedCard = true;
      t.dualLedger.electronicReceipt.receiptPdfMagicHeader = "%PDF-1.7";
      t.calls = [
        makeCaptureCall(t, {
          rtnCode: 10300066,
          fields: {
            merchantTradeNo_sha12: t.paymentOutcome.merchantTradeNo_sha12,
            totalAmount: "85",
          },
        }),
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
            merchantTradeNo_sha12: t.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: t.paymentOutcome.tradeNo_sha12,
            totalAmount: "85",
            tradeStatus: "1",
          },
          error: null,
        },
      ];
      const timeoutValidReport = evaluateSrLiveFinanceEvidence(timeoutValid, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(timeoutValidReport.offlineCorrelationPassed).toBe(true);
      expect(timeoutValidReport.liveAcceptancePassed).toBe(false);
      const withoutReadbackAmount = structuredClone(timeoutValid);
      const rawCalls = withoutReadbackAmount.scenarios[2]!.calls as Array<{
        fields: Record<string, unknown>;
      }>;
      delete rawCalls[1]!.fields.totalAmount;
      expect(
        evaluateSrLiveFinanceEvidence(withoutReadbackAmount, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("ledger_amount_mismatch");

      const timeoutProdHost = structuredClone(timeoutValid);
      (timeoutProdHost.scenarios[2]!.calls![1] as { host: string }).host =
        new URL(ECPAY_PROD_PAYMENT_BASE_URL).host;
      const timeoutProdHostReport = evaluateSrLiveFinanceEvidence(
        timeoutProdHost,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(timeoutProdHostReport.offlineCorrelationPassed).toBe(false);
      expect(timeoutProdHostReport.rejectionCodes).toContain(
        "production_or_non_isolated_environment_rejected",
      );
    });
  });

  describe("AK. Round-6 Finding 4 — Serialized JSON/form ECPay callback leak rejection without echoing", () => {
    it("rejects serialized ResultData/orderResultBody/envelope strings containing raw MerchantID while preserving describeCallbackBodyShape", () => {
      const syntheticEnvelope = {
        MerchantID: "synthetic-merchant",
        RpHeader: { Timestamp: 1797120000 },
        TransCode: 1,
        Data: "U1lOVEhFVElDX09OTFk=",
      };
      const jsonEnvelope = JSON.stringify(syntheticEnvelope);
      const formBody = new URLSearchParams({
        ResultData: jsonEnvelope,
      }).toString();

      expect(normalizeEcpayEnvelopeInput({ ResultData: jsonEnvelope })).toEqual(
        syntheticEnvelope,
      );
      expect(normalizeEcpayEnvelopeInput(formBody)).toEqual(syntheticEnvelope);
      expect(normalizeEcpayEnvelopeInput(jsonEnvelope)).toEqual(
        syntheticEnvelope,
      );

      const leakMutations: Array<(b: SrLiveFinanceEvidenceBundle) => void> = [
        (b) => {
          (
            b.scenarios[0]!.callbackDelivery as unknown as Record<
              string,
              unknown
            >
          ).ResultData = jsonEnvelope;
        },
        (b) => {
          (
            b.scenarios[0]!.callbackDelivery as unknown as Record<
              string,
              unknown
            >
          ).orderResultBody = formBody;
        },
        (b) => {
          (
            b.scenarios[0]!.callbackDelivery as unknown as Record<
              string,
              unknown
            >
          ).envelope = jsonEnvelope;
        },
      ];

      for (const mutate of leakMutations) {
        const bundle = buildSyntheticBundle();
        mutate(bundle);
        const findings = scanDeidentifiedPayloadForLeaks(bundle);
        expect(findings.length).toBeGreaterThan(0);
        expect(findings.some((f) => f.kind === "forbidden_secret_field")).toBe(
          true,
        );
        expect(JSON.stringify(findings)).not.toContain("synthetic-merchant");
        expect(JSON.stringify(findings)).not.toContain("U1lOVEhFVElDX09OTFk=");

        const report = evaluateSrLiveFinanceEvidence(bundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(report.offlineCorrelationPassed).toBe(false);
        expect(report.liveAcceptancePassed).toBe(false);
        expect(report.rejectionCodes).toContain(
          "deidentification_leak_detected",
        );
        expect(JSON.stringify(report)).not.toContain("synthetic-merchant");
        expect(JSON.stringify(report)).not.toContain("U1lOVEhFVElDX09OTFk=");
      }

      const shapeBundle = buildSyntheticBundle();
      Object.assign(
        shapeBundle.scenarios[0]!.callbackDelivery,
        describeCallbackBodyShape(formBody),
      );
      expect(scanDeidentifiedPayloadForLeaks(shapeBundle)).toEqual([]);
      const shapeReport = evaluateSrLiveFinanceEvidence(shapeBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(shapeReport.offlineCorrelationPassed).toBe(true);
      expect(shapeReport.liveAcceptancePassed).toBe(false);
    });
  });

  describe("AL. Round-7 Finding 1 — Readback uncertainty, definitive decline, amount, order, and terminal-after-terminal", () => {
    const makeTimeoutBaseCall = (t: PaymentScenarioReceipt) => ({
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
    });

    const makeQueryTradeCall = (
      t: PaymentScenarioReceipt,
      overrides: Record<string, unknown> = {},
    ) => ({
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
        merchantTradeNo_sha12: t.paymentOutcome.merchantTradeNo_sha12,
        tradeNo_sha12: t.paymentOutcome.tradeNo_sha12,
        tradeStatus: "1",
      },
      error: null,
      ...overrides,
    });

    const makeResolvedCapturedTimeoutBundle = () => {
      const b = buildSyntheticBundle();
      const t = b.scenarios[2]!;
      t.timeoutResolution = "resolved_captured_via_readback";
      t.paymentOutcome.status = "completed";
      t.paymentOutcome.errorCode = null;
      t.paymentOutcome.readbackCount = 1;
      t.paymentOutcome.nextOperation = null;
      t.paymentOutcome.tradeNo_sha12 = syntheticDigest12("trade:readback-r7");
      t.paymentOutcome.providerCaptureRef_sha12 = syntheticDigest12(
        "capture:readback-r7",
      );
      t.dualLedger.chargeRecord.status = "captured";
      t.dualLedger.chargeRecord.idempotencyOutcome = "completed";
      t.dualLedger.chargeRecord.providerCaptureRef_sha12 =
        t.paymentOutcome.providerCaptureRef_sha12;
      t.dualLedger.billingPayment.status = "captured";
      t.dualLedger.billingPayment.providerPaymentRef_sha12 =
        t.paymentOutcome.providerCaptureRef_sha12;
      t.dualLedger.electronicReceipt.verified = true;
      t.dualLedger.electronicReceipt.receiptHtmlContainsMaskedCard = true;
      t.dualLedger.electronicReceipt.receiptPdfMagicHeader = "%PDF-1.7";
      t.calls = [makeTimeoutBaseCall(t), makeQueryTradeCall(t)];
      return b;
    };

    const setTimeoutAsFailedReadback = (
      b: SrLiveFinanceEvidenceBundle,
      queryOverrides: Record<string, unknown>,
    ) => {
      const t = b.scenarios[2]!;
      t.timeoutResolution = "resolved_failed_via_readback";
      t.paymentOutcome.status = "failed";
      t.paymentOutcome.errorCode = "card_declined";
      t.paymentOutcome.readbackCount = 1;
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
      t.calls = [makeTimeoutBaseCall(t), makeQueryTradeCall(t, queryOverrides)];
      return b;
    };

    it("aligns with real EcpayPaymentProvider.readCapture -> captureDisposition(PAX_STAGE_CAPTURE_POLICY)", async () => {
      const merchantId = "2000132";
      const hashKey = "ejCk326UnaZWKisg";
      const hashIv = "q9jcZX8Ib9LM8wYk";
      const makeProviderWithResponse = (
        responder: () => Promise<Record<string, unknown>>,
      ) =>
        new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now: () => new Date("2026-12-13T00:00:01.000Z"),
          fetchFn: async () => {
            const payload = await responder();
            const envelope = buildEcpayEnvelope({
              merchantId,
              hashKey,
              hashIv,
              data: payload,
              timestamp: Math.floor(
                new Date("2026-12-13T00:00:01.000Z").getTime() / 1000,
              ),
            });
            return {
              ok: true,
              status: 200,
              json: async () => ({ ...envelope, TransCode: 1 }),
            };
          },
        });

      const uncertainCases: Array<() => Promise<Record<string, unknown>>> = [
        async () => {
          throw new Error("synthetic transport error");
        },
        async () => ({ RtnCode: 1, OrderInfo: { TradeNo: "TN123" } }),
        async () => ({ RtnCode: 10100001, TradeStatus: "2" }),
      ];

      for (const responder of uncertainCases) {
        const provider = makeProviderWithResponse(responder);
        const money = await provider.readCapture(
          `pax:capture:${TIMEOUT_ORDER_ID}`,
        );
        expect(money).toEqual({ status: "unknown" });
        const disp = captureDisposition(PAX_STAGE_CAPTURE_POLICY, {
          result: money,
          attemptCount: 1,
          readbackCount: 1,
          now: new Date(0),
        });
        expect(disp.status).toBe("failed");
        expect(disp.nextOperation).toBe("readback");
        expect(disp.error).toBe("unknown");
      }

      const declinedProvider = makeProviderWithResponse(async () => ({
        RtnCode: 1,
        TradeStatus: "2",
      }));
      const declinedMoney = await declinedProvider.readCapture(
        `pax:capture:${TIMEOUT_ORDER_ID}`,
      );
      expect(declinedMoney).toEqual({
        status: "failed",
        error: "card_declined",
        retryable: false,
      });
      const declinedDisp = captureDisposition(PAX_STAGE_CAPTURE_POLICY, {
        result: declinedMoney,
        attemptCount: 1,
        readbackCount: 1,
        now: new Date(0),
      });
      expect(declinedDisp.status).toBe("manual_recovery");
      expect(declinedDisp.nextOperation).toBeNull();
      expect(declinedDisp.error).toBe("card_declined");
    });

    it("rejects uncertain readbacks claimed as failed, definitive declines claimed as unknown, mismatched readback amounts, reversed calls, and readbacks after terminal state", () => {
      // Counterexamples 1-3: uncertain readback (transport error, missing TradeStatus, RtnCode=10100001) claimed as resolved_failed_via_readback
      const uncertainReadbackOverrides: Array<Record<string, unknown>> = [
        {
          httpStatus: null,
          transCode: null,
          rtnCode: null,
          responseVerified: false,
          fields: {},
          error: "synthetic transport error",
        },
        {
          fields: {
            merchantTradeNo_sha12:
              buildScenarioReceipt("timeout").paymentOutcome
                .merchantTradeNo_sha12,
          },
        },
        {
          rtnCode: 10100001,
          fields: {
            merchantTradeNo_sha12:
              buildScenarioReceipt("timeout").paymentOutcome
                .merchantTradeNo_sha12,
            tradeStatus: "2",
          },
        },
      ];

      for (const qOverride of uncertainReadbackOverrides) {
        const invalidBundle = setTimeoutAsFailedReadback(
          buildSyntheticBundle(),
          qOverride,
        );
        const invalidReport = evaluateSrLiveFinanceEvidence(invalidBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(invalidReport.offlineCorrelationPassed).toBe(false);
        expect(invalidReport.liveAcceptancePassed).toBe(false);
        expect(invalidReport.rejectionCodes).toContain(
          "pax_source_call_mismatch",
        );

        // Positive control: honestly reported as unresolved_readback_pending (unknown -> failed/readback, journal unknown)
        const honestBundle = buildSyntheticBundle();
        const ht = honestBundle.scenarios[2]!;
        ht.paymentOutcome.readbackCount = 1;
        ht.calls = [makeTimeoutBaseCall(ht), makeQueryTradeCall(ht, qOverride)];
        const honestReport = evaluateSrLiveFinanceEvidence(honestBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(honestReport.offlineCorrelationPassed).toBe(true);
        expect(honestReport.liveAcceptancePassed).toBe(false);
      }

      // Counterexample 4: transport error / missing tradeStatus claimed as pending, or
      // verified RtnCode=1, tradeStatus="2" claimed as unresolved with captured dual ledger
      for (const badOverride of [
        {
          httpStatus: null,
          transCode: null,
          rtnCode: null,
          responseVerified: false,
          fields: {},
          error: "synthetic transport error",
        },
        {
          fields: {
            merchantTradeNo_sha12:
              buildScenarioReceipt("timeout").paymentOutcome
                .merchantTradeNo_sha12,
          },
        },
      ] as Array<Record<string, unknown>>) {
        const badPending = buildSyntheticBundle();
        const pt = badPending.scenarios[2]!;
        pt.paymentOutcome.status = "pending";
        pt.paymentOutcome.readbackCount = 1;
        pt.calls = [
          makeTimeoutBaseCall(pt),
          makeQueryTradeCall(pt, badOverride),
        ];
        const badPendingReport = evaluateSrLiveFinanceEvidence(badPending, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(badPendingReport.offlineCorrelationPassed).toBe(false);
        expect(badPendingReport.rejectionCodes).toContain(
          "pax_source_call_mismatch",
        );
        expect(badPendingReport.rejectionCodes).toContain(
          "timeout_unresolved_contract_violation",
        );
      }

      const ambiguousWithCapturedLedger = buildSyntheticBundle();
      const dt = ambiguousWithCapturedLedger.scenarios[2]!;
      dt.paymentOutcome.readbackCount = 1;
      dt.dualLedger.chargeRecord.status = "captured";
      dt.dualLedger.billingPayment.status = "captured";
      dt.calls = [
        makeTimeoutBaseCall(dt),
        makeQueryTradeCall(dt, {
          rtnCode: 1,
          fields: {
            merchantTradeNo_sha12: dt.paymentOutcome.merchantTradeNo_sha12,
            tradeStatus: "2",
          },
        }),
      ];
      const ambiguousWithCapturedReport = evaluateSrLiveFinanceEvidence(
        ambiguousWithCapturedLedger,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(ambiguousWithCapturedReport.offlineCorrelationPassed).toBe(false);
      expect(ambiguousWithCapturedReport.rejectionCodes).toContain(
        "timeout_unresolved_contract_violation",
      );

      // Positive control: RtnCode=1, TradeStatus="2" honestly reported as resolved_failed_via_readback
      const honestDeclinedBundle = setTimeoutAsFailedReadback(
        buildSyntheticBundle(),
        {
          rtnCode: 1,
          fields: {
            merchantTradeNo_sha12:
              buildScenarioReceipt("timeout").paymentOutcome
                .merchantTradeNo_sha12,
            tradeStatus: "2",
          },
        },
      );
      const honestDeclinedReport = evaluateSrLiveFinanceEvidence(
        honestDeclinedBundle,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(honestDeclinedReport.offlineCorrelationPassed).toBe(true);
      expect(honestDeclinedReport.liveAcceptancePassed).toBe(false);

      // Counterexample 5: 2nd QueryTrade call has mismatched totalAmount="99" (order is 85 TWD)
      const wrongAmountBundle = makeResolvedCapturedTimeoutBundle();
      (
        wrongAmountBundle.scenarios[2]!.calls![1] as {
          fields: Record<string, unknown>;
        }
      ).fields.totalAmount = "99";
      const wrongAmountReport = evaluateSrLiveFinanceEvidence(
        wrongAmountBundle,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(wrongAmountReport.offlineCorrelationPassed).toBe(false);
      expect(wrongAmountReport.rejectionCodes).toContain(
        "ledger_amount_mismatch",
      );

      // Counterexample 6: reversed calls order (QueryTrade before CreatePaymentWithCardID)
      const reversedBundle = makeResolvedCapturedTimeoutBundle();
      reversedBundle.scenarios[2]!.calls = [
        ...reversedBundle.scenarios[2]!.calls!,
      ].reverse();
      const reversedReport = evaluateSrLiveFinanceEvidence(reversedBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(reversedReport.offlineCorrelationPassed).toBe(false);
      expect(reversedReport.rejectionCodes).toContain(
        "pax_source_call_mismatch",
      );

      // Counterexample 7: masked 1st readback tradeStatus="2" preserves source ambiguity,
      // while provable 2-readback contradiction (2nd readback earlier than 1st / non-1 rtnCode / over schedule) is rejected
      const readbackMaskedFirst = makeResolvedCapturedTimeoutBundle();
      const rt = readbackMaskedFirst.scenarios[2]!;
      rt.paymentOutcome.readbackCount = 2;
      rt.calls = [
        rt.calls![0]!,
        makeQueryTradeCall(rt, {
          startedAt: "2026-12-13T00:00:01.000Z",
          fields: {
            merchantTradeNo_sha12: rt.paymentOutcome.merchantTradeNo_sha12,
            tradeStatus: "2",
          },
        }),
        makeQueryTradeCall(rt, {
          startedAt: "2026-12-13T00:00:02.000Z",
          fields: {
            merchantTradeNo_sha12: rt.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: rt.paymentOutcome.tradeNo_sha12,
            tradeStatus: "1",
            totalAmount: "85",
          },
        }),
      ];
      const readbackMaskedFirstReport = evaluateSrLiveFinanceEvidence(
        readbackMaskedFirst,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(readbackMaskedFirstReport.offlineCorrelationPassed).toBe(true);
      expect(readbackMaskedFirstReport.liveAcceptancePassed).toBe(false);
      expect(readbackMaskedFirstReport.missingEvidence).toContain(
        "capture_readback_trade_status_source_unrecorded_by_masker",
      );

      const readbackProvableBad = structuredClone(readbackMaskedFirst);
      (
        readbackProvableBad.scenarios[2]!.calls![2] as Record<string, unknown>
      ).startedAt = "2026-12-13T00:00:00.500Z";
      const readbackProvableBadReport = evaluateSrLiveFinanceEvidence(
        readbackProvableBad,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(readbackProvableBadReport.offlineCorrelationPassed).toBe(false);
      expect(readbackProvableBadReport.rejectionCodes).toContain(
        "pax_source_call_mismatch",
      );

      // Positive control: two readbacks where 1st is pending (tradeStatus="0") then 2nd is captured
      const validTwoReadbacks = makeResolvedCapturedTimeoutBundle();
      const vt = validTwoReadbacks.scenarios[2]!;
      vt.paymentOutcome.readbackCount = 2;
      vt.calls = [
        vt.calls![0]!,
        makeQueryTradeCall(vt, {
          startedAt: "2026-12-13T00:00:01.000Z",
          fields: {
            merchantTradeNo_sha12: vt.paymentOutcome.merchantTradeNo_sha12,
            tradeStatus: "0",
          },
        }),
        makeQueryTradeCall(vt, {
          startedAt: "2026-12-13T00:00:02.000Z",
          fields: {
            merchantTradeNo_sha12: vt.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: vt.paymentOutcome.tradeNo_sha12,
            tradeStatus: "1",
            totalAmount: "85",
          },
        }),
      ];
      const validTwoReadbacksReport = evaluateSrLiveFinanceEvidence(
        validTwoReadbacks,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(validTwoReadbacksReport.offlineCorrelationPassed).toBe(true);
      expect(validTwoReadbacksReport.liveAcceptancePassed).toBe(false);
    });
  });

  describe("AM. Round-7 Finding 2 — 01/05 binding isolation and 06 sentOtpRequest boolean controls", () => {
    const makeStep01 = (overrides: Record<string, unknown> = {}) => ({
      name: "01_create_binding_session",
      status: "passed",
      startedAt: "2026-12-13T00:00:00.000Z",
      finishedAt: "2026-12-13T00:00:00.100Z",
      outcome: {
        controllerEndpoint:
          "GET /api/passenger-app/payment-methods?binding_session=1",
        httpStatus: 200,
        provider: "ecpay",
        serverType: "Stage",
        sandbox: true,
        merchantToken_present: true,
        ...overrides,
      },
      error: null,
    });

    const makeStep05 = (overrides: Record<string, unknown> = {}) => ({
      name: "05_create_bind_card",
      status: "passed",
      startedAt: "2026-12-13T00:00:00.200Z",
      finishedAt: "2026-12-13T00:00:00.300Z",
      outcome: {
        controllerEndpoint: "POST /api/passenger-app/payment-methods",
        httpStatus: 201,
        status: "action_required",
        operationKey_present: true,
        threeDUrl_host: "cc-stage.ecpay.com.tw",
        db_bind_journal_outcome: "action_required",
        db_psp_tokens_count_before_3ds: 0,
        ...overrides,
      },
      error: null,
    });

    const makeStep06 = (overrides: Record<string, unknown> = {}) => ({
      name: "06_three_d_verification",
      status: "passed",
      startedAt: "2026-12-13T00:00:01.000Z",
      finishedAt: "2026-12-13T00:00:02.000Z",
      outcome: {
        merchantTradeNo_sha12: syntheticDigest12("binding-mtn-06"),
        tradeNo_sha12: syntheticDigest12("binding-trade-06"),
        merchantMemberId_sha12: syntheticDigest12("member-a"),
        merchantMemberId_matches: true,
        controllerEndpoint:
          "POST /api/passenger-app/payment-methods/ecpay/order-result",
        controllerHttpStatus: 200,
        bindStatus: "completed",
        paymentMethodId: PRIMARY_METHOD_ID,
        card_last4: "2222",
        cardType: "VISA",
        isDefault: true,
        ...overrides,
      },
      error: null,
    });

    const makeStep07 = (s: PaymentScenarioReceipt) => ({
      name: "07_bound_card_masked",
      status: "passed",
      startedAt: "2026-12-13T00:00:02.000Z",
      finishedAt: "2026-12-13T00:00:03.000Z",
      outcome: {
        paymentMethodId: s.productOrder.paymentMethodId,
        card_last4: "2222",
        cardType: "VISA",
        isDefault: true,
        last4_matches_test_card: true,
        cipher_roundtrip: true,
        bindingCallbackReplayIdempotent: true,
        pspTokensRowCountAfterReplay: 1,
      },
      error: null,
    });

    it("rejects Prod/non-sandbox 01_create_binding_session and Prod-host/failed-journal 05_create_bind_card while allowing both sentOtpRequest booleans", () => {
      // Positive controls: sentOtpRequest true and false with valid 01/05/06/07
      for (const sentOtpRequest of [true, false]) {
        const validBundle = buildSyntheticBundle();
        const s = validBundle.scenarios[0]!;
        s.environment = {
          merchantMemberId_sha12: syntheticDigest12("member-a"),
        };
        s.steps = [
          makeStep01(),
          makeStep05(),
          makeStep06({ sentOtpRequest }),
          makeStep07(s),
        ];
        const report = evaluateSrLiveFinanceEvidence(validBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(report.offlineCorrelationPassed).toBe(true);
        expect(report.liveAcceptancePassed).toBe(false);
      }

      const stepMutations: Array<{
        buildSteps: (s: PaymentScenarioReceipt) => unknown[];
        expectedCode: string;
      }> = [
        {
          buildSteps: (s) => [
            makeStep01({ serverType: "Prod" }),
            makeStep06(),
            makeStep07(s),
          ],
          expectedCode: "production_or_non_isolated_environment_rejected",
        },
        {
          buildSteps: (s) => [
            makeStep01({ sandbox: false }),
            makeStep06(),
            makeStep07(s),
          ],
          expectedCode: "production_or_non_isolated_environment_rejected",
        },
        {
          buildSteps: (s) => [
            makeStep05({
              threeDUrl_host: new URL(ECPAY_PROD_BASE_URL).host,
            }),
            makeStep06(),
            makeStep07(s),
          ],
          expectedCode: "production_or_non_isolated_environment_rejected",
        },
        {
          buildSteps: (s) => [
            makeStep05({ db_bind_journal_outcome: "failed" }),
            makeStep06(),
            makeStep07(s),
          ],
          expectedCode: "callback_controller_verification_failed",
        },
        {
          buildSteps: (s) => [
            makeStep06({ sentOtpRequest: "false" }),
            makeStep07(s),
          ],
          expectedCode: "pax_source_step_mismatch",
        },
        {
          buildSteps: (s) => [
            makeStep06({ sentOtpRequest: false, bindStatus: "failed" }),
            makeStep07(s),
          ],
          expectedCode: "callback_controller_verification_failed",
        },
      ];

      for (const { buildSteps, expectedCode } of stepMutations) {
        const mutated = buildSyntheticBundle();
        const ms = mutated.scenarios[0]!;
        ms.environment = {
          merchantMemberId_sha12: syntheticDigest12("member-a"),
        };
        ms.steps = buildSteps(ms) as PaymentScenarioReceipt["steps"];
        const report = evaluateSrLiveFinanceEvidence(mutated, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(report.offlineCorrelationPassed).toBe(false);
        expect(report.liveAcceptancePassed).toBe(false);
        expect(report.rejectionCodes).toContain(expectedCode);
      }
    });
  });

  describe("AN. Round-7 Finding 3 — Same-key refund uniqueness and 09_refund_attempt calls reconciliation", () => {
    const makeCaptureCall = (s: PaymentScenarioReceipt) => ({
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
        totalAmount: "85",
      },
      error: null,
    });

    const makeSucceededRefundStep = () => ({
      name: "09_refund_attempt",
      status: "passed" as const,
      startedAt: "2026-12-13T00:00:01.000Z",
      finishedAt: "2026-12-13T00:00:02.000Z",
      outcome: {
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 201,
        refundReplayHttpStatus: 201,
        dbChargeStatusAfterRefund: "refunded",
        dbBillingStatusAfterRefund: "refunded",
        dbRefundJournalOutcome: "completed",
        providerRefundRef_sha12: syntheticDigest12("stage-refund-001"),
        errorCode: null,
      },
      error: null,
    });

    const makeRefundCalls = (
      s: PaymentScenarioReceipt,
      doActionRtnCode = 1,
    ) => [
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
        rtnCode: 1,
        rtnMsg: null,
        responseVerified: true,
        fields: {
          merchantTradeNo_sha12: s.paymentOutcome.merchantTradeNo_sha12,
          tradeNo_sha12: s.paymentOutcome.tradeNo_sha12,
          closeStatus: "1",
        },
        error: null,
      },
      {
        step: "09_refund_attempt",
        endpoint: "/1.0.0/Credit/DoAction",
        host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
        startedAt: "2026-12-13T00:00:01.500Z",
        durationMs: 10,
        httpStatus: 200,
        transCode: 1,
        transMsg: null,
        rtnCode: doActionRtnCode,
        rtnMsg: null,
        responseVerified: true,
        fields: {
          merchantTradeNo_sha12: s.paymentOutcome.merchantTradeNo_sha12,
          tradeNo_sha12: s.paymentOutcome.tradeNo_sha12,
        },
        error: null,
      },
    ];

    it("rejects conflicting refunds for the same order key, failed 09 calls claimed as 201/refunded, false doActionAttempted, and orphaned 09 calls while preserving consistent replays and 06b cancel", () => {
      const makeSameOrderRefundPair = () => {
        const b = buildSyntheticBundle();
        b.refundRecord = null;
        const s = b.scenarios[0]!;
        s.refund = {
          classification: "stage_refund_succeeded_via_product_controller",
          controllerHttpStatus: 201,
          postRefundDbStatus: "refunded",
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
        };
        s.steps = [makeSucceededRefundStep()];
        const rClone = structuredClone(s);
        rClone.scenario = "duplicate_callback";
        rClone.callbackDelivery.replayCount = 2;
        b.scenarios = [
          b.scenarios[0]!,
          b.scenarios[1]!,
          b.scenarios[2]!,
          rClone,
        ];
        return b;
      };

      // Positive control 1: consistent same-order refund across s and r
      const consistentReplayReport = evaluateSrLiveFinanceEvidence(
        makeSameOrderRefundPair(),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(consistentReplayReport.offlineCorrelationPassed).toBe(true);
      expect(consistentReplayReport.liveAcceptancePassed).toBe(false);

      // Counterexample 1: same-order r has different providerRefundRef_sha12
      const diffRefBundle = makeSameOrderRefundPair();
      (
        diffRefBundle.scenarios[3]!.steps![0]!.outcome as Record<
          string,
          unknown
        >
      ).providerRefundRef_sha12 = syntheticDigest12("other-refund");
      const diffRefReport = evaluateSrLiveFinanceEvidence(diffRefBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(diffRefReport.offlineCorrelationPassed).toBe(false);
      expect(diffRefReport.rejectionCodes).toContain(
        "conflicting_terminal_state_for_same_key",
      );
      expect(diffRefReport.rejectionCodes).toContain(
        "pax_source_refund_mismatch",
      );

      // Counterexample 2: same-order s (201/refunded) vs r (409/failed unconfirmed)
      const conflict409Bundle = makeSameOrderRefundPair();
      conflict409Bundle.scenarios[3]!.refund = {
        classification:
          "stage_refund_not_supported_or_unconfirmed_in_stage — actual Stage result preserved",
        controllerHttpStatus: 409,
        postRefundDbStatus: "captured",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
      };
      conflict409Bundle.scenarios[3]!.steps = [
        {
          name: "09_refund_attempt",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/platform/rides/:orderId/refund",
            controllerHttpStatus: 409,
            refundReplayHttpStatus: null,
            dbChargeStatusAfterRefund: "captured",
            dbBillingStatusAfterRefund: "captured",
            dbRefundJournalOutcome: "failed",
            providerRefundRef_sha12: null,
            errorCode: "payment_refund_failed",
          },
          error: null,
        },
      ];
      const conflict409Report = evaluateSrLiveFinanceEvidence(
        conflict409Bundle,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(conflict409Report.offlineCorrelationPassed).toBe(false);
      expect(conflict409Report.rejectionCodes).toContain(
        "conflicting_terminal_state_for_same_key",
      );
      expect(conflict409Report.rejectionCodes).toContain(
        "pax_source_refund_mismatch",
      );

      // Counterexample 3: 09 DoAction rtnCode=10100001 claimed as 201/201/refunded
      const failedDoActionClaimed201 = buildSyntheticBundle();
      const s3 = failedDoActionClaimed201.scenarios[0]!;
      s3.refund = {
        classification: "stage_refund_succeeded_via_product_controller",
        controllerHttpStatus: 201,
        postRefundDbStatus: "refunded",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        doActionRtnCode: 10100001,
      };
      s3.steps = [makeSucceededRefundStep()];
      s3.calls = makeRefundCalls(s3, 10100001);
      const failedDoActionClaimed201Report = evaluateSrLiveFinanceEvidence(
        failedDoActionClaimed201,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(failedDoActionClaimed201Report.offlineCorrelationPassed).toBe(
        false,
      );
      expect(failedDoActionClaimed201Report.rejectionCodes).toContain(
        "pax_source_call_mismatch",
      );
      expect(failedDoActionClaimed201Report.rejectionCodes).toContain(
        "stage_refund_contract_violation",
      );

      // Counterexample 4: successful 09 DoAction rtnCode=1 but refund.doActionAttempted=false
      const falseDoActionAttempted = buildSyntheticBundle();
      const s4 = falseDoActionAttempted.scenarios[0]!;
      s4.refund = {
        classification: "stage_refund_succeeded_via_product_controller",
        controllerHttpStatus: 201,
        postRefundDbStatus: "refunded",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        doActionAttempted: false,
      };
      s4.steps = [makeSucceededRefundStep()];
      s4.calls = makeRefundCalls(s4, 1);
      const falseDoActionAttemptedReport = evaluateSrLiveFinanceEvidence(
        falseDoActionAttempted,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(falseDoActionAttemptedReport.offlineCorrelationPassed).toBe(false);
      expect(falseDoActionAttemptedReport.rejectionCodes).toContain(
        "pax_source_call_mismatch",
      );

      // Counterexample 5: 09 calls kept while refund summary and steps are removed
      const orphaned09Calls = buildSyntheticBundle();
      const s5 = orphaned09Calls.scenarios[0]!;
      s5.calls = makeRefundCalls(s5, 1);
      const orphaned09CallsReport = evaluateSrLiveFinanceEvidence(
        orphaned09Calls,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(orphaned09CallsReport.offlineCorrelationPassed).toBe(false);
      expect(orphaned09CallsReport.rejectionCodes).toContain(
        "pax_source_call_mismatch",
      );

      // Positive control 2: consistent 09 calls + 201/refunded summary + step
      const valid09CallsBundle = buildSyntheticBundle();
      const sOk = valid09CallsBundle.scenarios[0]!;
      sOk.refund = {
        classification: "stage_refund_succeeded_via_product_controller",
        controllerHttpStatus: 201,
        postRefundDbStatus: "refunded",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        queryTradeHttp: 200,
        queryTradeRtnCode: 1,
        queryTradeCloseStatus: "1",
        doActionAttempted: true,
        doActionHttp: 200,
        doActionRtnCode: 1,
      };
      sOk.steps = [makeSucceededRefundStep()];
      sOk.calls = makeRefundCalls(sOk, 1);
      const valid09CallsReport = evaluateSrLiveFinanceEvidence(
        valid09CallsBundle,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(valid09CallsReport.offlineCorrelationPassed).toBe(true);
      expect(valid09CallsReport.liveAcceptancePassed).toBe(false);

      // Positive control 3: honest unconfirmed 09 calls (rtnCode=10100001 -> 409/captured/failed)
      const honestUnconfirmedCalls = buildSyntheticBundle();
      const sUnconf = honestUnconfirmedCalls.scenarios[0]!;
      sUnconf.refund = {
        classification:
          "stage_refund_not_supported_or_unconfirmed_in_stage — actual Stage result preserved",
        controllerHttpStatus: 409,
        postRefundDbStatus: "captured",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        queryTradeHttp: 200,
        queryTradeRtnCode: 1,
        queryTradeCloseStatus: "1",
        doActionAttempted: true,
        doActionHttp: 200,
        doActionRtnCode: 10100001,
      };
      sUnconf.steps = [
        {
          name: "09_refund_attempt",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/platform/rides/:orderId/refund",
            controllerHttpStatus: 409,
            refundReplayHttpStatus: null,
            dbChargeStatusAfterRefund: "captured",
            dbBillingStatusAfterRefund: "captured",
            dbRefundJournalOutcome: "failed",
            providerRefundRef_sha12: null,
            errorCode: "payment_refund_failed",
          },
          error: null,
        },
      ];
      sUnconf.calls = makeRefundCalls(sUnconf, 10100001);
      const honestUnconfirmedReport = evaluateSrLiveFinanceEvidence(
        honestUnconfirmedCalls,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(honestUnconfirmedReport.offlineCorrelationPassed).toBe(true);
      expect(honestUnconfirmedReport.liveAcceptancePassed).toBe(false);
    });
  });

  describe("AO. Round-7 Finding 4 — Capture calls card_last4 and merchantMemberId_sha12 attribution", () => {
    const makeCaptureCall = (s: PaymentScenarioReceipt) => ({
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
        totalAmount: "85",
      },
      error: null,
    });

    it("rejects mismatched card_last4 on capture calls and conflicting calls-only merchantMemberId_sha12 across same-order scenarios", () => {
      // Counterexample 1: capture call fields.card_last4="9999" on order with cardLast4="2222"
      const wrongLast4Bundle = buildSyntheticBundle();
      const callWrongLast4 = makeCaptureCall(wrongLast4Bundle.scenarios[0]!);
      (callWrongLast4.fields as Record<string, unknown>).card_last4 = "9999";
      wrongLast4Bundle.scenarios[0]!.calls = [callWrongLast4];
      const wrongLast4Report = evaluateSrLiveFinanceEvidence(wrongLast4Bundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(wrongLast4Report.offlineCorrelationPassed).toBe(false);
      expect(wrongLast4Report.rejectionCodes).toContain(
        "payment_method_card_last4_mismatch",
      );
      expect(wrongLast4Report.rejectionCodes).toContain(
        "pax_source_call_mismatch",
      );

      // Counterexample 2: calls-only merchantMemberId_sha12 differs between same-order s and r
      const diffMemberBundle = buildSyntheticBundle();
      const dupMemberReceipt = structuredClone(diffMemberBundle.scenarios[0]!);
      dupMemberReceipt.scenario = "duplicate_callback";
      dupMemberReceipt.callbackDelivery.replayCount = 2;
      diffMemberBundle.scenarios = [
        diffMemberBundle.scenarios[0]!,
        diffMemberBundle.scenarios[1]!,
        diffMemberBundle.scenarios[2]!,
        dupMemberReceipt,
      ];
      const callMemberA = makeCaptureCall(diffMemberBundle.scenarios[0]!);
      (callMemberA.fields as Record<string, unknown>).merchantMemberId_sha12 =
        syntheticDigest12("member-a");
      diffMemberBundle.scenarios[0]!.calls = [callMemberA];
      const callMemberB = makeCaptureCall(diffMemberBundle.scenarios[3]!);
      (callMemberB.fields as Record<string, unknown>).merchantMemberId_sha12 =
        syntheticDigest12("member-b");
      diffMemberBundle.scenarios[3]!.calls = [callMemberB];
      const diffMemberReport = evaluateSrLiveFinanceEvidence(diffMemberBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(diffMemberReport.offlineCorrelationPassed).toBe(false);
      expect(diffMemberReport.rejectionCodes).toContain(
        "payment_owner_mismatch",
      );

      // Positive control: consistent card_last4 and calls-only merchantMemberId_sha12
      const validBundle = structuredClone(diffMemberBundle);
      (
        validBundle.scenarios[0]!.calls![0]!.fields as Record<string, unknown>
      ).card_last4 = "2222";
      (
        validBundle.scenarios[3]!.calls![0]!.fields as Record<string, unknown>
      ).merchantMemberId_sha12 = syntheticDigest12("member-a");
      (
        validBundle.scenarios[3]!.calls![0]!.fields as Record<string, unknown>
      ).card_last4 = "2222";
      const validReport = evaluateSrLiveFinanceEvidence(validBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(validReport.offlineCorrelationPassed).toBe(true);
      expect(validReport.liveAcceptancePassed).toBe(false);
    });
  });

  describe("AP. Round-7 Finding 5 — De-identification rejects next_action_url and nextActionUrl without echoing", () => {
    it("rejects raw next_action_url and nextActionUrl on 05_create_bind_card while preserving threeDUrl_host and threeDUrl_present", () => {
      const synthetic3dsUrl =
        "https://cc-stage.ecpay.com.tw/3ds/SYNTHETIC_ONLY";
      const makeStep05 = (extra: Record<string, unknown>) => ({
        name: "05_create_bind_card",
        status: "passed" as const,
        startedAt: "2026-12-13T00:00:00.200Z",
        finishedAt: "2026-12-13T00:00:00.300Z",
        outcome: {
          controllerEndpoint: "POST /api/passenger-app/payment-methods",
          httpStatus: 201,
          status: "action_required",
          operationKey_present: true,
          threeDUrl_host: "cc-stage.ecpay.com.tw",
          threeDUrl_present: true,
          ...extra,
        },
        error: null,
      });

      for (const fieldName of [
        "next_action_url",
        "nextActionUrl",
        "ThreeDURL",
      ] as const) {
        const bundle = buildSyntheticBundle();
        bundle.scenarios[0]!.steps = [
          makeStep05({ [fieldName]: synthetic3dsUrl }),
        ];

        const findings = scanDeidentifiedPayloadForLeaks(bundle);
        expect(findings.length).toBeGreaterThan(0);
        expect(findings.some((f) => f.kind === "forbidden_secret_field")).toBe(
          true,
        );
        expect(JSON.stringify(findings)).not.toContain("SYNTHETIC_ONLY");
        expect(JSON.stringify(findings)).not.toContain(synthetic3dsUrl);

        const report = evaluateSrLiveFinanceEvidence(bundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(report.offlineCorrelationPassed).toBe(false);
        expect(report.liveAcceptancePassed).toBe(false);
        expect(report.rejectionCodes).toContain(
          "deidentification_leak_detected",
        );
        expect(JSON.stringify(report)).not.toContain("SYNTHETIC_ONLY");
        expect(JSON.stringify(report)).not.toContain(synthetic3dsUrl);
      }

      // Positive control: only threeDUrl_host and threeDUrl_present
      const cleanBundle = buildSyntheticBundle();
      cleanBundle.scenarios[0]!.steps = [makeStep05({})];
      expect(scanDeidentifiedPayloadForLeaks(cleanBundle)).toEqual([]);
      const cleanReport = evaluateSrLiveFinanceEvidence(cleanBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(cleanReport.offlineCorrelationPassed).toBe(true);
      expect(cleanReport.liveAcceptancePassed).toBe(false);
    });
  });

  describe("AQ. Round-8 Finding 1 — Refund CloseStatus branches, QueryTrade/DoAction counts, and RtnValue shape", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runRecordedProvider = async <T>(
      stepLabel: string,
      fn: (provider: EcpayPaymentProvider) => Promise<T>,
      handler: (
        url: string,
        data: Record<string, unknown>,
      ) => Promise<Record<string, unknown>>,
    ): Promise<{ result: T; records: EcpayCallRecord[] }> => {
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      vi.spyOn(globalThis, "fetch").mockImplementation((async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const urlStr = typeof input === "string" ? input : String(input);
        const nowSeconds = Math.floor(now().getTime() / 1000);
        const unwrapped = verifyAndUnwrapEcpayEnvelope({
          envelope: JSON.parse(String(init?.body ?? "{}")),
          merchantId,
          hashKey,
          hashIv,
          nowSeconds,
        });
        const data = await handler(urlStr, unwrapped.data);
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data,
          timestamp: nowSeconds,
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);
      try {
        const redactor = new Redactor();
        const recordingFetch = createRecordingFetch({
          merchantId,
          hashKey,
          hashIv,
          redactor,
          records,
          currentStep: () => stepLabel,
        });
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: recordingFetch,
        });
        const result = await fn(provider);
        return { result, records };
      } finally {
        vi.restoreAllMocks();
      }
    };

    const makeCaptureCall = (s: PaymentScenarioReceipt) => ({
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
        totalAmount: "85",
      },
      error: null,
    });

    const makeSucceededRefundStep = () => ({
      name: "09_refund_attempt",
      status: "passed" as const,
      startedAt: "2026-12-13T00:00:01.000Z",
      finishedAt: "2026-12-13T00:00:02.000Z",
      outcome: {
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 201,
        refundReplayHttpStatus: 201,
        dbChargeStatusAfterRefund: "refunded",
        dbBillingStatusAfterRefund: "refunded",
        dbRefundJournalOutcome: "completed",
        providerRefundRef_sha12: syntheticDigest12("stage-refund-001"),
        errorCode: null,
      },
      error: null,
    });

    const makeValid09CallsBundle = () => {
      const b = buildSyntheticBundle();
      const s = b.scenarios[0]!;
      s.refund = {
        classification: "stage_refund_succeeded_via_product_controller",
        controllerHttpStatus: 201,
        postRefundDbStatus: "refunded",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        queryTradeHttp: 200,
        queryTradeRtnCode: 1,
        queryTradeCloseStatus: "1",
        doActionAttempted: true,
        doActionHttp: 200,
        doActionRtnCode: 1,
      };
      s.steps = [makeSucceededRefundStep()];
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
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: s.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: s.paymentOutcome.tradeNo_sha12,
            closeStatus: "1",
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
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: s.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: s.paymentOutcome.tradeNo_sha12,
          },
          error: null,
        },
      ];
      return b;
    };

    it("rejects omitted or broken refund DoAction/QueryTrade calls and false doActionAttempted=false claims", () => {
      // Counterexample 1: >2 DoActions (3 DoActions) is impossible even under RtnValue.close_data
      const threeActions = makeValid09CallsBundle();
      threeActions.scenarios[0]!.calls = [
        ...threeActions.scenarios[0]!.calls!,
        {
          ...structuredClone(threeActions.scenarios[0]!.calls![2]!),
          startedAt: "2026-12-13T00:00:02.100Z",
        },
        {
          ...structuredClone(threeActions.scenarios[0]!.calls![2]!),
          startedAt: "2026-12-13T00:00:02.200Z",
        },
      ];
      const ce1Report = evaluateSrLiveFinanceEvidence(threeActions, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(ce1Report.offlineCorrelationPassed).toBe(false);
      expect(ce1Report.liveAcceptancePassed).toBe(false);
      expect(ce1Report.rejectionCodes).toContain("pax_source_call_mismatch");

      // Counterexample 2a: 2 DoActions where 1st DoAction failed yet 2nd DoAction still ran
      const twoActionsFirstFail = makeValid09CallsBundle();
      twoActionsFirstFail.scenarios[0]!.calls = [
        twoActionsFirstFail.scenarios[0]!.calls![0]!,
        twoActionsFirstFail.scenarios[0]!.calls![1]!,
        {
          ...(structuredClone(
            twoActionsFirstFail.scenarios[0]!.calls![2]!,
          ) as Record<string, unknown>),
          rtnCode: 10100001,
        },
        {
          ...structuredClone(twoActionsFirstFail.scenarios[0]!.calls![2]!),
          startedAt: "2026-12-13T00:00:02.500Z",
        },
      ];
      const ce2aReport = evaluateSrLiveFinanceEvidence(twoActionsFirstFail, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(ce2aReport.offlineCorrelationPassed).toBe(false);
      expect(ce2aReport.rejectionCodes).toContain("pax_source_call_mismatch");

      // Counterexample 2b: DoAction placed before QueryTrade
      const doBeforeQuery = makeValid09CallsBundle();
      doBeforeQuery.scenarios[0]!.calls = [
        doBeforeQuery.scenarios[0]!.calls![0]!,
        doBeforeQuery.scenarios[0]!.calls![2]!,
        doBeforeQuery.scenarios[0]!.calls![1]!,
      ];
      const ce2bReport = evaluateSrLiveFinanceEvidence(doBeforeQuery, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(ce2bReport.offlineCorrelationPassed).toBe(false);
      expect(ce2bReport.rejectionCodes).toContain("pax_source_call_mismatch");

      // Counterexample 3: QueryTrade removed and queryTrade summary fields set to null
      const missingQuery = makeValid09CallsBundle();
      missingQuery.scenarios[0]!.calls = [
        missingQuery.scenarios[0]!.calls![0]!,
        missingQuery.scenarios[0]!.calls![2]!,
      ];
      missingQuery.scenarios[0]!.refund!.queryTradeHttp = null;
      missingQuery.scenarios[0]!.refund!.queryTradeRtnCode = null;
      missingQuery.scenarios[0]!.refund!.queryTradeCloseStatus = null;
      const ce3Report = evaluateSrLiveFinanceEvidence(missingQuery, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(ce3Report.offlineCorrelationPassed).toBe(false);
      expect(ce3Report.rejectionCodes).toContain("pax_source_call_mismatch");

      // Counterexample 4: CloseStatus "R" or "N" with DoAction removed and either
      // false doActionAttempted=true or impossible 503/payment_processing_pending/unknown
      for (const closeStatus of ["R", "N"] as const) {
        const falseAttempted = makeValid09CallsBundle();
        const sFalseAttempt = falseAttempted.scenarios[0]!;
        (
          sFalseAttempt.calls![1]!.fields as Record<string, unknown>
        ).closeStatus = closeStatus;
        sFalseAttempt.calls = [
          sFalseAttempt.calls![0]!,
          sFalseAttempt.calls![1]!,
        ];
        sFalseAttempt.refund!.queryTradeCloseStatus = closeStatus;
        const ce4aReport = evaluateSrLiveFinanceEvidence(falseAttempted, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(ce4aReport.offlineCorrelationPassed).toBe(false);
        expect(ce4aReport.rejectionCodes).toContain("pax_source_call_mismatch");

        // Provable contradiction: QueryTrade with CloseStatus "R" or "N" (0 DoActions)
        // cannot claim pre-PSP 503 payment_provider_unavailable or refunded dual ledger.
        const impossible503 = makeValid09CallsBundle();
        const s503 = impossible503.scenarios[0]!;
        (s503.calls![1]!.fields as Record<string, unknown>).closeStatus =
          closeStatus;
        s503.calls = [s503.calls![0]!, s503.calls![1]!];
        s503.refund = {
          classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          controllerHttpStatus: 503,
          postRefundDbStatus: "captured",
          queryTradeHttp: 200,
          queryTradeRtnCode: 1,
          queryTradeCloseStatus: closeStatus,
          doActionAttempted: false,
          doActionHttp: null,
          doActionRtnCode: null,
        };
        s503.steps = [
          {
            name: "09_refund_attempt",
            status: "passed",
            startedAt: "2026-12-13T00:00:01.000Z",
            finishedAt: "2026-12-13T00:00:02.000Z",
            outcome: {
              controllerEndpoint:
                "POST /api/passenger-app/platform/rides/:orderId/refund",
              controllerHttpStatus: 503,
              refundReplayHttpStatus: null,
              dbChargeStatusAfterRefund: "captured",
              dbBillingStatusAfterRefund: "captured",
              dbRefundJournalOutcome: null,
              providerRefundRef_sha12: null,
              errorCode: "payment_provider_unavailable",
            },
            error: null,
          },
        ];
        const ce4bReport = evaluateSrLiveFinanceEvidence(impossible503, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(ce4bReport.offlineCorrelationPassed).toBe(false);
        expect(ce4bReport.rejectionCodes).toContain("pax_source_call_mismatch");
        expect(ce4bReport.rejectionCodes).toContain(
          "pax_source_refund_mismatch",
        );
      }
    });

    it("accepts real createRecordingFetch -> EcpayPaymentProvider.refund receipts for R, N, E, 2, RtnValue Closed, REFUNDED, unconfirmed, and 06 cancel", async () => {
      const mtn = deriveEcpayMerchantTradeNo(`pax:capture:${PRIMARY_ORDER_ID}`);
      const tradeNo = "2610241000009999";

      for (const [closeVal, expectedActions] of [
        ["R", ["R"]],
        ["N", ["N"]],
        ["E", ["E", "N"]],
        ["2", ["E", "N"]],
      ] as const) {
        const seenActions: unknown[] = [];
        const { result, records } = await runRecordedProvider(
          "09_refund_attempt",
          (provider) =>
            provider.refund({
              idempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
              captureRef: `${mtn}:${tradeNo}`,
              amountMinor: 8500,
              currency: "TWD",
            }),
          async (url, data) => {
            if (url.endsWith("/CreditDetail/QueryTrade")) {
              return { RtnCode: 1, CloseStatus: closeVal, TradeNo: tradeNo };
            }
            seenActions.push(data.Action);
            return { RtnCode: 1, RtnMsg: "OK", TradeNo: tradeNo };
          },
        );
        expect(result.status).toBe("completed");
        expect(seenActions).toEqual([...expectedActions]);

        const bundle = buildSyntheticBundle();
        const s = bundle.scenarios[0]!;
        s.paymentOutcome.tradeNo_sha12 = digest12(tradeNo);
        const qCall = records.find(
          (c) => c.endpoint === "/1.0.0/CreditDetail/QueryTrade",
        );
        const doCalls = records.filter(
          (c) => c.endpoint === "/1.0.0/Credit/DoAction",
        );
        s.refund = {
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          controllerHttpStatus: 201,
          postRefundDbStatus: "refunded",
          queryTradeHttp: qCall?.httpStatus ?? null,
          queryTradeRtnCode: qCall?.rtnCode ?? null,
          queryTradeCloseStatus:
            (qCall?.fields.closeStatus as string | null) ?? null,
          queryTradeTradeStatus:
            (qCall?.fields.tradeStatus as string | null) ?? null,
          doActionAttempted: doCalls.length > 0,
          doActionHttp: doCalls.at(-1)?.httpStatus ?? null,
          doActionRtnCode: doCalls.at(-1)?.rtnCode ?? null,
          classification: "stage_refund_succeeded_via_product_controller",
        };
        s.steps = [
          {
            ...makeSucceededRefundStep(),
            startedAt: records[0]!.startedAt,
            finishedAt: recordsFinishIso(records),
          },
        ];
        s.calls = [
          makeCaptureCall(s),
          ...(records as unknown as Record<string, unknown>[]),
        ];

        const report = evaluateSrLiveFinanceEvidence(bundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(report.offlineCorrelationPassed).toBe(true);
        expect(report.liveAcceptancePassed).toBe(false);
      }

      // Real RtnValue shape (records rtnCode=null, fields={}) + DoAction R
      const rtnValActions: unknown[] = [];
      const { result: rvResult, records: rvRecords } =
        await runRecordedProvider(
          "09_refund_attempt",
          (provider) =>
            provider.refund({
              idempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
              captureRef: `${mtn}:${tradeNo}`,
              amountMinor: 8500,
              currency: "TWD",
            }),
          async (url, data) => {
            if (url.endsWith("/CreditDetail/QueryTrade")) {
              return {
                RtnMsg: "",
                RtnValue: {
                  status: "Closed",
                  amount: 85,
                  close_data: [{ status: "Closed", amount: 85 }],
                },
              };
            }
            rtnValActions.push(data.Action);
            return { RtnCode: 1, RtnMsg: "Refund Succeeded", TradeNo: tradeNo };
          },
        );
      expect(rvResult.status).toBe("completed");
      expect(rtnValActions).toEqual(["R"]);
      expect(rvRecords[0]!.rtnCode).toBeNull();
      expect(rvRecords[0]!.fields).toEqual({
        status: "Closed",
        statusSource: "RtnValue.status",
        rtnValueAmount: "85",
        rtnValueAmountSource: "RtnValue.amount",
        rtnValueCloseDataCount: 1,
        rtnValueCloseDataSource: "RtnValue.close_data",
        rtnValueCloseDataStatuses: "Closed",
        rtnValueCloseDataAmounts: "85",
        rtnValuePresent: true,
      });

      const rvBundle = buildSyntheticBundle();
      const rvS = rvBundle.scenarios[0]!;
      rvS.paymentOutcome.tradeNo_sha12 = digest12(tradeNo);
      const rvQ = rvRecords.find(
        (c) => c.endpoint === "/1.0.0/CreditDetail/QueryTrade",
      );
      const rvDo = rvRecords.filter(
        (c) => c.endpoint === "/1.0.0/Credit/DoAction",
      );
      rvS.refund = {
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 201,
        postRefundDbStatus: "refunded",
        queryTradeHttp: rvQ?.httpStatus ?? null,
        queryTradeRtnCode: rvQ?.rtnCode ?? null,
        queryTradeCloseStatus:
          (rvQ?.fields.closeStatus as string | null) ?? null,
        queryTradeTradeStatus:
          (rvQ?.fields.tradeStatus as string | null) ?? null,
        doActionAttempted: rvDo.length > 0,
        doActionHttp: rvDo.at(-1)?.httpStatus ?? null,
        doActionRtnCode: rvDo.at(-1)?.rtnCode ?? null,
        classification: "stage_refund_succeeded_via_product_controller",
      };
      rvS.steps = [
        {
          ...makeSucceededRefundStep(),
          startedAt: rvRecords[0]!.startedAt,
          finishedAt: recordsFinishIso(rvRecords),
        },
      ];
      rvS.calls = [
        makeCaptureCall(rvS),
        ...(rvRecords as unknown as Record<string, unknown>[]),
      ];
      const rvReport = evaluateSrLiveFinanceEvidence(rvBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(rvReport.offlineCorrelationPassed).toBe(true);
      expect(rvReport.liveAcceptancePassed).toBe(false);

      // Preserved positive controls: already-refunded QueryTrade (0 DoActions),
      // unconfirmed closeStatus="2" failed at 1st DoAction E, and 06 cancel call
      const alreadyRefunded = makeValid09CallsBundle();
      const arS = alreadyRefunded.scenarios[0]!;
      (arS.calls![1]!.fields as Record<string, unknown>).closeStatus =
        "REFUNDED";
      (arS.calls![1]!.fields as Record<string, unknown>).totalAmount = "85";
      arS.calls = [arS.calls![0]!, arS.calls![1]!];
      arS.refund!.queryTradeCloseStatus = "REFUNDED";
      arS.refund!.doActionAttempted = false;
      arS.refund!.doActionHttp = null;
      arS.refund!.doActionRtnCode = null;
      expect(
        evaluateSrLiveFinanceEvidence(alreadyRefunded, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      const unconfirmedE = buildSyntheticBundle();
      const ueS = unconfirmedE.scenarios[0]!;
      ueS.refund = {
        classification:
          "stage_refund_not_supported_or_unconfirmed_in_stage — actual Stage result preserved",
        controllerHttpStatus: 409,
        postRefundDbStatus: "captured",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        queryTradeHttp: 200,
        queryTradeRtnCode: 1,
        queryTradeCloseStatus: "2",
        doActionAttempted: true,
        doActionHttp: 200,
        doActionRtnCode: 10100001,
      };
      ueS.steps = [
        {
          name: "09_refund_attempt",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/platform/rides/:orderId/refund",
            controllerHttpStatus: 409,
            refundReplayHttpStatus: null,
            dbChargeStatusAfterRefund: "captured",
            dbBillingStatusAfterRefund: "captured",
            dbRefundJournalOutcome: "failed",
            providerRefundRef_sha12: null,
            errorCode: "payment_refund_failed",
          },
          error: null,
        },
      ];
      ueS.calls = [
        makeCaptureCall(ueS),
        {
          step: "09_refund_attempt",
          endpoint: "/1.0.0/CreditDetail/QueryTrade",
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
            merchantTradeNo_sha12: ueS.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: ueS.paymentOutcome.tradeNo_sha12,
            closeStatus: "2",
          },
          error: null,
        },
        {
          step: "09_refund_attempt",
          endpoint: "/1.0.0/Credit/DoAction",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: "2026-12-13T00:00:01.500Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 10100001,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: ueS.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: ueS.paymentOutcome.tradeNo_sha12,
          },
          error: null,
        },
      ];
      expect(
        evaluateSrLiveFinanceEvidence(unconfirmedE, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });
  });

  describe("AR. Round-8 Finding 2 — Cross-order providerRefundRef_sha12 reuse across all sources", () => {
    const makeSucceededRefundStep = (refLabel = "stage-refund-001") => ({
      name: "09_refund_attempt",
      status: "passed" as const,
      startedAt: "2026-12-13T00:00:01.000Z",
      finishedAt: "2026-12-13T00:00:02.000Z",
      outcome: {
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 201,
        refundReplayHttpStatus: 201,
        dbChargeStatusAfterRefund: "refunded",
        dbBillingStatusAfterRefund: "refunded",
        dbRefundJournalOutcome: "completed",
        providerRefundRef_sha12: syntheticDigest12(refLabel),
        errorCode: null,
      },
      error: null,
    });

    const stageRefund: RefundRecordEvidence = {
      candidateSha: CURRENT_CANDIDATE_SHA,
      orderId: PRIMARY_ORDER_ID,
      paymentId: PRIMARY_PAYMENT_ID,
      controllerEndpoint:
        "POST /api/passenger-app/platform/rides/:orderId/refund",
      refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
      controllerHttpStatus: 201,
      refundReplayHttpStatus: 201,
      dbChargeStatusAfterRefund: "refunded",
      dbBillingStatusAfterRefund: "refunded",
      dbRefundJournalOutcome: "completed",
      providerRefundRef_sha12: syntheticDigest12("stage-refund-001"),
      errorCode: null,
      classification: "stage_refund_succeeded_via_product_controller",
    };

    it("rejects reusing bundle.refundRecord providerRefundRef_sha12 on a different order even when s.steps is omitted", () => {
      const reusedRefBundle = buildSyntheticBundle();
      reusedRefBundle.refundRecord = stageRefund;
      // Omit s.steps, attach same providerRefundRef_sha12 on different-order r.steps
      reusedRefBundle.scenarios[3]!.steps = [makeSucceededRefundStep()];

      const report = evaluateSrLiveFinanceEvidence(reusedRefBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(report.offlineCorrelationPassed).toBe(false);
      expect(report.liveAcceptancePassed).toBe(false);
      expect(report.rejectionCodes).toContain(
        "cross_order_correlation_mismatch",
      );
      expect(report.rejectionCodes).toContain("pax_source_refund_mismatch");

      // Positive control 1: different order uses a distinct providerRefundRef_sha12
      const distinctRefBundle = buildSyntheticBundle();
      distinctRefBundle.refundRecord = stageRefund;
      distinctRefBundle.scenarios[3]!.steps = [
        makeSucceededRefundStep("stage-refund-order-r"),
      ];
      expect(
        evaluateSrLiveFinanceEvidence(distinctRefBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Positive control 2: same-order replay with identical providerRefundRef_sha12
      const sameOrderReplay = buildSyntheticBundle();
      sameOrderReplay.refundRecord = stageRefund;
      const rClone = structuredClone(sameOrderReplay.scenarios[0]!);
      rClone.scenario = "duplicate_callback";
      rClone.callbackDelivery.replayCount = 2;
      rClone.steps = [makeSucceededRefundStep()];
      sameOrderReplay.scenarios = [
        sameOrderReplay.scenarios[0]!,
        sameOrderReplay.scenarios[1]!,
        sameOrderReplay.scenarios[2]!,
        rClone,
      ];
      expect(
        evaluateSrLiveFinanceEvidence(sameOrderReplay, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });
  });

  describe("AS. Round-8 Finding 3 — Missing RtnCode vs transport unknown on capture and readback", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const makeTimeoutBaseCall = (t: PaymentScenarioReceipt) => ({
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
    });

    const makeQueryTradeCall = (
      t: PaymentScenarioReceipt,
      overrides: Record<string, unknown> = {},
    ) => ({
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
        merchantTradeNo_sha12: t.paymentOutcome.merchantTradeNo_sha12,
        tradeNo_sha12: t.paymentOutcome.tradeNo_sha12,
        tradeStatus: "1",
      },
      error: null,
      ...overrides,
    });

    it("rejects verified {TradeStatus:2} (rtnCode=null) readback and verified {} initial capture claimed as unknown while accepting card_declined", async () => {
      const now = () => new Date();
      const records: EcpayCallRecord[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: { TradeStatus: 2 },
          timestamp: Math.floor(now().getTime() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);
      let realReadbackMoney;
      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "08_capture_with_card_id",
          }),
        });
        realReadbackMoney = await provider.readCapture(
          `pax:capture:${TIMEOUT_ORDER_ID}`,
        );
      } finally {
        vi.restoreAllMocks();
      }
      expect(realReadbackMoney).toEqual({ status: "unknown" });
      expect(records[0]!.httpStatus).toBe(200);
      expect(records[0]!.transCode).toBe(1);
      expect(records[0]!.responseVerified).toBe(true);
      expect(records[0]!.rtnCode).toBeNull();
      expect(records[0]!.fields.tradeStatus).toBe("2");
      const disp = captureDisposition(PAX_STAGE_CAPTURE_POLICY, {
        result: realReadbackMoney,
        attemptCount: 1,
        readbackCount: 1,
        now: new Date(0),
      });
      expect(disp.status).toBe("failed");
      expect(disp.nextOperation).toBe("readback");
      expect(disp.error).toBe("unknown");

      // Counterexample 1: verified rtnCode=null, tradeStatus="2" cannot claim resolved_captured_via_readback
      // or resolved_failed_via_readback; as unresolved_readback_pending it is unambiguously unknown.
      const ce1 = buildSyntheticBundle();
      const t1 = ce1.scenarios[2]!;
      t1.timeoutResolution = "resolved_captured_via_readback";
      t1.paymentOutcome.status = "completed";
      t1.paymentOutcome.errorCode = null;
      t1.paymentOutcome.readbackCount = 1;
      t1.paymentOutcome.nextOperation = null;
      t1.paymentOutcome.tradeNo_sha12 = syntheticDigest12("trade:r8-ce1");
      t1.paymentOutcome.providerCaptureRef_sha12 =
        syntheticDigest12("capture:r8-ce1");
      t1.dualLedger.chargeRecord.status = "captured";
      t1.dualLedger.chargeRecord.idempotencyOutcome = "completed";
      t1.dualLedger.chargeRecord.providerCaptureRef_sha12 =
        t1.paymentOutcome.providerCaptureRef_sha12;
      t1.dualLedger.billingPayment.status = "captured";
      t1.dualLedger.billingPayment.providerPaymentRef_sha12 =
        t1.paymentOutcome.providerCaptureRef_sha12;
      t1.dualLedger.electronicReceipt.verified = true;
      t1.dualLedger.electronicReceipt.receiptHtmlContainsMaskedCard = true;
      t1.dualLedger.electronicReceipt.receiptPdfMagicHeader = "%PDF-1.7";
      t1.calls = [
        makeTimeoutBaseCall(t1),
        makeQueryTradeCall(t1, {
          rtnCode: null,
          fields: {
            merchantTradeNo_sha12: t1.paymentOutcome.merchantTradeNo_sha12,
            tradeStatus: "2",
          },
        }),
      ];
      const ce1Report = evaluateSrLiveFinanceEvidence(ce1, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(ce1Report.offlineCorrelationPassed).toBe(false);
      expect(ce1Report.rejectionCodes).toContain("pax_source_call_mismatch");

      const ambiguousNullRtn = buildSyntheticBundle();
      const ta = ambiguousNullRtn.scenarios[2]!;
      ta.paymentOutcome.readbackCount = 1;
      ta.calls = [
        makeTimeoutBaseCall(ta),
        makeQueryTradeCall(ta, {
          rtnCode: null,
          fields: {
            merchantTradeNo_sha12: ta.paymentOutcome.merchantTradeNo_sha12,
            tradeStatus: "2",
          },
        }),
      ];
      const ambiguousNullRtnReport = evaluateSrLiveFinanceEvidence(
        ambiguousNullRtn,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(ambiguousNullRtnReport.offlineCorrelationPassed).toBe(true);
      expect(ambiguousNullRtnReport.missingEvidence).not.toContain(
        "capture_readback_trade_status_source_unrecorded_by_masker",
      );

      // Counterexample 1b: verified rtnCode=null, tradeStatus="2" claimed as resolved_failed_via_readback is rejected
      const pos1 = buildSyntheticBundle();
      const tp = pos1.scenarios[2]!;
      tp.timeoutResolution = "resolved_failed_via_readback";
      tp.paymentOutcome.status = "failed";
      tp.paymentOutcome.errorCode = "card_declined";
      tp.paymentOutcome.readbackCount = 1;
      tp.paymentOutcome.nextOperation = null;
      tp.paymentOutcome.tradeNo_sha12 = null;
      tp.paymentOutcome.providerCaptureRef_sha12 = null;
      tp.dualLedger.chargeRecord.status = "manual_recovery";
      tp.dualLedger.chargeRecord.idempotencyOutcome = "failed";
      tp.dualLedger.chargeRecord.providerCaptureRef_sha12 = null;
      tp.dualLedger.billingPayment.status = "manual_recovery";
      tp.dualLedger.billingPayment.providerPaymentRef_sha12 = null;
      tp.dualLedger.electronicReceipt = {
        verified: false,
        orderId: tp.productOrder.orderId,
      };
      tp.calls = [
        makeTimeoutBaseCall(tp),
        makeQueryTradeCall(tp, {
          rtnCode: null,
          fields: {
            merchantTradeNo_sha12: tp.paymentOutcome.merchantTradeNo_sha12,
            tradeStatus: "2",
          },
        }),
      ];
      const pos1Report = evaluateSrLiveFinanceEvidence(pos1, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(pos1Report.offlineCorrelationPassed).toBe(false);
      expect(pos1Report.rejectionCodes).toContain("pax_source_call_mismatch");

      // Positive control 2: verified empty {} initial capture (rtnCode=null) is indeterminate timeout unknown
      const ce2 = buildSyntheticBundle();
      ce2.scenarios[2]!.calls = [
        {
          step: "08_capture_with_card_id",
          endpoint: "/Merchant/CreatePaymentWithCardID",
          host: new URL(ECPAY_STAGE_BASE_URL).host,
          startedAt: "2026-12-13T00:00:00.000Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: null,
          rtnMsg: null,
          responseVerified: true,
          fields: {},
          error: null,
        },
      ];
      const ce2Report = evaluateSrLiveFinanceEvidence(ce2, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(ce2Report.offlineCorrelationPassed).toBe(true);

      // Counterexample 2: verified empty {} initial capture (rtnCode=null) claimed as declined card_declined is rejected
      const pos2 = buildSyntheticBundle();
      pos2.scenarios[1]!.calls = [
        {
          step: "08_capture_with_card_id",
          endpoint: "/Merchant/CreatePaymentWithCardID",
          host: new URL(ECPAY_STAGE_BASE_URL).host,
          startedAt: "2026-12-13T00:00:00.000Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: null,
          rtnMsg: null,
          responseVerified: true,
          fields: {},
          error: null,
        },
      ];
      const pos2Report = evaluateSrLiveFinanceEvidence(pos2, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(pos2Report.offlineCorrelationPassed).toBe(false);
      expect(pos2Report.rejectionCodes).toContain("pax_source_call_mismatch");
    });
  });

  describe("AT. Round-8 Finding 4 — Binding failures and Prod data cannot coexist with Stage success", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const makeStep01 = () => ({
      name: "01_create_binding_session",
      status: "passed" as const,
      startedAt: "2026-12-13T00:00:00.000Z",
      finishedAt: "2026-12-13T00:00:00.100Z",
      outcome: {
        controllerEndpoint:
          "GET /api/passenger-app/payment-methods?binding_session=1",
        httpStatus: 200,
        provider: "ecpay",
        serverType: "Stage",
        sandbox: true,
        merchantToken_present: true,
      },
      error: null,
    });

    const makeStep05 = () => ({
      name: "05_create_bind_card",
      status: "passed" as const,
      startedAt: "2026-12-13T00:00:00.200Z",
      finishedAt: "2026-12-13T00:00:00.300Z",
      outcome: {
        controllerEndpoint: "POST /api/passenger-app/payment-methods",
        httpStatus: 201,
        status: "action_required",
        operationKey_present: true,
        threeDUrl_host: "cc-stage.ecpay.com.tw",
        db_bind_journal_outcome: "action_required",
        db_psp_tokens_count_before_3ds: 0,
      },
      error: null,
    });

    const makeStep06 = () => ({
      name: "06_three_d_verification",
      status: "passed" as const,
      startedAt: "2026-12-13T00:00:01.000Z",
      finishedAt: "2026-12-13T00:00:02.000Z",
      outcome: {
        merchantTradeNo_sha12: syntheticDigest12("binding-mtn-06"),
        tradeNo_sha12: syntheticDigest12("binding-trade-06"),
        merchantMemberId_sha12: syntheticDigest12("member-a"),
        merchantMemberId_matches: true,
        controllerEndpoint:
          "POST /api/passenger-app/payment-methods/ecpay/order-result",
        controllerHttpStatus: 200,
        bindStatus: "completed",
        paymentMethodId: PRIMARY_METHOD_ID,
        card_last4: "2222",
        cardType: "VISA",
        isDefault: true,
      },
      error: null,
    });

    const makeStep07 = (s: PaymentScenarioReceipt) => ({
      name: "07_bound_card_masked",
      status: "passed" as const,
      startedAt: "2026-12-13T00:00:02.000Z",
      finishedAt: "2026-12-13T00:00:03.000Z",
      outcome: {
        paymentMethodId: s.productOrder.paymentMethodId,
        card_last4: "2222",
        cardType: "VISA",
        isDefault: true,
        last4_matches_test_card: true,
        cipher_roundtrip: true,
        bindingCallbackReplayIdempotent: true,
        pspTokensRowCountAfterReplay: 1,
      },
      error: null,
    });

    const makeCaptureCall = (s: PaymentScenarioReceipt) => ({
      step: "08_capture_with_card_id",
      endpoint: "/Merchant/CreatePaymentWithCardID",
      host: new URL(ECPAY_STAGE_BASE_URL).host,
      startedAt: "2026-12-13T00:00:04.000Z",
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
        totalAmount: "85",
      },
      error: null,
    });

    it("aligns with real EcpayPaymentProvider.createBindingSession throwing and bind returning failed on RtnCode=10100001", async () => {
      const now = () => new Date();
      const records: EcpayCallRecord[] = [];
      let currentStep = "01_create_binding_session";
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: { RtnCode: 10100001, RtnMsg: "Unavailable" },
          timestamp: Math.floor(now().getTime() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => currentStep,
          }),
        });
        await expect(
          provider.createBindingSession("pax-passenger-001", {
            email: "synthetic@example.invalid",
            idempotencyKey: "pax:bind:001",
          }),
        ).rejects.toThrow();

        currentStep = "04_get_bind_card_pay_token";
        const bindRes = await provider.bind("pay-token-001", "pax:bind:001", {
          passengerId: "pax-passenger-001",
        });
        expect(bindRes.status).toBe("failed");
      } finally {
        vi.restoreAllMocks();
      }
      expect(records).toHaveLength(2);
      expect(records[0]!.rtnCode).toBe(10100001);
      expect(records[1]!.rtnCode).toBe(10100001);
    });

    it("rejects failed 01/04 binding calls, Prod frameHost/wrong card_last4 in 03, and failed 04 while allowing SDK/Stage hosts and 06 cancel failure", () => {
      const baseBundle = () => {
        const b = buildSyntheticBundle();
        const s = b.scenarios[0]!;
        s.environment = {
          merchantMemberId_sha12: syntheticDigest12("member-a"),
        };
        s.steps = [makeStep01(), makeStep05(), makeStep06(), makeStep07(s)];
        s.calls = [makeCaptureCall(s)];
        return b;
      };

      // Counterexample 1 & 2: failed Stage GetTokenbyBindingCard or CreateBindCard before capture
      for (const badCall of [
        {
          step: "01_create_binding_session",
          endpoint: "/Merchant/GetTokenbyBindingCard",
        },
        {
          step: "04_get_bind_card_pay_token",
          endpoint: "/Merchant/CreateBindCard",
        },
      ] as const) {
        const b = baseBundle();
        const s = b.scenarios[0]!;
        s.calls = [
          {
            step: badCall.step,
            endpoint: badCall.endpoint,
            host: new URL(ECPAY_STAGE_BASE_URL).host,
            startedAt: "2026-12-13T00:00:00.000Z",
            durationMs: 10,
            httpStatus: 200,
            transCode: 1,
            transMsg: null,
            rtnCode: 10100001,
            rtnMsg: null,
            responseVerified: true,
            fields: {},
            error: null,
          },
          makeCaptureCall(s),
        ];
        const report = evaluateSrLiveFinanceEvidence(b, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(report.offlineCorrelationPassed).toBe(false);
        expect(report.rejectionCodes).toContain("pax_source_call_mismatch");
      }

      // Counterexample 3: 03_enter_stage_card_in_ecpay_iframe with Prod frameHost
      const prodFrameBundle = baseBundle();
      prodFrameBundle.scenarios[0]!.steps = [
        ...prodFrameBundle.scenarios[0]!.steps!,
        {
          name: "03_enter_stage_card_in_ecpay_iframe",
          status: "passed",
          startedAt: "2026-12-13T00:00:00.120Z",
          finishedAt: "2026-12-13T00:00:00.150Z",
          outcome: {
            frameHost: new URL(ECPAY_PROD_BASE_URL).host,
            card_last4: "2222",
          },
          error: null,
        },
      ];
      const prodFrameReport = evaluateSrLiveFinanceEvidence(prodFrameBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(prodFrameReport.offlineCorrelationPassed).toBe(false);
      expect(prodFrameReport.rejectionCodes).toContain(
        "production_or_non_isolated_environment_rejected",
      );

      // Counterexample 4: 03_enter_stage_card_in_ecpay_iframe with card_last4="9999"
      const wrongLast4Bundle = baseBundle();
      wrongLast4Bundle.scenarios[0]!.steps = [
        ...wrongLast4Bundle.scenarios[0]!.steps!,
        {
          name: "03_enter_stage_card_in_ecpay_iframe",
          status: "passed",
          startedAt: "2026-12-13T00:00:00.120Z",
          finishedAt: "2026-12-13T00:00:00.150Z",
          outcome: {
            frameHost: new URL(ECPAY_STAGE_BASE_URL).host,
            card_last4: "9999",
          },
          error: null,
        },
      ];
      const wrongLast4Report = evaluateSrLiveFinanceEvidence(wrongLast4Bundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(wrongLast4Report.offlineCorrelationPassed).toBe(false);
      expect(wrongLast4Report.rejectionCodes).toContain(
        "payment_method_card_last4_mismatch",
      );

      // Counterexample 5: 04_get_bind_card_pay_token failed / accepted=false / payToken_length=0
      const failedStep04 = baseBundle();
      failedStep04.scenarios[0]!.steps = [
        ...failedStep04.scenarios[0]!.steps!,
        {
          name: "04_get_bind_card_pay_token",
          status: "failed",
          startedAt: "2026-12-13T00:00:00.160Z",
          finishedAt: "2026-12-13T00:00:00.190Z",
          outcome: {
            accepted: false,
            payToken_length: 0,
          },
          error: "ecpay_pay_token_not_accepted",
        },
      ];
      const failedStep04Report = evaluateSrLiveFinanceEvidence(failedStep04, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(failedStep04Report.offlineCorrelationPassed).toBe(false);
      expect(failedStep04Report.rejectionCodes).toContain(
        "pax_source_step_mismatch",
      );

      // Positive controls: SDK main frame (127.0.0.1:43210) AND Stage iframe host,
      // CreateBindCard in step 04, and Stage 06 DoAction cancel failure preserved
      for (const frameHost of [
        "127.0.0.1:43210",
        new URL(ECPAY_STAGE_BASE_URL).host,
      ]) {
        const validBundle = buildSyntheticBundle();
        const vs = validBundle.scenarios[0]!;
        vs.environment = {
          merchantMemberId_sha12: syntheticDigest12("member-a"),
        };
        vs.steps = [
          makeStep01(),
          {
            name: "02_mount_web_js_sdk",
            status: "passed",
            startedAt: "2026-12-13T00:00:00.110Z",
            finishedAt: "2026-12-13T00:00:00.120Z",
            outcome: { mount: "ready" },
            error: null,
          },
          {
            name: "03_enter_stage_card_in_ecpay_iframe",
            status: "passed",
            startedAt: "2026-12-13T00:00:00.130Z",
            finishedAt: "2026-12-13T00:00:00.150Z",
            outcome: { frameHost, card_last4: "2222" },
            error: null,
          },
          {
            name: "04_get_bind_card_pay_token",
            status: "passed",
            startedAt: "2026-12-13T00:00:00.160Z",
            finishedAt: "2026-12-13T00:00:00.190Z",
            outcome: {
              accepted: true,
              payToken_length: 64,
              rtnCode: null,
              sdkError: null,
            },
            error: null,
          },
          makeStep05(),
          makeStep06(),
          makeStep07(vs),
        ];
        vs.calls = [
          {
            step: "01_create_binding_session",
            endpoint: "/Merchant/GetTokenbyBindingCard",
            host: new URL(ECPAY_STAGE_BASE_URL).host,
            startedAt: "2026-12-13T00:00:00.050Z",
            durationMs: 10,
            httpStatus: 200,
            transCode: 1,
            transMsg: null,
            rtnCode: 1,
            rtnMsg: null,
            responseVerified: true,
            fields: { merchantToken_present: true },
            error: null,
          },
          {
            step: "04_get_bind_card_pay_token",
            endpoint: "/Merchant/CreateBindCard",
            host: new URL(ECPAY_STAGE_BASE_URL).host,
            startedAt: "2026-12-13T00:00:00.180Z",
            durationMs: 10,
            httpStatus: 200,
            transCode: 1,
            transMsg: null,
            rtnCode: 1,
            rtnMsg: null,
            responseVerified: true,
            fields: { threeDUrl_present: true },
            error: null,
          },
          {
            step: "06_three_d_verification",
            endpoint: "/1.0.0/Credit/DoAction",
            host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
            startedAt: "2026-12-13T00:00:01.500Z",
            durationMs: 10,
            httpStatus: 200,
            transCode: 1,
            transMsg: null,
            rtnCode: 10100001,
            rtnMsg: null,
            responseVerified: true,
            fields: {},
            error: null,
          },
          {
            step: "06_three_d_verification",
            endpoint: "/1.0.0/CreditDetail/QueryTrade",
            host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
            startedAt: "2026-12-13T00:00:01.600Z",
            durationMs: 10,
            httpStatus: 200,
            transCode: 1,
            transMsg: null,
            rtnCode: 1,
            rtnMsg: null,
            responseVerified: true,
            fields: { status: "CANCELLED" },
            error: null,
          },
          makeCaptureCall(vs),
        ];
        const validReport = evaluateSrLiveFinanceEvidence(validBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(validReport.offlineCorrelationPassed).toBe(true);
        expect(validReport.liveAcceptancePassed).toBe(false);
      }
    });
  });

  describe("AU. Round-8 Finding 5 — Same paymentMethodId cannot swap bindCardId_sha12", () => {
    const makeStep07 = (
      s: PaymentScenarioReceipt,
      bindCardId_sha12: string,
    ) => ({
      name: "07_bound_card_masked",
      status: "passed" as const,
      startedAt: "2026-12-13T00:00:02.000Z",
      finishedAt: "2026-12-13T00:00:03.000Z",
      outcome: {
        paymentMethodId: s.productOrder.paymentMethodId,
        card_last4: "2222",
        cardType: "VISA",
        isDefault: true,
        last4_matches_test_card: true,
        cipher_roundtrip: true,
        bindingCallbackReplayIdempotent: true,
        pspTokensRowCountAfterReplay: 1,
        bindCardId_sha12,
      },
      error: null,
    });

    it("rejects swapping bindCardId_sha12 across scenarios or between 07 and 10 while preserving consistent and omitted controls", () => {
      // Counterexample 1: s (bindA) vs duplicate_callback clone r (bindB)
      const crossScenarioSwap = buildSyntheticBundle();
      const s = crossScenarioSwap.scenarios[0]!;
      s.steps = [makeStep07(s, digest12("bindA"))];
      const rClone = structuredClone(s);
      rClone.scenario = "duplicate_callback";
      rClone.callbackDelivery.replayCount = 2;
      (rClone.steps![0]!.outcome as Record<string, unknown>).bindCardId_sha12 =
        digest12("bindB");
      crossScenarioSwap.scenarios = [
        crossScenarioSwap.scenarios[0]!,
        crossScenarioSwap.scenarios[1]!,
        crossScenarioSwap.scenarios[2]!,
        rClone,
      ];

      const crossReport = evaluateSrLiveFinanceEvidence(crossScenarioSwap, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(crossReport.offlineCorrelationPassed).toBe(false);
      expect(crossReport.liveAcceptancePassed).toBe(false);
      expect(crossReport.rejectionCodes).toContain(
        "payment_method_bind_card_mismatch",
      );

      // Counterexample 2: within s, 07 has bindA and 10_unbind_stage_card has bindB
      const intraScenarioSwap = buildSyntheticBundle();
      const si = intraScenarioSwap.scenarios[0]!;
      si.steps = [
        makeStep07(si, digest12("bindA")),
        {
          name: "10_unbind_stage_card",
          status: "passed",
          startedAt: "2026-12-13T00:00:03.000Z",
          finishedAt: "2026-12-13T00:00:04.000Z",
          outcome: {
            unbound: true,
            bindCardId_sha12: digest12("bindB"),
          },
          error: null,
        },
      ];
      const intraReport = evaluateSrLiveFinanceEvidence(intraScenarioSwap, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(intraReport.offlineCorrelationPassed).toBe(false);
      expect(intraReport.rejectionCodes).toContain(
        "payment_method_bind_card_mismatch",
      );

      // Positive control 1: consistent bindA across 07, 10, and duplicate_callback replay
      const consistentBundle = structuredClone(intraScenarioSwap);
      (
        consistentBundle.scenarios[0]!.steps![1]!.outcome as Record<
          string,
          unknown
        >
      ).bindCardId_sha12 = digest12("bindA");
      const rConsistent = structuredClone(consistentBundle.scenarios[0]!);
      rConsistent.scenario = "duplicate_callback";
      rConsistent.callbackDelivery.replayCount = 2;
      consistentBundle.scenarios = [
        consistentBundle.scenarios[0]!,
        consistentBundle.scenarios[1]!,
        consistentBundle.scenarios[2]!,
        rConsistent,
      ];
      expect(
        evaluateSrLiveFinanceEvidence(consistentBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Positive control 2: s attaches bindA while r omits steps/bindCardId_sha12
      const omittedInR = buildSyntheticBundle();
      omittedInR.scenarios[0]!.steps = [
        makeStep07(omittedInR.scenarios[0]!, digest12("bindA")),
      ];
      expect(
        evaluateSrLiveFinanceEvidence(omittedInR, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });
  });

  describe("AV. Round-9 Finding 1 — Missing 09 calls with refund summary, REFUND_FAILED closeStatus, and same-order providerRefundRef_sha12 uniqueness", () => {
    const makeCaptureCall = (s: PaymentScenarioReceipt) => ({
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
        totalAmount: "85",
      },
      error: null,
    });

    const makeSucceededRefundStep = (refLabel = "stage-refund-001") => ({
      name: "09_refund_attempt",
      status: "passed" as const,
      startedAt: "2026-12-13T00:00:01.000Z",
      finishedAt: "2026-12-13T00:00:02.000Z",
      outcome: {
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 201,
        refundReplayHttpStatus: 201,
        dbChargeStatusAfterRefund: "refunded",
        dbBillingStatusAfterRefund: "refunded",
        dbRefundJournalOutcome: "completed",
        providerRefundRef_sha12: syntheticDigest12(refLabel),
        errorCode: null,
      },
      error: null,
    });

    const makeValid09CallsBundle = () => {
      const b = buildSyntheticBundle();
      const s = b.scenarios[0]!;
      s.refund = {
        classification: "stage_refund_succeeded_via_product_controller",
        controllerHttpStatus: 201,
        postRefundDbStatus: "refunded",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        queryTradeHttp: 200,
        queryTradeRtnCode: 1,
        queryTradeCloseStatus: "1",
        doActionAttempted: true,
        doActionHttp: 200,
        doActionRtnCode: 1,
      };
      s.steps = [makeSucceededRefundStep()];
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
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: s.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: s.paymentOutcome.tradeNo_sha12,
            closeStatus: "1",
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
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: s.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: s.paymentOutcome.tradeNo_sha12,
          },
          error: null,
        },
      ];
      return b;
    };

    const stageRefund: RefundRecordEvidence = {
      candidateSha: CURRENT_CANDIDATE_SHA,
      orderId: PRIMARY_ORDER_ID,
      paymentId: PRIMARY_PAYMENT_ID,
      controllerEndpoint:
        "POST /api/passenger-app/platform/rides/:orderId/refund",
      refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
      controllerHttpStatus: 201,
      refundReplayHttpStatus: 201,
      dbChargeStatusAfterRefund: "refunded",
      dbBillingStatusAfterRefund: "refunded",
      dbRefundJournalOutcome: "completed",
      providerRefundRef_sha12: syntheticDigest12("stage-refund-001"),
      errorCode: null,
      classification: "stage_refund_succeeded_via_product_controller",
    };

    it("rejects attached calls missing 09_refund_attempt calls, REFUND_FAILED closeStatus, and conflicting same-order providerRefundRef_sha12", () => {
      // Counterexample 1: slice calls to capture-only while refund summary still claims 201/queryTradeHttp=200/doActionHttp=200
      const slicedCalls = makeValid09CallsBundle();
      slicedCalls.scenarios[0]!.calls = slicedCalls.scenarios[0]!.calls!.slice(
        0,
        1,
      );
      const ce1Report = evaluateSrLiveFinanceEvidence(slicedCalls, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(ce1Report.offlineCorrelationPassed).toBe(false);
      expect(ce1Report.liveAcceptancePassed).toBe(false);
      expect(ce1Report.rejectionCodes).toContain("pax_source_call_mismatch");
      expect(ce1Report.rejectionCodes).toContain("pax_source_refund_mismatch");

      // Counterexample 2: sliced calls + queryTradeCloseStatus="REFUND_FAILED"
      const slicedRefundFailed = makeValid09CallsBundle();
      slicedRefundFailed.scenarios[0]!.calls =
        slicedRefundFailed.scenarios[0]!.calls!.slice(0, 1);
      slicedRefundFailed.scenarios[0]!.refund!.queryTradeCloseStatus =
        "REFUND_FAILED";
      const ce2Report = evaluateSrLiveFinanceEvidence(slicedRefundFailed, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(ce2Report.offlineCorrelationPassed).toBe(false);
      expect(ce2Report.rejectionCodes).toContain(
        "stage_refund_contract_violation",
      );
      expect(ce2Report.rejectionCodes).toContain("pax_source_call_mismatch");

      // Counterexample 3: omitted calls with failed queryTradeRtnCode=10100001 claiming succeeded refund is provably contradictory;
      // whereas queryTradeCloseStatus="REFUND_FAILED" + doActionAttempted=true + queryTradeRtnCode=1 preserves RtnValue.close_data ambiguity with missingEvidence
      const omittedCallsBadQueryRtn = makeValid09CallsBundle();
      delete omittedCallsBadQueryRtn.scenarios[0]!.calls;
      omittedCallsBadQueryRtn.scenarios[0]!.refund!.queryTradeRtnCode = 10100001;
      const ce3Report = evaluateSrLiveFinanceEvidence(omittedCallsBadQueryRtn, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(ce3Report.offlineCorrelationPassed).toBe(false);
      expect(ce3Report.rejectionCodes).toContain(
        "stage_refund_contract_violation",
      );

      const omittedCallsMaskedRefundFailed = makeValid09CallsBundle();
      delete omittedCallsMaskedRefundFailed.scenarios[0]!.calls;
      omittedCallsMaskedRefundFailed.scenarios[0]!.refund!.queryTradeCloseStatus =
        "REFUND_FAILED";
      const ce3Ambig = evaluateSrLiveFinanceEvidence(
        omittedCallsMaskedRefundFailed,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(ce3Ambig.offlineCorrelationPassed).toBe(true);
      expect(ce3Ambig.missingEvidence).toContain(
        "refund_query_trade_lifecycle_unrecorded_by_masker",
      );

      // Counterexample 4: same-order chargeRecord.providerRefundRef_sha12 != bundle.refundRecord (with and without step 09)
      for (const includeStep09 of [false, true]) {
        const otherRefundRefBundle = buildSyntheticBundle();
        otherRefundRefBundle.refundRecord = stageRefund;
        const s = otherRefundRefBundle.scenarios[0]!;
        s.dualLedger.chargeRecord.status = "refunded";
        s.dualLedger.billingPayment.status = "refunded";
        (
          s.dualLedger.chargeRecord as Record<string, unknown>
        ).providerRefundRef_sha12 = digest12("other-refund");
        if (includeStep09) {
          s.steps = [makeSucceededRefundStep()];
        }
        const ce4Report = evaluateSrLiveFinanceEvidence(otherRefundRefBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(ce4Report.offlineCorrelationPassed).toBe(false);
        expect(ce4Report.liveAcceptancePassed).toBe(false);
        expect(ce4Report.rejectionCodes).toContain(
          "pax_source_refund_mismatch",
        );
      }

      // Counterexample 5: conflicting providerRefundRef_sha12 between s and same-order duplicate_callback replay
      const replayConflict = buildSyntheticBundle();
      replayConflict.refundRecord = stageRefund;
      replayConflict.scenarios[0]!.steps = [makeSucceededRefundStep()];
      const rDup = structuredClone(replayConflict.scenarios[0]!);
      rDup.scenario = "duplicate_callback";
      rDup.callbackDelivery.replayCount = 2;
      rDup.steps = [makeSucceededRefundStep("other-replay-refund")];
      replayConflict.scenarios = [
        replayConflict.scenarios[0]!,
        replayConflict.scenarios[1]!,
        replayConflict.scenarios[2]!,
        rDup,
      ];
      const ce5Report = evaluateSrLiveFinanceEvidence(replayConflict, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(ce5Report.offlineCorrelationPassed).toBe(false);
      expect(ce5Report.rejectionCodes).toContain(
        "conflicting_terminal_state_for_same_key",
      );
      expect(ce5Report.rejectionCodes).toContain(
        "ledger_provider_ref_mismatch",
      );

      // Positive control 1: omitted calls on valid refund summary + step 09
      const omittedCallsValid = makeValid09CallsBundle();
      delete omittedCallsValid.scenarios[0]!.calls;
      expect(
        evaluateSrLiveFinanceEvidence(omittedCallsValid, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Positive control 2: pre-PSP 503 payment_provider_unavailable with 09 calls absent (and 06b cancel call preserved)
      const prePsp503 = buildSyntheticBundle();
      const s503 = prePsp503.scenarios[0]!;
      s503.refund = {
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 503,
        postRefundDbStatus: "captured",
        doActionAttempted: false,
        doActionHttp: null,
        doActionRtnCode: null,
        queryTradeHttp: null,
        queryTradeRtnCode: null,
        queryTradeCloseStatus: null,
        queryTradeTradeStatus: null,
      };
      s503.steps = [
        {
          name: "09_refund_attempt",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:01.100Z",
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/platform/rides/:orderId/refund",
            controllerHttpStatus: 503,
            refundReplayHttpStatus: null,
            dbChargeStatusAfterRefund: "captured",
            dbBillingStatusAfterRefund: "captured",
            dbRefundJournalOutcome: null,
            providerRefundRef_sha12: null,
            errorCode: "payment_provider_unavailable",
          },
          error: null,
        },
      ];
      s503.calls = [
        {
          step: "06_three_d_verification",
          endpoint: "/1.0.0/Credit/DoAction",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: "2026-12-13T00:00:00.000Z",
          durationMs: 5,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: syntheticDigest12("binding-mtn-06b"),
            tradeNo_sha12: syntheticDigest12("binding-trade-06b"),
            totalAmount: "5",
          },
          error: null,
        },
        makeCaptureCall(s503),
      ];
      expect(
        evaluateSrLiveFinanceEvidence(prePsp503, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Positive control 3: consistent providerRefundRef_sha12 across refundRecord, dualLedger, and same-order replay
      const consistentRef = buildSyntheticBundle();
      consistentRef.refundRecord = stageRefund;
      const sc = consistentRef.scenarios[0]!;
      sc.dualLedger.chargeRecord.status = "refunded";
      sc.dualLedger.billingPayment.status = "refunded";
      (
        sc.dualLedger.chargeRecord as Record<string, unknown>
      ).providerRefundRef_sha12 = stageRefund.providerRefundRef_sha12;
      (
        sc.dualLedger.billingPayment as Record<string, unknown>
      ).providerRefundRef_sha12 = stageRefund.providerRefundRef_sha12;
      sc.steps = [makeSucceededRefundStep()];
      const rConsistent = structuredClone(sc);
      rConsistent.scenario = "duplicate_callback";
      rConsistent.callbackDelivery.replayCount = 2;
      consistentRef.scenarios = [
        sc,
        consistentRef.scenarios[1]!,
        consistentRef.scenarios[2]!,
        rConsistent,
      ];
      expect(
        evaluateSrLiveFinanceEvidence(consistentRef, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });
  });

  describe("AW. Round-9 Finding 2 — Refund QueryTrade amount gating, RtnValue Refunded shape, and recorder-omission limitations", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runRecordedRefund = async (
      queryResponse: Record<string, unknown>,
    ) => {
      const mtn = deriveEcpayMerchantTradeNo(`pax:capture:${PRIMARY_ORDER_ID}`);
      const tradeNo = "2610241000009999";
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const ts = Math.floor(now().getTime() / 1000);
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: queryResponse,
          timestamp: ts,
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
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
        return { result, records, tradeNo };
      } finally {
        vi.restoreAllMocks();
      }
    };

    const makeCaptureCall = (s: PaymentScenarioReceipt) => ({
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
        totalAmount: "85",
      },
      error: null,
    });

    it("accepts honest unknown for CloseStatus=REFUNDED without amount, enforces TotalAmount=85 for definitive completed, and handles RtnValue Refunded with explicit masker limitations", async () => {
      // Case 1: { RtnCode: 1, CloseStatus: "REFUNDED" } without amount -> provider returns unknown
      const c1 = await runRecordedRefund({
        RtnCode: 1,
        CloseStatus: "REFUNDED",
      });
      expect(c1.result).toEqual({ status: "unknown" });

      const honestUnknownBundle = buildSyntheticBundle();
      const s1 = honestUnknownBundle.scenarios[0]!;
      s1.paymentOutcome.tradeNo_sha12 = digest12(c1.tradeNo);
      s1.refund = {
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 503,
        postRefundDbStatus: "captured",
        queryTradeHttp: c1.records[0]!.httpStatus,
        queryTradeRtnCode: c1.records[0]!.rtnCode,
        queryTradeCloseStatus: "REFUNDED",
        doActionAttempted: false,
        doActionHttp: null,
        doActionRtnCode: null,
      };
      s1.steps = [
        {
          name: "09_refund_attempt",
          status: "passed",
          startedAt: c1.records[0]!.startedAt,
          finishedAt: recordsFinishIso(c1.records),
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/platform/rides/:orderId/refund",
            controllerHttpStatus: 503,
            refundReplayHttpStatus: null,
            dbChargeStatusAfterRefund: "captured",
            dbBillingStatusAfterRefund: "captured",
            dbRefundJournalOutcome: "unknown",
            providerRefundRef_sha12: null,
            errorCode: "payment_processing_pending",
          },
          error: null,
        },
      ];
      s1.calls = [
        makeCaptureCall(s1),
        ...(c1.records as unknown as Record<string, unknown>[]),
      ];
      const unknownReport = evaluateSrLiveFinanceEvidence(honestUnknownBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(unknownReport.offlineCorrelationPassed).toBe(true);
      expect(unknownReport.liveAcceptancePassed).toBe(false);
      expect(unknownReport.missingEvidence).not.toContain(
        "refund_query_trade_amount_unrecorded_by_masker",
      );
      expect(unknownReport.missingEvidence).not.toContain(
        "refund_query_trade_refund_status_unrecorded_by_masker",
      );

      // Counterexample: contradictory 409 + pending error / unknown journal or pre-PSP 503 on CloseStatus=REFUNDED is rejected
      const bad409Mismatch = structuredClone(honestUnknownBundle);
      bad409Mismatch.scenarios[0]!.refund!.controllerHttpStatus = 409;
      (
        bad409Mismatch.scenarios[0]!.steps![0]!.outcome as Record<
          string,
          unknown
        >
      ).controllerHttpStatus = 409;
      const bad409Report = evaluateSrLiveFinanceEvidence(bad409Mismatch, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(bad409Report.offlineCorrelationPassed).toBe(false);
      expect(bad409Report.rejectionCodes).toContain("pax_source_call_mismatch");

      const badPrePsp503 = structuredClone(honestUnknownBundle);
      badPrePsp503.scenarios[0]!.steps![0]!.outcome = {
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 503,
        refundReplayHttpStatus: null,
        dbChargeStatusAfterRefund: "captured",
        dbBillingStatusAfterRefund: "captured",
        dbRefundJournalOutcome: null,
        providerRefundRef_sha12: null,
        errorCode: "payment_provider_unavailable",
      };
      expect(
        evaluateSrLiveFinanceEvidence(badPrePsp503, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(false);

      // Case 2: { RtnCode: 1, CloseStatus: "REFUNDED", TotalAmount: 85 } -> completed passes with masker limitations recorded, contradictory combinations rejected
      const c2 = await runRecordedRefund({
        RtnCode: 1,
        CloseStatus: "REFUNDED",
        TotalAmount: 85,
      });
      expect(c2.result.status).toBe("completed");
      const c2Ref =
        c2.result.status === "completed"
          ? digest12(c2.result.providerRef)
          : null;
      const c2CompletedBundle = buildSyntheticBundle();
      const s2 = c2CompletedBundle.scenarios[0]!;
      s2.paymentOutcome.tradeNo_sha12 = digest12(c2.tradeNo);
      s2.refund = {
        classification: "stage_refund_succeeded_via_product_controller",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 201,
        postRefundDbStatus: "refunded",
        queryTradeHttp: c2.records[0]!.httpStatus,
        queryTradeRtnCode: c2.records[0]!.rtnCode,
        queryTradeCloseStatus: "REFUNDED",
        doActionAttempted: false,
        doActionHttp: null,
        doActionRtnCode: null,
        providerRefundRef_sha12: c2Ref,
      };
      s2.steps = [
        {
          name: "09_refund_attempt",
          status: "passed",
          startedAt: c2.records[0]!.startedAt,
          finishedAt: recordsFinishIso(c2.records),
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/platform/rides/:orderId/refund",
            controllerHttpStatus: 201,
            refundReplayHttpStatus: 201,
            dbChargeStatusAfterRefund: "refunded",
            dbBillingStatusAfterRefund: "refunded",
            dbRefundJournalOutcome: "completed",
            providerRefundRef_sha12: c2Ref,
            errorCode: null,
          },
          error: null,
        },
      ];
      s2.calls = [
        makeCaptureCall(s2),
        ...(c2.records as unknown as Record<string, unknown>[]),
      ];
      const c2Report = evaluateSrLiveFinanceEvidence(c2CompletedBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(c2Report.offlineCorrelationPassed).toBe(true);
      expect(c2Report.missingEvidence).not.toContain(
        "refund_query_trade_amount_unrecorded_by_masker",
      );
      expect(c2Report.missingEvidence).not.toContain(
        "refund_query_trade_refund_status_unrecorded_by_masker",
      );

      const c2Contradictory201Captured = structuredClone(c2CompletedBundle);
      c2Contradictory201Captured.scenarios[0]!.refund!.postRefundDbStatus =
        "captured";
      expect(
        evaluateSrLiveFinanceEvidence(c2Contradictory201Captured, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(false);

      // Case 3: { RtnCode: 1, CloseStatus: "REFUNDED", RefundAmount: 85 } -> completed (recorder omits RefundAmount)
      const c3 = await runRecordedRefund({
        RtnCode: 1,
        CloseStatus: "REFUNDED",
        RefundAmount: 85,
      });
      expect(c3.result.status).toBe("completed");
      const c3Bundle = structuredClone(c2CompletedBundle);
      c3Bundle.scenarios[0]!.steps![0]!.startedAt = c3.records[0]!.startedAt;
      c3Bundle.scenarios[0]!.steps![0]!.finishedAt = recordsFinishIso(
        c3.records,
      );
      c3Bundle.scenarios[0]!.calls = [
        makeCaptureCall(c3Bundle.scenarios[0]!),
        ...(c3.records as unknown as Record<string, unknown>[]),
      ];
      const c3Report = evaluateSrLiveFinanceEvidence(c3Bundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(c3Report.offlineCorrelationPassed).toBe(true);
      expect(c3Report.missingEvidence).not.toContain(
        "refund_query_trade_amount_unrecorded_by_masker",
      );

      // Case 4: { RtnMsg: "", RtnValue: { status: "Refunded", amount: 85, close_data: [{ status: "Refunded", amount: 85 }] } }
      const c4 = await runRecordedRefund({
        RtnMsg: "",
        RtnValue: {
          status: "Refunded",
          amount: 85,
          close_data: [{ status: "Refunded", amount: 85 }],
        },
      });
      expect(c4.result.status).toBe("completed");
      expect(c4.records[0]!.rtnCode).toBeNull();
      expect(c4.records[0]!.rtnMsg).toBe("");
      expect(c4.records[0]!.fields).toEqual({
        status: "Refunded",
        statusSource: "RtnValue.status",
        rtnValueAmount: "85",
        rtnValueAmountSource: "RtnValue.amount",
        rtnValueCloseDataCount: 1,
        rtnValueCloseDataSource: "RtnValue.close_data",
        rtnValueCloseDataStatuses: "Refunded",
        rtnValueCloseDataAmounts: "85",
        rtnValuePresent: true,
      });
      const c4Ref =
        c4.result.status === "completed"
          ? digest12(c4.result.providerRef)
          : null;

      const c4Bundle = buildSyntheticBundle();
      const s4 = c4Bundle.scenarios[0]!;
      s4.paymentOutcome.tradeNo_sha12 = digest12(c4.tradeNo);
      c4Bundle.refundRecord = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        paymentId: PRIMARY_PAYMENT_ID,
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
        controllerHttpStatus: 201,
        refundReplayHttpStatus: 201,
        dbChargeStatusAfterRefund: "refunded",
        dbBillingStatusAfterRefund: "refunded",
        dbRefundJournalOutcome: "completed",
        providerRefundRef_sha12: c4Ref,
        errorCode: null,
        classification: "stage_refund_succeeded_via_product_controller",
      };
      s4.refund = {
        classification: "stage_refund_succeeded_via_product_controller",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 201,
        postRefundDbStatus: "refunded",
        queryTradeHttp: c4.records[0]!.httpStatus,
        queryTradeRtnCode: null,
        queryTradeCloseStatus: null,
        doActionAttempted: false,
        doActionHttp: null,
        doActionRtnCode: null,
        providerRefundRef_sha12: c4Ref,
      };
      s4.steps = [
        {
          name: "09_refund_attempt",
          status: "passed",
          startedAt: c4.records[0]!.startedAt,
          finishedAt: recordsFinishIso(c4.records),
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/platform/rides/:orderId/refund",
            controllerHttpStatus: 201,
            refundReplayHttpStatus: 201,
            dbChargeStatusAfterRefund: "refunded",
            dbBillingStatusAfterRefund: "refunded",
            dbRefundJournalOutcome: "completed",
            providerRefundRef_sha12: c4Ref,
            errorCode: null,
          },
          error: null,
        },
      ];
      s4.calls = [
        makeCaptureCall(s4),
        ...(c4.records as unknown as Record<string, unknown>[]),
      ];
      const c4Report = evaluateSrLiveFinanceEvidence(c4Bundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(c4Report.offlineCorrelationPassed).toBe(true);
      expect(c4Report.liveAcceptancePassed).toBe(false);
      expect(c4Report.missingEvidence).not.toContain(
        "refund_query_trade_lifecycle_unrecorded_by_masker",
      );

      // Counterexamples on RtnValue query-only: 503 payment_provider_unavailable and 201 with captured ledger rejected
      const c4Unavailable = structuredClone(c4Bundle);
      c4Unavailable.refundRecord = null;
      c4Unavailable.scenarios[0]!.refund!.classification =
        "stage_refund_not_supported_or_unconfirmed_in_stage";
      c4Unavailable.scenarios[0]!.refund!.controllerHttpStatus = 503;
      c4Unavailable.scenarios[0]!.refund!.postRefundDbStatus = "captured";
      delete c4Unavailable.scenarios[0]!.refund!.providerRefundRef_sha12;
      c4Unavailable.scenarios[0]!.steps![0]!.outcome = {
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 503,
        refundReplayHttpStatus: null,
        dbChargeStatusAfterRefund: "captured",
        dbBillingStatusAfterRefund: "captured",
        dbRefundJournalOutcome: null,
        providerRefundRef_sha12: null,
        errorCode: "payment_provider_unavailable",
      };
      expect(
        evaluateSrLiveFinanceEvidence(c4Unavailable, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(false);
    });
  });

  describe("AX. Round-9 Finding 3 — Readback errorCode without calls and missing TradeNo on RtnCode=1", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runRecordedCaptureOrReadback = async <T>(
      fn: (provider: EcpayPaymentProvider) => Promise<T>,
      payload: Record<string, unknown>,
    ) => {
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: payload,
          timestamp: Math.floor(now().getTime() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "08_capture_with_card_id",
          }),
        });
        const result = await fn(provider);
        return { result, records };
      } finally {
        vi.restoreAllMocks();
      }
    };

    it("rejects invalid_method/unavailable on resolved_failed_via_readback even without calls and accepts TradeNo-missing RtnCode=1 as card_declined", async () => {
      for (const badErrorCode of ["invalid_method", "unavailable"] as const) {
        const b = buildSyntheticBundle();
        const t = b.scenarios[2]!;
        t.timeoutResolution = "resolved_failed_via_readback";
        t.paymentOutcome.status = "failed";
        t.paymentOutcome.errorCode = badErrorCode;
        t.paymentOutcome.readbackCount = 1;
        t.paymentOutcome.nextOperation = null;
        t.dualLedger.chargeRecord.status = "manual_recovery";
        t.dualLedger.chargeRecord.idempotencyOutcome = "failed";
        t.dualLedger.billingPayment.status = "manual_recovery";
        const report = evaluateSrLiveFinanceEvidence(b, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(report.offlineCorrelationPassed).toBe(false);
        expect(report.rejectionCodes).toContain(
          "timeout_readback_failure_contract_violation",
        );
      }

      // Real EcpayPaymentProvider.readCapture: TradeStatus=2 + 10100001 -> unknown, + 10100252 -> card_declined
      const ts2Unavailable = await runRecordedCaptureOrReadback(
        (p) => p.readCapture(`pax:capture:${TIMEOUT_ORDER_ID}`),
        { RtnCode: 10100001, TradeStatus: 2 },
      );
      expect(ts2Unavailable.result).toEqual({ status: "unknown" });

      const ts2Declined = await runRecordedCaptureOrReadback(
        (p) => p.readCapture(`pax:capture:${TIMEOUT_ORDER_ID}`),
        { RtnCode: 10100252, TradeStatus: 2 },
      );
      expect(ts2Declined.result).toEqual({
        status: "failed",
        error: "card_declined",
        retryable: false,
      });

      // Real EcpayPaymentProvider.capture & readCapture with { RtnCode: 1, TradeStatus: 1, MerchantTradeNo, TotalAmount: 85 } without TradeNo
      const declinedOrderId = "00000000-0000-4000-8000-000000000102";
      const dMtn = deriveEcpayMerchantTradeNo(`pax:capture:${declinedOrderId}`);
      const dCapRun = await runRecordedCaptureOrReadback(
        (p) =>
          p.capture({
            idempotencyKey: `pax:capture:${declinedOrderId}`,
            token: "synthetic-bind-card-id",
            amountMinor: 8500,
            currency: "TWD",
            passengerId: "pax-passenger-001",
          }),
        {
          RtnCode: 1,
          TradeStatus: 1,
          MerchantTradeNo: dMtn,
          TotalAmount: 85,
        },
      );
      expect(dCapRun.result).toEqual({ status: "unknown" });

      const tMtn = deriveEcpayMerchantTradeNo(
        `pax:capture:${TIMEOUT_ORDER_ID}`,
      );
      const tReadRun = await runRecordedCaptureOrReadback(
        (p) => p.readCapture(`pax:capture:${TIMEOUT_ORDER_ID}`),
        {
          RtnCode: 1,
          TradeStatus: 1,
          MerchantTradeNo: tMtn,
          TotalAmount: 85,
        },
      );
      expect(tReadRun.result).toEqual({ status: "unknown" });
      const disp = captureDisposition(PAX_STAGE_CAPTURE_POLICY, {
        result: tReadRun.result,
        attemptCount: 1,
        readbackCount: 1,
        now: new Date(0),
      });
      expect(disp.status).toBe("failed");
      expect(disp.nextOperation).toBe("readback");

      // Claiming declined/card_declined or resolved_failed_via_readback from TradeNo-missing RtnCode=1 is rejected
      const claimedDeclined = buildSyntheticBundle();
      const d = claimedDeclined.scenarios[1]!;
      d.paymentOutcome.tradeNo_sha12 = null;
      d.calls = dCapRun.records as unknown as Record<string, unknown>[];
      const claimedDeclinedReport = evaluateSrLiveFinanceEvidence(
        claimedDeclined,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(claimedDeclinedReport.offlineCorrelationPassed).toBe(false);
      expect(claimedDeclinedReport.rejectionCodes).toContain(
        "pax_source_call_mismatch",
      );

      const claimedFailedReadback = buildSyntheticBundle();
      const t = claimedFailedReadback.scenarios[2]!;
      t.timeoutResolution = "resolved_failed_via_readback";
      t.paymentOutcome.status = "failed";
      t.paymentOutcome.errorCode = "card_declined";
      t.paymentOutcome.readbackCount = 1;
      t.paymentOutcome.nextOperation = null;
      t.paymentOutcome.tradeNo_sha12 = null;
      t.dualLedger.chargeRecord.status = "manual_recovery";
      t.dualLedger.chargeRecord.idempotencyOutcome = "failed";
      t.dualLedger.billingPayment.status = "manual_recovery";
      t.calls = [
        {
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
        },
        ...(tReadRun.records as unknown as Record<string, unknown>[]),
      ];
      const claimedFailedReport = evaluateSrLiveFinanceEvidence(
        claimedFailedReadback,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(claimedFailedReport.offlineCorrelationPassed).toBe(false);
      expect(claimedFailedReport.rejectionCodes).toContain(
        "pax_source_call_mismatch",
      );

      // Honest unresolved_readback_pending (unknown) with TradeNo-missing RtnCode=1 readback passes offline correlation
      const honestMissingTradeNo = buildSyntheticBundle();
      const tu = honestMissingTradeNo.scenarios[2]!;
      tu.paymentOutcome.readbackCount = 1;
      tu.paymentOutcome.tradeNo_sha12 = null;
      tu.calls = [
        t.calls[0]!,
        ...(tReadRun.records as unknown as Record<string, unknown>[]),
      ];
      const honestReport = evaluateSrLiveFinanceEvidence(honestMissingTradeNo, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(honestReport.offlineCorrelationPassed).toBe(true);
      expect(honestReport.liveAcceptancePassed).toBe(false);

      // Still rejected when claiming resolved_captured_via_readback without TradeNo
      const claimedCaptured = buildSyntheticBundle();
      const tc = claimedCaptured.scenarios[2]!;
      tc.timeoutResolution = "resolved_captured_via_readback";
      tc.paymentOutcome.status = "completed";
      tc.paymentOutcome.errorCode = null;
      tc.paymentOutcome.readbackCount = 1;
      tc.paymentOutcome.nextOperation = null;
      tc.paymentOutcome.tradeNo_sha12 = syntheticDigest12("fake-trade-no");
      tc.paymentOutcome.providerCaptureRef_sha12 =
        syntheticDigest12("fake-capture-ref");
      tc.dualLedger.chargeRecord.status = "captured";
      tc.dualLedger.chargeRecord.idempotencyOutcome = "completed";
      tc.dualLedger.chargeRecord.providerCaptureRef_sha12 =
        tc.paymentOutcome.providerCaptureRef_sha12;
      tc.dualLedger.billingPayment.status = "captured";
      tc.dualLedger.billingPayment.providerPaymentRef_sha12 =
        tc.paymentOutcome.providerCaptureRef_sha12;
      tc.dualLedger.electronicReceipt.verified = true;
      tc.dualLedger.electronicReceipt.receiptHtmlContainsMaskedCard = true;
      tc.dualLedger.electronicReceipt.receiptPdfMagicHeader = "%PDF-1.7";
      tc.calls = [
        t.calls[0]!,
        ...(tReadRun.records as unknown as Record<string, unknown>[]),
      ];
      expect(
        evaluateSrLiveFinanceEvidence(claimedCaptured, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(false);
    });
  });

  describe("AY. Round-9 Finding 4 — CreateBindCard CardInfo/threeDUrl_present vs 3DS steps and callbackDelivery forwardedControllerEndpoint", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runRecordedBind = async (bindPayload: Record<string, unknown>) => {
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: bindPayload,
          timestamp: Math.floor(now().getTime() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "04_get_bind_card_pay_token",
          }),
        });
        let threw = false;
        let bindResult: unknown = null;
        try {
          bindResult = await provider.bind("pay-token-001", "pax:bind:r9", {
            passengerId: "pax-passenger-001",
          });
        } catch {
          threw = true;
        }
        return { threw, bindResult, records };
      } finally {
        vi.restoreAllMocks();
      }
    };

    const makeStep01 = () => ({
      name: "01_create_binding_session",
      status: "passed" as const,
      startedAt: "2026-12-13T00:00:00.000Z",
      finishedAt: "2026-12-13T00:00:00.100Z",
      outcome: {
        controllerEndpoint:
          "GET /api/passenger-app/payment-methods?binding_session=1",
        httpStatus: 200,
        provider: "ecpay",
        serverType: "Stage",
        sandbox: true,
        merchantToken_present: true,
      },
      error: null,
    });

    const makeStep05 = (overrides: Record<string, unknown> = {}) => ({
      name: "05_create_bind_card",
      status: "passed" as const,
      startedAt: "2026-12-13T00:00:00.200Z",
      finishedAt: "2026-12-13T00:00:00.300Z",
      outcome: {
        controllerEndpoint: "POST /api/passenger-app/payment-methods",
        httpStatus: 201,
        status: "action_required",
        operationKey_present: true,
        threeDUrl_host: "cc-stage.ecpay.com.tw",
        db_bind_journal_outcome: "action_required",
        db_psp_tokens_count_before_3ds: 0,
        ...overrides,
      },
      error: null,
    });

    const makeStep06 = () => ({
      name: "06_three_d_verification",
      status: "passed" as const,
      startedAt: "2026-12-13T00:00:01.000Z",
      finishedAt: "2026-12-13T00:00:02.000Z",
      outcome: {
        controllerEndpoint:
          "POST /api/passenger-app/payment-methods/ecpay/order-result",
        controllerHttpStatus: 200,
        bindStatus: "completed",
        paymentMethodId: PRIMARY_METHOD_ID,
        card_last4: "2222",
      },
      error: null,
    });

    const makeStep07 = (s: PaymentScenarioReceipt) => ({
      name: "07_bound_card_masked",
      status: "passed" as const,
      startedAt: "2026-12-13T00:00:02.000Z",
      finishedAt: "2026-12-13T00:00:03.000Z",
      outcome: {
        paymentMethodId: s.productOrder.paymentMethodId,
        card_last4: "2222",
        last4_matches_test_card: true,
        cipher_roundtrip: true,
        bindingCallbackReplayIdempotent: true,
        pspTokensRowCountAfterReplay: 1,
      },
      error: null,
    });

    const makeCaptureCall = (s: PaymentScenarioReceipt) => ({
      step: "08_capture_with_card_id",
      endpoint: "/Merchant/CreatePaymentWithCardID",
      host: new URL(ECPAY_STAGE_BASE_URL).host,
      startedAt: "2026-12-13T00:00:04.000Z",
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
        totalAmount: "85",
      },
      error: null,
    });

    it("rejects CreateBindCard missing CardInfo or conflicting with 05 action_required / 06 3DS, and rejects ecpay/callback under runner_intercepted mode even without steps", async () => {
      // Case 1: { RtnCode: 1, BindCardID: "synthetic-only-token" } throws missing CardInfo
      const missingCardInfo = await runRecordedBind({
        RtnCode: 1,
        BindCardID: "synthetic-only-token",
      });
      expect(missingCardInfo.threw).toBe(true);
      expect(missingCardInfo.records[0]!.fields.card_last4).toBeUndefined();

      const ce1 = buildSyntheticBundle();
      const s1 = ce1.scenarios[0]!;
      s1.steps = [makeStep01(), makeStep05(), makeStep06(), makeStep07(s1)];
      s1.calls = [
        ...(missingCardInfo.records as unknown as Record<string, unknown>[]),
        makeCaptureCall(s1),
      ];
      const ce1Report = evaluateSrLiveFinanceEvidence(ce1, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(ce1Report.offlineCorrelationPassed).toBe(false);
      expect(ce1Report.rejectionCodes).toContain("pax_source_call_mismatch");

      // Case 2: Valid CardInfo returns completed (no 3DS) -> rejected if coexisting with 05 action_required / 06 3DS
      const validDirectBind = await runRecordedBind({
        RtnCode: 1,
        CardInfo: {
          BindCardID: "synthetic-only-token",
          Card4No: "2222",
          CardValidMM: "12",
          CardValidYY: "30",
        },
      });
      expect(validDirectBind.threw).toBe(false);
      expect((validDirectBind.bindResult as { status: string }).status).toBe(
        "completed",
      );

      const ce2 = buildSyntheticBundle();
      const s2 = ce2.scenarios[0]!;
      s2.steps = [makeStep01(), makeStep05(), makeStep06(), makeStep07(s2)];
      s2.calls = [
        ...(validDirectBind.records as unknown as Record<string, unknown>[]),
        makeCaptureCall(s2),
      ];
      const ce2Report = evaluateSrLiveFinanceEvidence(ce2, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(ce2Report.offlineCorrelationPassed).toBe(false);
      expect(ce2Report.rejectionCodes).toContain("pax_source_call_mismatch");
      expect(ce2Report.rejectionCodes).toContain("pax_source_step_mismatch");

      // Positive control: direct-completed CreateBindCard consistent with 05 completed & no 06
      const directPos = buildSyntheticBundle();
      const sp = directPos.scenarios[0]!;
      sp.steps = [
        makeStep01(),
        makeStep05({
          status: "completed",
          threeDUrl_host: undefined,
          db_bind_journal_outcome: "completed",
          db_psp_tokens_count_before_3ds: 1,
        }),
        makeStep07(sp),
      ];
      sp.calls = [
        {
          ...(validDirectBind.records[0]! as unknown as Record<
            string,
            unknown
          >),
          startedAt: "2026-12-13T00:00:00.150Z",
          durationMs: 10,
        },
        makeCaptureCall(sp),
      ];
      expect(
        evaluateSrLiveFinanceEvidence(directPos, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Case 3: callbackDelivery.forwardedControllerEndpoint = POST /api/passenger-app/payment-methods/ecpay/callback with runner_intercepted mode & omitted steps
      const badCbEndpoint = buildSyntheticBundle();
      (
        badCbEndpoint.scenarios[0]!.callbackDelivery as unknown as Record<
          string,
          unknown
        >
      ).forwardedControllerEndpoint =
        "POST /api/passenger-app/payment-methods/ecpay/callback";
      const badCbReport = evaluateSrLiveFinanceEvidence(badCbEndpoint, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(badCbReport.offlineCorrelationPassed).toBe(false);
      expect(badCbReport.rejectionCodes).toContain(
        "callback_controller_verification_failed",
      );

      // Positive controls: order-result under runner_intercepted, and callback under public_server_to_server_callback
      const goodOrderResult = buildSyntheticBundle();
      (
        goodOrderResult.scenarios[0]!.callbackDelivery as unknown as Record<
          string,
          unknown
        >
      ).forwardedControllerEndpoint =
        "POST /api/passenger-app/payment-methods/ecpay/order-result";
      expect(
        evaluateSrLiveFinanceEvidence(goodOrderResult, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      const goodPublicCb = buildSyntheticBundle();
      goodPublicCb.scenarios[0]!.callbackDelivery.mode =
        "public_server_to_server_callback";
      (
        goodPublicCb.scenarios[0]!.callbackDelivery as unknown as Record<
          string,
          unknown
        >
      ).forwardedControllerEndpoint =
        "POST /api/passenger-app/payment-methods/ecpay/callback";
      expect(
        evaluateSrLiveFinanceEvidence(goodPublicCb, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });
  });

  describe("AZ. Round-9 Finding 5 — Unbind step 10, DeleteMemberBindCard calls, acceptance flags, and step 08 outbox/409", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runRecordedUnbind = async (rtnCode: number) => {
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: { RtnCode: rtnCode, RtnMsg: rtnCode === 1 ? "OK" : "Err" },
          timestamp: Math.floor(now().getTime() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "10_unbind_stage_card",
          }),
        });
        const unbound = await provider.unbind("synthetic-bind-card-id", {
          passengerId: "pax-passenger-001",
        });
        return { unbound, records };
      } finally {
        vi.restoreAllMocks();
      }
    };

    const makeCaptureCall = (s: PaymentScenarioReceipt) => ({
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
        totalAmount: "85",
      },
      error: null,
    });

    it("enforces step 10 controller/DB/history fields, DeleteMemberBindCard outcomes, acceptance unbind/satisfied, and step 08 outbox/409", async () => {
      // Real EcpayPaymentProvider.unbind behavior
      const uFail = await runRecordedUnbind(10100001);
      expect(uFail.unbound).toBe(false);
      const uOk1 = await runRecordedUnbind(1);
      expect(uOk1.unbound).toBe(true);
      const uOk252 = await runRecordedUnbind(10100252);
      expect(uOk252.unbound).toBe(false);
      const uFail5100088 = await runRecordedUnbind(5100088);
      expect(uFail5100088.unbound).toBe(false);

      const makeValidControllerUnbindBundle = () => {
        const b = buildSyntheticBundle();
        const s = b.scenarios[0]!;
        s.acceptance = {
          stage_card_unbound: true,
          stage_card_unbound_via_product_controller: true,
        };
        s.steps = [
          {
            name: "10_unbind_stage_card",
            status: "passed",
            startedAt: "2026-12-13T00:00:03.000Z",
            finishedAt: "2026-12-13T00:00:04.000Z",
            outcome: {
              controllerEndpoint:
                "DELETE /api/passenger-app/payment-methods/:id",
              controllerHttpStatus: 200,
              controllerRemoved: true,
              unbound: true,
              dbTokenEnvelopeCleared: true,
              orderHistoryPreserved: true,
              ledgerHistoryPreserved: true,
              dbTokenStatus: "removed",
            },
            error: null,
          },
        ];
        return b;
      };

      // Positive control: valid controller unbind with rtnCode 1 only
      const okB = makeValidControllerUnbindBundle();
      okB.scenarios[0]!.steps![0]!.startedAt = uOk1.records[0]!.startedAt;
      okB.scenarios[0]!.steps![0]!.finishedAt = recordsFinishIso(uOk1.records);
      okB.scenarios[0]!.calls = [
        makeCaptureCall(okB.scenarios[0]!),
        ...(uOk1.records as unknown as Record<string, unknown>[]),
      ];
      expect(
        evaluateSrLiveFinanceEvidence(okB, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Counterexamples: controller unbind claiming success with rtnCode 10100252 or 5100088 must be rejected
      for (const rec of [uOk252.records, uFail5100088.records]) {
        const badUnbind = makeValidControllerUnbindBundle();
        badUnbind.scenarios[0]!.steps![0]!.startedAt = rec[0]!.startedAt;
        badUnbind.scenarios[0]!.steps![0]!.finishedAt = recordsFinishIso(rec);
        badUnbind.scenarios[0]!.calls = [
          makeCaptureCall(badUnbind.scenarios[0]!),
          ...(rec as unknown as Record<string, unknown>[]),
        ];
        const badRep = evaluateSrLiveFinanceEvidence(badUnbind, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(badRep.offlineCorrelationPassed).toBe(false);
        expect(badRep.rejectionCodes).toContain("pax_source_call_mismatch");
      }

      // Counterexamples: single-field mutations on passed 10_unbind_stage_card
      for (const badOutcome of [
        { ledgerHistoryPreserved: false },
        { dbTokenEnvelopeCleared: false },
        { orderHistoryPreserved: false },
        { dbTokenStatus: "active" },
        { unbound: false },
        { controllerHttpStatus: 503 },
      ]) {
        const mut = makeValidControllerUnbindBundle();
        Object.assign(
          mut.scenarios[0]!.steps![0]!.outcome as Record<string, unknown>,
          badOutcome,
        );
        const rep = evaluateSrLiveFinanceEvidence(mut, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(false);
      }

      // Counterexample: sole DeleteMemberBindCard returning 10100001 (unbound=false)
      const soleFailedUnbind = buildSyntheticBundle();
      soleFailedUnbind.scenarios[0]!.calls = [
        makeCaptureCall(soleFailedUnbind.scenarios[0]!),
        ...(uFail.records as unknown as Record<string, unknown>[]),
      ];
      const soleFailRep = evaluateSrLiveFinanceEvidence(soleFailedUnbind, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(soleFailRep.offlineCorrelationPassed).toBe(false);
      expect(soleFailRep.rejectionCodes).toContain("pax_source_call_mismatch");

      // Counterexamples: passed 08_capture_with_card_id with outboxStatus="failed" or unsettledCardDeleteBlocked409=false
      for (const bad08 of [
        { outboxStatus: "failed" },
        { unsettledCardDeleteBlocked409: false },
      ]) {
        const b08 = buildSyntheticBundle();
        b08.scenarios[0]!.steps = [
          {
            name: "08_capture_with_card_id",
            status: "passed",
            startedAt: "2026-12-13T00:00:01.000Z",
            finishedAt: "2026-12-13T00:00:02.000Z",
            outcome: bad08,
            error: null,
          },
        ];
        const r08 = evaluateSrLiveFinanceEvidence(b08, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(r08.offlineCorrelationPassed).toBe(false);
        expect(r08.rejectionCodes).toContain("pax_source_step_mismatch");
      }

      // Positive control: fallback direct unbind (503/false -> fallbackDirectUnbind=true, 2 calls 10100001 -> 1)
      const fallbackBundle = buildSyntheticBundle();
      const sf = fallbackBundle.scenarios[0]!;
      sf.acceptance = {
        unsettled_card_delete_blocked_409: true,
        stage_card_unbound: true,
        stage_card_unbound_via_product_controller: false,
        hosted_same_product_order_stage_binding_capture_and_ledger: false,
        satisfied: false,
      };
      sf.steps = [
        {
          name: "08_capture_with_card_id",
          status: "passed",
          startedAt: "2026-12-13T00:00:00.000Z",
          finishedAt: "2026-12-13T00:00:01.000Z",
          outcome: {
            outboxStatus: "delivered",
            outboxAttempts: 1,
            unsettledCardDeleteBlocked409: true,
          },
          error: null,
        },
        {
          name: "10_unbind_stage_card",
          status: "passed",
          startedAt: "2026-12-13T00:00:03.000Z",
          finishedAt: "2026-12-13T00:00:05.000Z",
          outcome: {
            controllerEndpoint: "DELETE /api/passenger-app/payment-methods/:id",
            controllerHttpStatus: 503,
            controllerRemoved: false,
            fallbackDirectUnbind: true,
            unbound: true,
          },
          error: null,
        },
      ];
      sf.calls = [
        makeCaptureCall(sf),
        {
          ...(uFail.records[0]! as unknown as Record<string, unknown>),
          startedAt: "2026-12-13T00:00:04.000Z",
          durationMs: 10,
        },
        {
          ...(uOk1.records[0]! as unknown as Record<string, unknown>),
          startedAt: "2026-12-13T00:00:04.500Z",
          durationMs: 10,
        },
      ];
      expect(
        evaluateSrLiveFinanceEvidence(fallbackBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });
  });

  describe("BA. Round-10 Finding 1 — response.ok (2xx) and omitted TransCode default alignment on capture, readCapture, and refund", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runRecordedCall = async <T>(
      fn: (provider: EcpayPaymentProvider) => Promise<T>,
      step: string,
      options: {
        httpStatus: number;
        payload: Record<string, unknown>;
        outerPatch?: Record<string, unknown>;
        corruptEnvelope?: boolean;
      },
    ) => {
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: options.payload,
          timestamp: Math.floor(now().getTime() / 1000),
        });
        const outer: Record<string, unknown> = options.corruptEnvelope
          ? { ...env, Data: "not-valid-base64!!!" }
          : { ...env, ...(options.outerPatch ?? {}) };
        return new Response(JSON.stringify(outer), {
          status: options.httpStatus,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => step,
          }),
        });
        const result = await fn(provider);
        return { result, records };
      } finally {
        vi.restoreAllMocks();
      }
    };

    it("accepts verified HTTP 200 (omitted TransCode) and HTTP 201 (TransCode=1) captures/readbacks/refunds while rejecting false timeout claims and keeping 500/1, 200/0, and unverified envelopes unknown", async () => {
      const tBase = buildSyntheticBundle().scenarios[2]!;
      const tKey = tBase.productOrder.captureIdempotencyKey;
      const tMtn = deriveEcpayMerchantTradeNo(tKey);
      const capturePayload = {
        RtnCode: 1,
        TradeStatus: 1,
        TotalAmount: 85,
        MerchantTradeNo: tMtn,
        TradeNo: "stageProbe",
      };

      // 1. HTTP 200 + omitted TransCode -> completed & captured, records responseVerified=true & transCode=null
      const ok200Omitted = await runRecordedCall(
        (p) =>
          p.capture({
            idempotencyKey: tKey,
            token: "synthetic-bind-card-id-r10-f1",
            amountMinor: 8500,
            currency: "TWD",
            passengerId: "pax-passenger-001",
          }),
        "08_capture_with_card_id",
        { httpStatus: 200, payload: capturePayload },
      );
      expect(ok200Omitted.result).toEqual({
        status: "completed",
        providerRef: `${tMtn}:stageProbe`,
      });
      expect(
        captureDisposition(PAX_STAGE_CAPTURE_POLICY, {
          result: ok200Omitted.result,
          attemptCount: 1,
          readbackCount: 0,
          now: new Date(0),
        }).status,
      ).toBe("captured");
      expect(ok200Omitted.records[0]!.responseVerified).toBe(true);
      expect(ok200Omitted.records[0]!.transCode).toBeNull();

      // 2. HTTP 201 + TransCode=1 -> completed & captured
      const ok201Tc1 = await runRecordedCall(
        (p) =>
          p.capture({
            idempotencyKey: tKey,
            token: "synthetic-bind-card-id-r10-f1",
            amountMinor: 8500,
            currency: "TWD",
            passengerId: "pax-passenger-001",
          }),
        "08_capture_with_card_id",
        {
          httpStatus: 201,
          payload: capturePayload,
          outerPatch: { TransCode: 1, TransMsg: "" },
        },
      );
      expect(ok201Tc1.result).toEqual({
        status: "completed",
        providerRef: `${tMtn}:stageProbe`,
      });

      // 3. HTTP 200 + TransCode=1 -> completed
      const ok200Tc1 = await runRecordedCall(
        (p) =>
          p.capture({
            idempotencyKey: tKey,
            token: "synthetic-bind-card-id-r10-f1",
            amountMinor: 8500,
            currency: "TWD",
            passengerId: "pax-passenger-001",
          }),
        "08_capture_with_card_id",
        {
          httpStatus: 200,
          payload: capturePayload,
          outerPatch: { TransCode: 1, TransMsg: "" },
        },
      );
      expect(ok200Tc1.result).toEqual({
        status: "completed",
        providerRef: `${tMtn}:stageProbe`,
      });

      // Reject timeout receipt claiming unknown/failed/readback on 200/omitted or 201/1
      for (const capturedRecords of [
        ok200Omitted.records,
        ok201Tc1.records,
      ] as const) {
        const falseTimeout = buildSyntheticBundle();
        falseTimeout.scenarios[2]!.paymentOutcome.tradeNo_sha12 =
          digest12("stageProbe");
        falseTimeout.scenarios[2]!.calls = capturedRecords as unknown as Record<
          string,
          unknown
        >[];
        const report = evaluateSrLiveFinanceEvidence(falseTimeout, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(report.offlineCorrelationPassed).toBe(false);
        expect(report.rejectionCodes).toContain("pax_source_call_mismatch");
      }

      // Accept honest success receipt for 200/omitted, 201/1, and 200/1
      for (const run of [ok200Omitted, ok201Tc1, ok200Tc1] as const) {
        const capRef =
          run.result.status === "completed"
            ? digest12(run.result.providerRef)
            : null;
        const honestBundle = buildSyntheticBundle();
        const s = honestBundle.scenarios[0]!;
        const sKey = s.productOrder.captureIdempotencyKey;
        const sMtnSha12 = digest12(deriveEcpayMerchantTradeNo(sKey));
        s.paymentOutcome.merchantTradeNo_sha12 = sMtnSha12;
        s.paymentOutcome.tradeNo_sha12 = digest12("stageProbe");
        s.paymentOutcome.providerCaptureRef_sha12 = capRef;
        s.dualLedger.chargeRecord.providerCaptureRef_sha12 = capRef;
        s.dualLedger.billingPayment.providerPaymentRef_sha12 = capRef;
        const clonedRec = structuredClone(run.records[0]!);
        clonedRec.fields.merchantTradeNo_sha12 = sMtnSha12;
        s.calls = [clonedRec as unknown as Record<string, unknown>];
        expect(
          validatePaymentScenarioReceipt(s, CURRENT_CANDIDATE_SHA).valid,
        ).toBe(true);
        const rep = evaluateSrLiveFinanceEvidence(honestBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(true);
        expect(rep.liveAcceptancePassed).toBe(false);
      }

      // 4. HTTP 500 + TransCode=1, HTTP 200 + TransCode=0, and unverified envelope -> unknown; cannot claim success
      const bad500 = await runRecordedCall(
        (p) =>
          p.capture({
            idempotencyKey: tKey,
            token: "synthetic-bind-card-id-r10-f1",
            amountMinor: 8500,
            currency: "TWD",
            passengerId: "pax-passenger-001",
          }),
        "08_capture_with_card_id",
        {
          httpStatus: 500,
          payload: capturePayload,
          outerPatch: { TransCode: 1, TransMsg: "" },
        },
      );
      const badTc0 = await runRecordedCall(
        (p) =>
          p.capture({
            idempotencyKey: tKey,
            token: "synthetic-bind-card-id-r10-f1",
            amountMinor: 8500,
            currency: "TWD",
            passengerId: "pax-passenger-001",
          }),
        "08_capture_with_card_id",
        {
          httpStatus: 200,
          payload: capturePayload,
          outerPatch: { TransCode: 0, TransMsg: "Err" },
        },
      );
      const badUnverified = await runRecordedCall(
        (p) =>
          p.capture({
            idempotencyKey: tKey,
            token: "synthetic-bind-card-id-r10-f1",
            amountMinor: 8500,
            currency: "TWD",
            passengerId: "pax-passenger-001",
          }),
        "08_capture_with_card_id",
        {
          httpStatus: 200,
          payload: capturePayload,
          corruptEnvelope: true,
        },
      );
      expect(bad500.result).toEqual({ status: "unknown" });
      expect(badTc0.result).toEqual({ status: "unknown" });
      expect(badUnverified.result).toEqual({ status: "unknown" });

      for (const badRun of [bad500, badTc0, badUnverified] as const) {
        const honestUnknown = buildSyntheticBundle();
        honestUnknown.scenarios[2]!.calls = badRun.records as unknown as Record<
          string,
          unknown
        >[];
        expect(
          evaluateSrLiveFinanceEvidence(honestUnknown, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          }).offlineCorrelationPassed,
        ).toBe(true);

        const fakeSuccess = buildSyntheticBundle();
        fakeSuccess.scenarios[0]!.calls = badRun.records as unknown as Record<
          string,
          unknown
        >[];
        expect(
          evaluateSrLiveFinanceEvidence(fakeSuccess, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          }).offlineCorrelationPassed,
        ).toBe(false);
      }

      // 5. Shared readback (QueryTrade 201 / omitted TransCode) & refund (201 / omitted TransCode)
      const readback201 = await runRecordedCall(
        (p) => p.readCapture(tKey),
        "08_capture_with_card_id",
        { httpStatus: 201, payload: capturePayload },
      );
      expect(readback201.result).toEqual({
        status: "completed",
        providerRef: `${tMtn}:stageProbe`,
      });
      const readbackBundle = buildSyntheticBundle();
      const rt = readbackBundle.scenarios[2]!;
      const rtRef =
        readback201.result.status === "completed"
          ? digest12(readback201.result.providerRef)
          : null;
      rt.timeoutResolution = "resolved_captured_via_readback";
      rt.paymentOutcome.status = "completed";
      rt.paymentOutcome.errorCode = null;
      rt.paymentOutcome.readbackCount = 1;
      rt.paymentOutcome.nextOperation = null;
      rt.paymentOutcome.tradeNo_sha12 = digest12("stageProbe");
      rt.paymentOutcome.providerCaptureRef_sha12 = rtRef;
      rt.dualLedger.chargeRecord.status = "captured";
      rt.dualLedger.chargeRecord.idempotencyOutcome = "completed";
      rt.dualLedger.chargeRecord.providerCaptureRef_sha12 = rtRef;
      rt.dualLedger.billingPayment.status = "captured";
      rt.dualLedger.billingPayment.providerPaymentRef_sha12 = rtRef;
      rt.dualLedger.electronicReceipt.verified = true;
      rt.dualLedger.electronicReceipt.receiptHtmlContainsMaskedCard = true;
      rt.dualLedger.electronicReceipt.receiptPdfMagicHeader = "%PDF-1.7";
      rt.calls = [
        {
          ...(bad500.records[0]! as unknown as Record<string, unknown>),
        },
        ...(readback201.records as unknown as Record<string, unknown>[]),
      ];
      expect(
        evaluateSrLiveFinanceEvidence(readbackBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      const refund201Omitted = await runRecordedCall(
        (p) =>
          p.refund({
            idempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
            captureRef: `${deriveEcpayMerchantTradeNo(`pax:capture:${PRIMARY_ORDER_ID}`)}:stageProbe`,
            amountMinor: 8500,
            currency: "TWD",
          }),
        "09_refund_attempt",
        {
          httpStatus: 201,
          payload: {
            RtnCode: 1,
            CloseStatus: "REFUNDED",
            TotalAmount: 85,
          },
        },
      );
      expect(refund201Omitted.result.status).toBe("completed");
      const refDigest =
        refund201Omitted.result.status === "completed"
          ? digest12(refund201Omitted.result.providerRef)
          : null;
      const refund201Bundle = buildSyntheticBundle();
      const sr = refund201Bundle.scenarios[0]!;
      sr.paymentOutcome.tradeNo_sha12 = digest12("stageProbe");
      sr.refund = {
        classification: "stage_refund_succeeded_via_product_controller",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 201,
        postRefundDbStatus: "refunded",
        queryTradeHttp: 201,
        queryTradeRtnCode: 1,
        queryTradeCloseStatus: "REFUNDED",
        doActionAttempted: false,
        doActionHttp: null,
        doActionRtnCode: null,
        providerRefundRef_sha12: refDigest,
      };
      sr.steps = [
        {
          name: "09_refund_attempt",
          status: "passed",
          startedAt: refund201Omitted.records[0]!.startedAt,
          finishedAt: recordsFinishIso(refund201Omitted.records),
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/platform/rides/:orderId/refund",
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
      sr.calls = [
        {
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
            merchantTradeNo_sha12: sr.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: sr.paymentOutcome.tradeNo_sha12,
            totalAmount: "85",
          },
          error: null,
        },
        ...(refund201Omitted.records as unknown as Record<string, unknown>[]),
      ];
      expect(
        evaluateSrLiveFinanceEvidence(refund201Bundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });
  });

  describe("BB. Round-10 Finding 2 — Ambiguous masked CloseStatus=REFUNDED (RefundAmount=10 / RefundStatus=-1 omitted by masker)", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runRecordedRefund = async (
      queryResponse: Record<string, unknown>,
    ) => {
      const mtn = deriveEcpayMerchantTradeNo(`pax:capture:${PRIMARY_ORDER_ID}`);
      const tradeNo = "2610241000009999";
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: queryResponse,
          timestamp: Math.floor(now().getTime() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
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
        return { result, records, tradeNo };
      } finally {
        vi.restoreAllMocks();
      }
    };

    const makeCaptureCall = (s: PaymentScenarioReceipt) => ({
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
        totalAmount: "85",
      },
      error: null,
    });

    it("preserves completed/unknown/failed ambiguity for CloseStatus=REFUNDED+TotalAmount=85 with explicit masker missingEvidence while rejecting contradictory tuples", async () => {
      const fullRun = await runRecordedRefund({
        RtnCode: 1,
        CloseStatus: "REFUNDED",
        TotalAmount: 85,
      });
      const partialRun = await runRecordedRefund({
        RtnCode: 1,
        CloseStatus: "REFUNDED",
        TotalAmount: 85,
        RefundAmount: 10,
      });
      const failedRun = await runRecordedRefund({
        RtnCode: 1,
        CloseStatus: "REFUNDED",
        TotalAmount: 85,
        RefundStatus: -1,
      });

      expect(fullRun.result.status).toBe("completed");
      expect(partialRun.result).toEqual({ status: "unknown" });
      expect(failedRun.result).toEqual({
        status: "failed",
        error: "card_declined",
        retryable: false,
      });
      expect(fullRun.records[0]!.fields).toEqual({
        closeStatus: "REFUNDED",
        closeStatusSource: "CloseStatus",
        totalAmount: "85",
        refundAmount: "85",
        refundAmountSource: "TotalAmount",
        rtnValuePresent: false,
      });
      expect(partialRun.records[0]!.fields).toEqual({
        closeStatus: "REFUNDED",
        closeStatusSource: "CloseStatus",
        totalAmount: "85",
        refundAmount: "10",
        refundAmountSource: "RefundAmount",
        rtnValuePresent: false,
      });
      expect(failedRun.records[0]!.fields).toEqual({
        closeStatus: "REFUNDED",
        closeStatusSource: "CloseStatus",
        totalAmount: "85",
        refundStatus: "-1",
        refundStatusSource: "RefundStatus",
        refundAmount: "85",
        refundAmountSource: "TotalAmount",
        rtnValuePresent: false,
      });

      const fullRef =
        fullRun.result.status === "completed"
          ? digest12(fullRun.result.providerRef)
          : null;

      // All three honest outcomes (201 completed, 503 unknown, 409 failed) pass with masker missingEvidence
      const honestSpecs = [
        {
          records: fullRun.records,
          tradeNo: fullRun.tradeNo,
          classification:
            "stage_refund_succeeded_via_product_controller" as const,
          httpStatus: 201,
          replayStatus: 201,
          dbStatus: "refunded" as const,
          journal: "completed" as const,
          ref: fullRef,
          errorCode: null,
        },
        {
          records: partialRun.records,
          tradeNo: partialRun.tradeNo,
          classification:
            "stage_refund_not_supported_or_unconfirmed_in_stage" as const,
          httpStatus: 503,
          replayStatus: null,
          dbStatus: "captured" as const,
          journal: "unknown" as const,
          ref: null,
          errorCode: "payment_processing_pending",
        },
        {
          records: failedRun.records,
          tradeNo: failedRun.tradeNo,
          classification:
            "stage_refund_not_supported_or_unconfirmed_in_stage" as const,
          httpStatus: 409,
          replayStatus: null,
          dbStatus: "captured" as const,
          journal: "failed" as const,
          ref: null,
          errorCode: "payment_refund_failed",
        },
      ];

      for (const spec of honestSpecs) {
        const b = buildSyntheticBundle();
        const s = b.scenarios[0]!;
        s.paymentOutcome.tradeNo_sha12 = digest12(spec.tradeNo);
        b.refundRecord = {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          paymentId: PRIMARY_PAYMENT_ID,
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
          controllerHttpStatus: spec.httpStatus,
          refundReplayHttpStatus: spec.replayStatus,
          dbChargeStatusAfterRefund: spec.dbStatus,
          dbBillingStatusAfterRefund: spec.dbStatus,
          dbRefundJournalOutcome: spec.journal,
          providerRefundRef_sha12: spec.ref,
          errorCode: spec.errorCode,
          classification: spec.classification,
        };
        s.refund = {
          classification: spec.classification,
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          controllerHttpStatus: spec.httpStatus,
          postRefundDbStatus: spec.dbStatus,
          queryTradeHttp: 200,
          queryTradeRtnCode: 1,
          queryTradeCloseStatus: "REFUNDED",
          doActionAttempted: false,
          doActionHttp: null,
          doActionRtnCode: null,
          ...(spec.ref ? { providerRefundRef_sha12: spec.ref } : {}),
        };
        s.steps = [
          {
            name: "09_refund_attempt",
            status: "passed",
            startedAt: spec.records[0]!.startedAt,
            finishedAt: recordsFinishIso(spec.records),
            outcome: {
              controllerEndpoint:
                "POST /api/passenger-app/platform/rides/:orderId/refund",
              controllerHttpStatus: spec.httpStatus,
              refundReplayHttpStatus: spec.replayStatus,
              dbChargeStatusAfterRefund: spec.dbStatus,
              dbBillingStatusAfterRefund: spec.dbStatus,
              dbRefundJournalOutcome: spec.journal,
              providerRefundRef_sha12: spec.ref,
              errorCode: spec.errorCode,
            },
            error: null,
          },
        ];
        s.calls = [
          makeCaptureCall(s),
          ...(spec.records as unknown as Record<string, unknown>[]),
        ];
        const rep = evaluateSrLiveFinanceEvidence(b, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(true);
        expect(rep.liveAcceptancePassed).toBe(false);
        expect(rep.missingEvidence).not.toContain(
          "refund_query_trade_amount_unrecorded_by_masker",
        );
        expect(rep.missingEvidence).not.toContain(
          "refund_query_trade_refund_status_unrecorded_by_masker",
        );
      }

      // Contradictory combinations remain rejected
      const contradictoryPatches: Array<{
        http: number;
        replay: number | null;
        db: "captured" | "refunded";
        journal: "unknown" | "failed" | "completed" | null;
        err: string | null;
        ref: string | null;
        cls:
          | "stage_refund_succeeded_via_product_controller"
          | "stage_refund_not_supported_or_unconfirmed_in_stage";
      }> = [
        {
          http: 503,
          replay: null,
          db: "captured",
          journal: null,
          err: "payment_provider_unavailable",
          ref: null,
          cls: "stage_refund_not_supported_or_unconfirmed_in_stage",
        },
        {
          http: 409,
          replay: null,
          db: "captured",
          journal: "unknown",
          err: "payment_processing_pending",
          ref: null,
          cls: "stage_refund_not_supported_or_unconfirmed_in_stage",
        },
        {
          http: 503,
          replay: null,
          db: "captured",
          journal: "failed",
          err: "payment_refund_failed",
          ref: null,
          cls: "stage_refund_not_supported_or_unconfirmed_in_stage",
        },
        {
          http: 409,
          replay: null,
          db: "refunded",
          journal: "failed",
          err: "payment_refund_failed",
          ref: null,
          cls: "stage_refund_not_supported_or_unconfirmed_in_stage",
        },
        {
          http: 201,
          replay: 201,
          db: "captured",
          journal: "completed",
          err: null,
          ref: fullRef,
          cls: "stage_refund_succeeded_via_product_controller",
        },
      ];

      for (const bad of contradictoryPatches) {
        const b = buildSyntheticBundle();
        const s = b.scenarios[0]!;
        s.paymentOutcome.tradeNo_sha12 = digest12(partialRun.tradeNo);
        s.refund = {
          classification: bad.cls,
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          controllerHttpStatus: bad.http,
          postRefundDbStatus: bad.db,
          queryTradeHttp: 200,
          queryTradeRtnCode: 1,
          queryTradeCloseStatus: "REFUNDED",
          doActionAttempted: false,
          doActionHttp: null,
          doActionRtnCode: null,
        };
        s.steps = [
          {
            name: "09_refund_attempt",
            status: "passed",
            startedAt: "2026-12-13T00:00:01.000Z",
            finishedAt: "2026-12-13T00:00:02.000Z",
            outcome: {
              controllerEndpoint:
                "POST /api/passenger-app/platform/rides/:orderId/refund",
              controllerHttpStatus: bad.http,
              refundReplayHttpStatus: bad.replay,
              dbChargeStatusAfterRefund: bad.db,
              dbBillingStatusAfterRefund: bad.db,
              dbRefundJournalOutcome: bad.journal,
              providerRefundRef_sha12: bad.ref,
              errorCode: bad.err,
            },
            error: null,
          },
        ];
        s.calls = [
          makeCaptureCall(s),
          ...(partialRun.records as unknown as Record<string, unknown>[]),
        ];
        expect(
          evaluateSrLiveFinanceEvidence(b, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          }).offlineCorrelationPassed,
        ).toBe(false);
      }
    });
  });

  describe("BC. Round-10 Finding 3 — Attached calls missing 09_refund_attempt (with bundle.refundRecord) and missing DeleteMemberBindCard / 09-before-10 ordering", () => {
    const makeCaptureCall = (s: PaymentScenarioReceipt) => ({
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
        totalAmount: "85",
      },
      error: null,
    });

    const stageRefund: RefundRecordEvidence = {
      candidateSha: CURRENT_CANDIDATE_SHA,
      orderId: PRIMARY_ORDER_ID,
      paymentId: PRIMARY_PAYMENT_ID,
      controllerEndpoint:
        "POST /api/passenger-app/platform/rides/:orderId/refund",
      refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
      controllerHttpStatus: 201,
      refundReplayHttpStatus: 201,
      dbChargeStatusAfterRefund: "refunded",
      dbBillingStatusAfterRefund: "refunded",
      dbRefundJournalOutcome: "completed",
      providerRefundRef_sha12: syntheticDigest12("stage-refund-001"),
      errorCode: null,
      classification: "stage_refund_succeeded_via_product_controller",
    };

    it("rejects bundle.refundRecord without 09 calls when s.calls is attached, rejects step 10 / acceptance unbind without DeleteMemberBindCard, and enforces 09-before-10 ordering", () => {
      // Counterexample 1: bundle.refundRecord (201/completed) + s.calls=[capture] (no steps/refund)
      const refRecCaptureOnly = buildSyntheticBundle();
      refRecCaptureOnly.refundRecord = stageRefund;
      refRecCaptureOnly.scenarios[0]!.calls = [
        makeCaptureCall(refRecCaptureOnly.scenarios[0]!),
      ];
      const r1 = evaluateSrLiveFinanceEvidence(refRecCaptureOnly, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(r1.offlineCorrelationPassed).toBe(false);
      expect(r1.liveAcceptancePassed).toBe(false);
      expect(r1.refundClassification.category).toBe(
        "rejected_invalid_refund_receipt",
      );
      expect(r1.rejectionCodes).toContain("pax_source_call_mismatch");
      expect(r1.rejectionCodes).toContain("pax_source_refund_mismatch");

      // Counterexamples 2 & 3: bundle.refundRecord 503/pending/unknown & 409/failed with capture-only s.calls
      for (const unconfirmedRec of [
        {
          ...stageRefund,
          controllerHttpStatus: 503,
          refundReplayHttpStatus: null,
          dbChargeStatusAfterRefund: "captured" as const,
          dbBillingStatusAfterRefund: "captured" as const,
          dbRefundJournalOutcome: "unknown" as const,
          providerRefundRef_sha12: null,
          errorCode: "payment_processing_pending",
          classification:
            "stage_refund_not_supported_or_unconfirmed_in_stage" as const,
        },
        {
          ...stageRefund,
          controllerHttpStatus: 409,
          refundReplayHttpStatus: null,
          dbChargeStatusAfterRefund: "captured" as const,
          dbBillingStatusAfterRefund: "captured" as const,
          dbRefundJournalOutcome: "failed" as const,
          providerRefundRef_sha12: null,
          errorCode: "payment_refund_failed",
          classification:
            "stage_refund_not_supported_or_unconfirmed_in_stage" as const,
        },
      ]) {
        const b = buildSyntheticBundle();
        b.refundRecord = unconfirmedRec;
        b.scenarios[0]!.calls = [makeCaptureCall(b.scenarios[0]!)];
        const rep = evaluateSrLiveFinanceEvidence(b, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(false);
        expect(rep.refundClassification.category).toBe(
          "rejected_invalid_refund_receipt",
        );
        expect(rep.rejectionCodes).toContain("pax_source_call_mismatch");
      }

      // Positive control 1: omitted s.calls with valid bundle.refundRecord still passes
      const omittedCallsRefRec = buildSyntheticBundle();
      omittedCallsRefRec.refundRecord = stageRefund;
      expect(
        evaluateSrLiveFinanceEvidence(omittedCallsRefRec, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Positive control 2: pre-PSP 503 payment_provider_unavailable on bundle.refundRecord with capture-only calls passes
      const prePsp503Bundle = buildSyntheticBundle();
      prePsp503Bundle.refundRecord = {
        ...stageRefund,
        controllerHttpStatus: 503,
        refundReplayHttpStatus: null,
        dbChargeStatusAfterRefund: "captured",
        dbBillingStatusAfterRefund: "captured",
        dbRefundJournalOutcome: null,
        providerRefundRef_sha12: null,
        errorCode: "payment_provider_unavailable",
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
      };
      prePsp503Bundle.scenarios[0]!.calls = [
        makeCaptureCall(prePsp503Bundle.scenarios[0]!),
      ];
      expect(
        evaluateSrLiveFinanceEvidence(prePsp503Bundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Counterexample 4: step 10 + acceptance unbind/satisfied with capture-only calls (missing DeleteMemberBindCard)
      const unbindCaptureOnly = buildSyntheticBundle();
      const su = unbindCaptureOnly.scenarios[0]!;
      su.acceptance = {
        stage_card_unbound: true,
        stage_card_unbound_via_product_controller: true,
        satisfied: true,
      };
      su.steps = [
        {
          name: "10_unbind_stage_card",
          status: "passed",
          startedAt: "2026-12-13T00:00:03.000Z",
          finishedAt: "2026-12-13T00:00:04.000Z",
          outcome: {
            controllerEndpoint: "DELETE /api/passenger-app/payment-methods/:id",
            controllerHttpStatus: 200,
            controllerRemoved: true,
            unbound: true,
            dbTokenEnvelopeCleared: true,
            orderHistoryPreserved: true,
            ledgerHistoryPreserved: true,
            dbTokenStatus: "removed",
          },
          error: null,
        },
      ];
      su.calls = [makeCaptureCall(su)];
      const rUnbind = evaluateSrLiveFinanceEvidence(unbindCaptureOnly, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(rUnbind.offlineCorrelationPassed).toBe(false);
      expect(rUnbind.rejectionCodes).toContain("pax_source_call_mismatch");
      expect(rUnbind.rejectionCodes).toContain("pax_source_step_mismatch");
      expect(rUnbind.rejectionCodes).toContain(
        "pax_source_acceptance_mismatch",
      );

      // Counterexample 5: DeleteMemberBindCard placed before 09_refund_attempt calls
      const outOfOrder = buildSyntheticBundle();
      const so = outOfOrder.scenarios[0]!;
      so.refund = {
        classification: "stage_refund_succeeded_via_product_controller",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 201,
        postRefundDbStatus: "refunded",
        queryTradeHttp: 200,
        queryTradeRtnCode: 1,
        queryTradeCloseStatus: "1",
        doActionAttempted: true,
        doActionHttp: 200,
        doActionRtnCode: 1,
      };
      so.steps = [
        {
          name: "09_refund_attempt",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/platform/rides/:orderId/refund",
            controllerHttpStatus: 201,
            refundReplayHttpStatus: 201,
            dbChargeStatusAfterRefund: "refunded",
            dbBillingStatusAfterRefund: "refunded",
            dbRefundJournalOutcome: "completed",
            providerRefundRef_sha12: syntheticDigest12("stage-refund-001"),
            errorCode: null,
          },
          error: null,
        },
        {
          name: "10_unbind_stage_card",
          status: "passed",
          startedAt: "2026-12-13T00:00:03.000Z",
          finishedAt: "2026-12-13T00:00:04.000Z",
          outcome: {
            controllerEndpoint: "DELETE /api/passenger-app/payment-methods/:id",
            controllerHttpStatus: 200,
            controllerRemoved: true,
            unbound: true,
          },
          error: null,
        },
      ];
      const refundCalls = [
        {
          step: "09_refund_attempt",
          endpoint: "/1.0.0/CreditDetail/QueryTrade",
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
            merchantTradeNo_sha12: so.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: so.paymentOutcome.tradeNo_sha12,
            closeStatus: "1",
          },
          error: null,
        },
        {
          step: "09_refund_attempt",
          endpoint: "/1.0.0/Credit/DoAction",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: "2026-12-13T00:00:01.500Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: so.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: so.paymentOutcome.tradeNo_sha12,
          },
          error: null,
        },
      ];
      const unbindCall = {
        step: "10_unbind_stage_card",
        endpoint: "/Merchant/DeleteMemberBindCard",
        host: new URL(ECPAY_STAGE_BASE_URL).host,
        startedAt: "2026-12-13T00:00:00.500Z",
        durationMs: 10,
        httpStatus: 200,
        transCode: 1,
        transMsg: null,
        rtnCode: 1,
        rtnMsg: null,
        responseVerified: true,
        fields: {},
        error: null,
      };
      so.calls = [makeCaptureCall(so), unbindCall, ...refundCalls];
      expect(
        evaluateSrLiveFinanceEvidence(outOfOrder, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(false);

      // Positive control 3: 09 before 10 with rtnCode=1 passes
      const ordered = structuredClone(outOfOrder);
      ordered.scenarios[0]!.calls = [
        makeCaptureCall(ordered.scenarios[0]!),
        ...refundCalls,
        { ...unbindCall, startedAt: "2026-12-13T00:00:03.000Z" },
      ];
      expect(
        evaluateSrLiveFinanceEvidence(ordered, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Counterexample: 09 before 10 with unbind rtnCode=10100252 is still rejected
      const ordered252 = structuredClone(outOfOrder);
      ordered252.scenarios[0]!.calls = [
        makeCaptureCall(ordered252.scenarios[0]!),
        ...refundCalls,
        {
          ...unbindCall,
          rtnCode: 10100252,
          startedAt: "2026-12-13T00:00:03.000Z",
        },
      ];
      expect(
        evaluateSrLiveFinanceEvidence(ordered252, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(false);
    });
  });

  describe("BD. Round-10 Finding 4 — Normalized phone, JSON array tokens, MerchantID-less ECPay envelopes, and encrypted token envelopes", () => {
    it("detects raw normalized phone, JSON-array BindCardPayToken, MerchantID-less ECPay envelope, and PaymentTokenCipher envelope objects without echoing secrets", () => {
      const keyMaterial = Buffer.alloc(32).toString("base64");
      const syntheticKeyRing = JSON.stringify({
        activeKeyId: "fixture",
        keys: { fixture: keyMaterial },
      });
      const cipher = new PaymentTokenCipher(syntheticKeyRing);
      const encryptedEnvelope = cipher.encrypt(
        "SYNTHETIC_TOKEN_ONLY_012",
        "synthetic-owner-a",
        PRIMARY_METHOD_ID,
      );
      const ecpayEnv = buildEcpayEnvelope({
        merchantId: "2000132",
        hashKey: "ejCk326UnaZWKisg",
        hashIv: "q9jcZX8Ib9LM8wYk",
        data: { RtnCode: 1, BindCardID: "synthetic-bind-id" },
        timestamp: 1797120000,
      });
      const normalizedLandline = normalizeEcpayPhone("0200000000");

      const leakVectors: Array<{
        env: Record<string, unknown>;
        secrets: string[];
      }> = [
        {
          env: { ConsumerInfo: { Phone: normalizedLandline } },
          secrets: [normalizedLandline],
        },
        {
          env: {
            log: JSON.stringify([{ BindCardPayToken: "SYNTHETIC_ONLY" }]),
          },
          secrets: ["SYNTHETIC_ONLY"],
        },
        {
          env: {
            envelope: { RqHeader: ecpayEnv.RqHeader, Data: ecpayEnv.Data },
          },
          secrets: [ecpayEnv.Data],
        },
        {
          env: { envelope: encryptedEnvelope },
          secrets: [
            encryptedEnvelope.ciphertext,
            encryptedEnvelope.nonce,
            encryptedEnvelope.tag,
          ],
        },
      ];

      for (const { env, secrets } of leakVectors) {
        const b = buildSyntheticBundle();
        b.scenarios[0]!.environment = env;
        const findings = scanDeidentifiedPayloadForLeaks(b);
        expect(findings.length).toBeGreaterThan(0);
        const serializedFindings = JSON.stringify(findings);
        for (const s of secrets) {
          expect(serializedFindings).not.toContain(s);
        }

        const rep = evaluateSrLiveFinanceEvidence(b, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(false);
        expect(rep.liveAcceptancePassed).toBe(false);
        expect(rep.rejectionCodes).toContain("deidentification_leak_detected");
        const serializedReport = JSON.stringify(rep);
        for (const s of secrets) {
          expect(serializedReport).not.toContain(s);
        }
      }

      // Positive control: masked/de-identified log array and phone/cipher booleans pass with zero findings
      const cleanBundle = buildSyntheticBundle();
      cleanBundle.scenarios[0]!.environment = {
        phone_sha12: digest12(normalizedLandline),
        log: JSON.stringify([{ card_last4: "2222", payToken_length: 24 }]),
        cipher_roundtrip: true,
        dbTokenEnvelopeCleared: true,
      };
      expect(scanDeidentifiedPayloadForLeaks(cleanBundle)).toEqual([]);
      const cleanRep = evaluateSrLiveFinanceEvidence(cleanBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(cleanRep.offlineCorrelationPassed).toBe(true);
      expect(cleanRep.liveAcceptancePassed).toBe(false);
    });
  });

  describe("BE. Round-10 Finding 5 — Cross-version / cross-order validation on erpReconciliation.kind=missing", () => {
    it("rejects mismatched candidateSha or orderId on kind=missing while preserving null/same-version placeholders and standalone C074 issues", () => {
      const badShaBundle = buildSyntheticBundle({
        erpReconciliation: {
          kind: "missing",
          candidateSha: HISTORICAL_2C0AC440_SHA,
          orderId: PRIMARY_ORDER_ID,
          erpContractStatus: "undefined_in_repo",
        },
      });
      const badShaReport = evaluateSrLiveFinanceEvidence(badShaBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(badShaReport.offlineCorrelationPassed).toBe(false);
      expect(badShaReport.liveAcceptancePassed).toBe(false);
      expect(badShaReport.erpClassification.category).toBe(
        "rejected_invalid_erp_receipt",
      );
      expect(badShaReport.rejectionCodes).toContain(
        "cross_version_candidate_sha_mismatch",
      );

      const badOrderBundle = buildSyntheticBundle({
        erpReconciliation: {
          kind: "missing",
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: TIMEOUT_ORDER_ID,
          erpContractStatus: "undefined_in_repo",
        },
      });
      const badOrderReport = evaluateSrLiveFinanceEvidence(badOrderBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(badOrderReport.offlineCorrelationPassed).toBe(false);
      expect(badOrderReport.liveAcceptancePassed).toBe(false);
      expect(badOrderReport.erpClassification.category).toBe(
        "rejected_invalid_erp_receipt",
      );
      expect(badOrderReport.rejectionCodes).toContain(
        "cross_order_correlation_mismatch",
      );

      // Positive controls: null SHA/orderId missing placeholder & matching same-version/same-order placeholder
      for (const erp of [
        {
          kind: "missing" as const,
          candidateSha: null,
          orderId: null,
          erpContractStatus: "undefined_in_repo" as const,
        },
        {
          kind: "missing" as const,
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          erpContractStatus: "undefined_in_repo" as const,
        },
      ]) {
        const ok = evaluateSrLiveFinanceEvidence(
          buildSyntheticBundle({ erpReconciliation: erp }),
          { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
        );
        expect(ok.offlineCorrelationPassed).toBe(true);
        expect(ok.liveAcceptancePassed).toBe(false);
        expect(ok.erpClassification.category).toBe(
          "missing_erp_contract_or_receipt",
        );
      }
    });
  });

  describe("BF. Round-10 Finding 6 — Step 06 ecpay/callback cannot claim order-result JSON fields", () => {
    it("verifies PaymentMethodController callback vs order-result responses and rejects step 06 ecpay/callback claiming bindStatus/paymentMethodId/card_last4", async () => {
      const stubMethods = {
        verifyNotification: async () => ({
          status: "completed" as const,
          operation_key: "pax:bind:r10",
          method: {
            payment_method_id: PRIMARY_METHOD_ID,
            psp_name: "ecpay",
            last4: "2222",
            card_type: "Credit",
            expiry_month: 12,
            expiry_year: 2030,
            is_default: true,
            status: "active",
          },
        }),
      } as unknown as PaymentMethodService;
      const controller = new PaymentMethodController(
        stubMethods,
        {} as unknown as PassengerAccountService,
      );
      const callbackResp = await controller.verifyNotification({});
      const orderResultResp = await controller.verifyOrderResult({});
      expect(callbackResp).toBe("1|OK");
      expect(orderResultResp).toMatchObject({
        data: {
          status: "completed",
          method: { payment_method_id: PRIMARY_METHOD_ID, last4: "2222" },
        },
      });

      // Counterexample: step 06 ecpay/callback claiming order-result JSON fields under public_server_to_server_callback
      const badStep06Callback = buildSyntheticBundle();
      badStep06Callback.scenarios[0]!.callbackDelivery.mode =
        "public_server_to_server_callback";
      badStep06Callback.scenarios[0]!.steps = [
        {
          name: "06_three_d_verification",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/payment-methods/ecpay/callback",
            controllerHttpStatus: 200,
            bindStatus: "completed",
            paymentMethodId: PRIMARY_METHOD_ID,
            card_last4: "2222",
          },
          error: null,
        },
      ];
      const badRep = evaluateSrLiveFinanceEvidence(badStep06Callback, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(badRep.offlineCorrelationPassed).toBe(false);
      expect(badRep.rejectionCodes).toContain(
        "callback_controller_verification_failed",
      );
      expect(badRep.rejectionCodes).toContain("pax_source_step_mismatch");

      // Positive controls: standalone public_server_to_server_callback (with/without confirmation-only step 06) and normal order-result
      const standalonePublic = buildSyntheticBundle();
      standalonePublic.scenarios[0]!.callbackDelivery.mode =
        "public_server_to_server_callback";
      (
        standalonePublic.scenarios[0]!.callbackDelivery as unknown as Record<
          string,
          unknown
        >
      ).forwardedControllerEndpoint =
        "POST /api/passenger-app/payment-methods/ecpay/callback";
      expect(
        evaluateSrLiveFinanceEvidence(standalonePublic, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      const confirmOnlyCallback = buildSyntheticBundle();
      confirmOnlyCallback.scenarios[0]!.callbackDelivery.mode =
        "public_server_to_server_callback";
      confirmOnlyCallback.scenarios[0]!.steps = [
        {
          name: "06_three_d_verification",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/payment-methods/ecpay/callback",
            controllerHttpStatus: 200,
          },
          error: null,
        },
      ];
      expect(
        evaluateSrLiveFinanceEvidence(confirmOnlyCallback, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      const normalOrderResult = buildSyntheticBundle();
      normalOrderResult.scenarios[0]!.steps = [
        {
          name: "06_three_d_verification",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/payment-methods/ecpay/order-result",
            controllerHttpStatus: 200,
            bindStatus: "completed",
            paymentMethodId: PRIMARY_METHOD_ID,
            card_last4: "2222",
          },
          error: null,
        },
      ];
      expect(
        evaluateSrLiveFinanceEvidence(normalOrderResult, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });
  });

  describe("BG. Round-11 Finding 1 — Callback envelope diagnostics (header/Timestamp/TransCode) and forwardedControllerEndpoint fallback check", () => {
    it("rejects diagnoseEnvelopeVerification outcomes for invalid RqHeader/Timestamp/TransCode while preserving omitted/null header & omitted TransCode, and rejects callbackDelivery.forwardedControllerEndpoint=ecpay/callback when step 06 claims order-result fields", async () => {
      const merchantId = "2000132";
      const hashKey = "ejCk326UnaZWKisg";
      const hashIv = "q9jcZX8Ib9LM8wYk";
      const nowSeconds = Math.floor(Date.now() / 1000);
      const now = () => new Date(nowSeconds * 1000);
      const provider = new EcpayPaymentProvider({
        merchantId,
        hashKey,
        hashIv,
        sandbox: true,
        now,
      });
      const service = new PaymentMethodService(
        {} as unknown as PaymentMethodRepository,
        { provider } as unknown as PaymentRuntime,
      );
      const controller = new PaymentMethodController(
        service,
        {} as unknown as PassengerAccountService,
      );

      const validEnv = buildEcpayEnvelope({
        merchantId,
        hashKey,
        hashIv,
        timestamp: nowSeconds,
        data: {
          RtnCode: 1,
          MerchantMemberID: deriveEcpayMerchantMemberId(
            "pax-r11-bg",
            merchantId,
          ),
          BindCardID: "synthetic-bind-r11",
          CardInfo: {
            Card4No: "2222",
            CardType: "Credit",
            ExpireDate: "203012",
          },
        },
      });

      const invalidMutators: Array<(env: Record<string, unknown>) => void> = [
        (env) => {
          env.RqHeader = {};
        },
        (env) => {
          env.RqHeader = { Timestamp: "no" };
        },
        (env) => {
          env.RqHeader = "broken";
        },
        (env) => {
          env.TransCode = "no";
        },
      ];

      for (const mutate of invalidMutators) {
        const badEnv = structuredClone(validEnv) as unknown as Record<
          string,
          unknown
        >;
        mutate(badEnv);
        const raw = JSON.stringify(badEnv);

        let caught: unknown = null;
        try {
          await controller.verifyOrderResult(badEnv);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(ApiRequestError);
        expect((caught as ApiRequestError).getStatus()).toBe(400);
        expect((caught as ApiRequestError).code).toBe("invalid_signature");

        const diag = diagnoseEnvelopeVerification({
          raw,
          merchantId,
          hashKey,
          hashIv,
          nowSeconds,
        });

        const badBundle = buildSyntheticBundle();
        badBundle.scenarios[0]!.steps = [
          {
            name: "06_three_d_verification",
            status: "passed",
            startedAt: "2026-12-13T00:00:01.000Z",
            finishedAt: "2026-12-13T00:00:02.000Z",
            outcome: {
              ...diag,
              controllerEndpoint:
                "POST /api/passenger-app/payment-methods/ecpay/order-result",
              controllerHttpStatus: 200,
              bindStatus: "completed",
            },
            error: null,
          },
        ];
        const badRep = evaluateSrLiveFinanceEvidence(badBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(badRep.offlineCorrelationPassed).toBe(false);
        expect(badRep.liveAcceptancePassed).toBe(false);
        expect(badRep.rejectionCodes).toContain(
          "callback_controller_verification_failed",
        );
      }

      // Positive controls: omitted RqHeader + omitted TransCode, RqHeader: null + omitted TransCode, and full valid envelope
      const omittedHeaderEnv: Record<string, unknown> = {
        MerchantID: validEnv.MerchantID,
        Data: validEnv.Data,
      };
      const nullHeaderEnv: Record<string, unknown> = {
        MerchantID: validEnv.MerchantID,
        RqHeader: null,
        Data: validEnv.Data,
      };
      for (const goodEnv of [omittedHeaderEnv, nullHeaderEnv, validEnv]) {
        const diag = diagnoseEnvelopeVerification({
          raw: JSON.stringify(goodEnv),
          merchantId,
          hashKey,
          hashIv,
          nowSeconds,
        });
        const goodBundle = buildSyntheticBundle();
        goodBundle.scenarios[0]!.steps = [
          {
            name: "06_three_d_verification",
            status: "passed",
            startedAt: "2026-12-13T00:00:01.000Z",
            finishedAt: "2026-12-13T00:00:02.000Z",
            outcome: {
              ...diag,
              controllerEndpoint:
                "POST /api/passenger-app/payment-methods/ecpay/order-result",
              controllerHttpStatus: 200,
              bindStatus: "completed",
            },
            error: null,
          },
        ];
        const okRep = evaluateSrLiveFinanceEvidence(goodBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(okRep.offlineCorrelationPassed).toBe(true);
        expect(okRep.liveAcceptancePassed).toBe(false);
      }

      // Counterexample: controllerEndpoint moved from step 06 to callbackDelivery.forwardedControllerEndpoint=ecpay/callback
      const movedEndpointBundle = buildSyntheticBundle();
      movedEndpointBundle.scenarios[0]!.callbackDelivery.mode =
        "public_server_to_server_callback";
      (
        movedEndpointBundle.scenarios[0]!.callbackDelivery as unknown as Record<
          string,
          unknown
        >
      ).forwardedControllerEndpoint =
        "POST /api/passenger-app/payment-methods/ecpay/callback";
      movedEndpointBundle.scenarios[0]!.steps = [
        {
          name: "06_three_d_verification",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            controllerHttpStatus: 200,
            bindStatus: "completed",
            paymentMethodId: PRIMARY_METHOD_ID,
            card_last4: "2222",
          },
          error: null,
        },
      ];
      const movedRep = evaluateSrLiveFinanceEvidence(movedEndpointBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(movedRep.offlineCorrelationPassed).toBe(false);
      expect(movedRep.liveAcceptancePassed).toBe(false);
      expect(movedRep.rejectionCodes).toContain(
        "callback_controller_verification_failed",
      );
      expect(movedRep.rejectionCodes).toContain("pax_source_step_mismatch");

      // Positive control: pure 1|OK callback with forwardedControllerEndpoint and no order-result-only fields
      const purePublicCb = buildSyntheticBundle();
      purePublicCb.scenarios[0]!.callbackDelivery.mode =
        "public_server_to_server_callback";
      (
        purePublicCb.scenarios[0]!.callbackDelivery as unknown as Record<
          string,
          unknown
        >
      ).forwardedControllerEndpoint =
        "POST /api/passenger-app/payment-methods/ecpay/callback";
      purePublicCb.scenarios[0]!.steps = [
        {
          name: "06_three_d_verification",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            controllerHttpStatus: 200,
          },
          error: null,
        },
      ];
      expect(
        evaluateSrLiveFinanceEvidence(purePublicCb, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });
  });

  describe("BH. Round-11 Finding 2 — Masked QueryTrade RefundStatus/CancelStatus/BackStatus and RtnValue Status=Closed+close_data", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runRecordedQueryRefund = async (
      queryResponse: Record<string, unknown>,
    ) => {
      const mtn = deriveEcpayMerchantTradeNo(`pax:capture:${PRIMARY_ORDER_ID}`);
      const tradeNo = "2610241000008888";
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: queryResponse,
          timestamp: Math.floor(now().getTime() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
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
        return { result, records, tradeNo };
      } finally {
        vi.restoreAllMocks();
      }
    };

    const makeCaptureCall = (s: PaymentScenarioReceipt) => ({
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
        totalAmount: "85",
      },
      error: null,
    });

    it("accepts honest completed/failed receipts for masked RefundStatus/CancelStatus/BackStatus and RtnValue Status=Closed+close_data while rejecting 503/unknown and preserving action count/order checks", async () => {
      const cases = [
        {
          label: "CloseStatus=1 + RefundStatus=1",
          payload: {
            RtnCode: 1,
            CloseStatus: "1",
            TotalAmount: 85,
            RefundStatus: 1,
          },
          expectedOutcome: "completed" as const,
          closeStatusField: "1" as string | null,
          expectedMissing: [
            "refund_query_trade_refund_status_unrecorded_by_masker",
            "refund_query_trade_amount_unrecorded_by_masker",
          ],
        },
        {
          label: "CloseStatus=1 + RefundStatus=-1",
          payload: {
            RtnCode: 1,
            CloseStatus: "1",
            TotalAmount: 85,
            RefundStatus: -1,
          },
          expectedOutcome: "failed" as const,
          closeStatusField: "1" as string | null,
          expectedMissing: [
            "refund_query_trade_refund_status_unrecorded_by_masker",
            "refund_query_trade_amount_unrecorded_by_masker",
          ],
        },
        {
          label: "CloseStatus=2 + CancelStatus=1",
          payload: {
            RtnCode: 1,
            CloseStatus: "2",
            TotalAmount: 85,
            CancelStatus: 1,
          },
          expectedOutcome: "completed" as const,
          closeStatusField: "2" as string | null,
          expectedMissing: [
            "refund_query_trade_refund_status_unrecorded_by_masker",
            "refund_query_trade_amount_unrecorded_by_masker",
          ],
        },
        {
          label: "CloseStatus=0 + BackStatus=-1",
          payload: {
            RtnCode: 1,
            CloseStatus: "0",
            TotalAmount: 85,
            BackStatus: -1,
          },
          expectedOutcome: "failed" as const,
          closeStatusField: "0" as string | null,
          expectedMissing: [
            "refund_query_trade_refund_status_unrecorded_by_masker",
            "refund_query_trade_amount_unrecorded_by_masker",
          ],
        },
        {
          label: "RtnValue Status=Closed + close_data Refunded",
          payload: {
            RtnValue: {
              Status: "Closed",
              amount: 85,
              close_data: [{ status: "Refunded", amount: 85 }],
            },
          },
          expectedOutcome: "completed" as const,
          closeStatusField: null,
          expectedMissing: [
            "refund_query_trade_lifecycle_unrecorded_by_masker",
          ],
        },
      ];

      for (const c of cases) {
        const run = await runRecordedQueryRefund(c.payload);
        expect(run.records).toHaveLength(1);
        const isCompleted = c.expectedOutcome === "completed";
        if (isCompleted) {
          expect(run.result.status).toBe("completed");
        } else {
          expect(run.result).toEqual({
            status: "failed",
            error: "card_declined",
            retryable: false,
          });
        }
        const refDigest =
          run.result.status === "completed"
            ? digest12(run.result.providerRef)
            : null;
        const b = buildSyntheticBundle();
        const s = b.scenarios[0]!;
        s.paymentOutcome.tradeNo_sha12 = digest12(run.tradeNo);
        if (isCompleted) {
          s.dualLedger.chargeRecord.status = "refunded";
          s.dualLedger.billingPayment.status = "refunded";
          (
            s.dualLedger.chargeRecord as Record<string, unknown>
          ).providerRefundRef_sha12 = refDigest;
          (
            s.dualLedger.billingPayment as Record<string, unknown>
          ).providerRefundRef_sha12 = refDigest;
        }
        const classification = isCompleted
          ? ("stage_refund_succeeded_via_product_controller" as const)
          : ("stage_refund_not_supported_or_unconfirmed_in_stage" as const);
        const httpStatus = isCompleted ? 201 : 409;
        const replayStatus = isCompleted ? 201 : null;
        const dbStatus = isCompleted
          ? ("refunded" as const)
          : ("captured" as const);
        const journal = isCompleted
          ? ("completed" as const)
          : ("failed" as const);
        const errorCode = isCompleted ? null : "payment_refund_failed";

        b.refundRecord = {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          paymentId: PRIMARY_PAYMENT_ID,
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
          controllerHttpStatus: httpStatus,
          refundReplayHttpStatus: replayStatus,
          dbChargeStatusAfterRefund: dbStatus,
          dbBillingStatusAfterRefund: dbStatus,
          dbRefundJournalOutcome: journal,
          providerRefundRef_sha12: refDigest,
          errorCode,
          classification,
        };
        s.refund = {
          classification,
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          controllerHttpStatus: httpStatus,
          postRefundDbStatus: dbStatus,
          queryTradeHttp: run.records[0]!.httpStatus,
          queryTradeRtnCode: run.records[0]!.rtnCode,
          queryTradeCloseStatus: c.closeStatusField,
          doActionAttempted: false,
          doActionHttp: null,
          doActionRtnCode: null,
          ...(refDigest ? { providerRefundRef_sha12: refDigest } : {}),
        };
        s.steps = [
          {
            name: "09_refund_attempt",
            status: "passed",
            startedAt: run.records[0]!.startedAt,
            finishedAt: recordsFinishIso(run.records),
            outcome: {
              controllerEndpoint:
                "POST /api/passenger-app/platform/rides/:orderId/refund",
              controllerHttpStatus: httpStatus,
              refundReplayHttpStatus: replayStatus,
              dbChargeStatusAfterRefund: dbStatus,
              dbBillingStatusAfterRefund: dbStatus,
              dbRefundJournalOutcome: journal,
              providerRefundRef_sha12: refDigest,
              errorCode,
            },
            error: null,
          },
        ];
        s.calls = [
          makeCaptureCall(s),
          ...(run.records as unknown as Record<string, unknown>[]),
        ];
        const rep = evaluateSrLiveFinanceEvidence(b, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(true);
        expect(rep.liveAcceptancePassed).toBe(false);
        for (const m of c.expectedMissing) {
          expect(rep.missingEvidence).not.toContain(m);
        }
      }

      // Negative control: CloseStatus="1" (0 DoActions) and RtnValue Status="Closed" (no RtnCode, 0 DoActions)
      // still reject provable contradictions (pre-PSP payment_provider_unavailable, refunded dual ledger,
      // or non-1 RtnCode claiming 503/unknown)
      const close1Run = await runRecordedQueryRefund({
        RtnCode: 1,
        CloseStatus: "1",
        TotalAmount: 85,
        RefundStatus: 1,
      });
      const rtnClosedRun = await runRecordedQueryRefund({
        RtnValue: {
          Status: "Closed",
          amount: 85,
          close_data: [{ status: "Refunded", amount: 85 }],
        },
      });
      for (const badRun of [close1Run, rtnClosedRun]) {
        const badPrePsp503 = buildSyntheticBundle();
        const sPre = badPrePsp503.scenarios[0]!;
        sPre.paymentOutcome.tradeNo_sha12 = digest12(badRun.tradeNo);
        sPre.refund = {
          classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          controllerHttpStatus: 503,
          postRefundDbStatus: "captured",
          queryTradeHttp: badRun.records[0]!.httpStatus,
          queryTradeRtnCode: badRun.records[0]!.rtnCode,
          queryTradeCloseStatus:
            (badRun.records[0]!.fields.closeStatus as string | null) ?? null,
          doActionAttempted: false,
          doActionHttp: null,
          doActionRtnCode: null,
        };
        sPre.steps = [
          {
            name: "09_refund_attempt",
            status: "passed",
            startedAt: "2026-12-13T00:00:01.000Z",
            finishedAt: "2026-12-13T00:00:02.000Z",
            outcome: {
              controllerEndpoint:
                "POST /api/passenger-app/platform/rides/:orderId/refund",
              controllerHttpStatus: 503,
              refundReplayHttpStatus: null,
              dbChargeStatusAfterRefund: "captured",
              dbBillingStatusAfterRefund: "captured",
              dbRefundJournalOutcome: null,
              providerRefundRef_sha12: null,
              errorCode: "payment_provider_unavailable",
            },
            error: null,
          },
        ];
        sPre.calls = [
          makeCaptureCall(sPre),
          ...(badRun.records as unknown as Record<string, unknown>[]),
        ];
        const preRep = evaluateSrLiveFinanceEvidence(badPrePsp503, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(preRep.offlineCorrelationPassed).toBe(false);
        expect(preRep.rejectionCodes).toContain("pax_source_call_mismatch");

        const badRefunded503 = buildSyntheticBundle();
        const sRef = badRefunded503.scenarios[0]!;
        sRef.paymentOutcome.tradeNo_sha12 = digest12(badRun.tradeNo);
        sRef.dualLedger.chargeRecord.status = "refunded";
        sRef.dualLedger.billingPayment.status = "refunded";
        sRef.refund = {
          classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          controllerHttpStatus: 503,
          postRefundDbStatus: "captured",
          queryTradeHttp: badRun.records[0]!.httpStatus,
          queryTradeRtnCode: badRun.records[0]!.rtnCode,
          queryTradeCloseStatus:
            (badRun.records[0]!.fields.closeStatus as string | null) ?? null,
          doActionAttempted: false,
          doActionHttp: null,
          doActionRtnCode: null,
        };
        sRef.steps = [
          {
            name: "09_refund_attempt",
            status: "passed",
            startedAt: "2026-12-13T00:00:01.000Z",
            finishedAt: "2026-12-13T00:00:02.000Z",
            outcome: {
              controllerEndpoint:
                "POST /api/passenger-app/platform/rides/:orderId/refund",
              controllerHttpStatus: 503,
              refundReplayHttpStatus: null,
              dbChargeStatusAfterRefund: "captured",
              dbBillingStatusAfterRefund: "captured",
              dbRefundJournalOutcome: "unknown",
              providerRefundRef_sha12: null,
              errorCode: "payment_processing_pending",
            },
            error: null,
          },
        ];
        sRef.calls = [
          makeCaptureCall(sRef),
          ...(badRun.records as unknown as Record<string, unknown>[]),
        ];
        const refRep = evaluateSrLiveFinanceEvidence(badRefunded503, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(refRep.offlineCorrelationPassed).toBe(false);
        expect(refRep.rejectionCodes).toContain("pax_source_refund_mismatch");
        expect(refRep.rejectionCodes).toContain(
          "refunded_ledger_missing_refund_receipt",
        );
      }
    });
  });

  describe("BI. Round-11 Finding 3 — Same-order bundle.refundRecord corroboration, standalone acceptance.refund_recorded, and omitted-calls refund action validation", () => {
    const makeCaptureCall = (s: PaymentScenarioReceipt) => ({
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
        totalAmount: "85",
      },
      error: null,
    });

    const stageRefund: RefundRecordEvidence = {
      candidateSha: CURRENT_CANDIDATE_SHA,
      orderId: PRIMARY_ORDER_ID,
      paymentId: PRIMARY_PAYMENT_ID,
      controllerEndpoint:
        "POST /api/passenger-app/platform/rides/:orderId/refund",
      refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
      controllerHttpStatus: 201,
      refundReplayHttpStatus: 201,
      dbChargeStatusAfterRefund: "refunded",
      dbBillingStatusAfterRefund: "refunded",
      dbRefundJournalOutcome: "completed",
      providerRefundRef_sha12: syntheticDigest12("stage-refund-r11"),
      errorCode: null,
      classification: "stage_refund_succeeded_via_product_controller",
    };

    const makeValid09Calls = (s: PaymentScenarioReceipt) => [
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
        rtnCode: 1,
        rtnMsg: null,
        responseVerified: true,
        fields: {
          merchantTradeNo_sha12: s.paymentOutcome.merchantTradeNo_sha12,
          tradeNo_sha12: s.paymentOutcome.tradeNo_sha12,
          closeStatus: "1",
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
        rtnMsg: null,
        responseVerified: true,
        fields: {
          merchantTradeNo_sha12: s.paymentOutcome.merchantTradeNo_sha12,
          tradeNo_sha12: s.paymentOutcome.tradeNo_sha12,
        },
        error: null,
      },
    ];

    it("accepts same-order bundle.refundRecord corroborating 09 calls without s.steps/s.refund while preserving cross-order/missing-record/capture-only rejections", () => {
      // Positive control: b.refundRecord=stageRefund + s.calls=[capture, QueryTrade, DoAction] with no s.steps/s.refund
      const corroborated = buildSyntheticBundle();
      corroborated.refundRecord = stageRefund;
      corroborated.scenarios[0]!.calls = makeValid09Calls(
        corroborated.scenarios[0]!,
      );
      const okRep = evaluateSrLiveFinanceEvidence(corroborated, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(okRep.offlineCorrelationPassed).toBe(true);
      expect(okRep.liveAcceptancePassed).toBe(false);
      expect(okRep.refundClassification.category).toBe(
        "stage_refund_receipt_recorded",
      );

      // Negative control 1: no b.refundRecord
      const missingRec = buildSyntheticBundle();
      missingRec.refundRecord = null;
      missingRec.scenarios[0]!.calls = makeValid09Calls(
        missingRec.scenarios[0]!,
      );
      expect(
        evaluateSrLiveFinanceEvidence(missingRec, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(false);

      // Negative control 2: cross-order b.refundRecord
      const crossOrder = buildSyntheticBundle();
      crossOrder.refundRecord = {
        ...stageRefund,
        orderId: TIMEOUT_ORDER_ID,
        paymentId: TIMEOUT_PAYMENT_ID,
        refundIdempotencyKey: `pax:refund:${TIMEOUT_ORDER_ID}`,
      };
      crossOrder.scenarios[0]!.calls = makeValid09Calls(
        crossOrder.scenarios[0]!,
      );
      expect(
        evaluateSrLiveFinanceEvidence(crossOrder, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(false);

      // Negative control 3: b.refundRecord with capture-only s.calls
      const captureOnly = buildSyntheticBundle();
      captureOnly.refundRecord = stageRefund;
      captureOnly.scenarios[0]!.calls = [
        makeCaptureCall(captureOnly.scenarios[0]!),
      ];
      expect(
        evaluateSrLiveFinanceEvidence(captureOnly, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(false);
    });

    it("independently validates acceptance.refund_recorded type and eligibility across scenarios", () => {
      // Declined and uncaptured timeout scenarios with refund_recorded: true
      for (const idx of [1, 2] as const) {
        const b = buildSyntheticBundle();
        b.scenarios[idx]!.acceptance = { refund_recorded: true };
        const rep = evaluateSrLiveFinanceEvidence(b, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(false);
        expect(rep.rejectionCodes).toContain("refund_target_not_captured");
        expect(rep.rejectionCodes).toContain("pax_source_acceptance_mismatch");
      }

      // Non-boolean string "true" on captured scenario
      const strFlag = buildSyntheticBundle();
      (strFlag.scenarios[0]!.acceptance as Record<string, unknown>) = {
        refund_recorded: "true",
      };
      const strRep = evaluateSrLiveFinanceEvidence(strFlag, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(strRep.offlineCorrelationPassed).toBe(false);
      expect(strRep.rejectionCodes).toContain("pax_source_acceptance_mismatch");

      // Positive control: declined scenario with refund_recorded: false passes
      const okDeclined = buildSyntheticBundle();
      okDeclined.scenarios[1]!.acceptance = { refund_recorded: false };
      expect(
        evaluateSrLiveFinanceEvidence(okDeclined, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });

    it("rejects contradictory action/query fields on omitted-calls not_attempted and 409/failed refund summaries while preserving pre-PSP 503", () => {
      // Counterexample 1: omitted calls, classification="not_attempted" with queryTrade/doAction attempted=true
      const notAttemptedWithActions = buildSyntheticBundle();
      notAttemptedWithActions.scenarios[0]!.refund = {
        classification: "not_attempted",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: null,
        postRefundDbStatus: null,
        queryTradeHttp: 200,
        queryTradeRtnCode: 1,
        doActionAttempted: true,
        doActionHttp: 200,
        doActionRtnCode: 1,
      };
      const r1 = evaluateSrLiveFinanceEvidence(notAttemptedWithActions, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(r1.offlineCorrelationPassed).toBe(false);
      expect(r1.rejectionCodes).toContain("stage_refund_contract_violation");

      // Counterexample 2: omitted calls, 409/failed with matching step 09 and b.refundRecord but doActionRtnCode=1
      const failedWithRtn1 = buildSyntheticBundle();
      failedWithRtn1.refundRecord = {
        ...stageRefund,
        controllerHttpStatus: 409,
        refundReplayHttpStatus: null,
        dbChargeStatusAfterRefund: "captured",
        dbBillingStatusAfterRefund: "captured",
        dbRefundJournalOutcome: "failed",
        providerRefundRef_sha12: null,
        errorCode: "payment_refund_failed",
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
      };
      failedWithRtn1.scenarios[0]!.refund = {
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 409,
        postRefundDbStatus: "captured",
        queryTradeHttp: 200,
        queryTradeRtnCode: 1,
        queryTradeCloseStatus: "1",
        doActionAttempted: true,
        doActionHttp: 200,
        doActionRtnCode: 1,
      };
      failedWithRtn1.scenarios[0]!.steps = [
        {
          name: "09_refund_attempt",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/platform/rides/:orderId/refund",
            controllerHttpStatus: 409,
            refundReplayHttpStatus: null,
            dbChargeStatusAfterRefund: "captured",
            dbBillingStatusAfterRefund: "captured",
            dbRefundJournalOutcome: "failed",
            providerRefundRef_sha12: null,
            errorCode: "payment_refund_failed",
          },
          error: null,
        },
      ];
      const r2 = evaluateSrLiveFinanceEvidence(failedWithRtn1, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(r2.offlineCorrelationPassed).toBe(false);
      expect(r2.rejectionCodes).toContain("stage_refund_contract_violation");

      // Positive control 1: doActionRtnCode=10100001 passes
      const honest409 = structuredClone(failedWithRtn1);
      honest409.scenarios[0]!.refund!.doActionRtnCode = 10100001;
      expect(
        evaluateSrLiveFinanceEvidence(honest409, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Positive control 2: pre-PSP 503 with null query/action fields passes
      const prePsp503 = buildSyntheticBundle();
      prePsp503.scenarios[0]!.refund = {
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 503,
        postRefundDbStatus: "captured",
        queryTradeHttp: null,
        queryTradeRtnCode: null,
        queryTradeCloseStatus: null,
        doActionAttempted: false,
        doActionHttp: null,
        doActionRtnCode: null,
      };
      prePsp503.scenarios[0]!.steps = [
        {
          name: "09_refund_attempt",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/platform/rides/:orderId/refund",
            controllerHttpStatus: 503,
            refundReplayHttpStatus: null,
            dbChargeStatusAfterRefund: "captured",
            dbBillingStatusAfterRefund: "captured",
            dbRefundJournalOutcome: null,
            providerRefundRef_sha12: null,
            errorCode: "payment_provider_unavailable",
          },
          error: null,
        },
      ];
      expect(
        evaluateSrLiveFinanceEvidence(prePsp503, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });
  });

  describe("BJ. Round-11 Finding 4 — Nested stringified array & underscore-prefixed ECPay MerchantTradeNo/MerchantMemberID leak detection", () => {
    it("detects nested JSON/form strings inside JSON arrays and underscore-prefixed DR.../mbr_... IDs without echoing secrets", () => {
      const b0 = buildSyntheticBundle();
      const s0 = b0.scenarios[0]!;
      const rawTradeNo = deriveEcpayMerchantTradeNo(
        s0.productOrder.captureIdempotencyKey,
      );
      const rawMemberId = deriveEcpayMerchantMemberId(
        "synthetic-passenger",
        "syntheticMerchant",
      );
      const x = { BindCardPayToken: "SYNTHETIC_ONLY" };

      const leakVectors: Array<{ value: string; secret: string }> = [
        {
          value: JSON.stringify([JSON.stringify(x)]),
          secret: "SYNTHETIC_ONLY",
        },
        {
          value: JSON.stringify([new URLSearchParams(x).toString()]),
          secret: "SYNTHETIC_ONLY",
        },
        {
          value: `capture_${rawTradeNo}`,
          secret: rawTradeNo,
        },
        {
          value: `stage_${rawMemberId}`,
          secret: rawMemberId,
        },
      ];

      for (const { value, secret } of leakVectors) {
        const b = buildSyntheticBundle();
        b.scenarios[0]!.environment = { log: value };
        const findings = scanDeidentifiedPayloadForLeaks(b);
        expect(findings.length).toBeGreaterThan(0);
        expect(JSON.stringify(findings)).not.toContain(secret);

        const rep = evaluateSrLiveFinanceEvidence(b, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(false);
        expect(rep.liveAcceptancePassed).toBe(false);
        expect(rep.rejectionCodes).toContain("deidentification_leak_detected");
        expect(JSON.stringify(rep)).not.toContain(secret);
      }

      // Positive control: safe arrays and _sha12 digests pass cleanly
      const clean = buildSyntheticBundle();
      clean.scenarios[0]!.environment = {
        log: JSON.stringify([
          JSON.stringify({ card_last4: "2222", payToken_length: 24 }),
          "card_last4=2222",
        ]),
        merchantTradeNo_sha12: digest12(rawTradeNo),
        merchantMemberId_sha12: digest12(rawMemberId),
      };
      expect(scanDeidentifiedPayloadForLeaks(clean)).toEqual([]);
      expect(
        evaluateSrLiveFinanceEvidence(clean, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });
  });

  describe("BK. Round-11 Finding 5 — 06b_cancel_binding_authorization call reconciliation and step 07 isDefault / step 08 need3D checks", () => {
    const makeCaptureCall = (s: PaymentScenarioReceipt) => ({
      step: "08_capture_with_card_id",
      endpoint: "/Merchant/CreatePaymentWithCardID",
      host: new URL(ECPAY_STAGE_BASE_URL).host,
      startedAt: "2026-12-13T00:00:05.000Z",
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
        totalAmount: "85",
      },
      error: null,
    });

    it("reconciles 06b_cancel_binding_authorization against attached calls (separate from 09) and enforces 07 isDefault=true and 08 need3D=0", () => {
      // Counterexample 1: 06b passed with capture-only calls
      const missingCancelCall = buildSyntheticBundle();
      missingCancelCall.scenarios[0]!.steps = [
        {
          name: "06b_cancel_binding_authorization",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            invokedBy: "PaymentMethodService.verifyNotification",
            attempted: true,
            httpStatus: 200,
            transCode: 1,
            rtnCode: 1,
            rtnMsg: null,
          },
          error: null,
        },
      ];
      missingCancelCall.scenarios[0]!.calls = [
        makeCaptureCall(missingCancelCall.scenarios[0]!),
      ];
      const r1 = evaluateSrLiveFinanceEvidence(missingCancelCall, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(r1.offlineCorrelationPassed).toBe(false);
      expect(r1.rejectionCodes).toContain("pax_source_call_mismatch");
      expect(r1.rejectionCodes).toContain("pax_source_step_mismatch");

      // Counterexample 2: 06b claims rtnCode=1 while preceding 06_three_d_verification Credit/DoAction returned rtnCode=10100001
      const mismatchedCancelCall = structuredClone(missingCancelCall);
      mismatchedCancelCall.scenarios[0]!.calls = [
        {
          step: "06_three_d_verification",
          endpoint: "/1.0.0/Credit/DoAction",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: "2026-12-13T00:00:00.500Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 10100001,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: syntheticDigest12("bind-mtn-06"),
            tradeNo_sha12: syntheticDigest12("bind-trade-06"),
          },
          error: null,
        },
        makeCaptureCall(mismatchedCancelCall.scenarios[0]!),
      ];
      const r2 = evaluateSrLiveFinanceEvidence(mismatchedCancelCall, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(r2.offlineCorrelationPassed).toBe(false);
      expect(r2.rejectionCodes).toContain("pax_source_call_mismatch");
      expect(r2.rejectionCodes).toContain("pax_source_step_mismatch");

      // Positive control 1: matching 06b + 06_three_d_verification DoAction rtnCode=1 (plus separate 09 calls)
      const matchedCancel = structuredClone(mismatchedCancelCall);
      (
        matchedCancel.scenarios[0]!.calls![0] as Record<string, unknown>
      ).rtnCode = 1;
      expect(
        evaluateSrLiveFinanceEvidence(matchedCancel, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Positive control 2: honest cancel failure (rtnCode=10100001 + QueryTrade check)
      const honestFailedCancel = structuredClone(mismatchedCancelCall);
      (
        honestFailedCancel.scenarios[0]!.steps![0]!.outcome as Record<
          string,
          unknown
        >
      ).rtnCode = 10100001;
      honestFailedCancel.scenarios[0]!.calls = [
        honestFailedCancel.scenarios[0]!.calls![0]!,
        {
          step: "06_three_d_verification",
          endpoint: "/1.0.0/CreditDetail/QueryTrade",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: "2026-12-13T00:00:00.800Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: { status: "CANCELLED" },
          error: null,
        },
        makeCaptureCall(honestFailedCancel.scenarios[0]!),
      ];
      expect(
        evaluateSrLiveFinanceEvidence(honestFailedCancel, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Counterexample 3: 07 passed with isDefault=false
      const badStep07 = buildSyntheticBundle();
      badStep07.scenarios[0]!.steps = [
        {
          name: "07_bound_card_masked",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            paymentMethodId: PRIMARY_METHOD_ID,
            card_last4: "2222",
            isDefault: false,
          },
          error: null,
        },
      ];
      const r07 = evaluateSrLiveFinanceEvidence(badStep07, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(r07.offlineCorrelationPassed).toBe(false);
      expect(r07.rejectionCodes).toContain("pax_source_step_mismatch");

      // Counterexample 4: 08 passed with need3D=1
      const badStep08 = buildSyntheticBundle();
      badStep08.scenarios[0]!.steps = [
        {
          name: "08_capture_with_card_id",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            orderId: PRIMARY_ORDER_ID,
            need3D: 1,
          },
          error: null,
        },
      ];
      const r08 = evaluateSrLiveFinanceEvidence(badStep08, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(r08.offlineCorrelationPassed).toBe(false);
      expect(r08.rejectionCodes).toContain("pax_source_step_mismatch");

      // Positive control 3: 07 isDefault=true and 08 need3D=0 pass
      const good0708 = buildSyntheticBundle();
      good0708.scenarios[0]!.steps = [
        {
          name: "07_bound_card_masked",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            paymentMethodId: PRIMARY_METHOD_ID,
            card_last4: "2222",
            isDefault: true,
          },
          error: null,
        },
        {
          name: "08_capture_with_card_id",
          status: "passed",
          startedAt: "2026-12-13T00:00:03.000Z",
          finishedAt: "2026-12-13T00:00:04.000Z",
          outcome: {
            orderId: PRIMARY_ORDER_ID,
            need3D: 0,
          },
          error: null,
        },
      ];
      expect(
        evaluateSrLiveFinanceEvidence(good0708, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });
  });

  describe("BL. Round-12 Finding 1 — Error-prefixed & nested serialized leak detection and fail-closed depth limit", () => {
    it("rejects error-prefixed JSON, JSON-encoded string literals, deep nested logs, and depth-exceeded payloads without echoing secrets while preserving normal timeouts and masked fields", async () => {
      const secretToken = "SYNTHETIC_ONLY_PAY_TOKEN";
      const x = { BindCardPayToken: secretToken };
      const y = JSON.stringify(x);

      // Counterexample 1: createRecordingFetch -> EcpayPaymentProvider.capture records error = "Error: " + y
      const tBundle = buildSyntheticBundle();
      const t = tBundle.scenarios[2]!;
      const tKey = t.productOrder.captureIdempotencyKey;
      const records: EcpayCallRecord[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        throw new Error(y);
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId: "2000132",
          hashKey: "ejCk326UnaZWKisg",
          hashIv: "q9jcZX8Ib9LM8wYk",
          sandbox: true,
          fetchFn: createRecordingFetch({
            merchantId: "2000132",
            hashKey: "ejCk326UnaZWKisg",
            hashIv: "q9jcZX8Ib9LM8wYk",
            redactor: new Redactor(),
            records,
            currentStep: () => "08_capture_with_card_id",
          }),
        });
        const captureRes = await provider.capture({
          idempotencyKey: tKey,
          token: "synthetic-bind-card-id-r12-f1",
          amountMinor: 8500,
          currency: "TWD",
          passengerId: "pax-passenger-001",
        });
        expect(captureRes).toEqual({ status: "unknown" });
      } finally {
        vi.restoreAllMocks();
      }
      expect(records).toHaveLength(1);
      expect(records[0]!.error).toBe(`Error: ${y}`);

      t.calls = records as unknown as Record<string, unknown>[];
      const callLeaks = scanDeidentifiedPayloadForLeaks(t.calls);
      expect(callLeaks.length).toBeGreaterThan(0);
      expect(JSON.stringify(callLeaks)).not.toContain(secretToken);

      const callRep = evaluateSrLiveFinanceEvidence(tBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(callRep.offlineCorrelationPassed).toBe(false);
      expect(callRep.liveAcceptancePassed).toBe(false);
      expect(callRep.rejectionCodes).toContain(
        "deidentification_leak_detected",
      );
      expect(JSON.stringify(callRep)).not.toContain(secretToken);

      // Counterexample 2 & 3: JSON.stringify(y) and deep nested JSON.stringify([{ logs: [{ extras: { trace: [y] } }] }])
      for (const envLog of [
        JSON.stringify(y),
        JSON.stringify([{ logs: [{ extras: { trace: [y] } }] }]),
      ]) {
        const envBundle = buildSyntheticBundle();
        envBundle.scenarios[0]!.environment = { log: envLog };
        const findings = scanDeidentifiedPayloadForLeaks(envBundle);
        expect(findings.length).toBeGreaterThan(0);
        expect(findings.map((f) => f.kind)).toContain("forbidden_secret_field");
        expect(JSON.stringify(findings)).not.toContain(secretToken);

        const rep = evaluateSrLiveFinanceEvidence(envBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(false);
        expect(rep.liveAcceptancePassed).toBe(false);
        expect(rep.rejectionCodes).toContain("deidentification_leak_detected");
        expect(JSON.stringify(rep)).not.toContain(secretToken);
      }

      // Counterexample 4: Exceeding scan depth limit fails closed with unverified_nested_payload
      let deepPayload: string = y;
      for (let i = 0; i < 18; i += 1) {
        deepPayload = JSON.stringify({ nested: deepPayload });
      }
      const deepBundle = buildSyntheticBundle();
      deepBundle.scenarios[0]!.environment = { log: deepPayload };
      const deepFindings = scanDeidentifiedPayloadForLeaks(deepBundle);
      expect(deepFindings.map((f) => f.kind)).toContain(
        "unverified_nested_payload",
      );
      expect(JSON.stringify(deepFindings)).not.toContain(secretToken);
      const deepRep = evaluateSrLiveFinanceEvidence(deepBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(deepRep.offlineCorrelationPassed).toBe(false);
      expect(deepRep.liveAcceptancePassed).toBe(false);
      expect(deepRep.rejectionCodes).toContain(
        "deidentification_leak_detected",
      );
      expect(deepRep.missingEvidence).toContain(
        "unverified_nested_payload_scan_depth_exceeded",
      );
      expect(JSON.stringify(deepRep)).not.toContain(secretToken);

      // Positive controls: normal timeout error, masked booleans, safe JSON string, and _sha12 digests pass
      const cleanBundle = buildSyntheticBundle();
      const timeoutRecords: EcpayCallRecord[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const err = new Error("The operation was aborted due to timeout");
        err.name = "TimeoutError";
        throw err;
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId: "2000132",
          hashKey: "ejCk326UnaZWKisg",
          hashIv: "q9jcZX8Ib9LM8wYk",
          sandbox: true,
          fetchFn: createRecordingFetch({
            merchantId: "2000132",
            hashKey: "ejCk326UnaZWKisg",
            hashIv: "q9jcZX8Ib9LM8wYk",
            redactor: new Redactor(),
            records: timeoutRecords,
            currentStep: () => "08_capture_with_card_id",
          }),
        });
        await provider.capture({
          idempotencyKey:
            cleanBundle.scenarios[2]!.productOrder.captureIdempotencyKey,
          token: "synthetic-bind-card-id-r12-clean",
          amountMinor: 8500,
          currency: "TWD",
          passengerId: "pax-passenger-001",
        });
      } finally {
        vi.restoreAllMocks();
      }
      cleanBundle.scenarios[2]!.calls = timeoutRecords as unknown as Record<
        string,
        unknown
      >[];
      cleanBundle.scenarios[0]!.environment = {
        log: JSON.stringify({
          card_last4: "2222",
          threeDUrl_present: true,
          merchantToken_present: true,
          trace: [JSON.stringify({ status: "ok" })],
        }),
        tradeNo_sha12: syntheticDigest12("safe-trade-no"),
      };
      expect(scanDeidentifiedPayloadForLeaks(cleanBundle)).toEqual([]);
      const cleanRep = evaluateSrLiveFinanceEvidence(cleanBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(cleanRep.offlineCorrelationPassed).toBe(true);
      expect(cleanRep.liveAcceptancePassed).toBe(false);
    });
  });

  describe("BM. Round-12 Finding 2 — Cross-call tradeNo_sha12 consistency across pending timeout capture and readbacks", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runPendingCaptureAndReadback = async (
      key: string,
      captureTradeNo: string | null,
      readbackTradeNos: Array<string | null>,
    ) => {
      const mtn = deriveEcpayMerchantTradeNo(key);
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      let callIdx = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const isFirst = callIdx === 0;
        const tradeNo = isFirst
          ? captureTradeNo
          : (readbackTradeNos[callIdx - 1] ?? null);
        callIdx += 1;
        const payload: Record<string, unknown> = {
          RtnCode: isFirst ? 10300066 : 1,
          TradeStatus: 0,
          TotalAmount: 85,
          MerchantTradeNo: mtn,
          ...(tradeNo !== null ? { TradeNo: tradeNo } : {}),
        };
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: payload,
          timestamp: Math.floor(now().getTime() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "08_capture_with_card_id",
          }),
        });
        const cap = await provider.capture({
          idempotencyKey: key,
          token: "synthetic-bind-card-id-r12-f2",
          amountMinor: 8500,
          currency: "TWD",
          passengerId: "pax-passenger-001",
        });
        const readbacks = [];
        for (let i = 0; i < readbackTradeNos.length; i += 1) {
          readbacks.push(await provider.readCapture(key));
        }
        return { cap, readbacks, records };
      } finally {
        vi.restoreAllMocks();
      }
    };

    it("rejects mismatched tradeNo_sha12 between pending capture and readCapture while preserving consistent or genuinely absent pending tradeNo", async () => {
      // Counterexample 1: capture TradeNo="a", readCapture TradeNo="b", both pending, outcome tradeNo_sha12=null
      const mismatchBundle = buildSyntheticBundle();
      const t = mismatchBundle.scenarios[2]!;
      const run1 = await runPendingCaptureAndReadback(
        t.productOrder.captureIdempotencyKey,
        "a",
        ["b"],
      );
      expect(run1.cap).toEqual({ status: "pending" });
      expect(run1.readbacks).toEqual([{ status: "pending" }]);
      t.calls = run1.records as unknown as Record<string, unknown>[];
      t.paymentOutcome.status = "pending";
      t.paymentOutcome.readbackCount = 1;
      t.paymentOutcome.tradeNo_sha12 = null;
      const rep1 = evaluateSrLiveFinanceEvidence(mismatchBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(rep1.offlineCorrelationPassed).toBe(false);
      expect(rep1.liveAcceptancePassed).toBe(false);
      expect(rep1.rejectionCodes).toContain(
        "missing_or_invalid_trade_no_digest",
      );
      expect(rep1.rejectionCodes).toContain("pax_source_call_mismatch");

      // Counterexample 2: two readbacks with "a" then "b" while outcome tradeNo_sha12=null
      const twoReadbacks = buildSyntheticBundle();
      const t2 = twoReadbacks.scenarios[2]!;
      const run2 = await runPendingCaptureAndReadback(
        t2.productOrder.captureIdempotencyKey,
        null,
        ["a", "b"],
      );
      t2.calls = run2.records as unknown as Record<string, unknown>[];
      t2.paymentOutcome.status = "pending";
      t2.paymentOutcome.readbackCount = 2;
      t2.paymentOutcome.tradeNo_sha12 = null;
      const rep2 = evaluateSrLiveFinanceEvidence(twoReadbacks, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(rep2.offlineCorrelationPassed).toBe(false);
      expect(rep2.liveAcceptancePassed).toBe(false);
      expect(rep2.rejectionCodes).toContain(
        "missing_or_invalid_trade_no_digest",
      );

      // Positive controls: consistent "a" + "a", "a" + omitted, and omitted + omitted
      for (const [capTn, rbTns] of [
        ["a", ["a"]],
        ["a", [null]],
        [null, [null]],
      ] as Array<[string | null, Array<string | null>]>) {
        const okBundle = buildSyntheticBundle();
        const tOk = okBundle.scenarios[2]!;
        const runOk = await runPendingCaptureAndReadback(
          tOk.productOrder.captureIdempotencyKey,
          capTn,
          rbTns,
        );
        tOk.calls = runOk.records as unknown as Record<string, unknown>[];
        tOk.paymentOutcome.status = "pending";
        tOk.paymentOutcome.readbackCount = rbTns.length;
        tOk.paymentOutcome.tradeNo_sha12 = null;
        const okRep = evaluateSrLiveFinanceEvidence(okBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(okRep.offlineCorrelationPassed).toBe(true);
        expect(okRep.liveAcceptancePassed).toBe(false);
      }
    });
  });

  describe("BN. Round-12 Finding 3 — Refund DoAction transport failure with inner RtnCode=1 and explicit null queryTradeHttp rejection", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runDoActionTransportFailure = async (
      doActionHttp: number,
      doActionTransCode: number,
    ) => {
      const mtn = deriveEcpayMerchantTradeNo(`pax:capture:${PRIMARY_ORDER_ID}`);
      const tradeNo = "2610241000009999";
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      let idx = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const isQuery = idx === 0;
        idx += 1;
        const data = isQuery
          ? { RtnCode: 1, CloseStatus: "1", TotalAmount: 85 }
          : { RtnCode: 1 };
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data,
          timestamp: Math.floor(now().getTime() / 1000),
        });
        const outer = isQuery
          ? { ...env, TransCode: 1, TransMsg: "" }
          : { ...env, TransCode: doActionTransCode, TransMsg: "" };
        return new Response(JSON.stringify(outer), {
          status: isQuery ? 200 : doActionHttp,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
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
        return { result, records, tradeNo };
      } finally {
        vi.restoreAllMocks();
      }
    };

    const makeCaptureCall = (s: PaymentScenarioReceipt) => ({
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
        totalAmount: "85",
      },
      error: null,
    });

    const stageRefund: RefundRecordEvidence = {
      candidateSha: CURRENT_CANDIDATE_SHA,
      orderId: PRIMARY_ORDER_ID,
      paymentId: PRIMARY_PAYMENT_ID,
      controllerEndpoint:
        "POST /api/passenger-app/platform/rides/:orderId/refund",
      refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
      controllerHttpStatus: 201,
      refundReplayHttpStatus: 201,
      dbChargeStatusAfterRefund: "refunded",
      dbBillingStatusAfterRefund: "refunded",
      dbRefundJournalOutcome: "completed",
      providerRefundRef_sha12: syntheticDigest12("stage-refund-r12"),
      errorCode: null,
      classification: "stage_refund_succeeded_via_product_controller",
    };

    it("accepts honest 503/unknown receipts when DoAction fails at HTTP/TransCode layer with inner RtnCode=1, and rejects explicit queryTradeHttp=null on omitted-calls 201/409 refunds", async () => {
      for (const [doHttp, doTc] of [
        [500, 1],
        [200, 0],
      ] as const) {
        const run = await runDoActionTransportFailure(doHttp, doTc);
        expect(run.result).toEqual({ status: "unknown" });
        expect(run.records).toHaveLength(2);
        expect(run.records[1]!.rtnCode).toBe(1);

        const b = buildSyntheticBundle();
        const s = b.scenarios[0]!;
        s.paymentOutcome.tradeNo_sha12 = digest12(run.tradeNo);
        b.refundRecord = {
          ...stageRefund,
          controllerHttpStatus: 503,
          refundReplayHttpStatus: null,
          dbChargeStatusAfterRefund: "captured",
          dbBillingStatusAfterRefund: "captured",
          dbRefundJournalOutcome: "unknown",
          providerRefundRef_sha12: null,
          errorCode: "payment_processing_pending",
          classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
        };
        s.refund = {
          classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          controllerHttpStatus: 503,
          postRefundDbStatus: "captured",
          queryTradeHttp: run.records[0]!.httpStatus,
          queryTradeRtnCode: run.records[0]!.rtnCode,
          queryTradeCloseStatus: "1",
          doActionAttempted: true,
          doActionHttp: run.records[1]!.httpStatus,
          doActionRtnCode: run.records[1]!.rtnCode,
        };
        s.steps = [
          {
            name: "09_refund_attempt",
            status: "passed",
            startedAt: run.records[0]!.startedAt,
            finishedAt: recordsFinishIso(run.records),
            outcome: {
              controllerEndpoint:
                "POST /api/passenger-app/platform/rides/:orderId/refund",
              controllerHttpStatus: 503,
              refundReplayHttpStatus: null,
              dbChargeStatusAfterRefund: "captured",
              dbBillingStatusAfterRefund: "captured",
              dbRefundJournalOutcome: "unknown",
              providerRefundRef_sha12: null,
              errorCode: "payment_processing_pending",
            },
            error: null,
          },
        ];
        s.calls = [
          makeCaptureCall(s),
          ...(run.records as unknown as Record<string, unknown>[]),
        ];
        const rep = evaluateSrLiveFinanceEvidence(b, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(true);
        expect(rep.liveAcceptancePassed).toBe(false);
      }

      // Counterexample: omitted calls, 201/refunded with explicit queryTradeHttp=null (and queryTradeRtnCode=null, queryTradeCloseStatus=null)
      const nullQuery201 = buildSyntheticBundle();
      nullQuery201.refundRecord = stageRefund;
      nullQuery201.scenarios[0]!.dualLedger.chargeRecord.status = "refunded";
      nullQuery201.scenarios[0]!.dualLedger.billingPayment.status = "refunded";
      (
        nullQuery201.scenarios[0]!.dualLedger.chargeRecord as Record<
          string,
          unknown
        >
      ).providerRefundRef_sha12 = stageRefund.providerRefundRef_sha12;
      (
        nullQuery201.scenarios[0]!.dualLedger.billingPayment as Record<
          string,
          unknown
        >
      ).providerRefundRef_sha12 = stageRefund.providerRefundRef_sha12;
      nullQuery201.scenarios[0]!.refund = {
        classification: "stage_refund_succeeded_via_product_controller",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 201,
        postRefundDbStatus: "refunded",
        queryTradeHttp: null,
        queryTradeRtnCode: null,
        queryTradeCloseStatus: null,
        doActionAttempted: true,
        doActionHttp: 200,
        doActionRtnCode: 1,
        providerRefundRef_sha12: stageRefund.providerRefundRef_sha12,
      };
      const rNull201 = evaluateSrLiveFinanceEvidence(nullQuery201, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(rNull201.offlineCorrelationPassed).toBe(false);
      expect(rNull201.liveAcceptancePassed).toBe(false);
      expect(rNull201.rejectionCodes).toContain(
        "stage_refund_contract_violation",
      );

      // Counterexample: omitted calls, 409/failed with explicit queryTradeHttp=null
      const nullQuery409 = buildSyntheticBundle();
      nullQuery409.scenarios[0]!.refund = {
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 409,
        postRefundDbStatus: "captured",
        queryTradeHttp: null,
        doActionAttempted: false,
      };
      const rNull409 = evaluateSrLiveFinanceEvidence(nullQuery409, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(rNull409.offlineCorrelationPassed).toBe(false);
      expect(rNull409.rejectionCodes).toContain(
        "stage_refund_contract_violation",
      );

      // Positive control: omitted queryTrade* fields on 201/refunded remain accepted
      const omittedQuery201 = structuredClone(nullQuery201);
      delete omittedQuery201.scenarios[0]!.refund!.queryTradeHttp;
      delete omittedQuery201.scenarios[0]!.refund!.queryTradeRtnCode;
      delete omittedQuery201.scenarios[0]!.refund!.queryTradeCloseStatus;
      expect(
        evaluateSrLiveFinanceEvidence(omittedQuery201, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });
  });

  describe("BO. Round-12 Finding 4 — Masked RtnValue.close_data refund action-count ambiguity", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runRecordedRtnValueRefund = async (
      queryPayload: Record<string, unknown>,
      doActionResults: Array<{ httpStatus: number; rtnCode: number }>,
    ) => {
      const mtn = deriveEcpayMerchantTradeNo(`pax:capture:${PRIMARY_ORDER_ID}`);
      const tradeNo = "2610241000007777";
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      let idx = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const current = idx;
        idx += 1;
        if (current === 0) {
          const env = buildEcpayEnvelope({
            merchantId,
            hashKey,
            hashIv,
            data: queryPayload,
            timestamp: Math.floor(now().getTime() / 1000),
          });
          return new Response(
            JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const actionSpec = doActionResults[current - 1]!;
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: { RtnCode: actionSpec.rtnCode },
          timestamp: Math.floor(now().getTime() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          {
            status: actionSpec.httpStatus,
            headers: { "content-type": "application/json" },
          },
        );
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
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
        return { result, records, tradeNo };
      } finally {
        vi.restoreAllMocks();
      }
    };

    const makeCaptureCall = (s: PaymentScenarioReceipt) => ({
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
        totalAmount: "85",
      },
      error: null,
    });

    it("accepts honest 2-action and 1-action refunds under masked RtnValue.close_data with explicit missingEvidence while rejecting broken sequences and preserving CloseStatus count checks", async () => {
      const cases = [
        {
          queryPayload: {
            RtnValue: {
              Status: "Closed",
              amount: 85,
              close_data: [{ status: "Pending", amount: 85 }],
            },
          },
          doActions: [
            { httpStatus: 200, rtnCode: 1 },
            { httpStatus: 200, rtnCode: 1 },
          ],
        },
        {
          queryPayload: {
            RtnValue: {
              Status: "Pending",
              amount: 85,
              close_data: [{ status: "Closed", amount: 85 }],
            },
          },
          doActions: [{ httpStatus: 200, rtnCode: 1 }],
        },
      ];

      for (const c of cases) {
        const run = await runRecordedRtnValueRefund(
          c.queryPayload,
          c.doActions,
        );
        expect(run.result.status).toBe("completed");
        expect(run.records).toHaveLength(1 + c.doActions.length);
        const refDigest = digest12(
          (run.result as { status: "completed"; providerRef: string })
            .providerRef,
        );

        const b = buildSyntheticBundle();
        const s = b.scenarios[0]!;
        s.paymentOutcome.tradeNo_sha12 = digest12(run.tradeNo);
        s.dualLedger.chargeRecord.status = "refunded";
        s.dualLedger.billingPayment.status = "refunded";
        (
          s.dualLedger.chargeRecord as Record<string, unknown>
        ).providerRefundRef_sha12 = refDigest;
        (
          s.dualLedger.billingPayment as Record<string, unknown>
        ).providerRefundRef_sha12 = refDigest;

        b.refundRecord = {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          paymentId: PRIMARY_PAYMENT_ID,
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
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
        const lastDo = run.records.at(-1)!;
        s.refund = {
          classification: "stage_refund_succeeded_via_product_controller",
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          controllerHttpStatus: 201,
          postRefundDbStatus: "refunded",
          queryTradeHttp: run.records[0]!.httpStatus,
          queryTradeRtnCode: run.records[0]!.rtnCode,
          queryTradeCloseStatus: null,
          doActionAttempted: true,
          doActionHttp: lastDo.httpStatus,
          doActionRtnCode: lastDo.rtnCode,
          providerRefundRef_sha12: refDigest,
        };
        s.steps = [
          {
            name: "09_refund_attempt",
            status: "passed",
            startedAt: run.records[0]!.startedAt,
            finishedAt: recordsFinishIso(run.records),
            outcome: {
              controllerEndpoint:
                "POST /api/passenger-app/platform/rides/:orderId/refund",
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
          ...(run.records as unknown as Record<string, unknown>[]),
        ];

        const rep = evaluateSrLiveFinanceEvidence(b, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(true);
        expect(rep.liveAcceptancePassed).toBe(false);
        expect(rep.missingEvidence).not.toContain(
          "refund_query_trade_lifecycle_unrecorded_by_masker",
        );

        // Negative control: first DoAction fails (10100001) yet a second DoAction still ran -> rejected
        if (c.doActions.length === 2) {
          const badFirstFail = structuredClone(b);
          (
            badFirstFail.scenarios[0]!.calls![2] as Record<string, unknown>
          ).rtnCode = 10100001;
          const badRep = evaluateSrLiveFinanceEvidence(badFirstFail, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          });
          expect(badRep.offlineCorrelationPassed).toBe(false);
          expect(badRep.rejectionCodes).toContain("pax_source_call_mismatch");
        }
      }
    });
  });

  describe("BP. Round-12 Finding 5 — Callback diag_decrypted_keys RtnCode and CardInfo/flat-field validation", () => {
    it("rejects diagnoseEnvelopeVerification spreads missing RtnCode or card metadata while preserving nested CardInfo and valid flat fields without demanding raw values", async () => {
      const merchantId = "2000132";
      const hashKey = "ejCk326UnaZWKisg";
      const hashIv = "q9jcZX8Ib9LM8wYk";
      const nowSeconds = Math.floor(Date.now() / 1000);
      const now = () => new Date(nowSeconds * 1000);
      const provider = new EcpayPaymentProvider({
        merchantId,
        hashKey,
        hashIv,
        sandbox: true,
        now,
      });
      const service = new PaymentMethodService(
        {} as unknown as PaymentMethodRepository,
        { provider } as unknown as PaymentRuntime,
      );
      const controller = new PaymentMethodController(
        service,
        {} as unknown as PassengerAccountService,
      );

      // Counterexample 1: inner payload missing RtnCode -> controller throws 400 invalid_signature
      const missingRtnCodeEnv = buildEcpayEnvelope({
        merchantId,
        hashKey,
        hashIv,
        timestamp: nowSeconds,
        data: {
          BindCardID: "synthetic-bind-r12-no-rtncode",
          CardInfo: {
            Card4No: "2222",
            CardType: "Credit",
            ExpireDate: "203012",
          },
        },
      });
      let caught: unknown = null;
      try {
        await controller.verifyOrderResult(missingRtnCodeEnv);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ApiRequestError);
      expect((caught as ApiRequestError).getStatus()).toBe(400);
      expect((caught as ApiRequestError).code).toBe("invalid_signature");

      const diagMissingRtn = diagnoseEnvelopeVerification({
        raw: JSON.stringify(missingRtnCodeEnv),
        merchantId,
        hashKey,
        hashIv,
        nowSeconds,
      });
      expect(diagMissingRtn.diag_decrypt_ok).toBe(true);
      expect(String(diagMissingRtn.diag_decrypted_keys)).not.toContain(
        "RtnCode",
      );

      // Counterexample 2: inner payload { RtnCode: 1 } only -> service/controller returns unknown without method
      const onlyRtnCodeEnv = buildEcpayEnvelope({
        merchantId,
        hashKey,
        hashIv,
        timestamp: nowSeconds,
        data: { RtnCode: 1 },
      });
      const onlyRtnRes = (await controller.verifyOrderResult(
        onlyRtnCodeEnv,
      )) as {
        data: { status: string; method?: unknown };
      };
      expect(onlyRtnRes.data.status).toBe("unknown");
      expect(onlyRtnRes.data.method).toBeUndefined();
      const diagOnlyRtn = diagnoseEnvelopeVerification({
        raw: JSON.stringify(onlyRtnCodeEnv),
        merchantId,
        hashKey,
        hashIv,
        nowSeconds,
      });
      expect(diagOnlyRtn.diag_decrypt_ok).toBe(true);
      expect(diagOnlyRtn.diag_decrypted_keys).toBe("RtnCode");

      // Both counterexamples claiming 200/completed in step 06 must be rejected
      for (const diag of [diagMissingRtn, diagOnlyRtn]) {
        const b = buildSyntheticBundle();
        b.scenarios[0]!.steps = [
          {
            name: "06_three_d_verification",
            status: "passed",
            startedAt: "2026-12-13T00:00:01.000Z",
            finishedAt: "2026-12-13T00:00:02.000Z",
            outcome: {
              ...diag,
              controllerEndpoint:
                "POST /api/passenger-app/payment-methods/ecpay/order-result",
              controllerHttpStatus: 200,
              bindStatus: "completed",
            },
            error: null,
          },
        ];
        const rep = evaluateSrLiveFinanceEvidence(b, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(false);
        expect(rep.liveAcceptancePassed).toBe(false);
        expect(rep.rejectionCodes).toContain(
          "callback_controller_verification_failed",
        );
      }

      // Positive controls: nested CardInfo and valid flat field combinations with member attribution pass
      const validKeySets = [
        "CardInfo,MerchantMemberID,RtnCode",
        "CardInfo,ConsumerInfo,RtnCode",
        "BindCardID,Card4No,CardValidMM,CardValidYY,MerchantMemberID,RtnCode",
        "BindCardID,Card4No,ConsumerInfo,ExpiryMonth,ExpiryYear,RtnCode",
        "BindCardID,Card4No,ExpireDate,MerchantMemberID,RtnCode",
        "BindCardID,Card4No,CardValidYYMM,ConsumerInfo,RtnCode",
      ];
      for (const keys of validKeySets) {
        const okBundle = buildSyntheticBundle();
        okBundle.scenarios[0]!.steps = [
          {
            name: "06_three_d_verification",
            status: "passed",
            startedAt: "2026-12-13T00:00:01.000Z",
            finishedAt: "2026-12-13T00:00:02.000Z",
            outcome: {
              diag_decrypt_ok: true,
              diag_decrypted_keys: keys,
              controllerEndpoint:
                "POST /api/passenger-app/payment-methods/ecpay/order-result",
              controllerHttpStatus: 200,
              bindStatus: "completed",
            },
            error: null,
          },
        ];
        const okRep = evaluateSrLiveFinanceEvidence(okBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(okRep.offlineCorrelationPassed).toBe(true);
        expect(okRep.liveAcceptancePassed).toBe(false);
      }
    });
  });

  describe("BQ. Round-12 Finding 6 — Binding cancel trade digest reconciliation, single DoAction, and mandatory QueryTrade on non-1 DoAction", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runSyntheticCallbackThroughController = async (
      doActionRtnCode: number,
      seedSuffix: string,
    ) => {
      const passengerId = `pax-r12-f6-${seedSuffix}`;
      const mtn = deriveEcpayMerchantTradeNo(`bind_token:${seedSuffix}`);
      const tradeNo = `261214000${seedSuffix}`;
      const memberId = deriveEcpayMerchantMemberId(passengerId, merchantId);
      const records: EcpayCallRecord[] = [];
      const nowSeconds = Math.floor(Date.now() / 1000);
      const now = () => new Date(nowSeconds * 1000);

      vi.spyOn(globalThis, "fetch").mockImplementation((async (url) => {
        const u = String(url);
        const data = u.endsWith("/Credit/DoAction")
          ? { RtnCode: doActionRtnCode }
          : { RtnValue: { Status: "Closed" } };
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data,
          timestamp: nowSeconds,
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);

      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "06_three_d_verification",
          }),
        });
        const repoStub = {
          findBindingByMerchantMember: async () => ({
            passengerId,
            idempotencyKey: `bind-${seedSuffix}`,
            methodId: PRIMARY_METHOD_ID,
          }),
          completeBinding: async (
            _pid: string,
            _key: string,
            input: Record<string, unknown>,
          ) => ({
            paymentMethodId: input.paymentMethodId,
            pspName: "ecpay",
            last4: input.last4,
            cardType: input.cardType,
            expiryMonth: input.expiryMonth,
            expiryYear: input.expiryYear,
            isDefault: true,
            status: "active",
          }),
          bindingOutcome: async () => undefined,
        } as unknown as PaymentMethodRepository;
        const cipherStub = {
          encrypt: () =>
            JSON.stringify({
              version: 1,
              keyId: "k1",
              nonce: "AAAA",
              tag: "BBBB",
              ciphertext: "CCCC",
            }),
        };
        const service = new PaymentMethodService(repoStub, {
          provider,
          cipher: cipherStub,
        } as unknown as PaymentRuntime);
        const controller = new PaymentMethodController(
          service,
          {} as unknown as PassengerAccountService,
        );
        const callbackEnv = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          timestamp: nowSeconds,
          data: {
            RtnCode: 1,
            MerchantMemberID: memberId,
            MerchantTradeNo: mtn,
            TradeNo: tradeNo,
            TotalAmount: 5,
            BindCardID: `synthetic-bind-${seedSuffix}`,
            CardInfo: {
              Card4No: "2222",
              CardType: "Credit",
              ExpireDate: "2030/12",
            },
          },
        });
        const response = await controller.verifyOrderResult(callbackEnv);
        return { response, records, mtn, tradeNo };
      } finally {
        vi.restoreAllMocks();
      }
    };

    const makeCaptureCall = (s: PaymentScenarioReceipt) => ({
      step: "08_capture_with_card_id",
      endpoint: "/Merchant/CreatePaymentWithCardID",
      host: new URL(ECPAY_STAGE_BASE_URL).host,
      startedAt: "2026-12-13T00:00:05.000Z",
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
        totalAmount: "85",
      },
      error: null,
    });

    it("enforces binding DoAction trade digests against step 06, single DoAction, and mandatory QueryTrade on non-1 DoAction", async () => {
      const okControllerRun = await runSyntheticCallbackThroughController(
        1,
        "ok1",
      );
      expect(okControllerRun.records).toHaveLength(1);
      expect(okControllerRun.records[0]!.endpoint).toBe(
        "/1.0.0/Credit/DoAction",
      );

      const retryQueryControllerRun =
        await runSyntheticCallbackThroughController(10100001, "fail1");
      expect(retryQueryControllerRun.records).toHaveLength(2);
      expect(retryQueryControllerRun.records[0]!.endpoint).toBe(
        "/1.0.0/Credit/DoAction",
      );
      expect(retryQueryControllerRun.records[1]!.endpoint).toBe(
        "/1.0.0/CreditDetail/QueryTrade",
      );

      const makeMatchedCancel = () => {
        const b = buildSyntheticBundle();
        const s = b.scenarios[0]!;
        s.steps = [
          {
            name: "06_three_d_verification",
            status: "passed",
            startedAt: "2026-12-13T00:00:00.500Z",
            finishedAt: "2026-12-13T00:00:01.000Z",
            outcome: {
              controllerEndpoint:
                "POST /api/passenger-app/payment-methods/ecpay/order-result",
              controllerHttpStatus: 200,
              bindStatus: "completed",
              merchantTradeNo_sha12: syntheticDigest12("bind-mtn-r12"),
              tradeNo_sha12: syntheticDigest12("bind-trade-r12"),
            },
            error: null,
          },
          {
            name: "06b_cancel_binding_authorization",
            status: "passed",
            startedAt: "2026-12-13T00:00:01.000Z",
            finishedAt: "2026-12-13T00:00:02.000Z",
            outcome: {
              invokedBy: "PaymentMethodService.verifyNotification",
              attempted: true,
              httpStatus: 200,
              transCode: 1,
              rtnCode: 1,
              rtnMsg: null,
            },
            error: null,
          },
        ];
        s.calls = [
          {
            step: "06_three_d_verification",
            endpoint: "/1.0.0/Credit/DoAction",
            host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
            startedAt: "2026-12-13T00:00:00.600Z",
            durationMs: 10,
            httpStatus: 200,
            transCode: 1,
            transMsg: null,
            rtnCode: 1,
            rtnMsg: null,
            responseVerified: true,
            fields: {
              merchantTradeNo_sha12: syntheticDigest12("bind-mtn-r12"),
              tradeNo_sha12: syntheticDigest12("bind-trade-r12"),
            },
            error: null,
          },
          makeCaptureCall(s),
        ];
        return b;
      };

      expect(
        evaluateSrLiveFinanceEvidence(makeMatchedCancel(), {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Counterexample 1: DoAction swaps merchantTradeNo_sha12
      const badMtn = makeMatchedCancel();
      (
        (badMtn.scenarios[0]!.calls![0] as Record<string, unknown>)
          .fields as Record<string, unknown>
      ).merchantTradeNo_sha12 = syntheticDigest12("wrong-bind-mtn");
      const rBadMtn = evaluateSrLiveFinanceEvidence(badMtn, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(rBadMtn.offlineCorrelationPassed).toBe(false);
      expect(rBadMtn.rejectionCodes).toContain(
        "merchant_trade_no_correlation_mismatch",
      );
      expect(rBadMtn.rejectionCodes).toContain("pax_source_call_mismatch");

      // Counterexample 2: DoAction swaps tradeNo_sha12
      const badTn = makeMatchedCancel();
      (
        (badTn.scenarios[0]!.calls![0] as Record<string, unknown>)
          .fields as Record<string, unknown>
      ).tradeNo_sha12 = syntheticDigest12("wrong-bind-trade");
      const rBadTn = evaluateSrLiveFinanceEvidence(badTn, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(rBadTn.offlineCorrelationPassed).toBe(false);
      expect(rBadTn.rejectionCodes).toContain(
        "missing_or_invalid_trade_no_digest",
      );
      expect(rBadTn.rejectionCodes).toContain("pax_source_call_mismatch");

      // Counterexample 3: duplicate successful Credit/DoAction
      const dupDo = makeMatchedCancel();
      dupDo.scenarios[0]!.calls = [
        dupDo.scenarios[0]!.calls![0]!,
        {
          ...dupDo.scenarios[0]!.calls![0]!,
          startedAt: "2026-12-13T00:00:01.500Z",
        },
        dupDo.scenarios[0]!.calls![1]!,
      ];
      const rDup = evaluateSrLiveFinanceEvidence(dupDo, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(rDup.offlineCorrelationPassed).toBe(false);
      expect(rDup.rejectionCodes).toContain("pax_source_call_mismatch");

      // Counterexample 4: honestFailedCancel (200/1/10100001) with QueryTrade removed
      const missingQueryAfterFail = makeMatchedCancel();
      (
        missingQueryAfterFail.scenarios[0]!.steps![1]!.outcome as Record<
          string,
          unknown
        >
      ).rtnCode = 10100001;
      (
        missingQueryAfterFail.scenarios[0]!.calls![0] as Record<string, unknown>
      ).rtnCode = 10100001;
      const rNoQuery = evaluateSrLiveFinanceEvidence(missingQueryAfterFail, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(rNoQuery.offlineCorrelationPassed).toBe(false);
      expect(rNoQuery.rejectionCodes).toContain("pax_source_call_mismatch");

      // Positive control: honest failed cancel with mandatory QueryTrade passes independently of 09
      const withQueryAfterFail = structuredClone(missingQueryAfterFail);
      withQueryAfterFail.scenarios[0]!.calls = [
        withQueryAfterFail.scenarios[0]!.calls![0]!,
        {
          step: "06_three_d_verification",
          endpoint: "/1.0.0/CreditDetail/QueryTrade",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: "2026-12-13T00:00:00.800Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: { status: "AUTHORIZED" },
          error: null,
        },
        withQueryAfterFail.scenarios[0]!.calls![1]!,
      ];
      expect(
        evaluateSrLiveFinanceEvidence(withQueryAfterFail, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });
  });

  describe("BR. Round-13 Finding 1 — Truncated serialized error JSON and candidate-limit overflow rejection", () => {
    it("rejects Redactor-truncated error JSON containing secrets, truncated non-secret JSON, and >16 embedded JSON prefixes without echoing secrets while preserving clean timeouts and 15-prefix valid payloads", async () => {
      const secretToken = "SYNTHETIC_ONLY_PAY_TOKEN";
      const longSecretJson = JSON.stringify({
        BindCardPayToken: secretToken,
        details: "t".repeat(300),
      });

      // Counterexample 1: EcpayPaymentProvider.capture -> createRecordingFetch truncates Error message to 300 chars + "…"
      const truncBundle = buildSyntheticBundle();
      const t = truncBundle.scenarios[2]!;
      const records: EcpayCallRecord[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        throw new Error(longSecretJson);
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId: "2000132",
          hashKey: "ejCk326UnaZWKisg",
          hashIv: "q9jcZX8Ib9LM8wYk",
          sandbox: true,
          fetchFn: createRecordingFetch({
            merchantId: "2000132",
            hashKey: "ejCk326UnaZWKisg",
            hashIv: "q9jcZX8Ib9LM8wYk",
            redactor: new Redactor(),
            records,
            currentStep: () => "08_capture_with_card_id",
          }),
        });
        const capRes = await provider.capture({
          idempotencyKey: t.productOrder.captureIdempotencyKey,
          token: "synthetic-bind-card-id-r13-f1",
          amountMinor: 8500,
          currency: "TWD",
          passengerId: "pax-passenger-001",
        });
        expect(capRes).toEqual({ status: "unknown" });
      } finally {
        vi.restoreAllMocks();
      }
      expect(records).toHaveLength(1);
      expect(records[0]!.error).toMatch(/…$/);
      expect(records[0]!.error).toContain(secretToken);

      t.calls = records as unknown as Record<string, unknown>[];
      const truncLeaks = scanDeidentifiedPayloadForLeaks(t.calls);
      expect(truncLeaks.length).toBeGreaterThan(0);
      expect(JSON.stringify(truncLeaks)).not.toContain(secretToken);
      const truncRep = evaluateSrLiveFinanceEvidence(truncBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(truncRep.offlineCorrelationPassed).toBe(false);
      expect(truncRep.liveAcceptancePassed).toBe(false);
      expect(truncRep.rejectionCodes).toContain(
        "deidentification_leak_detected",
      );
      expect(JSON.stringify(truncRep)).not.toContain(secretToken);

      // Counterexample 2: Truncated non-secret JSON fails closed as unverified_nested_payload
      const truncSafeBundle = buildSyntheticBundle();
      truncSafeBundle.scenarios[0]!.environment = {
        log: `Error: ${JSON.stringify({ details: "t".repeat(300) }).slice(0, 300)}…`,
      };
      const truncSafeLeaks = scanDeidentifiedPayloadForLeaks(truncSafeBundle);
      expect(truncSafeLeaks.map((f) => f.kind)).toContain(
        "unverified_nested_payload",
      );
      const truncSafeRep = evaluateSrLiveFinanceEvidence(truncSafeBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(truncSafeRep.offlineCorrelationPassed).toBe(false);
      expect(truncSafeRep.rejectionCodes).toContain(
        "deidentification_leak_detected",
      );

      // Counterexample 3: "[1] ".repeat(16) + y (both secret y and benign y) cannot silently skip scanning
      const ySecret = JSON.stringify({ BindCardPayToken: secretToken });
      for (const tail of [ySecret, '{"ok":true}']) {
        const overflowBundle = buildSyntheticBundle();
        overflowBundle.scenarios[0]!.environment = {
          log: `${"[1] ".repeat(16)}${tail}`,
        };
        const overflowRep = evaluateSrLiveFinanceEvidence(overflowBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(overflowRep.offlineCorrelationPassed).toBe(false);
        expect(overflowRep.liveAcceptancePassed).toBe(false);
        expect(overflowRep.rejectionCodes).toContain(
          "deidentification_leak_detected",
        );
        expect(JSON.stringify(overflowRep)).not.toContain(secretToken);
      }

      // Positive control: 15-prefix + safe JSON, clean timeout error, and masked fields pass
      const cleanBundle = buildSyntheticBundle();
      cleanBundle.scenarios[0]!.environment = {
        log: `${"[1] ".repeat(15)}${JSON.stringify({ status: "ok" })}`,
        timeoutError: "TimeoutError: The operation was aborted due to timeout",
      };
      expect(scanDeidentifiedPayloadForLeaks(cleanBundle)).toEqual([]);
      expect(
        evaluateSrLiveFinanceEvidence(cleanBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });
  });

  describe("BS. Round-13 Finding 2 — Callback diag_decrypted_keys member attribution", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runOrderResultDiag = async (data: Record<string, unknown>) => {
      const passengerId = "pax-r13-f2";
      const memberId = deriveEcpayMerchantMemberId(passengerId, merchantId);
      const nowSeconds = Math.floor(Date.now() / 1000);
      const provider = new EcpayPaymentProvider({
        merchantId,
        hashKey,
        hashIv,
        sandbox: true,
        now: () => new Date(nowSeconds * 1000),
      });
      const repoStub = {
        findBindingByMerchantMember: async (
          matchPassengerId: (pid: string) => boolean,
        ) =>
          matchPassengerId(passengerId)
            ? {
                passengerId,
                idempotencyKey: "bind-r13-f2",
                methodId: PRIMARY_METHOD_ID,
              }
            : null,
        findActionRequiredBinding: async () => ({
          idempotencyKey: "bind-r13-f2",
          methodId: PRIMARY_METHOD_ID,
        }),
        completeBinding: async (
          _pid: string,
          _key: string,
          input: Record<string, unknown>,
        ) => ({
          paymentMethodId: input.paymentMethodId,
          pspName: "ecpay",
          last4: input.last4,
          cardType: input.cardType,
          expiryMonth: input.expiryMonth,
          expiryYear: input.expiryYear,
          isDefault: true,
          status: "active",
        }),
        bindingOutcome: async () => undefined,
      } as unknown as PaymentMethodRepository;
      const cipherStub = {
        encrypt: () =>
          JSON.stringify({
            version: 1,
            keyId: "k1",
            nonce: "AAAA",
            tag: "BBBB",
            ciphertext: "CCCC",
          }),
      };
      const service = new PaymentMethodService(repoStub, {
        provider,
        cipher: cipherStub,
      } as unknown as PaymentRuntime);
      const controller = new PaymentMethodController(
        service,
        {} as unknown as PassengerAccountService,
      );
      const env = buildEcpayEnvelope({
        merchantId,
        hashKey,
        hashIv,
        data,
        timestamp: nowSeconds,
      });
      const res = await controller.verifyOrderResult(env);
      const diag = diagnoseEnvelopeVerification({
        raw: JSON.stringify(env),
        merchantId,
        hashKey,
        hashIv,
        nowSeconds,
      });
      return { res, diag, memberId };
    };

    it("rejects diag_decrypted_keys lacking MerchantMemberID/ConsumerInfo while preserving nested and flat member-attributed callbacks", async () => {
      // Counterexamples: nested CardInfo and flat bind fields without MerchantMemberID/ConsumerInfo
      for (const missingMemberData of [
        {
          RtnCode: 1,
          CardInfo: {
            BindCardID: "synthetic-bind-only",
            Card4No: "2222",
            CardType: "Credit",
            ExpireDate: "2030/12",
          },
        },
        {
          RtnCode: 1,
          BindCardID: "synthetic-bind-only",
          Card4No: "2222",
          CardType: "Credit",
          ExpireDate: "2030/12",
        },
      ]) {
        const { res, diag } = await runOrderResultDiag(missingMemberData);
        expect(res.data.status).toBe("unknown");
        expect(res.data.method).toBeUndefined();

        const b = buildSyntheticBundle();
        b.scenarios[0]!.steps = [
          {
            name: "06_three_d_verification",
            status: "passed",
            startedAt: "2026-12-13T00:00:01.000Z",
            finishedAt: "2026-12-13T00:00:02.000Z",
            outcome: {
              ...diag,
              controllerEndpoint:
                "POST /api/passenger-app/payment-methods/ecpay/order-result",
              controllerHttpStatus: 200,
              bindStatus: "completed",
              paymentMethodId: PRIMARY_METHOD_ID,
              card_last4: "2222",
            },
            error: null,
          },
        ];
        const rep = evaluateSrLiveFinanceEvidence(b, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(false);
        expect(rep.liveAcceptancePassed).toBe(false);
        expect(rep.rejectionCodes).toContain(
          "callback_controller_verification_failed",
        );
      }

      // Positive controls: top-level MerchantMemberID and ConsumerInfo.MerchantMemberID (nested CardInfo & flat)
      const memberId = deriveEcpayMerchantMemberId("pax-r13-f2", merchantId);
      const positiveDataList: Array<Record<string, unknown>> = [
        {
          RtnCode: 1,
          MerchantMemberID: memberId,
          CardInfo: {
            BindCardID: "synthetic-bind-only",
            Card4No: "2222",
            CardType: "Credit",
            ExpireDate: "2030/12",
          },
        },
        {
          RtnCode: 1,
          ConsumerInfo: { MerchantMemberID: memberId },
          CardInfo: {
            BindCardID: "synthetic-bind-only",
            Card4No: "2222",
            CardType: "Credit",
            ExpireDate: "2030/12",
          },
        },
        {
          RtnCode: 1,
          MerchantMemberID: memberId,
          BindCardID: "synthetic-bind-only",
          Card4No: "2222",
          CardType: "Credit",
          ExpireDate: "2030/12",
        },
        {
          RtnCode: 1,
          ConsumerInfo: { MerchantMemberID: memberId },
          BindCardID: "synthetic-bind-only",
          Card4No: "2222",
          CardType: "Credit",
          ExpireDate: "2030/12",
        },
      ];

      for (const goodData of positiveDataList) {
        const { res, diag } = await runOrderResultDiag(goodData);
        expect(res.data.status).toBe("completed");
        expect(res.data.method?.paymentMethodId).toBe(PRIMARY_METHOD_ID);
        expect(String(diag.diag_decrypted_keys)).not.toContain(memberId);

        const okBundle = buildSyntheticBundle();
        okBundle.scenarios[0]!.steps = [
          {
            name: "06_three_d_verification",
            status: "passed",
            startedAt: "2026-12-13T00:00:01.000Z",
            finishedAt: "2026-12-13T00:00:02.000Z",
            outcome: {
              ...diag,
              controllerEndpoint:
                "POST /api/passenger-app/payment-methods/ecpay/order-result",
              controllerHttpStatus: 200,
              bindStatus: "completed",
              paymentMethodId: PRIMARY_METHOD_ID,
              card_last4: "2222",
            },
            error: null,
          },
        ];
        const okRep = evaluateSrLiveFinanceEvidence(okBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(okRep.offlineCorrelationPassed).toBe(true);
        expect(okRep.liveAcceptancePassed).toBe(false);
      }
    });
  });

  describe("BT. Round-13 Finding 3 — Binding cancel retry in step 07 after step 06 failure vs forbidden retry after step 06 confirmation", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runStep06FailThenStep07Retry = async (
      mode: "timeout" | "non1_closed",
      seedSuffix: string,
    ) => {
      const passengerId = `pax-r13-f3-${seedSuffix}`;
      const mtn = deriveEcpayMerchantTradeNo(`bind_token:${seedSuffix}`);
      const tradeNo = `261214001${seedSuffix}`;
      const memberId = deriveEcpayMerchantMemberId(passengerId, merchantId);
      const records: EcpayCallRecord[] = [];
      let currentStepName = "06_three_d_verification";
      let callIndex = 0;

      vi.spyOn(globalThis, "fetch").mockImplementation((async (url) => {
        const u = String(url);
        const idx = callIndex;
        callIndex += 1;
        const nowSec = Math.floor(Date.now() / 1000);
        if (idx === 0 && mode === "timeout") {
          const err = new Error("The operation was aborted due to timeout");
          err.name = "TimeoutError";
          throw err;
        }
        let data: Record<string, unknown> = { RtnCode: 1 };
        if (mode === "non1_closed") {
          if (idx === 0 && u.endsWith("/Credit/DoAction")) {
            data = { RtnCode: 10100001 };
          } else if (idx === 1 && u.endsWith("/CreditDetail/QueryTrade")) {
            data = { RtnValue: { Status: "Closed" } };
          }
        }
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data,
          timestamp: nowSec,
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);

      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => currentStepName,
          }),
        });
        const repoStub = {
          findBindingByMerchantMember: async () => ({
            passengerId,
            idempotencyKey: `bind-${seedSuffix}`,
            methodId: PRIMARY_METHOD_ID,
          }),
          findActionRequiredBinding: async () => ({
            idempotencyKey: `bind-${seedSuffix}`,
            methodId: PRIMARY_METHOD_ID,
          }),
          completeBinding: async (
            _pid: string,
            _key: string,
            input: Record<string, unknown>,
          ) => ({
            paymentMethodId: input.paymentMethodId,
            pspName: "ecpay",
            last4: input.last4,
            cardType: input.cardType,
            expiryMonth: input.expiryMonth,
            expiryYear: input.expiryYear,
            isDefault: true,
            status: "active",
          }),
          bindingOutcome: async () => undefined,
        } as unknown as PaymentMethodRepository;
        const cipherStub = {
          encrypt: () =>
            JSON.stringify({
              version: 1,
              keyId: "k1",
              nonce: "AAAA",
              tag: "BBBB",
              ciphertext: "CCCC",
            }),
        };
        const service = new PaymentMethodService(repoStub, {
          provider,
          cipher: cipherStub,
        } as unknown as PaymentRuntime);
        const controller = new PaymentMethodController(service, {
          getMe: async () => ({ account: { drtsPassengerId: passengerId } }),
        } as unknown as PassengerAccountService);
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: {
            RtnCode: 1,
            MerchantMemberID: memberId,
            OrderInfo: {
              MerchantTradeNo: mtn,
              TradeNo: tradeNo,
              TotalAmount: 1,
            },
            CardInfo: {
              BindCardID: `synthetic-bind-r13-${seedSuffix}`,
              Card4No: "2222",
              CardType: "Credit",
              ExpireDate: "2030/12",
            },
          },
          timestamp: Math.floor(Date.now() / 1000),
        });
        const r06 = await controller.verifyOrderResult(env);
        expect(r06.data.status).toBe("completed");

        currentStepName = "07_bound_card_masked";
        const r07Order = await controller.verifyOrderResult(env);
        const r07Callback = await controller.verifyNotification(env);
        const r07Complete = await controller.complete3dsBinding(
          {
            authMode: "jwt",
            actorType: "passenger",
            actorId: passengerId,
            realm: "passenger",
            tenantId: null,
            roleFamilies: [],
            roles: [],
            scopes: [],
            requestId: null,
          } as unknown as BootstrapRequestIdentity,
          { envelope: env },
        );
        expect(r07Order.data.status).toBe("completed");
        expect(r07Callback).toBe("1|OK");
        expect(r07Complete.data.status).toBe("completed");
      } finally {
        vi.restoreAllMocks();
      }
      return { records, mtn, tradeNo, memberId };
    };

    it("accepts step-07 single DoAction retry after step-06 timeout or unconfirmed QueryTrade while rejecting retries after step-06 confirmation or >1 step-06 DoActions", async () => {
      const makeBundleFromRun = (
        run: Awaited<ReturnType<typeof runStep06FailThenStep07Retry>>,
      ) => {
        const step06Records = run.records.filter(
          (r) => r.step === "06_three_d_verification",
        );
        const step07Records = run.records.filter(
          (r) => r.step === "07_bound_card_masked",
        );
        expect(step07Records).toHaveLength(1);
        expect(step07Records[0]!.endpoint).toBe("/1.0.0/Credit/DoAction");
        expect(step07Records[0]!.rtnCode).toBe(1);

        const b = buildSyntheticBundle();
        const s = b.scenarios[0]!;
        s.environment = { merchantMemberId_sha12: digest12(run.memberId) };
        const first06 = step06Records[0]!;
        const last06Iso = recordsFinishIso(step06Records);
        const last07FinishIso = recordsFinishIso(step07Records);
        const last07Ms = Date.parse(last07FinishIso);
        s.steps = [
          {
            name: "06_three_d_verification",
            status: "passed",
            startedAt: first06.startedAt,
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
              httpStatus: first06.httpStatus,
              transCode: first06.transCode,
              rtnCode: first06.rtnCode,
              rtnMsg: first06.rtnMsg,
            },
            error: null,
          },
          {
            name: "07_bound_card_masked",
            status: "passed",
            startedAt: step07Records[0]!.startedAt,
            finishedAt: last07FinishIso,
            outcome: {
              paymentMethodId: PRIMARY_METHOD_ID,
              card_last4: "2222",
            },
            error: null,
          },
        ];
        s.calls = [
          ...(structuredClone(run.records) as unknown as Record<
            string,
            unknown
          >[]),
          {
            step: "08_capture_with_card_id",
            endpoint: "/Merchant/CreatePaymentWithCardID",
            host: new URL(ECPAY_STAGE_BASE_URL).host,
            startedAt: new Date(last07Ms + 1000).toISOString(),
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
              totalAmount: "85",
            },
            error: null,
          },
        ];
        return b;
      };

      // Positive controls: both step-06 timeout and step-06 non-1 + Closed QueryTrade followed by step-07 200/1/1
      const timeoutRun = await runStep06FailThenStep07Retry("timeout", "t1");
      const non1Run = await runStep06FailThenStep07Retry("non1_closed", "n1");
      for (const run of [timeoutRun, non1Run]) {
        const okBundle = makeBundleFromRun(run);
        const rep = evaluateSrLiveFinanceEvidence(okBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(true);
        expect(rep.liveAcceptancePassed).toBe(false);
      }

      // Negative control 1: step 07 retry AFTER step 06 DoAction already confirmed (200/1/1)
      const confirmedThenRetried = makeBundleFromRun(timeoutRun);
      Object.assign(
        confirmedThenRetried.scenarios[0]!.calls![0] as Record<string, unknown>,
        {
          httpStatus: 200,
          transCode: 1,
          rtnCode: 1,
          responseVerified: true,
          error: null,
        },
      );
      Object.assign(
        confirmedThenRetried.scenarios[0]!.steps![1]!.outcome as Record<
          string,
          unknown
        >,
        { httpStatus: 200, transCode: 1, rtnCode: 1, rtnMsg: null },
      );
      expect(
        evaluateSrLiveFinanceEvidence(confirmedThenRetried, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("pax_source_call_mismatch");

      // Legacy masked QueryTrade status="CANCELLED" (no provenance fields -> top-level Status vs RtnValue.Status ambiguity) + step 07 retry:
      // passes offline correlation with explicit masker missingEvidence rather than treating fields.status as deterministic cancel
      const queryCancelledThenRetried = makeBundleFromRun(non1Run);
      queryCancelledThenRetried.scenarios[0]!.calls![1]!.fields = {
        status: "CANCELLED",
      };
      const queryCancelledRep = evaluateSrLiveFinanceEvidence(
        queryCancelledThenRetried,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(queryCancelledRep.offlineCorrelationPassed).toBe(true);
      expect(queryCancelledRep.liveAcceptancePassed).toBe(false);
      expect(queryCancelledRep.missingEvidence).toContain(
        "binding_cancel_query_trade_status_source_unrecorded_by_masker",
      );

      // Negative control 3: duplicate DoAction inside step 06 itself
      const dupIn06 = makeBundleFromRun(timeoutRun);
      (dupIn06.scenarios[0]!.calls![1] as Record<string, unknown>).step =
        "06_three_d_verification";
      expect(
        evaluateSrLiveFinanceEvidence(dupIn06, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("pax_source_call_mismatch");

      // Negative control 4: step 07 retry non-1 without mandatory QueryTrade
      const step07Non1NoQuery = makeBundleFromRun(timeoutRun);
      (
        step07Non1NoQuery.scenarios[0]!.calls![1] as Record<string, unknown>
      ).rtnCode = 10100001;
      expect(
        evaluateSrLiveFinanceEvidence(step07Non1NoQuery, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("pax_source_call_mismatch");

      // Negative control 5: step 07 retry with mismatched tradeNo_sha12
      const step07CrossTrade = makeBundleFromRun(timeoutRun);
      (
        step07CrossTrade.scenarios[0]!.calls![1]!.fields as Record<
          string,
          unknown
        >
      ).tradeNo_sha12 = syntheticDigest12("other-trade-r13");
      const crossRep = evaluateSrLiveFinanceEvidence(step07CrossTrade, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(crossRep.offlineCorrelationPassed).toBe(false);
      expect(crossRep.rejectionCodes).toContain("pax_source_call_mismatch");
    });
  });

  describe("BU. Round-13 Finding 4 — Refund QueryTrade TransCode=0 transport failure and impossible null-HTTP inner codes", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    it("accepts honest 503/unknown receipts when QueryTrade returns HTTP 200 with TransCode=0 and inner RtnCode=1, while rejecting null-HTTP inner codes and preserving 201/409/pre-PSP 503", async () => {
      const mtn = deriveEcpayMerchantTradeNo(`pax:capture:${PRIMARY_ORDER_ID}`);
      const tradeNo = "2610241000008881";
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();

      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: { RtnCode: 1, CloseStatus: "1", TotalAmount: 85 },
          timestamp: Math.floor(now().getTime() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 0, TransMsg: "err" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);

      let journalState: string | null = null;
      let thrownErr: ApiRequestError | null = null;
      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "09_refund_attempt",
          }),
        });
        const refundService = new PaymentRefundService(
          {
            withRefundOrder: async (
              _id: string,
              fn: (session: unknown) => Promise<unknown>,
            ) =>
              fn({
                load: async () => ({
                  status: "captured",
                  provider: "ecpay",
                  providerCaptureRef: `${mtn}:${tradeNo}`,
                  amountMinor: 8500,
                }),
                loadRefund: async () => null,
                beginRefund: async (charge: unknown) => ({
                  operation: "refund",
                  charge,
                  refund: { key: `pax:refund:${PRIMARY_ORDER_ID}` },
                }),
                finishRefund: async (
                  _claim: unknown,
                  res: { state: string },
                ) => {
                  journalState = res.state;
                },
              }),
          } as unknown as PaymentRefundRepository,
          { provider } as unknown as PaymentRuntime,
        );
        try {
          await refundService.refund(
            {
              authMode: "jwt",
              actorType: "platform_admin",
              actorId: "admin-r13",
              realm: "platform",
              tenantId: null,
              roleFamilies: [],
              roles: [],
              scopes: ["billing:write"],
              requestId: null,
            } as unknown as BootstrapRequestIdentity,
            PRIMARY_ORDER_ID,
            { reason: "synthetic R13 F4 TransCode=0 check" },
          );
        } catch (err) {
          thrownErr = err as ApiRequestError;
        }
      } finally {
        vi.restoreAllMocks();
      }

      expect(thrownErr).toBeInstanceOf(ApiRequestError);
      expect(thrownErr!.getStatus()).toBe(503);
      expect(thrownErr!.code).toBe("payment_processing_pending");
      expect(journalState).toBe("unknown");
      expect(records).toHaveLength(1);
      expect(records[0]!.transCode).toBe(0);
      expect(records[0]!.rtnCode).toBe(1);

      const honest503 = buildSyntheticBundle();
      const s = honest503.scenarios[0]!;
      s.paymentOutcome.tradeNo_sha12 = digest12(tradeNo);
      honest503.refundRecord = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        paymentId: PRIMARY_PAYMENT_ID,
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
        controllerHttpStatus: 503,
        refundReplayHttpStatus: null,
        dbChargeStatusAfterRefund: "captured",
        dbBillingStatusAfterRefund: "captured",
        dbRefundJournalOutcome: "unknown",
        providerRefundRef_sha12: null,
        errorCode: "payment_processing_pending",
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
      };
      s.refund = {
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 503,
        postRefundDbStatus: "captured",
        queryTradeHttp: records[0]!.httpStatus,
        queryTradeRtnCode: records[0]!.rtnCode,
        queryTradeCloseStatus: "1",
        doActionAttempted: false,
        doActionHttp: null,
        doActionRtnCode: null,
      };
      s.steps = [
        {
          name: "09_refund_attempt",
          status: "passed",
          startedAt: records[0]!.startedAt,
          finishedAt: recordsFinishIso(records),
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/platform/rides/:orderId/refund",
            controllerHttpStatus: 503,
            refundReplayHttpStatus: null,
            dbChargeStatusAfterRefund: "captured",
            dbBillingStatusAfterRefund: "captured",
            dbRefundJournalOutcome: "unknown",
            providerRefundRef_sha12: null,
            errorCode: "payment_processing_pending",
          },
          error: null,
        },
      ];
      s.calls = [
        {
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
            totalAmount: "85",
          },
          error: null,
        },
        ...(records as unknown as Record<string, unknown>[]),
      ];

      const okRep = evaluateSrLiveFinanceEvidence(honest503, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(okRep.offlineCorrelationPassed).toBe(true);
      expect(okRep.liveAcceptancePassed).toBe(false);

      // Negative control 1: summary-only 503 with doActionAttempted=true, doActionHttp=null, doActionRtnCode=1
      const badNullDoAction = structuredClone(honest503);
      delete badNullDoAction.scenarios[0]!.calls;
      badNullDoAction.scenarios[0]!.refund = {
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 503,
        postRefundDbStatus: "captured",
        queryTradeHttp: 200,
        queryTradeRtnCode: 1,
        queryTradeCloseStatus: "1",
        doActionAttempted: true,
        doActionHttp: null,
        doActionRtnCode: 1,
      };
      const badNullDoRep = evaluateSrLiveFinanceEvidence(badNullDoAction, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(badNullDoRep.offlineCorrelationPassed).toBe(false);
      expect(badNullDoRep.rejectionCodes).toContain(
        "stage_refund_contract_violation",
      );

      // Negative control 2: summary-only 503 with queryTradeHttp=null and queryTradeRtnCode=1
      const badNullQuery = structuredClone(badNullDoAction);
      badNullQuery.scenarios[0]!.refund = {
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 503,
        postRefundDbStatus: "captured",
        queryTradeHttp: null,
        queryTradeRtnCode: 1,
        queryTradeCloseStatus: "1",
        doActionAttempted: false,
        doActionHttp: null,
        doActionRtnCode: null,
      };
      const badNullQueryRep = evaluateSrLiveFinanceEvidence(badNullQuery, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(badNullQueryRep.offlineCorrelationPassed).toBe(false);
      expect(badNullQueryRep.rejectionCodes).toContain(
        "stage_refund_contract_violation",
      );

      // Negative control 3: call record with httpStatus=null yet non-null rtnCode
      const badCallRecord = structuredClone(honest503);
      Object.assign(
        badCallRecord.scenarios[0]!.calls![1] as Record<string, unknown>,
        {
          httpStatus: null,
          transCode: null,
          rtnCode: 1,
          responseVerified: false,
        },
      );
      const badCallRep = evaluateSrLiveFinanceEvidence(badCallRecord, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(badCallRep.offlineCorrelationPassed).toBe(false);
      expect(badCallRep.rejectionCodes).toContain("pax_source_call_mismatch");

      // Positive control: summary-only 503 with omitted calls (transport status unrecorded) remains accepted
      const summaryOnly503 = structuredClone(honest503);
      delete summaryOnly503.scenarios[0]!.calls;
      expect(
        evaluateSrLiveFinanceEvidence(summaryOnly503, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });
  });

  describe("BV. Round-13 Finding 5 — Refund action count when RtnCode is omitted and RtnValue.close_data is masked", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runNoRtnCodeRtnValueRefund = async (
      queryPayload: Record<string, unknown>,
      doActionCount: number,
    ) => {
      const mtn = deriveEcpayMerchantTradeNo(`pax:capture:${PRIMARY_ORDER_ID}`);
      const tradeNo = "2610241000007777";
      const records: EcpayCallRecord[] = [];
      let callIdx = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const isQuery = callIdx === 0;
        callIdx += 1;
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: isQuery ? queryPayload : { RtnCode: 1 },
          timestamp: Math.floor(Date.now() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);

      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "09_refund_attempt",
          }),
        });
        const refundService = new PaymentRefundService(
          {
            withRefundOrder: async (
              _id: string,
              fn: (session: unknown) => Promise<unknown>,
            ) =>
              fn({
                load: async () => ({
                  status: "captured",
                  provider: "ecpay",
                  providerCaptureRef: `${mtn}:${tradeNo}`,
                  amountMinor: 8500,
                }),
                loadRefund: async () => null,
                beginRefund: async (charge: unknown) => ({
                  operation: "refund",
                  charge,
                  refund: { key: `pax:refund:${PRIMARY_ORDER_ID}` },
                }),
                finishRefund: async () => undefined,
              }),
          } as unknown as PaymentRefundRepository,
          { provider } as unknown as PaymentRuntime,
        );
        const res = await refundService.refund(
          {
            authMode: "jwt",
            actorType: "platform_admin",
            actorId: "admin-r13",
            realm: "platform",
            tenantId: null,
            roleFamilies: [],
            roles: [],
            scopes: ["billing:write"],
            requestId: null,
          } as unknown as BootstrapRequestIdentity,
          PRIMARY_ORDER_ID,
          { reason: "synthetic R13 F5 RtnValue close_data check" },
        );
        expect(res.success).toBe(true);
        expect(records).toHaveLength(1 + doActionCount);
        const providerRef = `ecpay_refund:${mtn}:${tradeNo}`;
        return { records, tradeNo, providerRef };
      } finally {
        vi.restoreAllMocks();
      }
    };

    it("accepts 2-action and 1-action refunds when QueryTrade omits RtnCode and masker hides RtnValue.close_data, recording missingEvidence while preserving pure CloseStatus checks", async () => {
      const specs = [
        {
          queryPayload: {
            CloseStatus: "1",
            TotalAmount: 85,
            RtnValue: {
              amount: 85,
              close_data: [{ status: "Pending", amount: 85 }],
            },
          },
          expectedActions: 2,
          expectedCloseStatus: "1",
        },
        {
          queryPayload: {
            CloseStatus: "2",
            TotalAmount: 85,
            RtnValue: {
              amount: 85,
              close_data: [{ status: "Closed", amount: 85 }],
            },
          },
          expectedActions: 1,
          expectedCloseStatus: "2",
        },
      ];

      for (const spec of specs) {
        const run = await runNoRtnCodeRtnValueRefund(
          spec.queryPayload,
          spec.expectedActions,
        );
        expect(run.records[0]!.rtnCode).toBeNull();
        expect(run.records[0]!.fields.closeStatus).toBe(
          spec.expectedCloseStatus,
        );

        const refDigest = digest12(run.providerRef);
        const b = buildSyntheticBundle();
        const s = b.scenarios[0]!;
        s.paymentOutcome.tradeNo_sha12 = digest12(run.tradeNo);
        s.dualLedger.chargeRecord.status = "refunded";
        s.dualLedger.billingPayment.status = "refunded";
        (
          s.dualLedger.chargeRecord as Record<string, unknown>
        ).providerRefundRef_sha12 = refDigest;
        (
          s.dualLedger.billingPayment as Record<string, unknown>
        ).providerRefundRef_sha12 = refDigest;

        b.refundRecord = {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          paymentId: PRIMARY_PAYMENT_ID,
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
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
        const lastDo = run.records.at(-1)!;
        s.refund = {
          classification: "stage_refund_succeeded_via_product_controller",
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          controllerHttpStatus: 201,
          postRefundDbStatus: "refunded",
          queryTradeHttp: run.records[0]!.httpStatus,
          queryTradeRtnCode: run.records[0]!.rtnCode,
          queryTradeCloseStatus: spec.expectedCloseStatus,
          doActionAttempted: true,
          doActionHttp: lastDo.httpStatus,
          doActionRtnCode: lastDo.rtnCode,
          providerRefundRef_sha12: refDigest,
        };
        s.steps = [
          {
            name: "09_refund_attempt",
            status: "passed",
            startedAt: run.records[0]!.startedAt,
            finishedAt: recordsFinishIso(run.records),
            outcome: {
              controllerEndpoint:
                "POST /api/passenger-app/platform/rides/:orderId/refund",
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
          {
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
              totalAmount: "85",
            },
            error: null,
          },
          ...(run.records as unknown as Record<string, unknown>[]),
        ];

        const rep = evaluateSrLiveFinanceEvidence(b, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(true);
        expect(rep.liveAcceptancePassed).toBe(false);
        expect(rep.missingEvidence).not.toContain(
          "refund_query_trade_lifecycle_unrecorded_by_masker",
        );

        // Negative control 1: >2 DoActions (3 DoActions), DoAction before QueryTrade, failed QueryTrade, final DoAction failed, or dual-ledger mismatch is still rejected
        const threeDoActions = structuredClone(b);
        threeDoActions.scenarios[0]!.calls = [
          ...threeDoActions.scenarios[0]!.calls!,
          {
            ...structuredClone(threeDoActions.scenarios[0]!.calls!.at(-1)!),
            startedAt: "2026-12-13T00:00:05.000Z",
          },
          ...(spec.expectedActions === 1
            ? [
                {
                  ...structuredClone(
                    threeDoActions.scenarios[0]!.calls!.at(-1)!,
                  ),
                  startedAt: "2026-12-13T00:00:06.000Z",
                },
              ]
            : []),
        ];
        const badThreeRep = evaluateSrLiveFinanceEvidence(threeDoActions, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(badThreeRep.offlineCorrelationPassed).toBe(false);
        expect(badThreeRep.rejectionCodes).toContain(
          "pax_source_call_mismatch",
        );

        const queryFailed = structuredClone(b);
        (
          queryFailed.scenarios[0]!.calls![1] as Record<string, unknown>
        ).rtnCode = 10100001;
        expect(
          evaluateSrLiveFinanceEvidence(queryFailed, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          }).rejectionCodes,
        ).toContain("pax_source_call_mismatch");

        const finalDoFailed = structuredClone(b);
        (
          finalDoFailed.scenarios[0]!.calls!.at(-1) as Record<string, unknown>
        ).rtnCode = 10100001;
        expect(
          evaluateSrLiveFinanceEvidence(finalDoFailed, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          }).rejectionCodes,
        ).toContain("pax_source_call_mismatch");

        const badLedger = structuredClone(b);
        badLedger.scenarios[0]!.dualLedger.chargeRecord.status = "captured";
        expect(
          evaluateSrLiveFinanceEvidence(badLedger, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          }).offlineCorrelationPassed,
        ).toBe(false);

        // Negative control 2: first DoAction fails yet second DoAction still ran -> rejected
        if (spec.expectedActions === 2) {
          const badFirstFail = structuredClone(b);
          (
            badFirstFail.scenarios[0]!.calls![2] as Record<string, unknown>
          ).rtnCode = 10100001;
          expect(
            evaluateSrLiveFinanceEvidence(badFirstFail, {
              expectedCandidateSha: CURRENT_CANDIDATE_SHA,
            }).rejectionCodes,
          ).toContain("pax_source_call_mismatch");
        }
      }
    });
  });

  describe("BW. Round-13 Finding 6 — Same-order refund corroboration when acceptance.refund_recorded is true without calls", () => {
    it("rejects acceptance.refund_recorded=true on captured scenarios lacking same-order refund evidence when calls are omitted while preserving baseline, unconfirmed refunds, and pre-PSP 503", () => {
      // Counterexample 1: only acceptance.refund_recorded=true
      const onlyFlag = buildSyntheticBundle();
      onlyFlag.scenarios[0]!.acceptance = { refund_recorded: true };
      const r1 = evaluateSrLiveFinanceEvidence(onlyFlag, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(r1.offlineCorrelationPassed).toBe(false);
      expect(r1.liveAcceptancePassed).toBe(false);
      expect(r1.rejectionCodes).toContain("pax_source_acceptance_mismatch");
      expect(r1.rejectionCodes).toContain("pax_source_refund_mismatch");
      expect(r1.missingEvidence).toContain(
        "same_order_refund_evidence_missing",
      );

      // Counterexample 2: acceptance.refund_recorded=true + satisfied=true
      const withSatisfied = buildSyntheticBundle();
      withSatisfied.scenarios[0]!.acceptance = {
        refund_recorded: true,
        satisfied: true,
      };
      const r2 = evaluateSrLiveFinanceEvidence(withSatisfied, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(r2.offlineCorrelationPassed).toBe(false);
      expect(r2.rejectionCodes).toContain("pax_source_acceptance_mismatch");
      expect(r2.rejectionCodes).toContain("pax_source_refund_mismatch");

      // Counterexample 3: s claims refund_recorded=true, while bundle.refundRecord only belongs to r
      const crossOrderOnly = buildSyntheticBundle();
      crossOrderOnly.scenarios[0]!.acceptance = { refund_recorded: true };
      const dupScenario = crossOrderOnly.scenarios[3]!;
      crossOrderOnly.refundRecord = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: dupScenario.productOrder.orderId,
        paymentId: dupScenario.productOrder.paymentId,
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        refundIdempotencyKey: `pax:refund:${dupScenario.productOrder.orderId}`,
        controllerHttpStatus: 503,
        refundReplayHttpStatus: null,
        dbChargeStatusAfterRefund: "captured",
        dbBillingStatusAfterRefund: "captured",
        dbRefundJournalOutcome: "unknown",
        providerRefundRef_sha12: null,
        errorCode: "payment_processing_pending",
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
      };
      const r3 = evaluateSrLiveFinanceEvidence(crossOrderOnly, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(r3.offlineCorrelationPassed).toBe(false);
      expect(r3.rejectionCodes).toContain("pax_source_acceptance_mismatch");
      expect(r3.rejectionCodes).toContain("pax_source_refund_mismatch");

      // Positive control 1: baseline bundle without refund_recorded=true
      expect(
        evaluateSrLiveFinanceEvidence(buildSyntheticBundle(), {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Positive control 2: honest pre-PSP 503 on s with refund_recorded=true (and omitted calls)
      const prePsp503 = buildSyntheticBundle();
      prePsp503.refundRecord = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        paymentId: PRIMARY_PAYMENT_ID,
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
        controllerHttpStatus: 503,
        refundReplayHttpStatus: null,
        dbChargeStatusAfterRefund: "captured",
        dbBillingStatusAfterRefund: "captured",
        dbRefundJournalOutcome: null,
        providerRefundRef_sha12: null,
        errorCode: "payment_provider_unavailable",
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
      };
      prePsp503.scenarios[0]!.acceptance = { refund_recorded: true };
      prePsp503.scenarios[0]!.refund = {
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 503,
        postRefundDbStatus: "captured",
        queryTradeHttp: null,
        queryTradeRtnCode: null,
        queryTradeCloseStatus: null,
        doActionAttempted: false,
        doActionHttp: null,
        doActionRtnCode: null,
      };
      prePsp503.scenarios[0]!.steps = [
        {
          name: "09_refund_attempt",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/platform/rides/:orderId/refund",
            controllerHttpStatus: 503,
            refundReplayHttpStatus: null,
            dbChargeStatusAfterRefund: "captured",
            dbBillingStatusAfterRefund: "captured",
            dbRefundJournalOutcome: null,
            providerRefundRef_sha12: null,
            errorCode: "payment_provider_unavailable",
          },
          error: null,
        },
      ];
      expect(
        evaluateSrLiveFinanceEvidence(prePsp503, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });
  });

  describe("BX. Round-14 Finding 1 — Node util.inspect and unquoted Key: value error text leak rejection", () => {
    it("rejects util.inspect and unquoted key:value error strings containing sensitive fields without echoing values while preserving clean timeouts, masked fields, JSON, and form payloads", async () => {
      const secretToken = "SYNTHETIC_R14_F1_SECRET_TOKEN";
      const errorPayloads = [
        util.inspect({ BindCardPayToken: secretToken }),
        `BindCardPayToken: ${secretToken}`,
        `{ 'BindCardPayToken': '${secretToken}' }`,
        `Error: upstream failed: BindCardPayToken: ${secretToken}`,
      ];

      for (const errMsg of errorPayloads) {
        const b = buildSyntheticBundle();
        const t = b.scenarios[2]!;
        const records: EcpayCallRecord[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
          throw new Error(errMsg);
        }) as typeof fetch);
        try {
          const provider = new EcpayPaymentProvider({
            merchantId: "2000132",
            hashKey: "ejCk326UnaZWKisg",
            hashIv: "q9jcZX8Ib9LM8wYk",
            sandbox: true,
            fetchFn: createRecordingFetch({
              merchantId: "2000132",
              hashKey: "ejCk326UnaZWKisg",
              hashIv: "q9jcZX8Ib9LM8wYk",
              redactor: new Redactor(),
              records,
              currentStep: () => "08_capture_with_card_id",
            }),
          });
          const capRes = await provider.capture({
            idempotencyKey: t.productOrder.captureIdempotencyKey,
            token: "synthetic-bind-card-r14-f1",
            amountMinor: 8500,
            currency: "TWD",
            passengerId: "pax-r14-f1",
          });
          expect(capRes).toEqual({ status: "unknown" });
        } finally {
          vi.restoreAllMocks();
        }
        expect(records).toHaveLength(1);
        expect(records[0]!.error).toContain(secretToken);

        t.calls = records as unknown as Record<string, unknown>[];
        const leaks = scanDeidentifiedPayloadForLeaks(t.calls);
        expect(leaks.length).toBeGreaterThan(0);
        expect(JSON.stringify(leaks)).not.toContain(secretToken);

        const rep = evaluateSrLiveFinanceEvidence(b, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(false);
        expect(rep.liveAcceptancePassed).toBe(false);
        expect(rep.rejectionCodes).toContain("deidentification_leak_detected");
        expect(JSON.stringify(rep)).not.toContain(secretToken);
      }

      // Positive controls: clean TimeoutError, masked fields, empty/null inspect, safe JSON, safe form
      const clean = buildSyntheticBundle();
      clean.scenarios[0]!.environment = {
        timeoutErr: "TimeoutError: The operation was aborted due to timeout",
        nullInspect: util.inspect({ BindCardPayToken: null, status: "ok" }),
        safeJson: JSON.stringify({
          payToken_length: 24,
          bindCardId_sha12: syntheticDigest12("bind-ok"),
        }),
        safeForm: "MerchantID=&RtnCode=1&RtnMsg=OK",
      };
      expect(scanDeidentifiedPayloadForLeaks(clean)).toEqual([]);
      expect(
        evaluateSrLiveFinanceEvidence(clean, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });
  });

  describe("BY. Round-14 Finding 2 — Overall acceptance flags require same-order refund corroboration", () => {
    it("rejects satisfied=true and hosted_same_product_order_stage_binding_capture_and_ledger=true when refund evidence is missing or not_attempted while preserving unflagged baseline and corroborated unconfirmed refunds", () => {
      // Counterexample 1: §AZ-like 08+10 unbind bundle claiming satisfied=true with no 09/refund evidence
      const unbindOnly = buildSyntheticBundle();
      const sAz = unbindOnly.scenarios[0]!;
      sAz.acceptance = {
        stage_card_unbound: true,
        stage_card_unbound_via_product_controller: true,
        satisfied: true,
      };
      sAz.steps = [
        {
          name: "10_unbind_stage_card",
          status: "passed",
          startedAt: "2026-12-13T00:00:03.000Z",
          finishedAt: "2026-12-13T00:00:04.000Z",
          outcome: {
            controllerEndpoint: "DELETE /api/passenger-app/payment-methods/:id",
            controllerHttpStatus: 200,
            controllerRemoved: true,
            unbound: true,
            dbTokenEnvelopeCleared: true,
            orderHistoryPreserved: true,
            ledgerHistoryPreserved: true,
            dbTokenStatus: "removed",
          },
          error: null,
        },
      ];
      sAz.calls = [
        {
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
            merchantTradeNo_sha12: sAz.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: sAz.paymentOutcome.tradeNo_sha12,
            totalAmount: "85",
          },
          error: null,
        },
        {
          step: "10_unbind_stage_card",
          endpoint: "/Merchant/DeleteMemberBindCard",
          host: new URL(ECPAY_STAGE_BASE_URL).host,
          startedAt: "2026-12-13T00:00:04.000Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {},
          error: null,
        },
      ];
      const rAz = evaluateSrLiveFinanceEvidence(unbindOnly, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(rAz.offlineCorrelationPassed).toBe(false);
      expect(rAz.liveAcceptancePassed).toBe(false);
      expect(rAz.rejectionCodes).toContain("pax_source_acceptance_mismatch");
      expect(rAz.rejectionCodes).toContain("pax_source_refund_mismatch");
      expect(rAz.missingEvidence).toContain(
        "same_order_refund_evidence_missing",
      );

      // Counterexample 2: same-order bundle.refundRecord classification="not_attempted" + satisfied=true (with and without calls)
      for (const withCalls of [false, true]) {
        const notAttempted = buildSyntheticBundle();
        notAttempted.refundRecord = {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          paymentId: PRIMARY_PAYMENT_ID,
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
          controllerHttpStatus: null,
          refundReplayHttpStatus: null,
          dbChargeStatusAfterRefund: "captured",
          dbBillingStatusAfterRefund: "captured",
          dbRefundJournalOutcome: null,
          providerRefundRef_sha12: null,
          errorCode: null,
          classification: "not_attempted",
        };
        notAttempted.scenarios[0]!.acceptance = { satisfied: true };
        if (withCalls) {
          notAttempted.scenarios[0]!.calls = [];
        }
        const rNa = evaluateSrLiveFinanceEvidence(notAttempted, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rNa.offlineCorrelationPassed).toBe(false);
        expect(rNa.rejectionCodes).toContain("pax_source_acceptance_mismatch");
        expect(rNa.rejectionCodes).toContain("pax_source_refund_mismatch");
      }

      // Counterexample 3: omitted calls with only satisfied=true or hosted_same_product_order_stage_binding_capture_and_ledger=true
      for (const acc of [
        { satisfied: true },
        { hosted_same_product_order_stage_binding_capture_and_ledger: true },
      ]) {
        const noCalls = buildSyntheticBundle();
        noCalls.scenarios[0]!.acceptance = acc;
        const rNoCalls = evaluateSrLiveFinanceEvidence(noCalls, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rNoCalls.offlineCorrelationPassed).toBe(false);
        expect(rNoCalls.rejectionCodes).toContain(
          "pax_source_acceptance_mismatch",
        );
        expect(rNoCalls.rejectionCodes).toContain("pax_source_refund_mismatch");
        expect(rNoCalls.missingEvidence).toContain(
          "same_order_refund_evidence_missing",
        );
      }

      // Positive control 1: baseline without overall flags
      expect(
        evaluateSrLiveFinanceEvidence(buildSyntheticBundle(), {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Positive control 2: corroborated pre-PSP 503 unconfirmed refund with refund_recorded=true and satisfied=true
      const corroborated503 = buildSyntheticBundle();
      corroborated503.refundRecord = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        paymentId: PRIMARY_PAYMENT_ID,
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
        controllerHttpStatus: 503,
        refundReplayHttpStatus: null,
        dbChargeStatusAfterRefund: "captured",
        dbBillingStatusAfterRefund: "captured",
        dbRefundJournalOutcome: null,
        providerRefundRef_sha12: null,
        errorCode: "payment_provider_unavailable",
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
      };
      corroborated503.scenarios[0]!.acceptance = {
        refund_recorded: true,
        satisfied: true,
        hosted_same_product_order_stage_binding_capture_and_ledger: true,
      };
      corroborated503.scenarios[0]!.refund = {
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 503,
        postRefundDbStatus: "captured",
        queryTradeHttp: null,
        queryTradeRtnCode: null,
        queryTradeCloseStatus: null,
        doActionAttempted: false,
        doActionHttp: null,
        doActionRtnCode: null,
      };
      corroborated503.scenarios[0]!.steps = [
        {
          name: "09_refund_attempt",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/platform/rides/:orderId/refund",
            controllerHttpStatus: 503,
            refundReplayHttpStatus: null,
            dbChargeStatusAfterRefund: "captured",
            dbBillingStatusAfterRefund: "captured",
            dbRefundJournalOutcome: null,
            providerRefundRef_sha12: null,
            errorCode: "payment_provider_unavailable",
          },
          error: null,
        },
      ];
      expect(
        evaluateSrLiveFinanceEvidence(corroborated503, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);
    });
  });

  describe("BZ. Round-14 Finding 3 — Refund action count when RtnCode=1 accompanies masked RtnValue.close_data", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runR14Refund = async (
      queryPayload: Record<string, unknown>,
      expectedActions: number,
    ) => {
      const mtn = deriveEcpayMerchantTradeNo(`pax:capture:${PRIMARY_ORDER_ID}`);
      const tradeNo = "2610241000008888";
      const records: EcpayCallRecord[] = [];
      let callIdx = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const isQuery = callIdx === 0;
        callIdx += 1;
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: isQuery ? queryPayload : { RtnCode: 1 },
          timestamp: Math.floor(Date.now() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);

      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "09_refund_attempt",
          }),
        });
        const refundService = new PaymentRefundService(
          {
            withRefundOrder: async (
              _id: string,
              fn: (session: unknown) => Promise<unknown>,
            ) =>
              fn({
                load: async () => ({
                  status: "captured",
                  provider: "ecpay",
                  providerCaptureRef: `${mtn}:${tradeNo}`,
                  amountMinor: 8500,
                }),
                loadRefund: async () => null,
                beginRefund: async (charge: unknown) => ({
                  operation: "refund",
                  charge,
                  refund: { key: `pax:refund:${PRIMARY_ORDER_ID}` },
                }),
                finishRefund: async () => undefined,
              }),
          } as unknown as PaymentRefundRepository,
          { provider } as unknown as PaymentRuntime,
        );
        const res = await refundService.refund(
          {
            authMode: "jwt",
            actorType: "platform_admin",
            actorId: "admin-r14",
            realm: "platform",
            tenantId: null,
            roleFamilies: [],
            roles: [],
            scopes: ["billing:write"],
            requestId: null,
          } as unknown as BootstrapRequestIdentity,
          PRIMARY_ORDER_ID,
          { reason: "synthetic R14 F3 RtnCode=1 + RtnValue.close_data check" },
        );
        expect(res.success).toBe(true);
        expect(records).toHaveLength(1 + expectedActions);
        return {
          records,
          tradeNo,
          providerRef: `ecpay_refund:${mtn}:${tradeNo}`,
        };
      } finally {
        vi.restoreAllMocks();
      }
    };

    it("accepts 2-action and 1-action refunds when RtnCode=1 and CloseStatus is overridden by masked RtnValue.close_data while enforcing sequence, count<=2, first-action-success, outcome, and dual ledger", async () => {
      const specs = [
        {
          queryPayload: {
            RtnCode: 1,
            CloseStatus: "1",
            TotalAmount: 85,
            RtnValue: {
              amount: 85,
              close_data: [{ status: "Pending", amount: 85 }],
            },
          },
          expectedActions: 2,
          expectedCloseStatus: "1",
        },
        {
          queryPayload: {
            RtnCode: 1,
            CloseStatus: "2",
            TotalAmount: 85,
            RtnValue: {
              amount: 85,
              close_data: [{ status: "Closed", amount: 85 }],
            },
          },
          expectedActions: 1,
          expectedCloseStatus: "2",
        },
      ];

      for (const spec of specs) {
        const run = await runR14Refund(spec.queryPayload, spec.expectedActions);
        expect(run.records[0]!.rtnCode).toBe(1);
        expect(run.records[0]!.fields.closeStatus).toBe(
          spec.expectedCloseStatus,
        );

        const refDigest = digest12(run.providerRef);
        const b = buildSyntheticBundle();
        const s = b.scenarios[0]!;
        s.paymentOutcome.tradeNo_sha12 = digest12(run.tradeNo);
        s.dualLedger.chargeRecord.status = "refunded";
        s.dualLedger.billingPayment.status = "refunded";
        (
          s.dualLedger.chargeRecord as Record<string, unknown>
        ).providerRefundRef_sha12 = refDigest;
        (
          s.dualLedger.billingPayment as Record<string, unknown>
        ).providerRefundRef_sha12 = refDigest;

        b.refundRecord = {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          paymentId: PRIMARY_PAYMENT_ID,
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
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
        const lastDo = run.records.at(-1)!;
        s.refund = {
          classification: "stage_refund_succeeded_via_product_controller",
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          controllerHttpStatus: 201,
          postRefundDbStatus: "refunded",
          queryTradeHttp: run.records[0]!.httpStatus,
          queryTradeRtnCode: run.records[0]!.rtnCode,
          queryTradeCloseStatus: spec.expectedCloseStatus,
          doActionAttempted: true,
          doActionHttp: lastDo.httpStatus,
          doActionRtnCode: lastDo.rtnCode,
          providerRefundRef_sha12: refDigest,
        };
        s.steps = [
          {
            name: "09_refund_attempt",
            status: "passed",
            startedAt: run.records[0]!.startedAt,
            finishedAt: recordsFinishIso(run.records),
            outcome: {
              controllerEndpoint:
                "POST /api/passenger-app/platform/rides/:orderId/refund",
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
          {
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
              totalAmount: "85",
            },
            error: null,
          },
          ...(run.records as unknown as Record<string, unknown>[]),
        ];

        const rep = evaluateSrLiveFinanceEvidence(b, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(true);
        expect(rep.liveAcceptancePassed).toBe(false);
        expect(rep.missingEvidence).not.toContain(
          "refund_query_trade_lifecycle_unrecorded_by_masker",
        );

        // Provably contradictory negative controls:
        // 1) >2 DoActions
        const overMax = structuredClone(b);
        overMax.scenarios[0]!.calls = [
          ...overMax.scenarios[0]!.calls!,
          {
            ...structuredClone(overMax.scenarios[0]!.calls!.at(-1)!),
            startedAt: "2026-12-13T00:00:05.000Z",
          },
          ...(spec.expectedActions === 1
            ? [
                {
                  ...structuredClone(overMax.scenarios[0]!.calls!.at(-1)!),
                  startedAt: "2026-12-13T00:00:06.000Z",
                },
              ]
            : []),
        ];
        expect(
          evaluateSrLiveFinanceEvidence(overMax, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          }).rejectionCodes,
        ).toContain("pax_source_call_mismatch");

        // 2) DoAction before QueryTrade
        const invertedOrder = structuredClone(b);
        const origCalls = invertedOrder.scenarios[0]!.calls!;
        invertedOrder.scenarios[0]!.calls = [
          origCalls[0]!,
          origCalls[2]!,
          origCalls[1]!,
          ...origCalls.slice(3),
        ];
        expect(
          evaluateSrLiveFinanceEvidence(invertedOrder, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          }).rejectionCodes,
        ).toContain("pax_source_call_mismatch");

        // 3) Final DoAction failed yet claiming 201/refunded
        const lastFail = structuredClone(b);
        (
          lastFail.scenarios[0]!.calls!.at(-1) as Record<string, unknown>
        ).rtnCode = 10100001;
        expect(
          evaluateSrLiveFinanceEvidence(lastFail, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          }).rejectionCodes,
        ).toContain("pax_source_refund_mismatch");

        // 4) Dual-ledger mismatch (billing still captured)
        const ledgerMismatch = structuredClone(b);
        ledgerMismatch.scenarios[0]!.dualLedger.billingPayment.status =
          "captured";
        expect(
          evaluateSrLiveFinanceEvidence(ledgerMismatch, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          }).offlineCorrelationPassed,
        ).toBe(false);
      }
    });
  });

  describe("CA. Round-14 Finding 4 — Binding cancel QueryTrade Status source ambiguity", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runQueryTradeCancelReplay = async (
      queryPayload: Record<string, unknown>,
      seed: string,
    ) => {
      const passengerId = `pax-r14-f4-${seed}`;
      const mtn = deriveEcpayMerchantTradeNo(`bind_token:${seed}`);
      const tradeNo = `261214003${seed}`;
      const memberId = deriveEcpayMerchantMemberId(passengerId, merchantId);
      const records: EcpayCallRecord[] = [];
      let currentStep = "06_three_d_verification";
      let callIdx = 0;

      vi.spyOn(globalThis, "fetch").mockImplementation((async (url) => {
        const u = String(url);
        const idx = callIdx;
        callIdx += 1;
        let data: Record<string, unknown> = { RtnCode: 1 };
        if (idx === 0 && u.endsWith("/Credit/DoAction")) {
          data = { RtnCode: 10100001 };
        } else if (idx === 1 && u.endsWith("/CreditDetail/QueryTrade")) {
          data = queryPayload;
        }
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data,
          timestamp: Math.floor(Date.now() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);

      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => currentStep,
          }),
        });
        const repoStub = {
          findBindingByMerchantMember: async () => ({
            passengerId,
            idempotencyKey: `bind-${seed}`,
            methodId: PRIMARY_METHOD_ID,
          }),
          findActionRequiredBinding: async () => ({
            idempotencyKey: `bind-${seed}`,
            methodId: PRIMARY_METHOD_ID,
          }),
          completeBinding: async (
            _pid: string,
            _key: string,
            input: Record<string, unknown>,
          ) => ({
            paymentMethodId: input.paymentMethodId,
            pspName: "ecpay",
            last4: input.last4,
            cardType: input.cardType,
            expiryMonth: input.expiryMonth,
            expiryYear: input.expiryYear,
            isDefault: true,
            status: "active",
          }),
          bindingOutcome: async () => undefined,
        } as unknown as PaymentMethodRepository;
        const cipherStub = {
          encrypt: () =>
            JSON.stringify({
              version: 1,
              keyId: "k1",
              nonce: "AAAA",
              tag: "BBBB",
              ciphertext: "CCCC",
            }),
        };
        const service = new PaymentMethodService(repoStub, {
          provider,
          cipher: cipherStub,
        } as unknown as PaymentRuntime);
        const controller = new PaymentMethodController(service, {
          getMe: async () => ({ account: { drtsPassengerId: passengerId } }),
        } as unknown as PassengerAccountService);
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: {
            RtnCode: 1,
            MerchantMemberID: memberId,
            OrderInfo: {
              MerchantTradeNo: mtn,
              TradeNo: tradeNo,
              TotalAmount: 1,
            },
            CardInfo: {
              BindCardID: `synthetic-bind-r14-${seed}`,
              Card4No: "2222",
              CardType: "Credit",
              ExpireDate: "2030/12",
            },
          },
          timestamp: Math.floor(Date.now() / 1000),
        });
        const r06 = await controller.verifyOrderResult(env);
        expect(r06.data.status).toBe("completed");
        currentStep = "07_bound_card_masked";
        expect((await controller.verifyOrderResult(env)).data.status).toBe(
          "completed",
        );
        expect(await controller.verifyNotification(env)).toBe("1|OK");
        expect(
          (
            await controller.complete3dsBinding(
              {
                authMode: "jwt",
                actorType: "passenger",
                actorId: passengerId,
                realm: "passenger",
                tenantId: null,
                roleFamilies: [],
                roles: [],
                scopes: [],
                requestId: null,
              } as unknown as BootstrapRequestIdentity,
              { envelope: env },
            )
          ).data.status,
        ).toBe("completed");
      } finally {
        vi.restoreAllMocks();
      }
      return { records, mtn, tradeNo, memberId };
    };

    it("accepts step-07 retry when masked QueryTrade fields.status is CANCELLED (top-level vs RtnValue.Status ambiguity) with missingEvidence while still rejecting retry after confirmed DoAction, cross-trade, and missing QueryTrade", async () => {
      for (const [seed, queryPayload] of [
        ["c1", { Status: "CANCELLED", RtnValue: { Status: "Closed" } }],
        ["c2", { Status: "CANCELLED" }],
      ] as const) {
        const run = await runQueryTradeCancelReplay(queryPayload, seed);
        const step06Records = run.records.filter(
          (r) => r.step === "06_three_d_verification",
        );
        const step07Records = run.records.filter(
          (r) => r.step === "07_bound_card_masked",
        );
        expect(step07Records).toHaveLength(1);
        expect(step07Records[0]!.endpoint).toBe("/1.0.0/Credit/DoAction");
        expect(step07Records[0]!.rtnCode).toBe(1);

        const b = buildSyntheticBundle();
        const s = b.scenarios[0]!;
        s.environment = { merchantMemberId_sha12: digest12(run.memberId) };
        const first06 = step06Records[0]!;
        const last06Iso = recordsFinishIso(step06Records);
        const last07FinishIso = recordsFinishIso(step07Records);
        const last07Ms = Date.parse(last07FinishIso);
        s.steps = [
          {
            name: "06_three_d_verification",
            status: "passed",
            startedAt: first06.startedAt,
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
              httpStatus: first06.httpStatus,
              transCode: first06.transCode,
              rtnCode: first06.rtnCode,
              rtnMsg: first06.rtnMsg,
            },
            error: null,
          },
          {
            name: "07_bound_card_masked",
            status: "passed",
            startedAt: step07Records[0]!.startedAt,
            finishedAt: last07FinishIso,
            outcome: { paymentMethodId: PRIMARY_METHOD_ID, card_last4: "2222" },
            error: null,
          },
        ];
        s.calls = [
          ...(structuredClone(run.records) as unknown as Record<
            string,
            unknown
          >[]),
          {
            step: "08_capture_with_card_id",
            endpoint: "/Merchant/CreatePaymentWithCardID",
            host: new URL(ECPAY_STAGE_BASE_URL).host,
            startedAt: new Date(last07Ms + 1000).toISOString(),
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
              totalAmount: "85",
            },
            error: null,
          },
        ];

        const rep = evaluateSrLiveFinanceEvidence(b, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(true);
        expect(rep.liveAcceptancePassed).toBe(false);
        expect(rep.missingEvidence).not.toContain(
          "binding_cancel_query_trade_status_source_unrecorded_by_masker",
        );

        // Negative control 1: step 06 DoAction returned 200/1/1 yet step 07 still retried
        const confirmedThenRetried = structuredClone(b);
        Object.assign(
          confirmedThenRetried.scenarios[0]!.calls![0] as Record<
            string,
            unknown
          >,
          { rtnCode: 1 },
        );
        expect(
          evaluateSrLiveFinanceEvidence(confirmedThenRetried, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          }).rejectionCodes,
        ).toContain("pax_source_call_mismatch");

        // Negative control 2: cross-trade tradeNo_sha12
        const crossTrade = structuredClone(b);
        (
          crossTrade.scenarios[0]!.calls![2]!.fields as Record<string, unknown>
        ).tradeNo_sha12 = syntheticDigest12("other-trade-r14-f4");
        expect(
          evaluateSrLiveFinanceEvidence(crossTrade, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          }).rejectionCodes,
        ).toContain("pax_source_call_mismatch");

        // Negative control 3: missing mandatory QueryTrade after non-1 step-06 DoAction
        const missingQuery = structuredClone(b);
        missingQuery.scenarios[0]!.calls = [
          missingQuery.scenarios[0]!.calls![0]!,
          missingQuery.scenarios[0]!.calls![2]!,
          missingQuery.scenarios[0]!.calls![3]!,
        ];
        expect(
          evaluateSrLiveFinanceEvidence(missingQuery, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          }).rejectionCodes,
        ).toContain("pax_source_call_mismatch");
      }
    });
  });

  describe("CB. Round-14 Finding 5 — Binding cancel impossible when diag_decrypted_keys lacks trade identifiers", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    it("rejects passed 06b or binding cancel calls when diag_decrypted_keys lacks OrderInfo or (MerchantTradeNo & TradeNo) while preserving §BS controls and valid OrderInfo/flat cancel scenarios", async () => {
      const passengerId = "pax-r14-f5";
      const memberId = deriveEcpayMerchantMemberId(passengerId, merchantId);
      const nowSeconds = Math.floor(Date.now() / 1000);
      let fetchCalls = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        fetchCalls += 1;
        throw new Error("unexpected fetch");
      }) as typeof fetch);

      let diag: ReturnType<typeof diagnoseEnvelopeVerification>;
      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now: () => new Date(nowSeconds * 1000),
        });
        const repoStub = {
          findBindingByMerchantMember: async () => ({
            passengerId,
            idempotencyKey: "bind-r14-f5",
            methodId: PRIMARY_METHOD_ID,
          }),
          findActionRequiredBinding: async () => ({
            idempotencyKey: "bind-r14-f5",
            methodId: PRIMARY_METHOD_ID,
          }),
          completeBinding: async (
            _pid: string,
            _key: string,
            input: Record<string, unknown>,
          ) => ({
            paymentMethodId: input.paymentMethodId,
            pspName: "ecpay",
            last4: input.last4,
            cardType: input.cardType,
            expiryMonth: input.expiryMonth,
            expiryYear: input.expiryYear,
            isDefault: true,
            status: "active",
          }),
          bindingOutcome: async () => undefined,
        } as unknown as PaymentMethodRepository;
        const cipherStub = {
          encrypt: () =>
            JSON.stringify({
              version: 1,
              keyId: "k1",
              nonce: "AAAA",
              tag: "BBBB",
              ciphertext: "CCCC",
            }),
        };
        const service = new PaymentMethodService(repoStub, {
          provider,
          cipher: cipherStub,
        } as unknown as PaymentRuntime);
        const controller = new PaymentMethodController(service, {
          getMe: async () => ({ account: { drtsPassengerId: passengerId } }),
        } as unknown as PassengerAccountService);
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: {
            RtnCode: 1,
            MerchantMemberID: memberId,
            CardInfo: {
              BindCardID: "synthetic-bind-r14-f5",
              Card4No: "2222",
              CardType: "Credit",
              ExpireDate: "2030/12",
            },
          },
          timestamp: nowSeconds,
        });
        const res = await controller.verifyOrderResult(env);
        expect(res.data.status).toBe("completed");
        expect(fetchCalls).toBe(0);
        diag = diagnoseEnvelopeVerification({
          raw: JSON.stringify(env),
          merchantId,
          hashKey,
          hashIv,
          nowSeconds,
        });
      } finally {
        vi.restoreAllMocks();
      }
      expect(diag.diag_decrypted_keys).toBe(
        "CardInfo,MerchantMemberID,RtnCode",
      );

      // Counterexample 1: passed 06b + 06 DoAction (fields={}) + 08 capture attached to no-OrderInfo callback
      const withCallsAnd06b = buildSyntheticBundle();
      const s1 = withCallsAnd06b.scenarios[0]!;
      s1.steps = [
        {
          name: "06_three_d_verification",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            ...diag,
            controllerEndpoint:
              "POST /api/passenger-app/payment-methods/ecpay/order-result",
            controllerHttpStatus: 200,
            bindStatus: "completed",
            paymentMethodId: PRIMARY_METHOD_ID,
            card_last4: "2222",
          },
          error: null,
        },
        {
          name: "06b_cancel_binding_authorization",
          status: "passed",
          startedAt: "2026-12-13T00:00:02.000Z",
          finishedAt: "2026-12-13T00:00:02.100Z",
          outcome: {
            invokedBy: "PaymentMethodService.verifyNotification",
            attempted: true,
            httpStatus: 200,
            transCode: 1,
            rtnCode: 1,
            rtnMsg: null,
          },
          error: null,
        },
      ];
      s1.calls = [
        {
          step: "06_three_d_verification",
          endpoint: "/1.0.0/Credit/DoAction",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: "2026-12-13T00:00:01.500Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {},
          error: null,
        },
        {
          step: "08_capture_with_card_id",
          endpoint: "/Merchant/CreatePaymentWithCardID",
          host: new URL(ECPAY_STAGE_BASE_URL).host,
          startedAt: "2026-12-13T00:00:03.000Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: s1.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: s1.paymentOutcome.tradeNo_sha12,
            totalAmount: "85",
          },
          error: null,
        },
      ];
      const rep1 = evaluateSrLiveFinanceEvidence(withCallsAnd06b, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(rep1.offlineCorrelationPassed).toBe(false);
      expect(rep1.liveAcceptancePassed).toBe(false);
      expect(rep1.rejectionCodes).toContain("pax_source_call_mismatch");
      expect(rep1.rejectionCodes).toContain("pax_source_step_mismatch");

      // Counterexample 2: omitted calls with passed 06b and only MerchantTradeNo (missing TradeNo)
      const omittedCallsSingleKey = structuredClone(withCallsAnd06b);
      delete omittedCallsSingleKey.scenarios[0]!.calls;
      (
        omittedCallsSingleKey.scenarios[0]!.steps![0]!.outcome as Record<
          string,
          unknown
        >
      ).diag_decrypted_keys =
        "CardInfo,MerchantMemberID,MerchantTradeNo,RtnCode";
      const rep2 = evaluateSrLiveFinanceEvidence(omittedCallsSingleKey, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(rep2.offlineCorrelationPassed).toBe(false);
      expect(rep2.rejectionCodes).toContain("pax_source_step_mismatch");

      // Positive control 1: honest skipped 06b (attempted=false, null codes) without cancel calls
      const honestSkipped = structuredClone(withCallsAnd06b);
      honestSkipped.scenarios[0]!.steps = [
        honestSkipped.scenarios[0]!.steps![0]!,
        {
          name: "06b_cancel_binding_authorization",
          status: "skipped",
          startedAt: "2026-12-13T00:00:02.000Z",
          finishedAt: "2026-12-13T00:00:02.100Z",
          outcome: {
            invokedBy: "PaymentMethodService.verifyNotification",
            attempted: false,
            httpStatus: null,
            transCode: null,
            rtnCode: null,
            rtnMsg: null,
          },
          error: null,
        },
      ];
      honestSkipped.scenarios[0]!.calls = [
        honestSkipped.scenarios[0]!.calls![1]!,
      ];
      expect(
        evaluateSrLiveFinanceEvidence(honestSkipped, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Positive control 2: valid cancel scenarios with OrderInfo or flat MerchantTradeNo+TradeNo (no raw values required)
      for (const keys of [
        "CardInfo,MerchantMemberID,OrderInfo,RtnCode",
        "CardInfo,MerchantMemberID,MerchantTradeNo,RtnCode,TradeNo",
      ]) {
        const validCancel = structuredClone(withCallsAnd06b);
        (
          validCancel.scenarios[0]!.steps![0]!.outcome as Record<
            string,
            unknown
          >
        ).diag_decrypted_keys = keys;
        expect(
          evaluateSrLiveFinanceEvidence(validCancel, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          }).offlineCorrelationPassed,
        ).toBe(true);
      }
    });
  });

  describe("CC. Round-14 Finding 6 — Local pre-submit decline with attemptCount=1, readbackCount=0, tradeNo_sha12=null, and zero PSP calls", () => {
    it("accepts honest PaymentChargeService pre-submit invalid_method and card_declined outcomes with calls=[] and missingEvidence while preserving 8501, 1-call PSP declines, and rejecting extra or fabricated calls", async () => {
      const orderId = "00000000-0000-4000-8000-000000000102";
      const runPreSubmitProcessOrder = async (opts: {
        methodActive: boolean;
        hasPriorDecline: boolean;
        priorFailure?: "card_declined" | "invalid_method" | null;
      }) => {
        let fetchCount = 0;
        let finishedDecision: Record<string, unknown> | null = null;
        vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
          fetchCount += 1;
          throw new Error("unexpected fetch");
        }) as typeof fetch);

        try {
          const chargeService = new PaymentChargeService(
            {
              withOrder: async (
                _id: string,
                fn: (session: unknown) => Promise<unknown>,
              ) => {
                const charge = {
                  orderId,
                  paymentId: `pax-payment:${orderId}`,
                  passengerId: "pax-r14-f6",
                  methodId: PRIMARY_METHOD_ID,
                  key: `pax:capture:${orderId}`,
                  amountMinor: 8500,
                  status: "not_selected",
                  attemptCount: 0,
                  readbackCount: 0,
                  nextOperation: "capture",
                  retryAt: null,
                  operationId: null,
                  provider: "ecpay",
                  tokenEnvelope: {
                    version: 1,
                    keyId: "k1",
                    nonce: Buffer.alloc(12, 1).toString("base64"),
                    tag: Buffer.alloc(16, 2).toString("base64"),
                    ciphertext: Buffer.from("synthetic").toString("base64"),
                  },
                  methodActive: opts.methodActive,
                  providerCaptureRef: null,
                  lastError: null,
                };
                return fn({
                  load: async () => charge,
                  begin: async (c: Record<string, unknown>) => ({
                    ...c,
                    attemptCount: 1,
                    readbackCount: 0,
                    operationId: "op-r14-f6",
                  }),
                  ...(opts.priorFailure !== undefined
                    ? {
                        getPriorFailureForMethod: async () => opts.priorFailure,
                      }
                    : {
                        hasPriorDeclineForMethod: async () =>
                          opts.hasPriorDecline,
                      }),
                  finish: async (
                    _claim: unknown,
                    decision: Record<string, unknown>,
                  ) => {
                    finishedDecision = decision;
                  },
                });
              },
            } as unknown as PaymentChargeRepository,
            {
              provider: {
                name: "ecpay",
                available: true,
                capture: async () => {
                  fetchCount += 1;
                  return { status: "unknown" };
                },
              },
              cipher: { decrypt: () => "synthetic-bind-card-id" },
            } as unknown as PaymentRuntime,
            {
              retryDelaysMs: [],
              retryDefinitiveDeclines: false,
              unknownReadbackDelaysMs: [],
            },
          );
          await chargeService.processOrder(
            orderId,
            new Date("2026-12-13T00:00:00.000Z"),
          );
        } finally {
          vi.restoreAllMocks();
        }
        return { fetchCount, finishedDecision };
      };

      for (const spec of [
        {
          methodActive: false,
          hasPriorDecline: false,
          expectedError: "invalid_method" as const,
        },
        {
          methodActive: true,
          hasPriorDecline: true,
          expectedError: "card_declined" as const,
        },
        {
          methodActive: true,
          hasPriorDecline: true,
          priorFailure: "invalid_method" as const,
          expectedError: "invalid_method" as const,
        },
      ]) {
        const res = await runPreSubmitProcessOrder(spec);
        expect(res.fetchCount).toBe(0);
        expect(res.finishedDecision).toMatchObject({
          status: "manual_recovery",
          nextOperation: null,
          error: spec.expectedError,
        });

        const b = buildSyntheticBundle();
        const d = b.scenarios[1]!;
        d.paymentOutcome.errorCode = spec.expectedError;
        d.paymentOutcome.tradeNo_sha12 = null;
        d.paymentOutcome.attemptCount = 1;
        d.paymentOutcome.readbackCount = 0;
        d.paymentOutcome.nextOperation = null;
        d.calls = [];

        const rep = evaluateSrLiveFinanceEvidence(b, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(true);
        expect(rep.liveAcceptancePassed).toBe(false);
        expect(rep.missingEvidence).toContain(
          "declined_capture_local_pre_submit_no_psp_receipt",
        );

        // Negative control 1: non-null tradeNo_sha12 cannot claim calls=[]
        const withTradeNo = structuredClone(b);
        withTradeNo.scenarios[1]!.paymentOutcome.tradeNo_sha12 =
          syntheticDigest12("trade-present");
        const rWithTradeNo = evaluateSrLiveFinanceEvidence(withTradeNo, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rWithTradeNo.offlineCorrelationPassed).toBe(false);
        expect(rWithTradeNo.rejectionCodes).toContain(
          "pax_source_call_mismatch",
        );

        // Negative control 2: extra capture calls (>1) rejected
        const extraCalls = structuredClone(b);
        const declineCall = {
          step: "08_capture_with_card_id",
          endpoint: "/Merchant/CreatePaymentWithCardID",
          host: new URL(ECPAY_STAGE_BASE_URL).host,
          startedAt: "2026-12-13T00:00:00.000Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: spec.expectedError === "invalid_method" ? 5100088 : 10100001,
          rtnMsg: "Declined",
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: d.paymentOutcome.merchantTradeNo_sha12,
            totalAmount: "85",
          },
          error: null,
        };
        extraCalls.scenarios[1]!.calls = [
          declineCall,
          { ...declineCall, startedAt: "2026-12-13T00:00:01.000Z" },
        ];
        const rExtra = evaluateSrLiveFinanceEvidence(extraCalls, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rExtra.offlineCorrelationPassed).toBe(false);
        expect(rExtra.rejectionCodes).toContain(
          "capture_replay_extra_psp_call_detected",
        );
      }

      // Positive control 1: §S 8501 invalid minor amount with calls=[] passes with missingEvidence, and 1 capture call is rejected
      const local8501 = buildSyntheticBundle();
      const d8501 = local8501.scenarios[1]!;
      delete d8501.productOrder.amountTwd;
      d8501.productOrder.amountMinor = 8501;
      d8501.dualLedger.chargeRecord.amountMinor = 8501;
      d8501.dualLedger.billingPayment.amountMinor = 8501;
      d8501.paymentOutcome.tradeNo_sha12 = null;
      d8501.calls = [];
      const r8501 = evaluateSrLiveFinanceEvidence(local8501, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(r8501.offlineCorrelationPassed).toBe(true);
      expect(r8501.missingEvidence).toContain(
        "declined_capture_local_pre_submit_no_psp_receipt",
      );

      const bad8501WithCall = structuredClone(local8501);
      bad8501WithCall.scenarios[1]!.calls = [
        {
          step: "08_capture_with_card_id",
          endpoint: "/Merchant/CreatePaymentWithCardID",
          host: new URL(ECPAY_STAGE_BASE_URL).host,
          startedAt: "2026-12-13T00:00:00.000Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 10100001,
          rtnMsg: "Declined",
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: d8501.paymentOutcome.merchantTradeNo_sha12,
            totalAmount: "85",
          },
          error: null,
        },
      ];
      expect(
        evaluateSrLiveFinanceEvidence(bad8501WithCall, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("capture_replay_extra_psp_call_detected");

      // Positive control 2: 1 actual PSP declined call passes without local-pre-submit missingEvidence
      const actualPspDecline = buildSyntheticBundle();
      const dPsp = actualPspDecline.scenarios[1]!;
      dPsp.paymentOutcome.tradeNo_sha12 = null;
      dPsp.calls = [
        {
          step: "08_capture_with_card_id",
          endpoint: "/Merchant/CreatePaymentWithCardID",
          host: new URL(ECPAY_STAGE_BASE_URL).host,
          startedAt: "2026-12-13T00:00:00.000Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 10100005,
          rtnMsg: "Declined",
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: dPsp.paymentOutcome.merchantTradeNo_sha12,
            totalAmount: "85",
          },
          error: null,
        },
      ];
      const rPsp = evaluateSrLiveFinanceEvidence(actualPspDecline, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(rPsp.offlineCorrelationPassed).toBe(true);
      expect(rPsp.missingEvidence).not.toContain(
        "declined_capture_local_pre_submit_no_psp_receipt",
      );
    });
  });

  describe("CD. Round-15 Finding 1 — Pre-refund step-08 ledger snapshot vs post-09 refunded terminal state", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";
    const refundAdminIdentity = {
      authMode: "jwt",
      actorType: "platform_admin",
      actorId: "admin-r15-f1",
      realm: "platform",
      tenantId: null,
      roleFamilies: [],
      roles: [],
      scopes: ["billing:write"],
      requestId: null,
    } as unknown as BootstrapRequestIdentity;

    const executeRefundFlow = async (
      orderId: string,
      mode: "direct" | "readback",
    ) => {
      let step = "08_capture_with_card_id";
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      const captureKey = `pax:capture:${orderId}`;
      const mtn = deriveEcpayMerchantTradeNo(captureKey);
      const tradeNo = mode === "direct" ? "26121400001011" : "26121400001013";
      const state: {
        chargeStatus: PassengerPaymentStatus;
        billingStatus: PassengerPaymentStatus;
        priorRefund: {
          key: string;
          reason: string;
          state: "completed" | "failed" | "unknown";
          providerRef: string | null;
        } | null;
        providerCaptureRef: string;
      } = {
        chargeStatus: "captured",
        billingStatus: "captured",
        priorRefund: null,
        providerCaptureRef: `${mtn}:${tradeNo}`,
      };

      vi.spyOn(globalThis, "fetch").mockImplementation((async (
        input: string | URL | Request,
      ) => {
        const url = typeof input === "string" ? input : String(input);
        const ts = Math.floor(now().getTime() / 1000);
        const makeResp = (data: Record<string, unknown>) =>
          new Response(
            JSON.stringify({
              ...buildEcpayEnvelope({
                merchantId,
                hashKey,
                hashIv,
                data,
                timestamp: ts,
              }),
              TransCode: 1,
              TransMsg: "",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        if (url.endsWith("/Merchant/CreatePaymentWithCardID")) {
          return mode === "direct"
            ? makeResp({
                RtnCode: 1,
                OrderInfo: {
                  MerchantTradeNo: mtn,
                  TradeNo: tradeNo,
                  TotalAmount: 85,
                },
              })
            : makeResp({
                RtnCode: 10300066,
                OrderInfo: { MerchantTradeNo: mtn, TotalAmount: 85 },
              });
        }
        if (url.endsWith("/1.0.0/Cashier/QueryTrade")) {
          return makeResp({
            RtnCode: 1,
            OrderInfo: {
              MerchantTradeNo: mtn,
              TradeNo: tradeNo,
              TradeStatus: 1,
              TotalAmount: 85,
            },
          });
        }
        if (url.endsWith("/1.0.0/CreditDetail/QueryTrade")) {
          return makeResp({
            RtnCode: 1,
            MerchantTradeNo: mtn,
            TradeNo: tradeNo,
            CloseStatus: "1",
            TotalAmount: 85,
          });
        }
        if (url.endsWith("/1.0.0/Credit/DoAction")) {
          return makeResp({
            RtnCode: 1,
            MerchantTradeNo: mtn,
            TradeNo: tradeNo,
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as typeof fetch);

      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => step,
          }),
        });
        const cap = await provider.capture({
          idempotencyKey: captureKey,
          token: "bind-card-r15-f1",
          passengerId: "pax-r15-f1",
          amountMinor: 8500,
          currency: "TWD",
        });
        if (mode === "readback") {
          expect(cap.status).toBe("pending");
          const rb = await provider.readCapture(captureKey);
          expect(rb.status).toBe("completed");
          if (rb.status === "completed") {
            state.providerCaptureRef = rb.providerRef;
          }
        } else {
          expect(cap.status).toBe("completed");
          if (cap.status === "completed") {
            state.providerCaptureRef = cap.providerRef;
          }
        }

        step = "09_refund_attempt";
        const refundSvc = new PaymentRefundService(
          {
            withRefundOrder: async (
              _id: string,
              fn: (session: unknown) => Promise<unknown>,
            ) =>
              fn({
                load: async () => ({
                  status: state.chargeStatus,
                  provider: "ecpay",
                  providerCaptureRef: state.providerCaptureRef,
                  amountMinor: 8500,
                }),
                loadRefund: async () => state.priorRefund,
                beginRefund: async (
                  charge: unknown,
                  _actor: string,
                  reason: string,
                ) => ({
                  operation: "refund",
                  charge,
                  refund: { key: `pax:refund:${orderId}`, reason },
                }),
                finishRefund: async (
                  claim: { refund: { key: string; reason: string } },
                  res: {
                    state: "completed" | "failed" | "unknown";
                    providerRef: string | null;
                  },
                ) => {
                  state.priorRefund = {
                    key: claim.refund.key,
                    reason: claim.refund.reason,
                    state: res.state,
                    providerRef: res.providerRef,
                  };
                  if (res.state === "completed") {
                    state.chargeStatus = "refunded";
                    state.billingStatus = "refunded";
                  }
                },
              }),
          } as unknown as PaymentRefundRepository,
          { provider } as unknown as PaymentRuntime,
        );
        const res1 = await refundSvc.refund(refundAdminIdentity, orderId, {
          reason: "R15 F1 refund check",
        });
        const res2 = await refundSvc.refund(refundAdminIdentity, orderId, {
          reason: "R15 F1 refund check",
        });
        expect(res1.success).toBe(true);
        expect(res2.success).toBe(true);
        expect(state.chargeStatus).toBe("refunded");
        expect(state.billingStatus).toBe("refunded");
        expect(state.priorRefund?.state).toBe("completed");
        return {
          records,
          tradeNo,
          captureRefDigest: digest12(state.providerCaptureRef),
          refundRefDigest: digest12(state.priorRefund!.providerRef!),
        };
      } finally {
        vi.restoreAllMocks();
      }
    };

    it("accepts refunded dualLedger with step-08 captured snapshot when same-order confirmed refund is present, while rejecting missing/cross-order/unilateral refunds", async () => {
      const sRun = await executeRefundFlow(PRIMARY_ORDER_ID, "direct");
      const bSuccess = buildSyntheticBundle();
      const s = bSuccess.scenarios[0]!;
      s.paymentOutcome.tradeNo_sha12 = digest12(sRun.tradeNo);
      s.paymentOutcome.providerCaptureRef_sha12 = sRun.captureRefDigest;
      s.productOrder.chargeRecordStatus = "captured";
      s.productOrder.billingLedgerStatus = "captured";
      s.dualLedger.chargeRecord.status = "refunded";
      s.dualLedger.chargeRecord.providerCaptureRef_sha12 =
        sRun.captureRefDigest;
      (
        s.dualLedger.chargeRecord as Record<string, unknown>
      ).providerRefundRef_sha12 = sRun.refundRefDigest;
      s.dualLedger.billingPayment.status = "refunded";
      s.dualLedger.billingPayment.providerPaymentRef_sha12 =
        sRun.captureRefDigest;
      (
        s.dualLedger.billingPayment as Record<string, unknown>
      ).providerRefundRef_sha12 = sRun.refundRefDigest;
      bSuccess.refundRecord = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        paymentId: PRIMARY_PAYMENT_ID,
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
        controllerHttpStatus: 201,
        refundReplayHttpStatus: 201,
        dbChargeStatusAfterRefund: "refunded",
        dbBillingStatusAfterRefund: "refunded",
        dbRefundJournalOutcome: "completed",
        providerRefundRef_sha12: sRun.refundRefDigest,
        errorCode: null,
        classification: "stage_refund_succeeded_via_product_controller",
      };
      s.refund = {
        classification: "stage_refund_succeeded_via_product_controller",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 201,
        postRefundDbStatus: "refunded",
        queryTradeHttp: 200,
        queryTradeRtnCode: 1,
        queryTradeCloseStatus: "1",
        doActionAttempted: true,
        doActionHttp: 200,
        doActionRtnCode: 1,
        providerRefundRef_sha12: sRun.refundRefDigest,
      };
      const s08Recs = sRun.records.filter(
        (r) => r.step === "08_capture_with_card_id",
      );
      const s09Recs = sRun.records.filter(
        (r) => r.step === "09_refund_attempt",
      );
      s.steps = [
        {
          name: "08_capture_with_card_id",
          status: "passed",
          startedAt: s08Recs[0]!.startedAt,
          finishedAt: recordsFinishIso(s08Recs),
          outcome: {
            status: "captured",
            providerCaptureRef_sha12: sRun.captureRefDigest,
          },
          error: null,
        },
        {
          name: "09_refund_attempt",
          status: "passed",
          startedAt: s09Recs[0]!.startedAt,
          finishedAt: recordsFinishIso(s09Recs),
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/platform/rides/:orderId/refund",
            controllerHttpStatus: 201,
            refundReplayHttpStatus: 201,
            dbChargeStatusAfterRefund: "refunded",
            dbBillingStatusAfterRefund: "refunded",
            dbRefundJournalOutcome: "completed",
            providerRefundRef_sha12: sRun.refundRefDigest,
            errorCode: null,
          },
          error: null,
        },
      ];
      s.calls = sRun.records as unknown as Record<string, unknown>[];

      const sPass = evaluateSrLiveFinanceEvidence(bSuccess, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(sPass.offlineCorrelationPassed).toBe(true);
      expect(sPass.liveAcceptancePassed).toBe(false);

      const tRun = await executeRefundFlow(TIMEOUT_ORDER_ID, "readback");
      const bTimeout = buildSyntheticBundle();
      const t = bTimeout.scenarios[2]!;
      t.timeoutResolution = "resolved_captured_via_readback";
      t.paymentOutcome.status = "completed";
      t.paymentOutcome.errorCode = null;
      t.paymentOutcome.readbackCount = 1;
      t.paymentOutcome.nextOperation = null;
      t.paymentOutcome.tradeNo_sha12 = digest12(tRun.tradeNo);
      t.paymentOutcome.providerCaptureRef_sha12 = tRun.captureRefDigest;
      t.dualLedger.chargeRecord.status = "refunded";
      t.dualLedger.chargeRecord.idempotencyOutcome = "completed";
      t.dualLedger.chargeRecord.providerCaptureRef_sha12 =
        tRun.captureRefDigest;
      (
        t.dualLedger.chargeRecord as Record<string, unknown>
      ).providerRefundRef_sha12 = tRun.refundRefDigest;
      t.dualLedger.billingPayment.status = "refunded";
      t.dualLedger.billingPayment.providerPaymentRef_sha12 =
        tRun.captureRefDigest;
      (
        t.dualLedger.billingPayment as Record<string, unknown>
      ).providerRefundRef_sha12 = tRun.refundRefDigest;
      t.dualLedger.electronicReceipt = {
        verified: true,
        orderId: TIMEOUT_ORDER_ID,
        receiptHtmlContainsMaskedCard: true,
        receiptPdfMagicHeader: "%PDF-1.7",
      };
      bTimeout.refundRecord = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: TIMEOUT_ORDER_ID,
        paymentId: TIMEOUT_PAYMENT_ID,
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        refundIdempotencyKey: `pax:refund:${TIMEOUT_ORDER_ID}`,
        controllerHttpStatus: 201,
        refundReplayHttpStatus: 201,
        dbChargeStatusAfterRefund: "refunded",
        dbBillingStatusAfterRefund: "refunded",
        dbRefundJournalOutcome: "completed",
        providerRefundRef_sha12: tRun.refundRefDigest,
        errorCode: null,
        classification: "stage_refund_succeeded_via_product_controller",
      };
      t.refund = {
        classification: "stage_refund_succeeded_via_product_controller",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 201,
        postRefundDbStatus: "refunded",
        queryTradeHttp: 200,
        queryTradeRtnCode: 1,
        queryTradeCloseStatus: "1",
        doActionAttempted: true,
        doActionHttp: 200,
        doActionRtnCode: 1,
        providerRefundRef_sha12: tRun.refundRefDigest,
      };
      const t09Recs = tRun.records.filter(
        (r) => r.step === "09_refund_attempt",
      );
      t.steps = [
        {
          name: "09_refund_attempt",
          status: "passed",
          startedAt: t09Recs[0]!.startedAt,
          finishedAt: recordsFinishIso(t09Recs),
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/platform/rides/:orderId/refund",
            controllerHttpStatus: 201,
            refundReplayHttpStatus: 201,
            dbChargeStatusAfterRefund: "refunded",
            dbBillingStatusAfterRefund: "refunded",
            dbRefundJournalOutcome: "completed",
            providerRefundRef_sha12: tRun.refundRefDigest,
            errorCode: null,
          },
          error: null,
        },
      ];
      t.calls = tRun.records as unknown as Record<string, unknown>[];

      const tPassOmitted = evaluateSrLiveFinanceEvidence(bTimeout, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(tPassOmitted.offlineCorrelationPassed).toBe(true);
      expect(tPassOmitted.liveAcceptancePassed).toBe(false);

      const bTimeoutSnapshot = structuredClone(bTimeout);
      bTimeoutSnapshot.scenarios[2]!.productOrder.chargeRecordStatus =
        "captured";
      bTimeoutSnapshot.scenarios[2]!.productOrder.billingLedgerStatus =
        "captured";
      expect(
        evaluateSrLiveFinanceEvidence(bTimeoutSnapshot, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Negative 1: missing bundle.refundRecord
      const missingRec = structuredClone(bSuccess);
      missingRec.refundRecord = null;
      const missingRecReport = evaluateSrLiveFinanceEvidence(missingRec, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(missingRecReport.offlineCorrelationPassed).toBe(false);
      expect(missingRecReport.rejectionCodes).toContain(
        "refunded_ledger_missing_refund_receipt",
      );

      // Negative 2: wrong-order bundle.refundRecord
      const wrongOrder = structuredClone(bSuccess);
      wrongOrder.refundRecord!.orderId = "00000000-0000-4000-8000-000000000104";
      wrongOrder.refundRecord!.paymentId =
        "pax-payment:00000000-0000-4000-8000-000000000104";
      wrongOrder.refundRecord!.refundIdempotencyKey =
        "pax:refund:00000000-0000-4000-8000-000000000104";
      const wrongOrderReport = evaluateSrLiveFinanceEvidence(wrongOrder, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(wrongOrderReport.offlineCorrelationPassed).toBe(false);
      expect(wrongOrderReport.rejectionCodes).toContain(
        "refunded_ledger_missing_refund_receipt",
      );

      // Negative 3: unilateral dualLedger (chargeRecord refunded, billingPayment captured)
      const unilateralLedger = structuredClone(bSuccess);
      unilateralLedger.scenarios[0]!.dualLedger.billingPayment.status =
        "captured";
      (
        unilateralLedger.scenarios[0]!.dualLedger.billingPayment as Record<
          string,
          unknown
        >
      ).providerRefundRef_sha12 = null;
      const unilateralReport = evaluateSrLiveFinanceEvidence(unilateralLedger, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(unilateralReport.offlineCorrelationPassed).toBe(false);
      expect(unilateralReport.rejectionCodes).toContain(
        "ledger_status_mismatch",
      );
      expect(unilateralReport.rejectionCodes).toContain(
        "stage_refund_ledger_mismatch",
      );

      // Negative 4: mismatched productOrder snapshot (chargeRecordStatus=captured, billingLedgerStatus=refunded)
      const unilateralSnapshot = structuredClone(bSuccess);
      unilateralSnapshot.scenarios[0]!.productOrder.billingLedgerStatus =
        "refunded";
      const unilateralSnapshotReport = evaluateSrLiveFinanceEvidence(
        unilateralSnapshot,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(unilateralSnapshotReport.offlineCorrelationPassed).toBe(false);
      expect(unilateralSnapshotReport.rejectionCodes).toContain(
        "ledger_status_mismatch",
      );

      // Negative 5: unrefunded dualLedger=captured cannot claim productOrder=refunded
      const fakeRefundedSnapshot = buildSyntheticBundle();
      fakeRefundedSnapshot.scenarios[0]!.productOrder.chargeRecordStatus =
        "refunded";
      fakeRefundedSnapshot.scenarios[0]!.productOrder.billingLedgerStatus =
        "refunded";
      expect(
        evaluateSrLiveFinanceEvidence(fakeRefundedSnapshot, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("ledger_status_mismatch");
    });
  });

  describe("CE. Round-15 Finding 2 — Refund query-only masked field source ambiguity", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";
    const mtn = deriveEcpayMerchantTradeNo(`pax:capture:${PRIMARY_ORDER_ID}`);
    const tradeNo = "26121400002011";

    const runQueryOnlyRefund = async (
      queryPayload: Record<string, unknown>,
    ) => {
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: queryPayload,
          timestamp: Math.floor(now().getTime() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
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
        return { result, records };
      } finally {
        vi.restoreAllMocks();
      }
    };

    const makeCaptureCall = (s: PaymentScenarioReceipt) => ({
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
        totalAmount: "85",
      },
      error: null,
    });

    it("accepts 503/unknown for top-level Status=FAILED and RtnValue.CloseStatus=1 as well as 409/failed for RtnValue.Status=FAILED with explicit missingEvidence while rejecting contradictions", async () => {
      const topStatusRun = await runQueryOnlyRefund({
        RtnCode: 1,
        Status: "FAILED",
        MerchantTradeNo: mtn,
        TradeNo: tradeNo,
      });
      const rtnCloseRun = await runQueryOnlyRefund({
        RtnCode: 1,
        RtnValue: { CloseStatus: "1", MerchantTradeNo: mtn, TradeNo: tradeNo },
      });
      const rtnStatusRun = await runQueryOnlyRefund({
        RtnCode: 1,
        RtnValue: { Status: "FAILED", MerchantTradeNo: mtn, TradeNo: tradeNo },
      });

      expect(topStatusRun.result).toEqual({ status: "unknown" });
      expect(rtnCloseRun.result).toEqual({ status: "unknown" });
      expect(rtnStatusRun.result).toEqual({
        status: "failed",
        error: "card_declined",
        retryable: false,
      });
      expect(topStatusRun.records).toHaveLength(1);
      expect(rtnCloseRun.records).toHaveLength(1);
      expect(rtnStatusRun.records).toHaveLength(1);
      expect(topStatusRun.records[0]!.fields).toMatchObject({
        status: "FAILED",
        statusSource: "Status",
        rtnValuePresent: false,
      });
      expect(rtnStatusRun.records[0]!.fields).toMatchObject({
        status: "FAILED",
        statusSource: "RtnValue.Status",
        rtnValuePresent: true,
        rtnValueCloseDataCount: 0,
      });

      const makeBundle = (
        rec: EcpayCallRecord,
        is409: boolean,
      ): SrLiveFinanceEvidenceBundle => {
        const b = buildSyntheticBundle();
        const s = b.scenarios[0]!;
        s.paymentOutcome.tradeNo_sha12 = digest12(tradeNo);
        const httpStatus = is409 ? 409 : 503;
        const journal = is409 ? "failed" : "unknown";
        const errorCode = is409
          ? "payment_refund_failed"
          : "payment_processing_pending";
        b.refundRecord = {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          paymentId: PRIMARY_PAYMENT_ID,
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
          controllerHttpStatus: httpStatus,
          refundReplayHttpStatus: null,
          dbChargeStatusAfterRefund: "captured",
          dbBillingStatusAfterRefund: "captured",
          dbRefundJournalOutcome: journal,
          providerRefundRef_sha12: null,
          errorCode,
          classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
        };
        s.refund = {
          classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          controllerHttpStatus: httpStatus,
          postRefundDbStatus: "captured",
          queryTradeHttp: rec.httpStatus,
          queryTradeRtnCode: rec.rtnCode,
          queryTradeCloseStatus:
            (rec.fields.closeStatus as string | null) ?? null,
          doActionAttempted: false,
          doActionHttp: null,
          doActionRtnCode: null,
        };
        s.steps = [
          {
            name: "09_refund_attempt",
            status: "passed",
            startedAt: rec.startedAt,
            finishedAt: recordsFinishIso([rec]),
            outcome: {
              controllerEndpoint:
                "POST /api/passenger-app/platform/rides/:orderId/refund",
              controllerHttpStatus: httpStatus,
              refundReplayHttpStatus: null,
              dbChargeStatusAfterRefund: "captured",
              dbBillingStatusAfterRefund: "captured",
              dbRefundJournalOutcome: journal,
              providerRefundRef_sha12: null,
              errorCode,
            },
            error: null,
          },
        ];
        s.calls = [
          makeCaptureCall(s),
          rec as unknown as Record<string, unknown>,
        ];
        return b;
      };

      for (const bun of [
        makeBundle(topStatusRun.records[0]!, false),
        makeBundle(rtnCloseRun.records[0]!, false),
        makeBundle(rtnStatusRun.records[0]!, true),
      ]) {
        const rep = evaluateSrLiveFinanceEvidence(bun, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(true);
        expect(rep.liveAcceptancePassed).toBe(false);
        expect(rep.missingEvidence).not.toContain(
          "refund_query_trade_field_source_unrecorded_by_masker",
        );
      }

      // Negative 1: pre-PSP payment_provider_unavailable rejected when QueryTrade ran
      const badPrePsp = makeBundle(topStatusRun.records[0]!, false);
      badPrePsp.refundRecord!.dbRefundJournalOutcome = null;
      badPrePsp.refundRecord!.errorCode = "payment_provider_unavailable";
      (
        badPrePsp.scenarios[0]!.steps![0]!.outcome as Record<string, unknown>
      ).dbRefundJournalOutcome = null;
      (
        badPrePsp.scenarios[0]!.steps![0]!.outcome as Record<string, unknown>
      ).errorCode = "payment_provider_unavailable";
      expect(
        evaluateSrLiveFinanceEvidence(badPrePsp, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(false);

      // Negative 2: non-1 RtnCode cannot claim 503/pending
      const badRtn101 = makeBundle(topStatusRun.records[0]!, false);
      (badRtn101.scenarios[0]!.calls![1] as Record<string, unknown>).rtnCode =
        10100001;
      badRtn101.scenarios[0]!.refund!.queryTradeRtnCode = 10100001;
      expect(
        evaluateSrLiveFinanceEvidence(badRtn101, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(false);

      // Negative 3: transport error cannot claim 409/failed
      const badTransport409 = makeBundle(rtnStatusRun.records[0]!, true);
      Object.assign(badTransport409.scenarios[0]!.calls![1]!, {
        httpStatus: null,
        transCode: null,
        rtnCode: null,
        responseVerified: false,
        fields: {},
        error: "timeout",
      });
      expect(
        evaluateSrLiveFinanceEvidence(badTransport409, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(false);
    });
  });

  describe("CF. Round-15 Finding 3 — Direct bind cannot claim three_d_performed or overall acceptance flags", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    it("rejects three_d_performed=true, satisfied=true, and hosted_same_product_order_stage_binding_capture_and_ledger=true on direct bind with or without calls while preserving unflagged direct bind", async () => {
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: {
            RtnCode: 1,
            MerchantMemberID: "mbr-r15-f3",
            CardInfo: {
              BindCardID: "bind-r15-f3",
              Card4No: "2222",
              CardValidMM: "12",
              CardValidYY: "30",
            },
          },
          timestamp: Math.floor(now().getTime() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);

      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "04_get_bind_card_pay_token",
          }),
        });
        const bindRes = await provider.bind("tok-r15-f3", "pax:bind:r15-f3", {
          passengerId: "pax-r15-f3",
        });
        expect(bindRes.status).toBe("completed");
      } finally {
        vi.restoreAllMocks();
      }

      const makeDirectBindBundle = (
        acceptance?: Record<string, unknown>,
        withCalls = false,
      ): SrLiveFinanceEvidenceBundle => {
        const b = buildSyntheticBundle();
        const s = b.scenarios[0]!;
        const lastBindMs = Math.max(
          ...records.map((r) => Date.parse(r.startedAt)),
        );
        s.steps = [
          {
            name: "05_create_bind_card",
            status: "passed",
            startedAt: new Date(lastBindMs + 100).toISOString(),
            finishedAt: new Date(lastBindMs + 200).toISOString(),
            outcome: {
              controllerEndpoint: "POST /api/passenger-app/payment-methods",
              httpStatus: 201,
              status: "completed",
              operationKey_present: true,
              db_bind_journal_outcome: "completed",
              db_psp_tokens_count_before_3ds: 1,
            },
            error: null,
          },
        ];
        b.refundRecord = {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          paymentId: PRIMARY_PAYMENT_ID,
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
          controllerHttpStatus: 503,
          refundReplayHttpStatus: null,
          dbChargeStatusAfterRefund: "captured",
          dbBillingStatusAfterRefund: "captured",
          dbRefundJournalOutcome: null,
          providerRefundRef_sha12: null,
          errorCode: "payment_provider_unavailable",
          classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
        };
        if (withCalls) {
          const baseMs = Math.max(
            ...records.map((r) => Date.parse(r.startedAt)),
          );
          s.calls = [
            ...(records as unknown as Record<string, unknown>[]),
            {
              step: "08_capture_with_card_id",
              endpoint: "/Merchant/CreatePaymentWithCardID",
              host: new URL(ECPAY_STAGE_BASE_URL).host,
              startedAt: new Date(baseMs + 5000).toISOString(),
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
                totalAmount: "85",
              },
              error: null,
            },
            {
              step: "10_unbind_stage_card",
              endpoint: "/Merchant/DeleteMemberBindCard",
              host: new URL(ECPAY_STAGE_BASE_URL).host,
              startedAt: new Date(baseMs + 10000).toISOString(),
              durationMs: 10,
              httpStatus: 200,
              transCode: 1,
              transMsg: null,
              rtnCode: 1,
              rtnMsg: null,
              responseVerified: true,
              fields: {},
              error: null,
            },
          ];
        }
        if (acceptance !== undefined) {
          (s as unknown as Record<string, unknown>).acceptance = acceptance;
        }
        return b;
      };

      for (const [acc, withCalls] of [
        [{ three_d_performed: true }, false],
        [{ satisfied: true }, false],
        [
          { hosted_same_product_order_stage_binding_capture_and_ledger: true },
          false,
        ],
        [{ satisfied: true }, true],
        [
          { hosted_same_product_order_stage_binding_capture_and_ledger: true },
          true,
        ],
        [{ three_d_performed: true }, true],
      ] as Array<[Record<string, unknown>, boolean]>) {
        const rep = evaluateSrLiveFinanceEvidence(
          makeDirectBindBundle(acc, withCalls),
          { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
        );
        expect(rep.offlineCorrelationPassed).toBe(false);
        expect(rep.rejectionCodes).toContain("pax_source_acceptance_mismatch");
      }

      for (const withCalls of [false, true]) {
        const ok = evaluateSrLiveFinanceEvidence(
          makeDirectBindBundle(undefined, withCalls),
          { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
        );
        expect(ok.offlineCorrelationPassed).toBe(true);
        expect(ok.liveAcceptancePassed).toBe(false);
      }
    });
  });

  describe("CG. Round-15 Finding 4 — Direct-bind synchronous authorization cancellation in step 04", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runDirectBindWithCancel = async (
      suffix: string,
      doActionRtnCode: number,
    ) => {
      const mtn = `synthetic-mtn-r15-cg-${suffix}`;
      const tn = `synthetic-tn-r15-cg-${suffix}`;
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      vi.spyOn(globalThis, "fetch").mockImplementation((async (
        input: string | URL | Request,
      ) => {
        const url = typeof input === "string" ? input : String(input);
        const ts = Math.floor(now().getTime() / 1000);
        const makeResp = (data: Record<string, unknown>) =>
          new Response(
            JSON.stringify({
              ...buildEcpayEnvelope({
                merchantId,
                hashKey,
                hashIv,
                data,
                timestamp: ts,
              }),
              TransCode: 1,
              TransMsg: "",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        if (url.endsWith("/Merchant/CreateBindCard")) {
          return makeResp({
            RtnCode: 1,
            MerchantMemberID: `mbr-r15-cg-${suffix}`,
            CardInfo: {
              BindCardID: `bind-r15-cg-${suffix}`,
              Card4No: "2222",
              CardValidMM: "12",
              CardValidYY: "30",
            },
            OrderInfo: { MerchantTradeNo: mtn, TradeNo: tn, TotalAmount: 5 },
          });
        }
        if (url.endsWith("/1.0.0/Credit/DoAction")) {
          return makeResp({
            RtnCode: doActionRtnCode,
            MerchantTradeNo: mtn,
            TradeNo: tn,
          });
        }
        if (url.endsWith("/1.0.0/CreditDetail/QueryTrade")) {
          return makeResp({
            RtnCode: 1,
            MerchantTradeNo: mtn,
            TradeNo: tn,
            RtnValue: { Status: "CANCELLED" },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as typeof fetch);

      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "04_get_bind_card_pay_token",
          }),
        });
        const res = await provider.bind(
          `tok-r15-cg-${suffix}`,
          `pax:bind:r15-cg-${suffix}`,
          { passengerId: `pax-r15-cg-${suffix}` },
        );
        expect(res.status).toBe("completed");
        return { records, mtn, tn };
      } finally {
        vi.restoreAllMocks();
      }
    };

    const makeDirectCancelBundle = (
      bindRecords: EcpayCallRecord[],
    ): SrLiveFinanceEvidenceBundle => {
      const b = buildSyntheticBundle();
      const s = b.scenarios[0]!;
      const lastBindMs = Math.max(
        ...bindRecords.map((r) => Date.parse(r.startedAt)),
      );
      s.steps = [
        {
          name: "05_create_bind_card",
          status: "passed",
          startedAt: new Date(lastBindMs + 100).toISOString(),
          finishedAt: new Date(lastBindMs + 200).toISOString(),
          outcome: {
            controllerEndpoint: "POST /api/passenger-app/payment-methods",
            httpStatus: 201,
            status: "completed",
            operationKey_present: true,
            db_bind_journal_outcome: "completed",
            db_psp_tokens_count_before_3ds: 1,
          },
          error: null,
        },
      ];
      s.calls = [
        ...(bindRecords as unknown as Record<string, unknown>[]),
        {
          step: "08_capture_with_card_id",
          endpoint: "/Merchant/CreatePaymentWithCardID",
          host: new URL(ECPAY_STAGE_BASE_URL).host,
          startedAt: new Date(lastBindMs + 5000).toISOString(),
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
            totalAmount: "85",
          },
          error: null,
        },
      ];
      return b;
    };

    it("accepts direct-bind sync DoAction=1 and DoAction=10100001 + QueryTrade CANCELLED in step 04 while enforcing trade digests, sequence, and separation from 06/07", async () => {
      const runDoOk = await runDirectBindWithCancel("ok", 1);
      expect(runDoOk.records.map((r) => r.endpoint)).toEqual([
        "/Merchant/CreateBindCard",
        "/1.0.0/Credit/DoAction",
      ]);
      const repOk = evaluateSrLiveFinanceEvidence(
        makeDirectCancelBundle(runDoOk.records),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(repOk.offlineCorrelationPassed).toBe(true);
      expect(repOk.liveAcceptancePassed).toBe(false);

      const runDoFallback = await runDirectBindWithCancel("fb", 10100001);
      expect(runDoFallback.records.map((r) => r.endpoint)).toEqual([
        "/Merchant/CreateBindCard",
        "/1.0.0/Credit/DoAction",
        "/1.0.0/CreditDetail/QueryTrade",
      ]);
      const repFb = evaluateSrLiveFinanceEvidence(
        makeDirectCancelBundle(runDoFallback.records),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(repFb.offlineCorrelationPassed).toBe(true);
      expect(repFb.liveAcceptancePassed).toBe(false);
      expect(repFb.missingEvidence).not.toContain(
        "binding_cancel_query_trade_status_source_unrecorded_by_masker",
      );

      // Negative 1: CreateBindCard missing tradeNo_sha12 cannot attach cancel calls
      const missingBindTrade = makeDirectCancelBundle(runDoOk.records);
      delete (
        missingBindTrade.scenarios[0]!.calls![0]!.fields as Record<
          string,
          unknown
        >
      ).tradeNo_sha12;
      expect(
        evaluateSrLiveFinanceEvidence(missingBindTrade, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("pax_source_call_mismatch");

      // Negative 2: wrong tradeNo_sha12 on cancel DoAction
      const wrongCancelTrade = makeDirectCancelBundle(runDoOk.records);
      (
        wrongCancelTrade.scenarios[0]!.calls![1]!.fields as Record<
          string,
          unknown
        >
      ).tradeNo_sha12 = syntheticDigest12("wrong-cancel-trade");
      expect(
        evaluateSrLiveFinanceEvidence(wrongCancelTrade, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("missing_or_invalid_trade_no_digest");

      // Negative 3: cancel order inverted (DoAction before CreateBindCard)
      const invertedOrder = makeDirectCancelBundle(runDoOk.records);
      const cCalls = invertedOrder.scenarios[0]!.calls!;
      invertedOrder.scenarios[0]!.calls = [cCalls[1]!, cCalls[0]!, cCalls[2]!];
      expect(
        evaluateSrLiveFinanceEvidence(invertedOrder, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("pax_source_call_mismatch");

      // Negative 4: QueryTrade without prior DoAction
      const queryOnly = makeDirectCancelBundle([
        runDoFallback.records[0]!,
        runDoFallback.records[2]!,
      ]);
      expect(
        evaluateSrLiveFinanceEvidence(queryOnly, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("pax_source_call_mismatch");

      // Negative 5: mixing direct-bind step-04 cancel with step-06 cancel call
      const mixed06 = makeDirectCancelBundle(runDoOk.records);
      const mixedCalls = mixed06.scenarios[0]!.calls!;
      mixed06.scenarios[0]!.calls = [
        ...mixedCalls.slice(0, 2),
        {
          ...runDoOk.records[1]!,
          step: "06_three_d_verification",
        } as unknown as Record<string, unknown>,
        ...mixedCalls.slice(2),
      ];
      expect(
        evaluateSrLiveFinanceEvidence(mixed06, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("pax_source_call_mismatch");
    });
  });

  describe("CH. Round-15 Finding 5 — Capture readback TradeStatus masked source ambiguity", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";
    const captureKey = `pax:capture:${TIMEOUT_ORDER_ID}`;
    const mtn = deriveEcpayMerchantTradeNo(captureKey);

    const runReadbackWithPayload = async (payload: Record<string, unknown>) => {
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: payload,
          timestamp: Math.floor(now().getTime() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "08_capture_with_card_id",
          }),
        });
        const result = await provider.readCapture(captureKey);
        const disposition = captureDisposition(PAX_STAGE_CAPTURE_POLICY, {
          result,
          attemptCount: 1,
          readbackCount: 1,
          now: new Date(0),
        });
        return { result, disposition, records };
      } finally {
        vi.restoreAllMocks();
      }
    };

    const makeBaseTimeoutCall = (t: PaymentScenarioReceipt) => ({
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
    });

    it("accepts top-level TradeStatus=2 + OrderInfo.TradeStatus=0 (pending/failed/readback) and swapped 0/2 (card_declined/manual_recovery/null) with explicit missingEvidence while preserving ledger/journal/terminal-after-terminal checks", async () => {
      const pendingRun = await runReadbackWithPayload({
        RtnCode: 1,
        MerchantTradeNo: mtn,
        TradeStatus: 2,
        OrderInfo: { TradeStatus: 0 },
      });
      expect(pendingRun.result).toEqual({ status: "pending" });
      expect(pendingRun.disposition.status).toBe("failed");
      expect(pendingRun.disposition.nextOperation).toBe("readback");
      expect(pendingRun.records[0]!.fields.tradeStatus).toBe("0");
      expect(pendingRun.records[0]!.fields.tradeStatusSource).toBe(
        "OrderInfo.TradeStatus",
      );

      const bPending = buildSyntheticBundle();
      const tp = bPending.scenarios[2]!;
      tp.timeoutResolution = "unresolved_readback_pending";
      tp.paymentOutcome.status = "pending";
      tp.paymentOutcome.errorCode = "unknown";
      tp.paymentOutcome.readbackCount = 1;
      tp.paymentOutcome.nextOperation = "readback";
      tp.dualLedger.chargeRecord.status = "failed";
      tp.dualLedger.chargeRecord.idempotencyOutcome = "unknown";
      tp.dualLedger.billingPayment.status = "failed";
      tp.calls = [
        makeBaseTimeoutCall(tp),
        pendingRun.records[0] as unknown as Record<string, unknown>,
      ];
      const repPending = evaluateSrLiveFinanceEvidence(bPending, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repPending.offlineCorrelationPassed).toBe(true);
      expect(repPending.liveAcceptancePassed).toBe(false);
      expect(repPending.missingEvidence).not.toContain(
        "capture_readback_trade_status_source_unrecorded_by_masker",
      );

      const declinedRun = await runReadbackWithPayload({
        RtnCode: 1,
        MerchantTradeNo: mtn,
        TradeStatus: 0,
        OrderInfo: { TradeStatus: 2 },
      });
      expect(declinedRun.result).toEqual({
        status: "failed",
        error: "card_declined",
        retryable: false,
      });
      expect(declinedRun.disposition.status).toBe("manual_recovery");
      expect(declinedRun.disposition.nextOperation).toBeNull();
      expect(declinedRun.records[0]!.fields.tradeStatus).toBe("2");
      expect(declinedRun.records[0]!.fields.tradeStatusSource).toBe(
        "OrderInfo.TradeStatus",
      );

      const bDeclined = buildSyntheticBundle();
      const td = bDeclined.scenarios[2]!;
      td.timeoutResolution = "resolved_failed_via_readback";
      td.paymentOutcome.status = "failed";
      td.paymentOutcome.errorCode = "card_declined";
      td.paymentOutcome.readbackCount = 1;
      td.paymentOutcome.nextOperation = null;
      td.dualLedger.chargeRecord.status = "manual_recovery";
      td.dualLedger.chargeRecord.idempotencyOutcome = "failed";
      td.dualLedger.billingPayment.status = "manual_recovery";
      td.calls = [
        makeBaseTimeoutCall(td),
        declinedRun.records[0] as unknown as Record<string, unknown>,
      ];
      const repDeclined = evaluateSrLiveFinanceEvidence(bDeclined, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repDeclined.offlineCorrelationPassed).toBe(true);
      expect(repDeclined.liveAcceptancePassed).toBe(false);
      expect(repDeclined.missingEvidence).not.toContain(
        "capture_readback_trade_status_source_unrecorded_by_masker",
      );

      // Negative 1: wrong dual ledger on pending readback
      const badLedgerPending = structuredClone(bPending);
      badLedgerPending.scenarios[2]!.dualLedger.chargeRecord.status =
        "manual_recovery";
      badLedgerPending.scenarios[2]!.dualLedger.billingPayment.status =
        "manual_recovery";
      expect(
        evaluateSrLiveFinanceEvidence(badLedgerPending, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("timeout_unresolved_contract_violation");

      // Negative 2: provable contradiction on 2-readback schedule (unavailableCode=10100001 on 2nd readback)
      const provableTwoReadbackFailure = structuredClone(bDeclined);
      const tat = provableTwoReadbackFailure.scenarios[2]!;
      tat.paymentOutcome.readbackCount = 2;
      tat.calls = [
        makeBaseTimeoutCall(tat),
        {
          step: "08_capture_with_card_id",
          endpoint: "/1.0.0/Cashier/QueryTrade",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: new Date(Date.now() - 1000).toISOString(),
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: tat.paymentOutcome.merchantTradeNo_sha12,
            tradeStatus: "2",
          },
          error: null,
        },
        {
          ...(declinedRun.records[0] as unknown as Record<string, unknown>),
          rtnCode: 10100001,
        },
      ];
      expect(
        evaluateSrLiveFinanceEvidence(provableTwoReadbackFailure, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("pax_source_call_mismatch");
    });
  });

  describe("CI. Round-15 Finding 6 — Omitted refund doActionAttempted inference, 06b null-HTTP inner codes, and 06/callbackDelivery method match", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    it("rejects omitted doActionAttempted with present DoAction response fields, 06b null-HTTP inner codes, and mismatched 06 orderResultMethod vs callbackDelivery.interceptedMethod while preserving valid controls", async () => {
      const mtn = deriveEcpayMerchantTradeNo(`pax:capture:${PRIMARY_ORDER_ID}`);
      const tradeNo = "26121400006001";
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: { RtnCode: 10100001, MerchantTradeNo: mtn, TradeNo: tradeNo },
          timestamp: Math.floor(now().getTime() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "09_refund_attempt",
          }),
        });
        const res = await provider.refund({
          idempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
          captureRef: `${mtn}:${tradeNo}`,
          amountMinor: 8500,
          currency: "TWD",
        });
        expect(res).toEqual({
          status: "failed",
          error: "unavailable",
          retryable: true,
        });
        expect(records).toHaveLength(1);
      } finally {
        vi.restoreAllMocks();
      }

      // Case 1a: omitted calls + 409 refundRecord + queryTradeRtnCode=10100001 + doActionHttp/RtnCode without doActionAttempted -> rejected
      const b409Omitted = buildSyntheticBundle();
      b409Omitted.refundRecord = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        paymentId: PRIMARY_PAYMENT_ID,
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
        controllerHttpStatus: 409,
        refundReplayHttpStatus: null,
        dbChargeStatusAfterRefund: "captured",
        dbBillingStatusAfterRefund: "captured",
        dbRefundJournalOutcome: "failed",
        providerRefundRef_sha12: null,
        errorCode: "payment_refund_failed",
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
      };
      b409Omitted.scenarios[0]!.refund = {
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 409,
        postRefundDbStatus: "captured",
        queryTradeHttp: 200,
        queryTradeRtnCode: 10100001,
        doActionHttp: 200,
        doActionRtnCode: 10100005,
      };
      expect(
        evaluateSrLiveFinanceEvidence(b409Omitted, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(false);

      // Case 1b: 503/pending + queryTradeHttp=null + doActionHttp=200 + doActionRtnCode=1 without doActionAttempted -> rejected
      const b503Omitted = buildSyntheticBundle();
      b503Omitted.scenarios[0]!.refund = {
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 503,
        postRefundDbStatus: "captured",
        queryTradeHttp: null,
        doActionHttp: 200,
        doActionRtnCode: 1,
      };
      expect(
        evaluateSrLiveFinanceEvidence(b503Omitted, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(false);

      // Positive control 1: honest 409 with no DoAction (and valid 409 with queryTradeRtnCode=1 + doActionRtnCode=10100005)
      const b409Valid = structuredClone(b409Omitted);
      b409Valid.scenarios[0]!.refund = {
        classification: "stage_refund_not_supported_or_unconfirmed_in_stage",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 409,
        postRefundDbStatus: "captured",
        queryTradeHttp: 200,
        queryTradeRtnCode: 10100001,
        doActionAttempted: false,
        doActionHttp: null,
        doActionRtnCode: null,
      };
      expect(
        evaluateSrLiveFinanceEvidence(b409Valid, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Case 2: 06b passed + attempted=true + httpStatus=null + transCode=1 + rtnCode=1 -> rejected; timeout with nulls -> passes
      const b06bBad = buildSyntheticBundle();
      b06bBad.scenarios[0]!.steps = [
        {
          name: "06b_cancel_binding_authorization",
          status: "passed",
          startedAt: "2026-12-13T00:00:00.000Z",
          finishedAt: "2026-12-13T00:00:01.000Z",
          outcome: {
            invokedBy: "PaymentMethodService.verifyNotification",
            attempted: true,
            httpStatus: null,
            transCode: 1,
            rtnCode: 1,
          },
          error: null,
        },
      ];
      expect(
        evaluateSrLiveFinanceEvidence(b06bBad, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("pax_source_step_mismatch");

      const b06bTimeout = structuredClone(b06bBad);
      b06bTimeout.scenarios[0]!.steps![0]!.outcome = {
        invokedBy: "PaymentMethodService.verifyNotification",
        attempted: true,
        httpStatus: null,
        transCode: null,
        rtnCode: null,
        rtnMsg: null,
      };
      expect(
        evaluateSrLiveFinanceEvidence(b06bTimeout, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Case 3: 06.orderResultMethod vs callbackDelivery.interceptedMethod
      const makeMethodBundle = (
        orderResultMethod: unknown,
        interceptedMethod: unknown,
      ): SrLiveFinanceEvidenceBundle => {
        const b = buildSyntheticBundle();
        (
          b.scenarios[0]!.callbackDelivery as unknown as Record<string, unknown>
        ).interceptedMethod = interceptedMethod;
        b.scenarios[0]!.steps = [
          {
            name: "06_three_d_verification",
            status: "passed",
            startedAt: "2026-12-13T00:00:00.000Z",
            finishedAt: "2026-12-13T00:00:01.000Z",
            outcome: {
              orderResultMethod,
              controllerEndpoint:
                "POST /api/passenger-app/payment-methods/ecpay/order-result",
              controllerHttpStatus: 200,
              bindStatus: "completed",
            },
            error: null,
          },
        ];
        return b;
      };

      for (const [m06, mCb] of [
        ["POST", "GET"],
        ["POST", null],
        ["DELETE", "DELETE"],
      ]) {
        const rep = evaluateSrLiveFinanceEvidence(makeMethodBundle(m06, mCb), {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(false);
        expect(rep.rejectionCodes).toContain(
          "callback_controller_verification_failed",
        );
      }

      for (const [m06, mCb] of [
        ["POST", "POST"],
        ["GET", "GET"],
      ]) {
        const rep = evaluateSrLiveFinanceEvidence(makeMethodBundle(m06, mCb), {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(true);
        expect(rep.liveAcceptancePassed).toBe(false);
      }
    });
  });

  describe("CJ. Round-16 Finding 1 — Legitimate 2nd capture readback with masked TradeStatus source ambiguity", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";
    const captureKey = `pax:capture:${TIMEOUT_ORDER_ID}`;
    const mtn = deriveEcpayMerchantTradeNo(captureKey);

    it("accepts capture 10300066 followed by 2 readbacks (2/0 pending -> 0/2 card_declined) with explicit missingEvidence while keeping schedule/contradiction/ledger rejections", async () => {
      const records: EcpayCallRecord[] = [];
      let readbackSeq = 0;
      const now = () => new Date();
      vi.spyOn(globalThis, "fetch").mockImplementation((async (
        input: string | URL | Request,
      ) => {
        const url = typeof input === "string" ? input : String(input);
        const ts = Math.floor(now().getTime() / 1000);
        const makeResp = (data: Record<string, unknown>) =>
          new Response(
            JSON.stringify({
              ...buildEcpayEnvelope({
                merchantId,
                hashKey,
                hashIv,
                data,
                timestamp: ts,
              }),
              TransCode: 1,
              TransMsg: "",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        if (url.endsWith("/Merchant/CreatePaymentWithCardID")) {
          return makeResp({
            RtnCode: 10300066,
            OrderInfo: { MerchantTradeNo: mtn, TotalAmount: 85 },
          });
        }
        if (url.endsWith("/1.0.0/Cashier/QueryTrade")) {
          readbackSeq += 1;
          if (readbackSeq === 1) {
            return makeResp({
              RtnCode: 1,
              MerchantTradeNo: mtn,
              TradeStatus: 2,
              OrderInfo: { TradeStatus: 0 },
            });
          }
          return makeResp({
            RtnCode: 1,
            MerchantTradeNo: mtn,
            TradeStatus: 0,
            OrderInfo: { TradeStatus: 2 },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as typeof fetch);

      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "08_capture_with_card_id",
          }),
        });
        const capRes = await provider.capture({
          idempotencyKey: captureKey,
          token: "bind-card-r16-cj",
          passengerId: "pax-r16-cj",
          amountMinor: 8500,
          currency: "TWD",
        });
        expect(capRes).toEqual({ status: "pending" });
        const rb1 = await provider.readCapture(captureKey);
        expect(rb1).toEqual({ status: "pending" });
        const d1 = captureDisposition(PAX_STAGE_CAPTURE_POLICY, {
          result: rb1,
          attemptCount: 1,
          readbackCount: 1,
          now: new Date(0),
        });
        expect(d1.status).toBe("failed");
        expect(d1.nextOperation).toBe("readback");

        const rb2 = await provider.readCapture(captureKey);
        expect(rb2).toEqual({
          status: "failed",
          error: "card_declined",
          retryable: false,
        });
        const d2 = captureDisposition(PAX_STAGE_CAPTURE_POLICY, {
          result: rb2,
          attemptCount: 1,
          readbackCount: 2,
          now: new Date(0),
        });
        expect(d2.status).toBe("manual_recovery");
        expect(d2.nextOperation).toBeNull();
        expect(records).toHaveLength(3);
        expect(records[1]!.fields.tradeStatus).toBe("0");
        expect(records[1]!.fields.tradeStatusSource).toBe(
          "OrderInfo.TradeStatus",
        );
        expect(records[2]!.fields.tradeStatus).toBe("2");
        expect(records[2]!.fields.tradeStatusSource).toBe(
          "OrderInfo.TradeStatus",
        );
      } finally {
        vi.restoreAllMocks();
      }

      const bDeclined = buildSyntheticBundle();
      const t = bDeclined.scenarios[2]!;
      t.timeoutResolution = "resolved_failed_via_readback";
      t.paymentOutcome.status = "failed";
      t.paymentOutcome.errorCode = "card_declined";
      t.paymentOutcome.readbackCount = 2;
      t.paymentOutcome.nextOperation = null;
      t.dualLedger.chargeRecord.status = "manual_recovery";
      t.dualLedger.chargeRecord.idempotencyOutcome = "failed";
      t.dualLedger.billingPayment.status = "manual_recovery";
      t.calls = records as unknown as Record<string, unknown>[];

      const rep = evaluateSrLiveFinanceEvidence(bDeclined, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(rep.offlineCorrelationPassed).toBe(true);
      expect(rep.liveAcceptancePassed).toBe(false);
      expect(rep.missingEvidence).not.toContain(
        "capture_readback_trade_status_source_unrecorded_by_masker",
      );

      // Preserved negative 1: exceeding [0, 0] readback schedule
      const overSchedule = structuredClone(bDeclined);
      const osT = overSchedule.scenarios[2]!;
      osT.paymentOutcome.readbackCount = 3;
      osT.calls = [
        ...(osT.calls ?? []),
        {
          ...(records[2] as unknown as Record<string, unknown>),
          startedAt: new Date(Date.now() + 2000).toISOString(),
        },
      ];
      expect(
        evaluateSrLiveFinanceEvidence(overSchedule, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("timeout_readback_failure_contract_violation");

      // Preserved negative 2: provable terminal contradiction on last readback (unavailableCode=10100001)
      const provableBadLast = structuredClone(bDeclined);
      (
        provableBadLast.scenarios[2]!.calls![2] as Record<string, unknown>
      ).rtnCode = 10100001;
      expect(
        evaluateSrLiveFinanceEvidence(provableBadLast, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("timeout_readback_failure_contract_violation");

      // Preserved negative 3: conflicting tradeNo_sha12 across readbacks
      const conflictTradeNo = structuredClone(bDeclined);
      (
        conflictTradeNo.scenarios[2]!.calls![1]!.fields as Record<
          string,
          unknown
        >
      ).tradeNo_sha12 = syntheticDigest12("rb1-tn");
      (
        conflictTradeNo.scenarios[2]!.calls![2]!.fields as Record<
          string,
          unknown
        >
      ).tradeNo_sha12 = syntheticDigest12("rb2-tn");
      expect(
        evaluateSrLiveFinanceEvidence(conflictTradeNo, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("missing_or_invalid_trade_no_digest");

      // Preserved negative 4: wrong dualLedger status (failed instead of manual_recovery)
      const wrongLedger = structuredClone(bDeclined);
      wrongLedger.scenarios[2]!.dualLedger.chargeRecord.status = "failed";
      wrongLedger.scenarios[2]!.dualLedger.billingPayment.status = "failed";
      expect(
        evaluateSrLiveFinanceEvidence(wrongLedger, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("timeout_readback_failure_contract_violation");
    });
  });

  describe("CK. Round-16 Finding 2 — Direct-bind excludes mutually exclusive 06/06b/07 cancel sources", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runDirectBindWithCancel = async (suffix: string) => {
      const mtn = `synthetic-mtn-r16-ck-${suffix}`;
      const tn = `synthetic-tn-r16-ck-${suffix}`;
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      vi.spyOn(globalThis, "fetch").mockImplementation((async (
        input: string | URL | Request,
      ) => {
        const url = typeof input === "string" ? input : String(input);
        const ts = Math.floor(now().getTime() / 1000);
        const makeResp = (data: Record<string, unknown>) =>
          new Response(
            JSON.stringify({
              ...buildEcpayEnvelope({
                merchantId,
                hashKey,
                hashIv,
                data,
                timestamp: ts,
              }),
              TransCode: 1,
              TransMsg: "",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        if (url.endsWith("/Merchant/CreateBindCard")) {
          return makeResp({
            RtnCode: 1,
            MerchantMemberID: `mbr-r16-ck-${suffix}`,
            CardInfo: {
              BindCardID: `bind-r16-ck-${suffix}`,
              Card4No: "2222",
              CardValidMM: "12",
              CardValidYY: "30",
            },
            OrderInfo: { MerchantTradeNo: mtn, TradeNo: tn, TotalAmount: 5 },
          });
        }
        if (url.endsWith("/1.0.0/Credit/DoAction")) {
          return makeResp({ RtnCode: 1, MerchantTradeNo: mtn, TradeNo: tn });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as typeof fetch);

      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "04_get_bind_card_pay_token",
          }),
        });
        const res = await provider.bind(
          `tok-r16-ck-${suffix}`,
          `pax:bind:r16-ck-${suffix}`,
          { passengerId: `pax-r16-ck-${suffix}` },
        );
        expect(res.status).toBe("completed");
        return records;
      } finally {
        vi.restoreAllMocks();
      }
    };

    const makeDirectCancelBundle = (
      bindRecords: EcpayCallRecord[],
    ): SrLiveFinanceEvidenceBundle => {
      const b = buildSyntheticBundle();
      const s = b.scenarios[0]!;
      const lastBindMs = Math.max(
        ...bindRecords.map((r) => Date.parse(r.startedAt)),
      );
      s.steps = [
        {
          name: "05_create_bind_card",
          status: "passed",
          startedAt: new Date(lastBindMs + 100).toISOString(),
          finishedAt: new Date(lastBindMs + 200).toISOString(),
          outcome: {
            controllerEndpoint: "POST /api/passenger-app/payment-methods",
            httpStatus: 201,
            status: "completed",
            operationKey_present: true,
            db_bind_journal_outcome: "completed",
            db_psp_tokens_count_before_3ds: 1,
          },
          error: null,
        },
      ];
      s.calls = [
        ...(structuredClone(bindRecords) as unknown as Record<
          string,
          unknown
        >[]),
        {
          step: "08_capture_with_card_id",
          endpoint: "/Merchant/CreatePaymentWithCardID",
          host: new URL(ECPAY_STAGE_BASE_URL).host,
          startedAt: new Date(lastBindMs + 5000).toISOString(),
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
            totalAmount: "85",
          },
          error: null,
        },
      ];
      return b;
    };

    it("rejects direct-bind cancel calls moved to 06/06b/07 or reusing 08 capture fields and omitted-calls 05+06b while preserving legitimate direct cancel and genuine 3DS", async () => {
      const bindRecords = await runDirectBindWithCancel("review");
      const baseOk = makeDirectCancelBundle(bindRecords);
      const okRep = evaluateSrLiveFinanceEvidence(baseOk, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(okRep.offlineCorrelationPassed).toBe(true);
      expect(okRep.liveAcceptancePassed).toBe(false);

      // Negatives 1–3: move calls[1].step (DoAction) to 06, 06b, or 07
      for (const badStep of [
        "06_three_d_verification",
        "06b_cancel_binding_authorization",
        "07_bound_card_masked",
      ]) {
        const moved = makeDirectCancelBundle(bindRecords);
        moved.scenarios[0]!.calls![1]!.step = badStep;
        const rep = evaluateSrLiveFinanceEvidence(moved, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(false);
        expect(rep.rejectionCodes).toContain("pax_source_call_mismatch");
      }

      // Negative 4: move calls[1].step to 06 AND replace cancel trade identifiers with 08 capture fields
      const replacedFields = makeDirectCancelBundle(bindRecords);
      replacedFields.scenarios[0]!.calls![1]!.step = "06_three_d_verification";
      replacedFields.scenarios[0]!.calls![1]!.fields = structuredClone(
        replacedFields.scenarios[0]!.calls![2]!.fields,
      );
      const repFields = evaluateSrLiveFinanceEvidence(replacedFields, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repFields.offlineCorrelationPassed).toBe(false);
      expect(repFields.rejectionCodes).toContain("pax_source_call_mismatch");

      // Negative 5: delete calls, keep 05 completed, add passed 06b
      const omittedCallsWith06b = makeDirectCancelBundle(bindRecords);
      delete omittedCallsWith06b.scenarios[0]!.calls;
      omittedCallsWith06b.scenarios[0]!.steps = [
        ...(omittedCallsWith06b.scenarios[0]!.steps ?? []),
        {
          name: "06b_cancel_binding_authorization",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:01.200Z",
          outcome: {
            invokedBy: "PaymentMethodService.verifyNotification",
            attempted: true,
            httpStatus: 200,
            transCode: 1,
            rtnCode: 1,
          },
          error: null,
        },
      ];
      const rep06b = evaluateSrLiveFinanceEvidence(omittedCallsWith06b, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(rep06b.offlineCorrelationPassed).toBe(false);
      expect(rep06b.rejectionCodes).toContain("pax_source_step_mismatch");

      // Positive control: genuine 3DS callback (05 action_required + 06 + 06b + 07 replay)
      const genuine3ds = buildSyntheticBundle();
      const g = genuine3ds.scenarios[0]!;
      g.steps = [
        {
          name: "05_create_bind_card",
          status: "passed",
          startedAt: "2026-12-13T00:00:00.200Z",
          finishedAt: "2026-12-13T00:00:00.400Z",
          outcome: {
            controllerEndpoint: "POST /api/passenger-app/payment-methods",
            httpStatus: 201,
            status: "action_required",
            operationKey_present: true,
            db_bind_journal_outcome: "action_required",
            db_psp_tokens_count_before_3ds: 0,
          },
          error: null,
        },
        {
          name: "06_three_d_verification",
          status: "passed",
          startedAt: "2026-12-13T00:00:00.500Z",
          finishedAt: "2026-12-13T00:00:01.000Z",
          outcome: {
            merchantTradeNo_sha12: syntheticDigest12("3ds-mtn-ck"),
            tradeNo_sha12: syntheticDigest12("3ds-tn-ck"),
            controllerHttpStatus: 200,
            bindStatus: "completed",
          },
          error: null,
        },
        {
          name: "06b_cancel_binding_authorization",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:01.100Z",
          outcome: {
            invokedBy: "PaymentMethodService.verifyNotification",
            attempted: true,
            httpStatus: 200,
            transCode: 1,
            rtnCode: 1,
            rtnMsg: null,
          },
          error: null,
        },
      ];
      g.calls = [
        {
          step: "04_get_bind_card_pay_token",
          endpoint: "/Merchant/CreateBindCard",
          host: new URL(ECPAY_STAGE_BASE_URL).host,
          startedAt: "2026-12-13T00:00:00.150Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: syntheticDigest12("3ds-mtn-ck"),
            threeDUrl_present: true,
          },
          error: null,
        },
        {
          step: "06_three_d_verification",
          endpoint: "/1.0.0/Credit/DoAction",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: "2026-12-13T00:00:00.900Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: syntheticDigest12("3ds-mtn-ck"),
            tradeNo_sha12: syntheticDigest12("3ds-tn-ck"),
          },
          error: null,
        },
        {
          step: "08_capture_with_card_id",
          endpoint: "/Merchant/CreatePaymentWithCardID",
          host: new URL(ECPAY_STAGE_BASE_URL).host,
          startedAt: "2026-12-13T00:00:02.000Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: g.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: g.paymentOutcome.tradeNo_sha12,
            totalAmount: "85",
          },
          error: null,
        },
      ];
      const rep3ds = evaluateSrLiveFinanceEvidence(genuine3ds, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(rep3ds.offlineCorrelationPassed).toBe(true);
      expect(rep3ds.liveAcceptancePassed).toBe(false);
    });
  });

  describe("CL. Round-16 Finding 3 — Same step-08 snapshot status consistency and step chronological ordering", () => {
    it("rejects mismatched 08_capture_with_card_id vs productOrder snapshot status and refund-before-capture step ordering while preserving 08 captured -> 09 refunded", () => {
      const bSuccess = buildSyntheticBundle();
      const s = bSuccess.scenarios[0]!;
      const captureRefDigest = s.paymentOutcome.providerCaptureRef_sha12!;
      const refundRefDigest = syntheticDigest12("r16-cl-refund");
      s.productOrder.chargeRecordStatus = "captured";
      s.productOrder.billingLedgerStatus = "captured";
      s.dualLedger.chargeRecord.status = "refunded";
      (
        s.dualLedger.chargeRecord as Record<string, unknown>
      ).providerRefundRef_sha12 = refundRefDigest;
      s.dualLedger.billingPayment.status = "refunded";
      (
        s.dualLedger.billingPayment as Record<string, unknown>
      ).providerRefundRef_sha12 = refundRefDigest;
      bSuccess.refundRecord = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        paymentId: PRIMARY_PAYMENT_ID,
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
        controllerHttpStatus: 201,
        refundReplayHttpStatus: 201,
        dbChargeStatusAfterRefund: "refunded",
        dbBillingStatusAfterRefund: "refunded",
        dbRefundJournalOutcome: "completed",
        providerRefundRef_sha12: refundRefDigest,
        errorCode: null,
        classification: "stage_refund_succeeded_via_product_controller",
      };
      s.refund = {
        classification: "stage_refund_succeeded_via_product_controller",
        controllerEndpoint:
          "POST /api/passenger-app/platform/rides/:orderId/refund",
        controllerHttpStatus: 201,
        postRefundDbStatus: "refunded",
        queryTradeHttp: 200,
        queryTradeRtnCode: 1,
        queryTradeCloseStatus: "1",
        doActionAttempted: true,
        doActionHttp: 200,
        doActionRtnCode: 1,
        providerRefundRef_sha12: refundRefDigest,
      };
      s.steps = [
        {
          name: "08_capture_with_card_id",
          status: "passed",
          startedAt: "2026-12-13T00:00:00.000Z",
          finishedAt: "2026-12-13T00:00:01.000Z",
          outcome: {
            status: "captured",
            providerCaptureRef_sha12: captureRefDigest,
          },
          error: null,
        },
        {
          name: "09_refund_attempt",
          status: "passed",
          startedAt: "2026-12-13T00:00:01.000Z",
          finishedAt: "2026-12-13T00:00:02.000Z",
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/platform/rides/:orderId/refund",
            controllerHttpStatus: 201,
            refundReplayHttpStatus: 201,
            dbChargeStatusAfterRefund: "refunded",
            dbBillingStatusAfterRefund: "refunded",
            dbRefundJournalOutcome: "completed",
            providerRefundRef_sha12: refundRefDigest,
            errorCode: null,
          },
          error: null,
        },
      ];

      const okRep = evaluateSrLiveFinanceEvidence(bSuccess, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(okRep.offlineCorrelationPassed).toBe(true);
      expect(okRep.liveAcceptancePassed).toBe(false);

      // Negative 1: only steps[0].outcome.status="refunded" while productOrder remains "captured"
      const step08RefundedOnly = structuredClone(bSuccess);
      (
        step08RefundedOnly.scenarios[0]!.steps![0]!.outcome as Record<
          string,
          unknown
        >
      ).status = "refunded";
      const r1 = evaluateSrLiveFinanceEvidence(step08RefundedOnly, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(r1.offlineCorrelationPassed).toBe(false);
      expect(r1.rejectionCodes).toContain("ledger_status_mismatch");

      // Negative 2: only productOrder statuses="refunded" while 08 remains "captured"
      const orderRefundedOnly = structuredClone(bSuccess);
      orderRefundedOnly.scenarios[0]!.productOrder.chargeRecordStatus =
        "refunded";
      orderRefundedOnly.scenarios[0]!.productOrder.billingLedgerStatus =
        "refunded";
      const r2 = evaluateSrLiveFinanceEvidence(orderRefundedOnly, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(r2.offlineCorrelationPassed).toBe(false);
      expect(r2.rejectionCodes).toContain("ledger_status_mismatch");

      // Negative 3: both 08.outcome.status and productOrder statuses="refunded"
      const bothRefunded = structuredClone(bSuccess);
      (
        bothRefunded.scenarios[0]!.steps![0]!.outcome as Record<string, unknown>
      ).status = "refunded";
      bothRefunded.scenarios[0]!.productOrder.chargeRecordStatus = "refunded";
      bothRefunded.scenarios[0]!.productOrder.billingLedgerStatus = "refunded";
      const r3 = evaluateSrLiveFinanceEvidence(bothRefunded, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(r3.offlineCorrelationPassed).toBe(false);
      expect(r3.rejectionCodes).toContain("ledger_status_mismatch");

      // Negative 4: no calls, swap 09 and 08 timestamps AND reverse steps ([09, 08])
      const reversedStepsAndTimes = structuredClone(bSuccess);
      const st08 = reversedStepsAndTimes.scenarios[0]!.steps![0]!;
      const st09 = reversedStepsAndTimes.scenarios[0]!.steps![1]!;
      st09.startedAt = "2026-12-13T00:00:00.000Z";
      st09.finishedAt = "2026-12-13T00:00:01.000Z";
      st08.startedAt = "2026-12-13T00:00:01.000Z";
      st08.finishedAt = "2026-12-13T00:00:02.000Z";
      reversedStepsAndTimes.scenarios[0]!.steps = [st09, st08];
      const r4 = evaluateSrLiveFinanceEvidence(reversedStepsAndTimes, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(r4.offlineCorrelationPassed).toBe(false);
      expect(r4.rejectionCodes).toContain("pax_source_step_mismatch");

      // Negative 5: keep [08, 09] order, swap timestamps so 09 precedes 08
      const swappedTimesOnly = structuredClone(bSuccess);
      swappedTimesOnly.scenarios[0]!.steps![0]!.startedAt =
        "2026-12-13T00:00:01.000Z";
      swappedTimesOnly.scenarios[0]!.steps![0]!.finishedAt =
        "2026-12-13T00:00:02.000Z";
      swappedTimesOnly.scenarios[0]!.steps![1]!.startedAt =
        "2026-12-13T00:00:00.000Z";
      swappedTimesOnly.scenarios[0]!.steps![1]!.finishedAt =
        "2026-12-13T00:00:01.000Z";
      const r5 = evaluateSrLiveFinanceEvidence(swappedTimesOnly, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(r5.offlineCorrelationPassed).toBe(false);
      expect(r5.rejectionCodes).toContain("pax_source_step_mismatch");

      // Positive control: omitted productOrder statuses and omitted step timestamps
      const omittedFields = structuredClone(bSuccess);
      delete omittedFields.scenarios[0]!.productOrder.chargeRecordStatus;
      delete omittedFields.scenarios[0]!.productOrder.billingLedgerStatus;
      delete omittedFields.scenarios[0]!.steps![0]!.startedAt;
      delete omittedFields.scenarios[0]!.steps![0]!.finishedAt;
      delete omittedFields.scenarios[0]!.steps![1]!.startedAt;
      delete omittedFields.scenarios[0]!.steps![1]!.finishedAt;
      const okOmitted = evaluateSrLiveFinanceEvidence(omittedFields, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(okOmitted.offlineCorrelationPassed).toBe(true);
      expect(okOmitted.liveAcceptancePassed).toBe(false);
    });
  });

  describe("CM. Round-16 Finding 4 — Split passenger/member owner bijection across receipts", () => {
    it("rejects merchantMemberId_sha12 shared by two passengers even when passengerId and merchantMemberId_sha12 appear on separate receipts for the same paymentMethodId", () => {
      const m = digest12(deriveEcpayMerchantMemberId("demo-b", "2000132"));
      const pm2 = "00000000-0000-4000-8000-000000000099";

      const bSplit = buildSyntheticBundle();
      const [s, d, , r] = bSplit.scenarios;
      s!.environment = { passengerId: "demo-a" };
      d!.environment = { merchantMemberId_sha12: m };
      r!.productOrder.paymentMethodId = pm2;
      r!.environment = { passengerId: "demo-b", merchantMemberId_sha12: m };

      const splitRep = evaluateSrLiveFinanceEvidence(bSplit, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(splitRep.offlineCorrelationPassed).toBe(false);
      expect(splitRep.liveAcceptancePassed).toBe(false);
      expect(splitRep.rejectionCodes).toContain("payment_owner_mismatch");

      // Order-independent check: r/t first vs s last
      const bReversed = buildSyntheticBundle();
      const [sRev, , tRev, rRev] = bReversed.scenarios;
      rRev!.environment = { passengerId: "demo-a" };
      tRev!.environment = { merchantMemberId_sha12: m };
      sRev!.productOrder.paymentMethodId = pm2;
      sRev!.environment = { passengerId: "demo-b", merchantMemberId_sha12: m };
      const revRep = evaluateSrLiveFinanceEvidence(bReversed, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(revRep.offlineCorrelationPassed).toBe(false);
      expect(revRep.rejectionCodes).toContain("payment_owner_mismatch");

      // Positive control 1: single passenger demo-b owning multiple paymentMethods (PM1 and pm2)
      const bSingleOwner = structuredClone(bSplit);
      bSingleOwner.scenarios[0]!.environment = { passengerId: "demo-b" };
      const singleRep = evaluateSrLiveFinanceEvidence(bSingleOwner, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(singleRep.offlineCorrelationPassed).toBe(true);
      expect(singleRep.liveAcceptancePassed).toBe(false);

      // Positive control 2: pure synthetic defaults without owner fields
      const synthRep = evaluateSrLiveFinanceEvidence(buildSyntheticBundle(), {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(synthRep.offlineCorrelationPassed).toBe(true);
      expect(synthRep.liveAcceptancePassed).toBe(false);
    });
  });

  describe("CN. Round-16 Finding 5 — Self-contradictory 05_create_bind_card when calls, 06, and acceptance are omitted", () => {
    const makeStep05Bundle = (
      outcomeOverrides: Record<string, unknown>,
    ): SrLiveFinanceEvidenceBundle => {
      const b = buildSyntheticBundle();
      b.scenarios[0]!.steps = [
        {
          name: "05_create_bind_card",
          status: "passed",
          startedAt: "2026-12-13T00:00:00.500Z",
          finishedAt: "2026-12-13T00:00:00.600Z",
          outcome: {
            controllerEndpoint: "POST /api/passenger-app/payment-methods",
            httpStatus: 201,
            status: "completed",
            operationKey_present: true,
            db_bind_journal_outcome: "completed",
            db_psp_tokens_count_before_3ds: 1,
            ...outcomeOverrides,
          },
          error: null,
        },
      ];
      return b;
    };

    it("rejects mismatched 05 status, db_bind_journal_outcome, and db_psp_tokens_count_before_3ds without calls while preserving consistent completed/1 and action_required/0", () => {
      for (const badOutcome of [
        { db_bind_journal_outcome: "action_required" },
        { status: "action_required" },
        { db_psp_tokens_count_before_3ds: 0 },
        {
          status: "action_required",
          db_bind_journal_outcome: "action_required",
        },
      ]) {
        const rep = evaluateSrLiveFinanceEvidence(
          makeStep05Bundle(badOutcome),
          {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          },
        );
        expect(rep.offlineCorrelationPassed).toBe(false);
        expect(rep.liveAcceptancePassed).toBe(false);
        expect(rep.rejectionCodes).toContain("pax_source_step_mismatch");
      }

      const okDirect = evaluateSrLiveFinanceEvidence(makeStep05Bundle({}), {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(okDirect.offlineCorrelationPassed).toBe(true);
      expect(okDirect.liveAcceptancePassed).toBe(false);

      const okActionRequired = evaluateSrLiveFinanceEvidence(
        makeStep05Bundle({
          status: "action_required",
          db_bind_journal_outcome: "action_required",
          db_psp_tokens_count_before_3ds: 0,
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(okActionRequired.offlineCorrelationPassed).toBe(true);
      expect(okActionRequired.liveAcceptancePassed).toBe(false);
    });

    it("accepts either boolean operationKey_present on a completed or action_required bind and rejects any other type", () => {
      for (const bind of [
        {},
        {
          status: "action_required",
          db_bind_journal_outcome: "action_required",
          db_psp_tokens_count_before_3ds: 0,
        },
      ]) {
        const evaluate = (operationKey_present: unknown) =>
          evaluateSrLiveFinanceEvidence(
            makeStep05Bundle({ ...bind, operationKey_present }),
            { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
          );
        for (const value of [true, false]) {
          const rep = evaluate(value);
          expect(rep.scenarioResults.success.rejectionCodes).toEqual([]);
          expect(rep.offlineCorrelationPassed).toBe(true);
          expect(rep.liveAcceptancePassed).toBe(false);
        }
        for (const value of [null, "false", "true", 0, 1]) {
          const rep = evaluate(value);
          expect(rep.scenarioResults.success.rejectionCodes).toEqual([
            "pax_source_step_mismatch",
          ]);
          expect(rep.offlineCorrelationPassed).toBe(false);
        }
      }
    });
  });

  describe("CO. Round-16 Finding 6 — Explicit null orderResultMethod / interceptedMethod on passed 06 and browser callback", () => {
    it("rejects explicit null method on passed 06_three_d_verification and browser callbackDelivery while preserving POST/POST, GET/GET, and omitted fields", () => {
      const makeMethodBundle = (
        orderResultMethod: unknown,
        interceptedMethod: unknown,
        extra?: {
          interceptedPath?: unknown;
          threeDPerformed?: boolean;
        },
      ): SrLiveFinanceEvidenceBundle => {
        const b = buildSyntheticBundle();
        const rawCb = b.scenarios[0]!.callbackDelivery as unknown as Record<
          string,
          unknown
        >;
        if (interceptedMethod !== undefined) {
          rawCb.interceptedMethod = interceptedMethod;
        }
        if (extra && Object.hasOwn(extra, "interceptedPath")) {
          rawCb.interceptedPath = extra.interceptedPath;
        }
        if (extra && extra.threeDPerformed !== undefined) {
          b.scenarios[0]!.acceptance = {
            three_d_performed: extra.threeDPerformed,
          };
        }
        const stepOutcome: Record<string, unknown> = {
          controllerEndpoint:
            "POST /api/passenger-app/payment-methods/ecpay/order-result",
          controllerHttpStatus: 200,
          bindStatus: "completed",
        };
        if (orderResultMethod !== undefined) {
          stepOutcome.orderResultMethod = orderResultMethod;
        }
        b.scenarios[0]!.steps = [
          {
            name: "06_three_d_verification",
            status: "passed",
            startedAt: "2026-12-13T00:00:00.000Z",
            finishedAt: "2026-12-13T00:00:01.000Z",
            outcome: stepOutcome,
            error: null,
          },
        ];
        return b;
      };

      for (const bad of [
        makeMethodBundle(null, null),
        makeMethodBundle(null, null, {
          interceptedPath:
            "/api/passenger-app/payment-methods/ecpay/order-result",
          threeDPerformed: true,
        }),
        makeMethodBundle(null, undefined),
        makeMethodBundle(undefined, null),
      ]) {
        const rep = evaluateSrLiveFinanceEvidence(bad, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(false);
        expect(rep.liveAcceptancePassed).toBe(false);
        expect(rep.rejectionCodes).toContain(
          "callback_controller_verification_failed",
        );
      }

      for (const good of [
        makeMethodBundle("POST", "POST"),
        makeMethodBundle("GET", "GET"),
        makeMethodBundle(undefined, undefined),
      ]) {
        const rep = evaluateSrLiveFinanceEvidence(good, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(true);
        expect(rep.liveAcceptancePassed).toBe(false);
      }
    });
  });

  describe("CP. Round-17 Finding 1 — Capture providerCaptureRef_sha12 cannot substitute for refund providerRefundRef_sha12", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";
    const refundAdminIdentity = {
      authMode: "jwt",
      actorType: "platform_admin",
      actorId: "admin-r17-f1",
      realm: "platform",
      tenantId: null,
      roleFamilies: [],
      roles: [],
      scopes: ["billing:write"],
      requestId: null,
    } as unknown as BootstrapRequestIdentity;

    const executeCaptureAndRefund = async (orderId: string) => {
      let step = "08_capture_with_card_id";
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      const captureKey = `pax:capture:${orderId}`;
      const mtn = deriveEcpayMerchantTradeNo(captureKey);
      const tradeNo = "26121400007011";
      const state: {
        chargeStatus: PassengerPaymentStatus;
        billingStatus: PassengerPaymentStatus;
        priorRefund: {
          key: string;
          reason: string;
          state: "completed" | "failed" | "unknown";
          providerRef: string | null;
        } | null;
        providerCaptureRef: string;
      } = {
        chargeStatus: "captured",
        billingStatus: "captured",
        priorRefund: null,
        providerCaptureRef: `${mtn}:${tradeNo}`,
      };

      vi.spyOn(globalThis, "fetch").mockImplementation((async (
        input: string | URL | Request,
      ) => {
        const url = typeof input === "string" ? input : String(input);
        const ts = Math.floor(now().getTime() / 1000);
        const makeResp = (data: Record<string, unknown>) =>
          new Response(
            JSON.stringify({
              ...buildEcpayEnvelope({
                merchantId,
                hashKey,
                hashIv,
                data,
                timestamp: ts,
              }),
              TransCode: 1,
              TransMsg: "",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        if (url.endsWith("/Merchant/CreatePaymentWithCardID")) {
          return makeResp({
            RtnCode: 1,
            OrderInfo: {
              MerchantTradeNo: mtn,
              TradeNo: tradeNo,
              TotalAmount: 85,
            },
          });
        }
        if (url.endsWith("/1.0.0/CreditDetail/QueryTrade")) {
          return makeResp({
            RtnCode: 1,
            MerchantTradeNo: mtn,
            TradeNo: tradeNo,
            CloseStatus: "1",
            TotalAmount: 85,
          });
        }
        if (url.endsWith("/1.0.0/Credit/DoAction")) {
          return makeResp({
            RtnCode: 1,
            MerchantTradeNo: mtn,
            TradeNo: tradeNo,
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as typeof fetch);

      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => step,
          }),
        });
        const cap = await provider.capture({
          idempotencyKey: captureKey,
          token: "bind-card-r17-f1",
          passengerId: "pax-r17-f1",
          amountMinor: 8500,
          currency: "TWD",
        });
        expect(cap.status).toBe("completed");
        if (cap.status === "completed") {
          state.providerCaptureRef = cap.providerRef;
        }

        step = "09_refund_attempt";
        const refundSvc = new PaymentRefundService(
          {
            withRefundOrder: async (
              _id: string,
              fn: (session: unknown) => Promise<unknown>,
            ) =>
              fn({
                load: async () => ({
                  status: state.chargeStatus,
                  provider: "ecpay",
                  providerCaptureRef: state.providerCaptureRef,
                  amountMinor: 8500,
                }),
                loadRefund: async () => state.priorRefund,
                beginRefund: async (
                  charge: unknown,
                  _actor: string,
                  reason: string,
                ) => ({
                  operation: "refund",
                  charge,
                  refund: { key: `pax:refund:${orderId}`, reason },
                }),
                finishRefund: async (
                  claim: { refund: { key: string; reason: string } },
                  res: {
                    state: "completed" | "failed" | "unknown";
                    providerRef: string | null;
                  },
                ) => {
                  state.priorRefund = {
                    key: claim.refund.key,
                    reason: claim.refund.reason,
                    state: res.state,
                    providerRef: res.providerRef,
                  };
                  if (res.state === "completed") {
                    state.chargeStatus = "refunded";
                    state.billingStatus = "refunded";
                  }
                },
              }),
          } as unknown as PaymentRefundRepository,
          { provider } as unknown as PaymentRuntime,
        );
        const res1 = await refundSvc.refund(refundAdminIdentity, orderId, {
          reason: "R17 F1 refund check",
        });
        const res2 = await refundSvc.refund(refundAdminIdentity, orderId, {
          reason: "R17 F1 refund check",
        });
        expect(res1.success).toBe(true);
        expect(res2.success).toBe(true);
        expect(state.priorRefund?.providerRef).toMatch(/^ecpay_refund:/);
        return {
          records,
          tradeNo,
          captureRefDigest: digest12(state.providerCaptureRef),
          refundRefDigest: digest12(state.priorRefund!.providerRef!),
        };
      } finally {
        vi.restoreAllMocks();
      }
    };

    it("rejects substituting same-order or cross-order capture ref digests into refund proof fields across bundle, step 09, summary, and dualLedger while preserving distinct refund refs and legitimate replays", async () => {
      const run = await executeCaptureAndRefund(PRIMARY_ORDER_ID);
      expect(run.refundRefDigest).not.toBe(run.captureRefDigest);

      const step08Recs = run.records.filter(
        (r) => r.step === "08_capture_with_card_id",
      );
      const step09Recs = run.records.filter(
        (r) => r.step === "09_refund_attempt",
      );
      const t08Start = step08Recs[0]!.startedAt;
      const t08Finish = recordsFinishIso(step08Recs);
      const t09Start = step09Recs[0]!.startedAt;
      const t09Finish = recordsFinishIso(step09Recs);

      const makeRefundBundle = (
        refundRef: string,
      ): SrLiveFinanceEvidenceBundle => {
        const b = buildSyntheticBundle();
        const [s] = b.scenarios;
        s!.paymentOutcome.tradeNo_sha12 = digest12(run.tradeNo);
        s!.paymentOutcome.providerCaptureRef_sha12 = run.captureRefDigest;
        s!.productOrder.chargeRecordStatus = "captured";
        s!.productOrder.billingLedgerStatus = "captured";
        s!.dualLedger.chargeRecord.status = "refunded";
        s!.dualLedger.chargeRecord.providerCaptureRef_sha12 =
          run.captureRefDigest;
        (
          s!.dualLedger.chargeRecord as Record<string, unknown>
        ).providerRefundRef_sha12 = refundRef;
        s!.dualLedger.billingPayment.status = "refunded";
        s!.dualLedger.billingPayment.providerPaymentRef_sha12 =
          run.captureRefDigest;
        (
          s!.dualLedger.billingPayment as Record<string, unknown>
        ).providerRefundRef_sha12 = refundRef;
        b.refundRecord = {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          paymentId: PRIMARY_PAYMENT_ID,
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
          controllerHttpStatus: 201,
          refundReplayHttpStatus: 201,
          dbChargeStatusAfterRefund: "refunded",
          dbBillingStatusAfterRefund: "refunded",
          dbRefundJournalOutcome: "completed",
          providerRefundRef_sha12: refundRef,
          errorCode: null,
          classification: "stage_refund_succeeded_via_product_controller",
        };
        s!.refund = {
          classification: "stage_refund_succeeded_via_product_controller",
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          controllerHttpStatus: 201,
          postRefundDbStatus: "refunded",
          queryTradeHttp: 200,
          queryTradeRtnCode: 1,
          queryTradeCloseStatus: "1",
          doActionAttempted: true,
          doActionHttp: 200,
          doActionRtnCode: 1,
          providerRefundRef_sha12: refundRef,
        };
        s!.steps = [
          {
            name: "08_capture_with_card_id",
            status: "passed",
            startedAt: t08Start,
            finishedAt: t08Finish,
            outcome: {
              status: "captured",
              providerCaptureRef_sha12: run.captureRefDigest,
            },
            error: null,
          },
          {
            name: "09_refund_attempt",
            status: "passed",
            startedAt: t09Start,
            finishedAt: t09Finish,
            outcome: {
              controllerEndpoint:
                "POST /api/passenger-app/platform/rides/:orderId/refund",
              controllerHttpStatus: 201,
              refundReplayHttpStatus: 201,
              dbChargeStatusAfterRefund: "refunded",
              dbBillingStatusAfterRefund: "refunded",
              dbRefundJournalOutcome: "completed",
              providerRefundRef_sha12: refundRef,
              errorCode: null,
            },
            error: null,
          },
        ];
        s!.calls = run.records as unknown as Record<string, unknown>[];
        return b;
      };

      // Positive control 1: distinct refund ref digest from PaymentRefundService.refund
      const okRep = evaluateSrLiveFinanceEvidence(
        makeRefundBundle(run.refundRefDigest),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(okRep.offlineCorrelationPassed).toBe(true);
      expect(okRep.liveAcceptancePassed).toBe(false);

      // Positive control 2: legitimate same-order refund replay (duplicate_callback shares same orderId and distinct refundRefDigest)
      const okReplayBundle = makeRefundBundle(run.refundRefDigest);
      const rReplay = structuredClone(okReplayBundle.scenarios[0]!);
      rReplay.scenario = "duplicate_callback";
      rReplay.callbackDelivery.replayCount = 2;
      okReplayBundle.scenarios = [
        ...okReplayBundle.scenarios.slice(0, 3),
        rReplay,
      ];
      const okReplayRep = evaluateSrLiveFinanceEvidence(okReplayBundle, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(okReplayRep.offlineCorrelationPassed).toBe(true);
      expect(okReplayRep.liveAcceptancePassed).toBe(false);

      // Negative 1: replace all 5 providerRefundRef_sha12 fields with s.paymentOutcome.providerCaptureRef_sha12
      const sameOrderReuseAll5 = makeRefundBundle(run.captureRefDigest);
      const r1 = evaluateSrLiveFinanceEvidence(sameOrderReuseAll5, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(r1.offlineCorrelationPassed).toBe(false);
      expect(r1.liveAcceptancePassed).toBe(false);
      expect(r1.rejectionCodes).toContain("ledger_provider_ref_mismatch");

      // Negative 2: replace all 5 providerRefundRef_sha12 fields with another order r's capture ref digest
      const otherOrderCaptureRef =
        sameOrderReuseAll5.scenarios[3]!.paymentOutcome
          .providerCaptureRef_sha12!;
      const crossOrderReuseAll5 = makeRefundBundle(otherOrderCaptureRef);
      const r2 = evaluateSrLiveFinanceEvidence(crossOrderReuseAll5, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(r2.offlineCorrelationPassed).toBe(false);
      expect(r2.liveAcceptancePassed).toBe(false);
      expect(r2.rejectionCodes).toContain("ledger_provider_ref_mismatch");

      // Negative 3 & 4: strip steps, s.refund, and dualLedger.providerRefundRef_sha12, leaving ONLY bundle.refundRecord.providerRefundRef_sha12 = same-order or cross-order capture ref
      for (const reusedCaptureRef of [
        run.captureRefDigest,
        otherOrderCaptureRef,
      ]) {
        const strippedBundle = makeRefundBundle(reusedCaptureRef);
        const s0 = strippedBundle.scenarios[0]!;
        delete s0.steps;
        delete s0.refund;
        delete (s0.dualLedger.chargeRecord as Record<string, unknown>)
          .providerRefundRef_sha12;
        delete (s0.dualLedger.billingPayment as Record<string, unknown>)
          .providerRefundRef_sha12;
        const rStripped = evaluateSrLiveFinanceEvidence(strippedBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rStripped.offlineCorrelationPassed).toBe(false);
        expect(rStripped.liveAcceptancePassed).toBe(false);
        expect(rStripped.rejectionCodes).toContain(
          "ledger_provider_ref_mismatch",
        );
      }

      // Negative 5: direct classifyRefundEvidence rejection when providerRefundRef_sha12 equals priorProviderCaptureRef_sha12
      const directClass = classifyRefundEvidence(
        makeRefundBundle(run.captureRefDigest).refundRecord,
        CURRENT_CANDIDATE_SHA,
        PRIMARY_ORDER_ID,
        PRIMARY_PAYMENT_ID,
        {
          priorPaymentStatus: "refunded",
          priorProviderCaptureRef_sha12: run.captureRefDigest,
        },
      );
      expect(directClass.category).toBe("rejected_invalid_refund_receipt");
      expect(directClass.rejectionCodes).toContain(
        "ledger_provider_ref_mismatch",
      );
    });
  });

  describe("CQ. Round-17 Finding 2 — Step 06 vs 08 trade digest collision (with fields={}) and 06b prior-06 call binding", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runSyntheticCallbackThroughController = async (
      doActionRtnCode: number,
      seedSuffix: string,
    ) => {
      const passengerId = `pax-r17-f2-${seedSuffix}`;
      const mtn = deriveEcpayMerchantTradeNo(`bind_token:${seedSuffix}`);
      const tradeNo = `261214008${seedSuffix}`;
      const memberId = deriveEcpayMerchantMemberId(passengerId, merchantId);
      const records: EcpayCallRecord[] = [];
      const nowSeconds = Math.floor(Date.now() / 1000);
      const now = () => new Date(nowSeconds * 1000);

      vi.spyOn(globalThis, "fetch").mockImplementation((async (url) => {
        const u = String(url);
        const data = u.endsWith("/Credit/DoAction")
          ? { RtnCode: doActionRtnCode }
          : { RtnValue: { Status: "Closed" } };
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data,
          timestamp: nowSeconds,
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);

      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "06_three_d_verification",
          }),
        });
        const repoStub = {
          findBindingByMerchantMember: async () => ({
            passengerId,
            idempotencyKey: `bind-r17-${seedSuffix}`,
            methodId: PRIMARY_METHOD_ID,
          }),
          completeBinding: async (
            _pid: string,
            _key: string,
            input: Record<string, unknown>,
          ) => ({
            paymentMethodId: input.paymentMethodId,
            pspName: "ecpay",
            last4: input.last4,
            cardType: input.cardType,
            expiryMonth: input.expiryMonth,
            expiryYear: input.expiryYear,
            isDefault: true,
            status: "active",
          }),
          bindingOutcome: async () => undefined,
        } as unknown as PaymentMethodRepository;
        const cipherStub = {
          encrypt: () =>
            JSON.stringify({
              version: 1,
              keyId: "k1",
              nonce: "AAAA",
              tag: "BBBB",
              ciphertext: "CCCC",
            }),
        };
        const service = new PaymentMethodService(repoStub, {
          provider,
          cipher: cipherStub,
        } as unknown as PaymentRuntime);
        const controller = new PaymentMethodController(
          service,
          {} as unknown as PassengerAccountService,
        );
        const callbackEnv = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          timestamp: nowSeconds,
          data: {
            RtnCode: 1,
            MerchantMemberID: memberId,
            MerchantTradeNo: mtn,
            TradeNo: tradeNo,
            TotalAmount: 5,
            BindCardID: `synthetic-bind-r17-${seedSuffix}`,
            CardInfo: {
              Card4No: "2222",
              CardType: "Credit",
              ExpireDate: "2030/12",
            },
          },
        });
        await controller.verifyOrderResult(callbackEnv);
        return { records, mtn, tradeNo };
      } finally {
        vi.restoreAllMocks();
      }
    };

    it("rejects 06 vs 08 trade digest collision even when DoAction fields={} or calls omitted, and rejects DoAction attributed to 06b or started after 06b.finishedAt while preserving 07 retry", async () => {
      const okRun = await runSyntheticCallbackThroughController(1, "ok1");
      expect(okRun.records).toHaveLength(1);
      expect(okRun.records[0]!.endpoint).toBe("/1.0.0/Credit/DoAction");
      expect(okRun.records[0]!.fields).toEqual({});

      const makeMatchedCancel = (): SrLiveFinanceEvidenceBundle => {
        const b = buildSyntheticBundle();
        const s = b.scenarios[0]!;
        const doCallStartMs = Date.parse(okRun.records[0]!.startedAt);
        const doCallEndMs = doCallStartMs + okRun.records[0]!.durationMs;
        const t06Start = new Date(doCallStartMs - 500).toISOString();
        const t06Finish = new Date(doCallEndMs).toISOString();
        const t06bStart = new Date(doCallEndMs).toISOString();
        const t06bFinish = new Date(doCallEndMs + 500).toISOString();
        const tCapture = new Date(doCallEndMs + 2000).toISOString();
        s.steps = [
          {
            name: "06_three_d_verification",
            status: "passed",
            startedAt: t06Start,
            finishedAt: t06Finish,
            outcome: {
              controllerEndpoint:
                "POST /api/passenger-app/payment-methods/ecpay/order-result",
              controllerHttpStatus: 200,
              bindStatus: "completed",
              merchantTradeNo_sha12: digest12(okRun.mtn),
              tradeNo_sha12: digest12(okRun.tradeNo),
            },
            error: null,
          },
          {
            name: "06b_cancel_binding_authorization",
            status: "passed",
            startedAt: t06bStart,
            finishedAt: t06bFinish,
            outcome: {
              invokedBy: "PaymentMethodService.verifyNotification",
              attempted: true,
              httpStatus: okRun.records[0]!.httpStatus,
              transCode: okRun.records[0]!.transCode,
              rtnCode: okRun.records[0]!.rtnCode,
              rtnMsg: okRun.records[0]!.rtnMsg,
            },
            error: null,
          },
        ];
        s.calls = [
          structuredClone(okRun.records[0]!) as unknown as Record<
            string,
            unknown
          >,
          {
            step: "08_capture_with_card_id",
            endpoint: "/Merchant/CreatePaymentWithCardID",
            host: new URL(ECPAY_STAGE_BASE_URL).host,
            startedAt: tCapture,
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
              totalAmount: "85",
            },
            error: null,
          },
        ];
        return b;
      };

      // Positive control 1a: valid 06 + DoAction (fields={}) + 06b + 08 in chronological order
      const okRep = evaluateSrLiveFinanceEvidence(makeMatchedCancel(), {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(okRep.offlineCorrelationPassed).toBe(true);
      expect(okRep.liveAcceptancePassed).toBe(false);

      // Positive control 1b: omitting calls with distinct 06 trade digests also passes
      const okOmittedCalls = makeMatchedCancel();
      delete okOmittedCalls.scenarios[0]!.calls;
      const okOmittedRep = evaluateSrLiveFinanceEvidence(okOmittedCalls, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(okOmittedRep.offlineCorrelationPassed).toBe(true);
      expect(okOmittedRep.liveAcceptancePassed).toBe(false);

      // Negatives 1–3: collide 06.outcome merchantTradeNo_sha12, tradeNo_sha12, or both with s.paymentOutcome while DoAction fields={}
      for (const mode of ["mtn_only", "trade_only", "both"] as const) {
        const collided = makeMatchedCancel();
        const s0 = collided.scenarios[0]!;
        const so06 = s0.steps![0]!.outcome as Record<string, unknown>;
        if (mode === "mtn_only" || mode === "both") {
          so06.merchantTradeNo_sha12 = s0.paymentOutcome.merchantTradeNo_sha12;
        }
        if (mode === "trade_only" || mode === "both") {
          so06.tradeNo_sha12 = s0.paymentOutcome.tradeNo_sha12;
        }
        const rep = evaluateSrLiveFinanceEvidence(collided, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(false);
        expect(rep.liveAcceptancePassed).toBe(false);
        expect(rep.rejectionCodes).toContain("pax_source_step_mismatch");
      }

      // Negative 4: collide 06.outcome with s.paymentOutcome when calls are omitted
      const collidedNoCalls = makeMatchedCancel();
      const snc = collidedNoCalls.scenarios[0]!;
      delete snc.calls;
      (
        snc.steps![0]!.outcome as Record<string, unknown>
      ).merchantTradeNo_sha12 = snc.paymentOutcome.merchantTradeNo_sha12;
      (snc.steps![0]!.outcome as Record<string, unknown>).tradeNo_sha12 =
        snc.paymentOutcome.tradeNo_sha12;
      const repNoCalls = evaluateSrLiveFinanceEvidence(collidedNoCalls, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repNoCalls.offlineCorrelationPassed).toBe(false);
      expect(repNoCalls.liveAcceptancePassed).toBe(false);

      // Negative 5: keep distinct valid trade digests, change DoAction.step to 06b_cancel_binding_authorization
      const wrongDoActionStep = makeMatchedCancel();
      wrongDoActionStep.scenarios[0]!.calls![0]!.step =
        "06b_cancel_binding_authorization";
      const repWrongStep = evaluateSrLiveFinanceEvidence(wrongDoActionStep, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repWrongStep.offlineCorrelationPassed).toBe(false);
      expect(repWrongStep.liveAcceptancePassed).toBe(false);
      expect(repWrongStep.rejectionCodes).toContain("pax_source_call_mismatch");
      expect(repWrongStep.rejectionCodes).toContain("pax_source_step_mismatch");

      // Negative 6: keep distinct valid trade digests and step=06, move DoAction.startedAt AFTER 06b.finishedAt (before 08)
      const lateDoAction = makeMatchedCancel();
      const t06bFinishMs = Date.parse(
        lateDoAction.scenarios[0]!.steps![1]!.finishedAt as string,
      );
      lateDoAction.scenarios[0]!.calls![0]!.startedAt = new Date(
        t06bFinishMs + 500,
      ).toISOString();
      const repLateDo = evaluateSrLiveFinanceEvidence(lateDoAction, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repLateDo.offlineCorrelationPassed).toBe(false);
      expect(repLateDo.liveAcceptancePassed).toBe(false);
      expect(repLateDo.rejectionCodes).toContain("pax_source_call_mismatch");
      expect(repLateDo.rejectionCodes).toContain("pax_source_step_mismatch");

      // Positive control 2: legitimate 07_bound_card_masked retry after non-1 06 DoAction + QueryTrade
      const failRun = await runSyntheticCallbackThroughController(
        10100001,
        "fail1",
      );
      const bRetry07 = buildSyntheticBundle();
      const sr = bRetry07.scenarios[0]!;
      const fFirstMs = Date.parse(failRun.records[0]!.startedAt);
      const fLastMs = Math.max(
        ...failRun.records.map((r) => Date.parse(r.startedAt) + r.durationMs),
      );
      sr.steps = [
        {
          name: "06_three_d_verification",
          status: "passed",
          startedAt: new Date(fFirstMs - 500).toISOString(),
          finishedAt: new Date(fLastMs).toISOString(),
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/payment-methods/ecpay/order-result",
            controllerHttpStatus: 200,
            bindStatus: "completed",
            merchantTradeNo_sha12: digest12(failRun.mtn),
            tradeNo_sha12: digest12(failRun.tradeNo),
          },
          error: null,
        },
        {
          name: "06b_cancel_binding_authorization",
          status: "passed",
          startedAt: new Date(fLastMs).toISOString(),
          finishedAt: new Date(fLastMs + 500).toISOString(),
          outcome: {
            invokedBy: "PaymentMethodService.verifyNotification",
            attempted: true,
            httpStatus: 200,
            transCode: 1,
            rtnCode: 10100001,
            rtnMsg: null,
          },
          error: null,
        },
      ];
      sr.calls = [
        ...(structuredClone(failRun.records) as unknown as Record<
          string,
          unknown
        >[]),
        {
          step: "07_bound_card_masked",
          endpoint: "/1.0.0/Credit/DoAction",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: new Date(fLastMs + 1000).toISOString(),
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: digest12(failRun.mtn),
            tradeNo_sha12: digest12(failRun.tradeNo),
          },
          error: null,
        },
        {
          step: "08_capture_with_card_id",
          endpoint: "/Merchant/CreatePaymentWithCardID",
          host: new URL(ECPAY_STAGE_BASE_URL).host,
          startedAt: new Date(fLastMs + 2000).toISOString(),
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: sr.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: sr.paymentOutcome.tradeNo_sha12,
            totalAmount: "85",
          },
          error: null,
        },
      ];
      const repRetry07 = evaluateSrLiveFinanceEvidence(bRetry07, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repRetry07.offlineCorrelationPassed).toBe(true);
      expect(repRetry07.liveAcceptancePassed).toBe(false);
    });
  });

  describe("CR. Round-17 Finding 3 — Step 08 passed on declined/timeout, omitted-08 refunded productOrder snapshot, and omitted-startedAt ordering", () => {
    it("rejects passed 08 on declined/timeout, refunded productOrder when 08 is omitted, and 09 finishing before 08 when 09.startedAt is omitted while preserving honest failed 08 and captured->refunded", () => {
      // Negative 1 & 2: d (manual_recovery) and t (failed) with passed 08_capture_with_card_id
      for (const idx of [1, 2] as const) {
        const b = buildSyntheticBundle();
        const sc = b.scenarios[idx]!;
        sc.steps = [
          {
            name: "08_capture_with_card_id",
            status: "passed",
            startedAt: "2026-12-13T00:00:00.000Z",
            finishedAt: "2026-12-13T00:00:01.000Z",
            outcome: {
              status: sc.dualLedger.chargeRecord.status,
            },
            error: null,
          },
        ];
        const rep = evaluateSrLiveFinanceEvidence(b, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(false);
        expect(rep.liveAcceptancePassed).toBe(false);
        expect(rep.rejectionCodes).toContain("pax_source_step_mismatch");
        expect(rep.rejectionCodes).toContain("ledger_status_mismatch");
      }

      // Positive control 1: honest failed 08_capture_with_card_id on d and t
      const bHonestFailed = buildSyntheticBundle();
      for (const idx of [1, 2] as const) {
        const sc = bHonestFailed.scenarios[idx]!;
        sc.steps = [
          {
            name: "08_capture_with_card_id",
            status: "failed",
            startedAt: "2026-12-13T00:00:00.000Z",
            finishedAt: "2026-12-13T00:00:01.000Z",
            outcome: {
              status: sc.dualLedger.chargeRecord.status,
            },
            error: "capture_not_completed",
          },
        ];
      }
      const repHonestFailed = evaluateSrLiveFinanceEvidence(bHonestFailed, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repHonestFailed.offlineCorrelationPassed).toBe(true);
      expect(repHonestFailed.liveAcceptancePassed).toBe(false);

      // Build confirmed-refund fixture (08 captured -> 09 refunded)
      const makeConfirmedRefundBundle = (): SrLiveFinanceEvidenceBundle => {
        const b = buildSyntheticBundle();
        const s = b.scenarios[0]!;
        const capRef = s.paymentOutcome.providerCaptureRef_sha12!;
        const refRef = syntheticDigest12("r17-cr-refund");
        s.productOrder.chargeRecordStatus = "captured";
        s.productOrder.billingLedgerStatus = "captured";
        s.dualLedger.chargeRecord.status = "refunded";
        (
          s.dualLedger.chargeRecord as Record<string, unknown>
        ).providerRefundRef_sha12 = refRef;
        s.dualLedger.billingPayment.status = "refunded";
        (
          s.dualLedger.billingPayment as Record<string, unknown>
        ).providerRefundRef_sha12 = refRef;
        b.refundRecord = {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          paymentId: PRIMARY_PAYMENT_ID,
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
          controllerHttpStatus: 201,
          refundReplayHttpStatus: 201,
          dbChargeStatusAfterRefund: "refunded",
          dbBillingStatusAfterRefund: "refunded",
          dbRefundJournalOutcome: "completed",
          providerRefundRef_sha12: refRef,
          errorCode: null,
          classification: "stage_refund_succeeded_via_product_controller",
        };
        s.refund = {
          classification: "stage_refund_succeeded_via_product_controller",
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          controllerHttpStatus: 201,
          postRefundDbStatus: "refunded",
          queryTradeHttp: 200,
          queryTradeRtnCode: 1,
          queryTradeCloseStatus: "1",
          doActionAttempted: true,
          doActionHttp: 200,
          doActionRtnCode: 1,
          providerRefundRef_sha12: refRef,
        };
        s.steps = [
          {
            name: "08_capture_with_card_id",
            status: "passed",
            startedAt: "2026-12-13T00:00:00.000Z",
            finishedAt: "2026-12-13T00:00:01.000Z",
            outcome: {
              status: "captured",
              providerCaptureRef_sha12: capRef,
            },
            error: null,
          },
          {
            name: "09_refund_attempt",
            status: "passed",
            startedAt: "2026-12-13T00:00:01.000Z",
            finishedAt: "2026-12-13T00:00:02.000Z",
            outcome: {
              controllerEndpoint:
                "POST /api/passenger-app/platform/rides/:orderId/refund",
              controllerHttpStatus: 201,
              refundReplayHttpStatus: 201,
              dbChargeStatusAfterRefund: "refunded",
              dbBillingStatusAfterRefund: "refunded",
              dbRefundJournalOutcome: "completed",
              providerRefundRef_sha12: refRef,
              errorCode: null,
            },
            error: null,
          },
        ];
        return b;
      };

      // Negative 3: delete step 08 (keep only 09) and set productOrder.chargeRecordStatus & billingLedgerStatus = "refunded"
      const omitted08RefundedSnapshot = makeConfirmedRefundBundle();
      omitted08RefundedSnapshot.scenarios[0]!.steps = [
        omitted08RefundedSnapshot.scenarios[0]!.steps![1]!,
      ];
      omitted08RefundedSnapshot.scenarios[0]!.productOrder.chargeRecordStatus =
        "refunded";
      omitted08RefundedSnapshot.scenarios[0]!.productOrder.billingLedgerStatus =
        "refunded";
      const repOmitted08Bad = evaluateSrLiveFinanceEvidence(
        omitted08RefundedSnapshot,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(repOmitted08Bad.offlineCorrelationPassed).toBe(false);
      expect(repOmitted08Bad.liveAcceptancePassed).toBe(false);
      expect(repOmitted08Bad.rejectionCodes).toContain(
        "ledger_status_mismatch",
      );

      // Positive control 2: omit step 08 with captured productOrder snapshot OR omitted productOrder statuses
      const omitted08Captured = makeConfirmedRefundBundle();
      omitted08Captured.scenarios[0]!.steps = [
        omitted08Captured.scenarios[0]!.steps![1]!,
      ];
      expect(
        evaluateSrLiveFinanceEvidence(omitted08Captured, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      const omitted08AndSnapshot = makeConfirmedRefundBundle();
      omitted08AndSnapshot.scenarios[0]!.steps = [
        omitted08AndSnapshot.scenarios[0]!.steps![1]!,
      ];
      delete omitted08AndSnapshot.scenarios[0]!.productOrder.chargeRecordStatus;
      delete omitted08AndSnapshot.scenarios[0]!.productOrder
        .billingLedgerStatus;
      expect(
        evaluateSrLiveFinanceEvidence(omitted08AndSnapshot, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Negative 4: keep [08, 09] order, omit 09.startedAt, set 09.finishedAt before 08.finishedAt
      const omitted09StartEarlierFinish = makeConfirmedRefundBundle();
      const s09 = omitted09StartEarlierFinish.scenarios[0]!.steps![1]!;
      delete s09.startedAt;
      s09.finishedAt = "2026-12-13T00:00:00.500Z";
      const repEarlyFinish = evaluateSrLiveFinanceEvidence(
        omitted09StartEarlierFinish,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(repEarlyFinish.offlineCorrelationPassed).toBe(false);
      expect(repEarlyFinish.liveAcceptancePassed).toBe(false);
      expect(repEarlyFinish.rejectionCodes).toContain(
        "pax_source_step_mismatch",
      );

      // Positive control 3: keep [08, 09] order, omit 09.startedAt, set 09.finishedAt >= 08.finishedAt
      const omitted09StartValidFinish = makeConfirmedRefundBundle();
      delete omitted09StartValidFinish.scenarios[0]!.steps![1]!.startedAt;
      omitted09StartValidFinish.scenarios[0]!.steps![1]!.finishedAt =
        "2026-12-13T00:00:02.000Z";
      const repValidFinish = evaluateSrLiveFinanceEvidence(
        omitted09StartValidFinish,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(repValidFinish.offlineCorrelationPassed).toBe(true);
      expect(repValidFinish.liveAcceptancePassed).toBe(false);
    });
  });

  describe("CS. Round-17 Finding 4 — Non-numeric top-level TradeStatus masking numeric OrderInfo.TradeStatus", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";
    const captureKey = `pax:capture:${TIMEOUT_ORDER_ID}`;
    const mtn = deriveEcpayMerchantTradeNo(captureKey);

    const runReadbackWithPayload = async (payload: Record<string, unknown>) => {
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: payload,
          timestamp: Math.floor(now().getTime() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "08_capture_with_card_id",
          }),
        });
        const result = await provider.readCapture(captureKey);
        const disposition = captureDisposition(PAX_STAGE_CAPTURE_POLICY, {
          result,
          attemptCount: 1,
          readbackCount: 1,
          now: new Date(0),
        });
        return { result, disposition, records };
      } finally {
        vi.restoreAllMocks();
      }
    };

    const makeBaseTimeoutCall = (t: PaymentScenarioReceipt) => ({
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
    });

    it("accepts top-level non-numeric TradeStatus='PENDING' + OrderInfo.TradeStatus=0 or 2 with missingEvidence while preserving transport, digest, schedule, unavailable-code, and ledger rejections", async () => {
      const pendingRun = await runReadbackWithPayload({
        RtnCode: 1,
        MerchantTradeNo: mtn,
        TradeStatus: "PENDING",
        OrderInfo: { TradeStatus: 0 },
      });
      expect(pendingRun.result).toEqual({ status: "pending" });
      expect(pendingRun.disposition.status).toBe("failed");
      expect(pendingRun.disposition.nextOperation).toBe("readback");
      expect(pendingRun.records[0]!.fields.tradeStatus).toBe("0");
      expect(pendingRun.records[0]!.fields.tradeStatusSource).toBe(
        "OrderInfo.TradeStatus",
      );

      const bPending = buildSyntheticBundle();
      const tp = bPending.scenarios[2]!;
      tp.timeoutResolution = "unresolved_readback_pending";
      tp.paymentOutcome.status = "pending";
      tp.paymentOutcome.errorCode = "unknown";
      tp.paymentOutcome.readbackCount = 1;
      tp.paymentOutcome.nextOperation = "readback";
      tp.dualLedger.chargeRecord.status = "failed";
      tp.dualLedger.chargeRecord.idempotencyOutcome = "unknown";
      tp.dualLedger.billingPayment.status = "failed";
      tp.calls = [
        makeBaseTimeoutCall(tp),
        pendingRun.records[0] as unknown as Record<string, unknown>,
      ];
      const repPending = evaluateSrLiveFinanceEvidence(bPending, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repPending.offlineCorrelationPassed).toBe(true);
      expect(repPending.liveAcceptancePassed).toBe(false);
      expect(repPending.missingEvidence).not.toContain(
        "capture_readback_trade_status_source_unrecorded_by_masker",
      );

      const declinedRun = await runReadbackWithPayload({
        RtnCode: 1,
        MerchantTradeNo: mtn,
        TradeStatus: "PENDING",
        OrderInfo: { TradeStatus: 2 },
      });
      expect(declinedRun.result).toEqual({
        status: "failed",
        error: "card_declined",
        retryable: false,
      });
      expect(declinedRun.disposition.status).toBe("manual_recovery");
      expect(declinedRun.disposition.nextOperation).toBeNull();
      expect(declinedRun.records[0]!.fields.tradeStatus).toBe("2");
      expect(declinedRun.records[0]!.fields.tradeStatusSource).toBe(
        "OrderInfo.TradeStatus",
      );

      const bDeclined = buildSyntheticBundle();
      const td = bDeclined.scenarios[2]!;
      td.timeoutResolution = "resolved_failed_via_readback";
      td.paymentOutcome.status = "failed";
      td.paymentOutcome.errorCode = "card_declined";
      td.paymentOutcome.readbackCount = 1;
      td.paymentOutcome.nextOperation = null;
      td.dualLedger.chargeRecord.status = "manual_recovery";
      td.dualLedger.chargeRecord.idempotencyOutcome = "failed";
      td.dualLedger.billingPayment.status = "manual_recovery";
      td.calls = [
        makeBaseTimeoutCall(td),
        declinedRun.records[0] as unknown as Record<string, unknown>,
      ];
      const repDeclined = evaluateSrLiveFinanceEvidence(bDeclined, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repDeclined.offlineCorrelationPassed).toBe(true);
      expect(repDeclined.liveAcceptancePassed).toBe(false);
      expect(repDeclined.missingEvidence).not.toContain(
        "capture_readback_trade_status_source_unrecorded_by_masker",
      );

      // Negative 1: transport error claimed as pending/declined
      const badTransport = structuredClone(bDeclined);
      badTransport.scenarios[2]!.calls = [
        badTransport.scenarios[2]!.calls![0]!,
        {
          ...(declinedRun.records[0] as unknown as Record<string, unknown>),
          httpStatus: null,
          transCode: null,
          rtnCode: null,
          responseVerified: false,
          fields: {},
          error: "network_timeout",
        },
      ];
      expect(
        evaluateSrLiveFinanceEvidence(badTransport, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(false);

      // Negative 2: wrong merchantTradeNo_sha12 on TradeStatus='PENDING' readback
      const badMtn = structuredClone(bPending);
      (
        (badMtn.scenarios[2]!.calls![1] as Record<string, unknown>)
          .fields as Record<string, unknown>
      ).merchantTradeNo_sha12 = syntheticDigest12("wrong-readback-mtn");
      expect(
        evaluateSrLiveFinanceEvidence(badMtn, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(false);

      // Negative 3: unavailable rtnCode=10100001 + TradeStatus='PENDING' claimed as resolved_failed_via_readback
      const badUnavailable = structuredClone(bDeclined);
      (
        badUnavailable.scenarios[2]!.calls![1] as Record<string, unknown>
      ).rtnCode = 10100001;
      expect(
        evaluateSrLiveFinanceEvidence(badUnavailable, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(false);

      // Negative 4: dual ledger contradiction on bPending (manual_recovery instead of failed)
      const badLedger = structuredClone(bPending);
      badLedger.scenarios[2]!.dualLedger.chargeRecord.status =
        "manual_recovery";
      badLedger.scenarios[2]!.dualLedger.billingPayment.status =
        "manual_recovery";
      expect(
        evaluateSrLiveFinanceEvidence(badLedger, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(false);

      // Negative 5: over-schedule readbackCount (6 > max 5)
      const overSchedule = structuredClone(bPending);
      overSchedule.scenarios[2]!.paymentOutcome.readbackCount = 6;
      expect(
        evaluateSrLiveFinanceEvidence(overSchedule, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(false);
    });
  });

  describe("CT. Round-17 Finding 5 — #3703 issuer demo heuristic and strict fail-closed field-combination integrity", () => {
    it("rejects single-field contradictions on DEMO_CARD_PROGRAM_MATCHED and REFERENCE_ISSUER_INTEGRATION_NOT_CONFIGURED while preserving genuine dev and strict outputs", async () => {
      const devBankAdapter = new BankCardInlineEligibilityAdapter({
        DRTS_ENV: "development",
      });
      const devBankOut = await devBankAdapter.verify({
        entry: buildPartnerEntry(),
        contract: buildEligibilityContract(),
        command: { entrySlug: "bank-demo-fixture", cardLast4: "2468" },
      });
      const devBankEvidence: IssuerEligibilityEvidence = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        adapterCode: BANK_CARD_INLINE_ELIGIBILITY_ADAPTER_CODE,
        verificationStatus: devBankOut.verificationStatus,
        decisionSource: devBankOut.decisionSource,
        verificationReasonCode: devBankOut.verificationReasonCode,
        issuerAuthorizationRef_sha12: devBankOut.issuerAuthorizationRef
          ? syntheticDigest12(devBankOut.issuerAuthorizationRef)
          : null,
        referenceTokenHash: devBankOut.referenceTokenHash,
        upstreamHttpStatus: devBankOut.upstreamHttpStatus,
        issuerVendorContractStatus: "undefined_in_repo",
        liveUpstreamConfirmed: false,
        isSynthetic: true,
      };
      expect(
        classifyIssuerEligibilityEvidence(
          devBankEvidence,
          CURRENT_CANDIDATE_SHA,
          PRIMARY_ORDER_ID,
        ).category,
      ).toBe("demo_heuristic");

      // Single-field mutations on devBankEvidence must be rejected
      const devMutations: Partial<IssuerEligibilityEvidence>[] = [
        { verificationStatus: "ineligible" },
        { decisionSource: "issuer_reference_lookup" },
        { liveUpstreamConfirmed: true },
        { adapterCode: REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE },
      ];
      for (const patch of devMutations) {
        const cls = classifyIssuerEligibilityEvidence(
          { ...devBankEvidence, ...patch },
          CURRENT_CANDIDATE_SHA,
          PRIMARY_ORDER_ID,
        );
        expect(cls.category).toBe("rejected_invalid_issuer_receipt");
        expect(cls.canSatisfyLiveGate).toBe(false);
      }

      const strictRefAdapter = new ReferenceTokenEligibilityAdapter({
        DRTS_ENV: "staging",
      });
      const strictRefOut = await strictRefAdapter.verify({
        entry: buildPartnerEntry({ eligibilityMode: "reference_required" }),
        contract: buildEligibilityContract({
          adapterCode: REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE,
          adapterKind: "issuer_reference_lookup",
          eligibilityMode: "reference_required",
        }),
        command: {
          entrySlug: "bank-demo-fixture",
          referenceToken: "synthetic-token-001",
        },
      });
      const strictRefEvidence: IssuerEligibilityEvidence = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        adapterCode: REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE,
        verificationStatus: strictRefOut.verificationStatus,
        decisionSource: strictRefOut.decisionSource,
        verificationReasonCode: strictRefOut.verificationReasonCode,
        issuerAuthorizationRef_sha12: null,
        referenceTokenHash: strictRefOut.referenceTokenHash,
        upstreamHttpStatus: strictRefOut.upstreamHttpStatus,
        issuerVendorContractStatus: "undefined_in_repo",
        liveUpstreamConfirmed: false,
        isSynthetic: true,
      };
      expect(
        classifyIssuerEligibilityEvidence(
          strictRefEvidence,
          CURRENT_CANDIDATE_SHA,
          PRIMARY_ORDER_ID,
        ).category,
      ).toBe("strict_mode_unconfigured_fail_closed");

      // Single-field mutations on strictRefEvidence must be rejected
      const strictMutations: Partial<IssuerEligibilityEvidence>[] = [
        { upstreamHttpStatus: 200 },
        { issuerAuthorizationRef_sha12: syntheticDigest12("impossible") },
        { liveUpstreamConfirmed: true },
        { adapterCode: BANK_CARD_INLINE_ELIGIBILITY_ADAPTER_CODE },
      ];
      for (const patch of strictMutations) {
        const cls = classifyIssuerEligibilityEvidence(
          { ...strictRefEvidence, ...patch },
          CURRENT_CANDIDATE_SHA,
          PRIMARY_ORDER_ID,
        );
        expect(cls.category).toBe("rejected_invalid_issuer_receipt");
        expect(cls.canSatisfyLiveGate).toBe(false);
      }

      // Positive controls: all genuine BankCardInlineEligibilityAdapter and ReferenceTokenEligibilityAdapter outputs
      const devBankIneligible = await devBankAdapter.verify({
        entry: buildPartnerEntry(),
        contract: buildEligibilityContract(),
        command: { entrySlug: "bank-demo-fixture", cardLast4: "2469" },
      });
      expect(
        classifyIssuerEligibilityEvidence(
          {
            ...devBankEvidence,
            verificationStatus: devBankIneligible.verificationStatus,
            verificationReasonCode: devBankIneligible.verificationReasonCode,
            issuerAuthorizationRef_sha12: syntheticDigest12(
              devBankIneligible.issuerAuthorizationRef!,
            ),
          },
          CURRENT_CANDIDATE_SHA,
          PRIMARY_ORDER_ID,
        ).category,
      ).toBe("demo_heuristic");

      const strictBankAdapter = new BankCardInlineEligibilityAdapter({
        DRTS_ENV: "staging",
      });
      const strictBankOut = await strictBankAdapter.verify({
        entry: buildPartnerEntry(),
        contract: buildEligibilityContract(),
        command: { entrySlug: "bank-demo-fixture", cardLast4: "2468" },
      });
      expect(
        classifyIssuerEligibilityEvidence(
          {
            candidateSha: CURRENT_CANDIDATE_SHA,
            orderId: PRIMARY_ORDER_ID,
            adapterCode: BANK_CARD_INLINE_ELIGIBILITY_ADAPTER_CODE,
            verificationStatus: strictBankOut.verificationStatus,
            decisionSource: strictBankOut.decisionSource,
            verificationReasonCode: strictBankOut.verificationReasonCode,
            issuerAuthorizationRef_sha12: null,
            referenceTokenHash: strictBankOut.referenceTokenHash,
            upstreamHttpStatus: strictBankOut.upstreamHttpStatus,
            issuerVendorContractStatus: "undefined_in_repo",
            liveUpstreamConfirmed: false,
            isSynthetic: true,
          },
          CURRENT_CANDIDATE_SHA,
          PRIMARY_ORDER_ID,
        ).category,
      ).toBe("strict_mode_unconfigured_fail_closed");

      const devRefAdapter = new ReferenceTokenEligibilityAdapter({
        DRTS_ENV: "development",
      });
      for (const token of [
        "synthetic-token-001",
        "synthetic-token-pending",
        "synthetic-token-missing",
      ]) {
        const out = await devRefAdapter.verify({
          entry: buildPartnerEntry({ eligibilityMode: "reference_required" }),
          contract: buildEligibilityContract({
            adapterCode: REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE,
            adapterKind: "issuer_reference_lookup",
            eligibilityMode: "reference_required",
          }),
          command: { entrySlug: "bank-demo-fixture", referenceToken: token },
        });
        expect(
          classifyIssuerEligibilityEvidence(
            {
              candidateSha: CURRENT_CANDIDATE_SHA,
              orderId: PRIMARY_ORDER_ID,
              adapterCode: REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE,
              verificationStatus: out.verificationStatus,
              decisionSource: out.decisionSource,
              verificationReasonCode: out.verificationReasonCode,
              issuerAuthorizationRef_sha12: syntheticDigest12(
                out.issuerAuthorizationRef!,
              ),
              referenceTokenHash: out.referenceTokenHash,
              upstreamHttpStatus: out.upstreamHttpStatus,
              issuerVendorContractStatus: "undefined_in_repo",
              liveUpstreamConfirmed: false,
              isSynthetic: true,
            },
            CURRENT_CANDIDATE_SHA,
            PRIMARY_ORDER_ID,
          ).category,
        ).toBe("demo_heuristic");
      }
    });
  });

  describe("CU. Round-17 Finding 6 — Reject step-05 to step-07 passenger token row-count drop (2 -> 1)", () => {
    const makeStep05Bundle = (
      outcomeOverrides: Record<string, unknown>,
      options?: { includeStep07?: boolean },
    ): SrLiveFinanceEvidenceBundle => {
      const b = buildSyntheticBundle();
      b.scenarios[0]!.steps = [
        {
          name: "05_create_bind_card",
          status: "passed",
          startedAt: "2026-12-13T00:00:00.500Z",
          finishedAt: "2026-12-13T00:00:00.600Z",
          outcome: {
            controllerEndpoint: "POST /api/passenger-app/payment-methods",
            httpStatus: 201,
            status: "completed",
            operationKey_present: true,
            db_bind_journal_outcome: "completed",
            db_psp_tokens_count_before_3ds: 1,
            ...outcomeOverrides,
          },
          error: null,
        },
        ...(options?.includeStep07
          ? [
              {
                name: "07_bound_card_masked",
                status: "passed" as const,
                startedAt: "2026-12-13T00:00:01.000Z",
                finishedAt: "2026-12-13T00:00:01.200Z",
                outcome: {
                  paymentMethodId: PRIMARY_METHOD_ID,
                  card_last4: "2222",
                  isDefault: true,
                  bindingCallbackReplayIdempotent: true,
                  pspTokensRowCountAfterReplay: 1,
                },
                error: null,
              },
            ]
          : []),
      ];
      return b;
    };

    it("rejects db_psp_tokens_count_before_3ds=2 with pspTokensRowCountAfterReplay=1 (with and without step 07) and rejects 0 while preserving 0->1 3DS and 1->1 direct bind", () => {
      // Negative 1: 2 -> 1 with passed step 07
      const rep2With07 = evaluateSrLiveFinanceEvidence(
        makeStep05Bundle(
          { db_psp_tokens_count_before_3ds: 2 },
          { includeStep07: true },
        ),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(rep2With07.offlineCorrelationPassed).toBe(false);
      expect(rep2With07.liveAcceptancePassed).toBe(false);
      expect(rep2With07.rejectionCodes).toContain("pax_source_step_mismatch");
      expect(rep2With07.rejectionCodes).toContain(
        "invalid_psp_tokens_row_count",
      );

      // Negative 2: 2 -> 1 even without step 07
      const rep2No07 = evaluateSrLiveFinanceEvidence(
        makeStep05Bundle({ db_psp_tokens_count_before_3ds: 2 }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(rep2No07.offlineCorrelationPassed).toBe(false);
      expect(rep2No07.liveAcceptancePassed).toBe(false);
      expect(rep2No07.rejectionCodes).toContain("pax_source_step_mismatch");

      // Negative 3: 0 on completed/completed
      const rep0Completed = evaluateSrLiveFinanceEvidence(
        makeStep05Bundle(
          { db_psp_tokens_count_before_3ds: 0 },
          { includeStep07: true },
        ),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(rep0Completed.offlineCorrelationPassed).toBe(false);
      expect(rep0Completed.liveAcceptancePassed).toBe(false);

      // Positive control 1: 3DS 0 -> 1
      const ok3ds = evaluateSrLiveFinanceEvidence(
        makeStep05Bundle(
          {
            status: "action_required",
            db_bind_journal_outcome: "action_required",
            db_psp_tokens_count_before_3ds: 0,
          },
          { includeStep07: true },
        ),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(ok3ds.offlineCorrelationPassed).toBe(true);
      expect(ok3ds.liveAcceptancePassed).toBe(false);

      // Positive control 2: direct bind 1 -> 1
      const okDirect = evaluateSrLiveFinanceEvidence(
        makeStep05Bundle(
          { db_psp_tokens_count_before_3ds: 1 },
          { includeStep07: true },
        ),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(okDirect.offlineCorrelationPassed).toBe(true);
      expect(okDirect.liveAcceptancePassed).toBe(false);
    });
  });

  describe("CV. Round-18 Finding 1 — Cross-scenario bind-card vs capture/readback trade digest collision & step 04/06/readback", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runSyntheticCallbackThroughController = async (
      seedSuffix: string,
    ) => {
      const passengerId = `pax-r18-f1-${seedSuffix}`;
      const mtn = deriveEcpayMerchantTradeNo(`bind_token:${seedSuffix}`);
      const tradeNo = `261214018${seedSuffix}`;
      const memberId = deriveEcpayMerchantMemberId(passengerId, merchantId);
      const records: EcpayCallRecord[] = [];
      const nowSeconds = Math.floor(Date.now() / 1000);
      const now = () => new Date(nowSeconds * 1000);

      vi.spyOn(globalThis, "fetch").mockImplementation((async (url) => {
        const u = String(url);
        const data = u.endsWith("/Credit/DoAction")
          ? { RtnCode: 1 }
          : { RtnValue: { Status: "CANCELLED" } };
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data,
          timestamp: nowSeconds,
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);

      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "06_three_d_verification",
          }),
        });
        const repoStub = {
          findBindingByMerchantMember: async () => ({
            passengerId,
            idempotencyKey: `bind-r18-${seedSuffix}`,
            methodId: PRIMARY_METHOD_ID,
          }),
          completeBinding: async (
            _pid: string,
            _key: string,
            input: Record<string, unknown>,
          ) => ({
            paymentMethodId: input.paymentMethodId,
            pspName: "ecpay",
            last4: input.last4,
            cardType: input.cardType,
            expiryMonth: input.expiryMonth,
            expiryYear: input.expiryYear,
            isDefault: true,
            status: "active",
          }),
          bindingOutcome: async () => undefined,
        } as unknown as PaymentMethodRepository;
        const cipherStub = {
          encrypt: () =>
            JSON.stringify({
              version: 1,
              keyId: "k1",
              nonce: "AAAA",
              tag: "BBBB",
              ciphertext: "CCCC",
            }),
        };
        const service = new PaymentMethodService(repoStub, {
          provider,
          cipher: cipherStub,
        } as unknown as PaymentRuntime);
        const controller = new PaymentMethodController(
          service,
          {} as unknown as PassengerAccountService,
        );
        const callbackEnv = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          timestamp: nowSeconds,
          data: {
            RtnCode: 1,
            MerchantMemberID: memberId,
            MerchantTradeNo: mtn,
            TradeNo: tradeNo,
            TotalAmount: 5,
            BindCardID: `synthetic-bind-r18-${seedSuffix}`,
            CardInfo: {
              Card4No: "2222",
              CardType: "Credit",
              ExpireDate: "2030/12",
            },
          },
        });
        await controller.verifyOrderResult(callbackEnv);
        return { records, mtn, tradeNo };
      } finally {
        vi.restoreAllMocks();
      }
    };

    it("rejects cross-scenario bind/capture/readback trade digest collisions regardless of scenario order or omitted calls, and rejects step 04 collision and readback tradeNo collision while preserving distinct binding digests and legitimate replays", async () => {
      const okRun = await runSyntheticCallbackThroughController("ok1");
      expect(okRun.records).toHaveLength(1);
      expect(okRun.records[0]!.fields).toEqual({});

      const makeMatchedCancel = (): SrLiveFinanceEvidenceBundle => {
        const b = buildSyntheticBundle();
        const s = b.scenarios[0]!;
        const doCallMs = Date.parse(okRun.records[0]!.startedAt);
        s.steps = [
          {
            name: "06_three_d_verification",
            status: "passed",
            startedAt: new Date(doCallMs - 500).toISOString(),
            finishedAt: new Date(doCallMs + 100).toISOString(),
            outcome: {
              controllerEndpoint:
                "POST /api/passenger-app/payment-methods/ecpay/order-result",
              controllerHttpStatus: 200,
              bindStatus: "completed",
              merchantTradeNo_sha12: digest12(okRun.mtn),
              tradeNo_sha12: digest12(okRun.tradeNo),
            },
            error: null,
          },
          {
            name: "06b_cancel_binding_authorization",
            status: "passed",
            startedAt: new Date(doCallMs + 150).toISOString(),
            finishedAt: new Date(doCallMs + 500).toISOString(),
            outcome: {
              invokedBy: "PaymentMethodService.verifyNotification",
              attempted: true,
              httpStatus: okRun.records[0]!.httpStatus,
              transCode: okRun.records[0]!.transCode,
              rtnCode: okRun.records[0]!.rtnCode,
              rtnMsg: okRun.records[0]!.rtnMsg,
            },
            error: null,
          },
        ];
        s.calls = [
          structuredClone(okRun.records[0]!) as unknown as Record<
            string,
            unknown
          >,
          {
            step: "08_capture_with_card_id",
            endpoint: "/Merchant/CreatePaymentWithCardID",
            host: new URL(ECPAY_STAGE_BASE_URL).host,
            startedAt: new Date(doCallMs + 2000).toISOString(),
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
              totalAmount: "85",
            },
            error: null,
          },
        ];
        return b;
      };

      // Positive control 1: original distinct binding digests (with matching 04 and 06 merchantTradeNo_sha12)
      const okWith04 = makeMatchedCancel();
      const s0 = okWith04.scenarios[0]!;
      const doCallMs = Date.parse(okRun.records[0]!.startedAt);
      s0.steps = [
        {
          name: "04_get_bind_card_pay_token",
          status: "passed",
          startedAt: new Date(doCallMs - 800).toISOString(),
          finishedAt: new Date(doCallMs - 600).toISOString(),
          outcome: {
            accepted: true,
            payToken_length: 64,
            merchantTradeNo_sha12: digest12(okRun.mtn),
          },
          error: null,
        },
        ...s0.steps!,
      ];
      const repOk04 = evaluateSrLiveFinanceEvidence(okWith04, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repOk04.offlineCorrelationPassed).toBe(true);
      expect(repOk04.liveAcceptancePassed).toBe(false);

      // Positive control 2: legitimate same-order duplicate_callback replay sharing same orderId & binding digests
      const okReplay = makeMatchedCancel();
      const rReplay = structuredClone(okReplay.scenarios[0]!);
      rReplay.scenario = "duplicate_callback";
      rReplay.callbackDelivery.replayCount = 2;
      okReplay.scenarios = [...okReplay.scenarios.slice(0, 3), rReplay];
      const repReplay = evaluateSrLiveFinanceEvidence(okReplay, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repReplay.offlineCorrelationPassed).toBe(true);
      expect(repReplay.liveAcceptancePassed).toBe(false);

      // Negatives 1–3: s.steps[0].outcome colliding with r.paymentOutcome (merchantTradeNo_sha12, tradeNo_sha12, or both)
      // tested in normal order, reversed scenarios order, and with s.calls deleted.
      for (const mutateMode of ["mtn", "tradeNo", "both"] as const) {
        for (const variant of ["normal", "reversed", "noCalls"] as const) {
          const b = makeMatchedCancel();
          const [s, , , r] = b.scenarios;
          const outcome = s!.steps![0]!.outcome as Record<string, unknown>;
          if (mutateMode === "mtn" || mutateMode === "both") {
            outcome.merchantTradeNo_sha12 =
              r!.paymentOutcome.merchantTradeNo_sha12;
          }
          if (mutateMode === "tradeNo" || mutateMode === "both") {
            outcome.tradeNo_sha12 = r!.paymentOutcome.tradeNo_sha12;
          }
          if (variant === "noCalls") {
            delete s!.calls;
          }
          if (variant === "reversed") {
            b.scenarios = [...b.scenarios].reverse();
          }
          const rep = evaluateSrLiveFinanceEvidence(b, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          });
          expect(rep.offlineCorrelationPassed).toBe(false);
          expect(rep.liveAcceptancePassed).toBe(false);
        }
      }

      // Negative 4 & 5: 04_get_bind_card_pay_token merchantTradeNo_sha12 colliding with s or r capture mtn
      for (const targetIdx of [0, 3] as const) {
        const b04Bad = makeMatchedCancel();
        const sTarget = b04Bad.scenarios[0]!;
        const targetMtn =
          b04Bad.scenarios[targetIdx]!.paymentOutcome.merchantTradeNo_sha12;
        sTarget.steps = [
          {
            name: "04_get_bind_card_pay_token",
            status: "passed",
            startedAt: new Date(doCallMs - 800).toISOString(),
            finishedAt: new Date(doCallMs - 600).toISOString(),
            outcome: {
              accepted: true,
              payToken_length: 64,
              merchantTradeNo_sha12: targetMtn,
            },
            error: null,
          },
          ...sTarget.steps!,
        ];
        const rep04Bad = evaluateSrLiveFinanceEvidence(b04Bad, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep04Bad.offlineCorrelationPassed).toBe(false);
        expect(rep04Bad.liveAcceptancePassed).toBe(false);
      }

      // Negative 6: §CS bPending where t.paymentOutcome.tradeNo_sha12=null, 06 passed has outcome.tradeNo_sha12=X,
      // and ONLY t.calls[1].fields.tradeNo_sha12 (QueryTrade readback) is set to X
      const bReadbackCollision = buildSyntheticBundle();
      const tp = bReadbackCollision.scenarios[2]!;
      const collisionDigest = syntheticDigest12("r18-f1-bind-vs-readback");
      tp.timeoutResolution = "unresolved_readback_pending";
      tp.paymentOutcome.status = "pending";
      tp.paymentOutcome.errorCode = "unknown";
      tp.paymentOutcome.tradeNo_sha12 = null;
      tp.paymentOutcome.readbackCount = 1;
      tp.paymentOutcome.nextOperation = "readback";
      tp.dualLedger.chargeRecord.status = "failed";
      tp.dualLedger.chargeRecord.idempotencyOutcome = "unknown";
      tp.dualLedger.billingPayment.status = "failed";
      tp.steps = [
        {
          name: "06_three_d_verification",
          status: "passed",
          startedAt: "2026-12-13T00:00:00.000Z",
          finishedAt: "2026-12-13T00:00:00.200Z",
          outcome: {
            bindStatus: "completed",
            tradeNo_sha12: collisionDigest,
          },
          error: null,
        },
      ];
      tp.calls = [
        {
          step: "08_capture_with_card_id",
          endpoint: "/Merchant/CreatePaymentWithCardID",
          host: new URL(ECPAY_STAGE_BASE_URL).host,
          startedAt: "2026-12-13T00:00:01.000Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 10300066,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: tp.paymentOutcome.merchantTradeNo_sha12,
            totalAmount: "85",
          },
          error: null,
        },
        {
          step: "08_capture_with_card_id",
          endpoint: "/1.0.0/Cashier/QueryTrade",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: "2026-12-13T00:00:02.000Z",
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: tp.paymentOutcome.merchantTradeNo_sha12,
            tradeStatus: "0",
            tradeNo_sha12: collisionDigest,
          },
          error: null,
        },
      ];
      const repReadbackCollision = evaluateSrLiveFinanceEvidence(
        bReadbackCollision,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(repReadbackCollision.offlineCorrelationPassed).toBe(false);
      expect(repReadbackCollision.liveAcceptancePassed).toBe(false);
      expect(repReadbackCollision.rejectionCodes).toContain(
        "missing_or_invalid_trade_no_digest",
      );
    });
  });

  describe("CW. Round-18 Finding 2 — #3703 reference issuer token hash and demo authorization ref binding", () => {
    it("rejects mismatched or null referenceTokenHash and swapped issuerAuthorizationRef_sha12 on dev and strict reference receipts while preserving genuine adapter outputs", async () => {
      const devRefAdapter = new ReferenceTokenEligibilityAdapter({
        DRTS_ENV: "development",
      });
      const out1 = await devRefAdapter.verify({
        entry: buildPartnerEntry({ eligibilityMode: "reference_required" }),
        contract: buildEligibilityContract({
          adapterCode: REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE,
          adapterKind: "issuer_reference_lookup",
          eligibilityMode: "reference_required",
        }),
        command: {
          entrySlug: "bank-demo-fixture",
          referenceToken: "synthetic-token-pending",
        },
      });
      const out2 = await devRefAdapter.verify({
        entry: buildPartnerEntry({ eligibilityMode: "reference_required" }),
        contract: buildEligibilityContract({
          adapterCode: REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE,
          adapterKind: "issuer_reference_lookup",
          eligibilityMode: "reference_required",
        }),
        command: {
          entrySlug: "bank-demo-fixture",
          referenceToken: "other-token-pending",
        },
      });
      expect(out1.referenceTokenHash).not.toBe(out2.referenceTokenHash);
      expect(out1.issuerAuthorizationRef).not.toBe(out2.issuerAuthorizationRef);

      const ev1: IssuerEligibilityEvidence = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        adapterCode: REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE,
        verificationStatus: out1.verificationStatus,
        decisionSource: out1.decisionSource,
        verificationReasonCode: out1.verificationReasonCode,
        issuerAuthorizationRef_sha12: syntheticDigest12(
          out1.issuerAuthorizationRef!,
        ),
        referenceTokenHash: out1.referenceTokenHash,
        upstreamHttpStatus: out1.upstreamHttpStatus,
        issuerVendorContractStatus: "undefined_in_repo",
        liveUpstreamConfirmed: false,
        isSynthetic: true,
      };
      const ev2: IssuerEligibilityEvidence = {
        ...ev1,
        verificationStatus: out2.verificationStatus,
        decisionSource: out2.decisionSource,
        verificationReasonCode: out2.verificationReasonCode,
        issuerAuthorizationRef_sha12: syntheticDigest12(
          out2.issuerAuthorizationRef!,
        ),
        referenceTokenHash: out2.referenceTokenHash,
        upstreamHttpStatus: out2.upstreamHttpStatus,
      };

      // Positive controls: genuine dev pairs
      expect(
        classifyIssuerEligibilityEvidence(
          ev1,
          CURRENT_CANDIDATE_SHA,
          PRIMARY_ORDER_ID,
        ).category,
      ).toBe("demo_heuristic");
      expect(
        classifyIssuerEligibilityEvidence(
          ev2,
          CURRENT_CANDIDATE_SHA,
          PRIMARY_ORDER_ID,
        ).category,
      ).toBe("demo_heuristic");

      // Negatives 1–3: spliced authorization ref, spliced token hash, or null token hash
      for (const badDev of [
        {
          ...ev1,
          issuerAuthorizationRef_sha12: ev2.issuerAuthorizationRef_sha12,
        },
        { ...ev1, referenceTokenHash: ev2.referenceTokenHash },
        { ...ev1, referenceTokenHash: null },
      ]) {
        const cls = classifyIssuerEligibilityEvidence(
          badDev,
          CURRENT_CANDIDATE_SHA,
          PRIMARY_ORDER_ID,
        );
        expect(cls.category).toBe("rejected_invalid_issuer_receipt");
        expect(cls.canSatisfyLiveGate).toBe(false);
        expect(cls.rejectionCodes).toContain("issuer_demo_contract_violation");
      }

      // Strict reference adapter positive control & null-hash negative
      const strictRefAdapter = new ReferenceTokenEligibilityAdapter({
        DRTS_ENV: "staging",
      });
      const strictOut = await strictRefAdapter.verify({
        entry: buildPartnerEntry({ eligibilityMode: "reference_required" }),
        contract: buildEligibilityContract({
          adapterCode: REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE,
          adapterKind: "issuer_reference_lookup",
          eligibilityMode: "reference_required",
        }),
        command: {
          entrySlug: "bank-demo-fixture",
          referenceToken: "synthetic-token-pending",
        },
      });
      const strictRefEvidence: IssuerEligibilityEvidence = {
        candidateSha: CURRENT_CANDIDATE_SHA,
        orderId: PRIMARY_ORDER_ID,
        adapterCode: REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE,
        verificationStatus: strictOut.verificationStatus,
        decisionSource: strictOut.decisionSource,
        verificationReasonCode: strictOut.verificationReasonCode,
        issuerAuthorizationRef_sha12: null,
        referenceTokenHash: strictOut.referenceTokenHash,
        upstreamHttpStatus: strictOut.upstreamHttpStatus,
        issuerVendorContractStatus: "undefined_in_repo",
        liveUpstreamConfirmed: false,
        isSynthetic: true,
      };
      expect(
        classifyIssuerEligibilityEvidence(
          strictRefEvidence,
          CURRENT_CANDIDATE_SHA,
          PRIMARY_ORDER_ID,
        ).category,
      ).toBe("strict_mode_unconfigured_fail_closed");

      const badStrictNullHash = classifyIssuerEligibilityEvidence(
        { ...strictRefEvidence, referenceTokenHash: null },
        CURRENT_CANDIDATE_SHA,
        PRIMARY_ORDER_ID,
      );
      expect(badStrictNullHash.category).toBe(
        "rejected_invalid_issuer_receipt",
      );
      expect(badStrictNullHash.canSatisfyLiveGate).toBe(false);
      expect(badStrictNullHash.rejectionCodes).toContain(
        "issuer_strict_fail_closed_contract_violation",
      );

      // Bank-card positive control preserved
      const devBankAdapter = new BankCardInlineEligibilityAdapter({
        DRTS_ENV: "development",
      });
      const devBankOut = await devBankAdapter.verify({
        entry: buildPartnerEntry(),
        contract: buildEligibilityContract(),
        command: { entrySlug: "bank-demo-fixture", cardLast4: "2468" },
      });
      expect(
        classifyIssuerEligibilityEvidence(
          {
            candidateSha: CURRENT_CANDIDATE_SHA,
            orderId: PRIMARY_ORDER_ID,
            adapterCode: BANK_CARD_INLINE_ELIGIBILITY_ADAPTER_CODE,
            verificationStatus: devBankOut.verificationStatus,
            decisionSource: devBankOut.decisionSource,
            verificationReasonCode: devBankOut.verificationReasonCode,
            issuerAuthorizationRef_sha12: syntheticDigest12(
              devBankOut.issuerAuthorizationRef!,
            ),
            referenceTokenHash: null,
            upstreamHttpStatus: devBankOut.upstreamHttpStatus,
            issuerVendorContractStatus: "undefined_in_repo",
            liveUpstreamConfirmed: false,
            isSynthetic: true,
          },
          CURRENT_CANDIDATE_SHA,
          PRIMARY_ORDER_ID,
        ).category,
      ).toBe("demo_heuristic");
    });
  });

  describe("CX. Round-18 Finding 3 — Stage failed-08 acceptance flags and passed-step contradictions", () => {
    it("accepts honest non-captured Stage acceptance=false flags with missingEvidence, rejects true claims on non-captured scenarios, and rejects error or 409=false on passed 08", () => {
      const makeHonestFailed = () => {
        const b = buildSyntheticBundle();
        for (const idx of [1, 2] as const) {
          const sc = b.scenarios[idx]!;
          sc.steps = [
            {
              name: "08_capture_with_card_id",
              status: "failed",
              startedAt: "2026-12-13T00:00:00.000Z",
              finishedAt: "2026-12-13T00:00:01.000Z",
              outcome: {
                status: sc.dualLedger.chargeRecord.status,
              },
              error: "capture_not_completed",
            },
          ];
        }
        return b;
      };

      // Positive controls 1 & 2: partial and full Stage failure acceptance flags on d and t
      for (const idx of [1, 2] as const) {
        const bPartial = makeHonestFailed();
        bPartial.scenarios[idx]!.acceptance = {
          capture_completed: false,
          capture_idempotency_verified: false,
          dual_ledger_single_entry_verified: false,
          electronic_receipt_verified: false,
          satisfied: false,
        };
        const repPartial = evaluateSrLiveFinanceEvidence(bPartial, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(repPartial.offlineCorrelationPassed).toBe(true);
        expect(repPartial.liveAcceptancePassed).toBe(false);
        expect(repPartial.missingEvidence).toContain(
          "stage_dual_ledger_single_entry_unverified_on_non_captured_scenario",
        );
        expect(repPartial.missingEvidence).toContain(
          "stage_capture_idempotency_unverified_on_non_captured_scenario",
        );

        const bFull = makeHonestFailed();
        bFull.scenarios[idx]!.callbackDelivery.replayCount = 3;
        bFull.scenarios[idx]!.acceptance = {
          bind_completed: true,
          three_d_performed: true,
          callback_verified_by_product_controller: true,
          binding_idempotency_verified: true,
          same_product_order_created: true,
          booking_idempotency_verified: true,
          unsettled_card_delete_blocked_409: true,
          capture_completed: false,
          capture_idempotency_verified: false,
          dual_ledger_single_entry_verified: false,
          electronic_receipt_verified: false,
          refund_recorded: false,
          stage_card_unbound: false,
          stage_card_unbound_via_product_controller: false,
          hosted_same_product_order_stage_binding_capture_and_ledger: false,
          satisfied: false,
        };
        const repFull = evaluateSrLiveFinanceEvidence(bFull, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(repFull.offlineCorrelationPassed).toBe(true);
        expect(repFull.liveAcceptancePassed).toBe(false);
      }

      // Negative 1: non-captured d/t claiming capture_idempotency_verified=true or dual_ledger_single_entry_verified=true
      for (const idx of [1, 2] as const) {
        for (const badAcc of [
          {
            capture_completed: false,
            capture_idempotency_verified: true,
            dual_ledger_single_entry_verified: false,
            electronic_receipt_verified: false,
            satisfied: false,
          },
          {
            capture_completed: false,
            capture_idempotency_verified: false,
            dual_ledger_single_entry_verified: true,
            electronic_receipt_verified: false,
            satisfied: false,
          },
          {
            capture_completed: false,
            capture_idempotency_verified: true,
            dual_ledger_single_entry_verified: true,
            electronic_receipt_verified: false,
            satisfied: false,
          },
        ]) {
          const bBadAcc = makeHonestFailed();
          bBadAcc.scenarios[idx]!.acceptance = badAcc;
          const repBadAcc = evaluateSrLiveFinanceEvidence(bBadAcc, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          });
          expect(repBadAcc.offlineCorrelationPassed).toBe(false);
          expect(repBadAcc.liveAcceptancePassed).toBe(false);
          expect(repBadAcc.rejectionCodes).toContain(
            "pax_source_acceptance_mismatch",
          );
        }
      }

      // Negative 2: captured scenario claiming dual_ledger_single_entry_verified=false or capture_idempotency_verified=false still rejected
      const bCapturedFalseLedger = buildSyntheticBundle();
      bCapturedFalseLedger.scenarios[0]!.acceptance = {
        dual_ledger_single_entry_verified: false,
      };
      const repCapturedFalseLedger = evaluateSrLiveFinanceEvidence(
        bCapturedFalseLedger,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(repCapturedFalseLedger.offlineCorrelationPassed).toBe(false);
      expect(repCapturedFalseLedger.rejectionCodes).toContain(
        "pax_source_ledger_mismatch",
      );

      const bCapturedFalseIdemp = buildSyntheticBundle();
      bCapturedFalseIdemp.scenarios[0]!.acceptance = {
        capture_idempotency_verified: false,
      };
      const repCapturedFalseIdemp = evaluateSrLiveFinanceEvidence(
        bCapturedFalseIdemp,
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(repCapturedFalseIdemp.offlineCorrelationPassed).toBe(false);
      expect(repCapturedFalseIdemp.rejectionCodes).toContain(
        "capture_replay_extra_psp_call_detected",
      );

      // Negative 3: passed 08_capture_with_card_id with non-null error="capture_not_completed"
      const bPassedError = buildSyntheticBundle();
      bPassedError.scenarios[0]!.steps = [
        {
          name: "08_capture_with_card_id",
          status: "passed",
          startedAt: "2026-12-13T00:00:00.000Z",
          finishedAt: "2026-12-13T00:00:01.000Z",
          outcome: { status: "captured" },
          error: "capture_not_completed",
        },
      ];
      const repPassedError = evaluateSrLiveFinanceEvidence(bPassedError, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repPassedError.offlineCorrelationPassed).toBe(false);
      expect(repPassedError.liveAcceptancePassed).toBe(false);
      expect(repPassedError.rejectionCodes).toContain(
        "pax_source_step_mismatch",
      );

      // Negative 4: passed 08_capture_with_card_id with acceptance.unsettled_card_delete_blocked_409=false
      const b409False = buildSyntheticBundle();
      b409False.scenarios[0]!.steps = [
        {
          name: "08_capture_with_card_id",
          status: "passed",
          startedAt: "2026-12-13T00:00:00.000Z",
          finishedAt: "2026-12-13T00:00:01.000Z",
          outcome: { status: "captured" },
          error: null,
        },
      ];
      b409False.scenarios[0]!.acceptance = {
        unsettled_card_delete_blocked_409: false,
      };
      const rep409False = evaluateSrLiveFinanceEvidence(b409False, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(rep409False.offlineCorrelationPassed).toBe(false);
      expect(rep409False.liveAcceptancePassed).toBe(false);
      expect(rep409False.rejectionCodes).toContain(
        "pax_source_acceptance_mismatch",
      );
    });
  });

  describe("CY. Round-18 Finding 4 — Call timestamp parseability and step lower/upper bounds", () => {
    const baseMs = Date.parse("2026-12-13T12:00:00.000Z");
    const bindMtnDigest = syntheticDigest12("r18-f4-bind-mtn");
    const bindTradeDigest = syntheticDigest12("r18-f4-bind-trade");

    const makeTimedBundle = (opts?: {
      doOffsetMs?: number | string;
      captureOffsetMs?: number | string;
      doDurationMs?: number;
      captureDurationMs?: number;
      include06b?: boolean;
      omitStepTimes?: boolean;
    }): SrLiveFinanceEvidenceBundle => {
      const b = buildSyntheticBundle();
      const s = b.scenarios[0]!;
      const doOffset = opts?.doOffsetMs ?? 0;
      const capOffset = opts?.captureOffsetMs ?? 2000;
      const toIso = (val: number | string) =>
        typeof val === "number" ? new Date(baseMs + val).toISOString() : val;
      const steps: Record<string, unknown>[] = [
        {
          name: "06_three_d_verification",
          status: "passed",
          ...(opts?.omitStepTimes
            ? {}
            : {
                startedAt: new Date(baseMs - 500).toISOString(),
                finishedAt: new Date(baseMs + 100).toISOString(),
              }),
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/payment-methods/ecpay/order-result",
            controllerHttpStatus: 200,
            bindStatus: "completed",
            merchantTradeNo_sha12: bindMtnDigest,
            tradeNo_sha12: bindTradeDigest,
          },
          error: null,
        },
      ];
      if (opts?.include06b !== false) {
        steps.push({
          name: "06b_cancel_binding_authorization",
          status: "passed",
          ...(opts?.omitStepTimes
            ? {}
            : {
                startedAt: new Date(baseMs + 150).toISOString(),
                finishedAt: new Date(baseMs + 500).toISOString(),
              }),
          outcome: {
            invokedBy: "PaymentMethodService.verifyNotification",
            attempted: true,
            httpStatus: 200,
            transCode: 1,
            rtnCode: 1,
            rtnMsg: null,
          },
          error: null,
        });
      }
      steps.push({
        name: "08_capture_with_card_id",
        status: "passed",
        ...(opts?.omitStepTimes
          ? {}
          : {
              startedAt: new Date(baseMs + 1000).toISOString(),
              finishedAt: new Date(baseMs + 3000).toISOString(),
            }),
        outcome: {
          status: "captured",
          providerCaptureRef_sha12: s.paymentOutcome.providerCaptureRef_sha12,
        },
        error: null,
      });
      s.steps = steps as typeof s.steps;
      s.calls = [
        {
          step: "06_three_d_verification",
          endpoint: "/1.0.0/Credit/DoAction",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: toIso(doOffset),
          durationMs: opts?.doDurationMs ?? 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {},
          error: null,
        },
        {
          step: "08_capture_with_card_id",
          endpoint: "/Merchant/CreatePaymentWithCardID",
          host: new URL(ECPAY_STAGE_BASE_URL).host,
          startedAt: toIso(capOffset),
          durationMs: opts?.captureDurationMs ?? 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: s.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: s.paymentOutcome.tradeNo_sha12,
            totalAmount: "85",
          },
          error: null,
        },
      ];
      return b;
    };

    it("rejects unparseable call timestamps and out-of-window calls (before step.startedAt or after step.finishedAt, with or without 06b) while preserving omitted timestamps, same-millisecond bounds, and 07 retries", () => {
      // Positive controls: baseline, omitted step times, and exact same-millisecond boundaries
      for (const okOpts of [
        undefined,
        { omitStepTimes: true },
        { doOffsetMs: -500, captureOffsetMs: 1000 },
        {
          doOffsetMs: 100,
          captureOffsetMs: 3000,
          doDurationMs: 0,
          captureDurationMs: 0,
        },
      ]) {
        const rep = evaluateSrLiveFinanceEvidence(makeTimedBundle(okOpts), {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(rep.offlineCorrelationPassed).toBe(true);
        expect(rep.liveAcceptancePassed).toBe(false);
      }

      // Negative 1: DoAction at -2500ms (< 06.startedAt=-500ms)
      const repBefore06 = evaluateSrLiveFinanceEvidence(
        makeTimedBundle({ doOffsetMs: -2500 }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(repBefore06.offlineCorrelationPassed).toBe(false);
      expect(repBefore06.liveAcceptancePassed).toBe(false);

      // Negative 2: 06b deleted and DoAction at 700ms (> 06.finishedAt=100ms)
      const repNo06bAfter06 = evaluateSrLiveFinanceEvidence(
        makeTimedBundle({ include06b: false, doOffsetMs: 700 }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(repNo06bAfter06.offlineCorrelationPassed).toBe(false);
      expect(repNo06bAfter06.liveAcceptancePassed).toBe(false);

      // Negative 3: capture at 200ms (< 08.startedAt=1000ms and < 06b.finishedAt=500ms)
      const repEarlyCapture = evaluateSrLiveFinanceEvidence(
        makeTimedBundle({ captureOffsetMs: 200 }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(repEarlyCapture.offlineCorrelationPassed).toBe(false);
      expect(repEarlyCapture.liveAcceptancePassed).toBe(false);

      // Negative 4: unparseable startedAt="invalid"
      for (const badTsOpts of [
        { doOffsetMs: "invalid" },
        { captureOffsetMs: "invalid" },
      ]) {
        const repInvalid = evaluateSrLiveFinanceEvidence(
          makeTimedBundle(badTsOpts),
          { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
        );
        expect(repInvalid.offlineCorrelationPassed).toBe(false);
        expect(repInvalid.liveAcceptancePassed).toBe(false);
        expect(repInvalid.rejectionCodes).toContain("pax_source_call_mismatch");
      }

      // Positive control: 07_bound_card_masked retry after non-1 06 DoAction + QueryTrade passes
      const bRetry07 = makeTimedBundle({ include06b: true });
      const sr = bRetry07.scenarios[0]!;
      (sr.steps![1]!.outcome as Record<string, unknown>).rtnCode = 10100001;
      sr.calls = [
        {
          ...(sr.calls![0] as Record<string, unknown>),
          rtnCode: 10100001,
        },
        {
          step: "06_three_d_verification",
          endpoint: "/1.0.0/CreditDetail/QueryTrade",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: new Date(baseMs + 50).toISOString(),
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: { status: "AUTHORIZED" },
          error: null,
        },
        {
          step: "07_bound_card_masked",
          endpoint: "/1.0.0/Credit/DoAction",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: new Date(baseMs + 750).toISOString(),
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: bindMtnDigest,
            tradeNo_sha12: bindTradeDigest,
          },
          error: null,
        },
        sr.calls![1]!,
      ];
      const repRetry07 = evaluateSrLiveFinanceEvidence(bRetry07, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repRetry07.offlineCorrelationPassed).toBe(true);
      expect(repRetry07.liveAcceptancePassed).toBe(false);

      // Negative 5: 06b kept and DoAction at 700ms
      const repWith06bAfter = evaluateSrLiveFinanceEvidence(
        makeTimedBundle({ include06b: true, doOffsetMs: 700 }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(repWith06bAfter.offlineCorrelationPassed).toBe(false);
      expect(repWith06bAfter.liveAcceptancePassed).toBe(false);
    });
  });

  describe("CZ. Round-18 Finding 5 — Cross-order capture/refund ref check for paymentRecovery.retry_capture", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";
    const refundAdminIdentity = {
      ...PLATFORM_IDENTITY,
      actorType: "platform_admin",
      actorId: "admin-r18-f5",
      scopes: ["billing:write"],
    } as unknown as BootstrapRequestIdentity;

    const executeCaptureAndRefund = async (orderId: string) => {
      const captureKey = `pax:capture:${orderId}`;
      const mtn = deriveEcpayMerchantTradeNo(captureKey);
      const tradeNo = `261214018${orderId.slice(-3)}`;
      const records: EcpayCallRecord[] = [];
      let step = "08_capture_with_card_id";
      const state: {
        chargeStatus: "captured" | "refunded";
        billingStatus: "captured" | "refunded";
        providerCaptureRef: string | null;
        priorRefund: {
          key: string;
          reason: string;
          state: "completed" | "failed" | "unknown";
          providerRef: string | null;
        } | null;
      } = {
        chargeStatus: "captured",
        billingStatus: "captured",
        providerCaptureRef: null,
        priorRefund: null,
      };
      const now = () => new Date();
      const makeResp = (data: Record<string, unknown>) => {
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data,
          timestamp: Math.floor(now().getTime() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };

      vi.spyOn(globalThis, "fetch").mockImplementation((async (url) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/Merchant/CreatePaymentWithCardID")) {
          return makeResp({
            RtnCode: 1,
            OrderInfo: {
              MerchantTradeNo: mtn,
              TradeNo: tradeNo,
              TotalAmount: 85,
            },
          });
        }
        if (urlStr.endsWith("/1.0.0/CreditDetail/QueryTrade")) {
          return makeResp({
            RtnCode: 1,
            MerchantTradeNo: mtn,
            TradeNo: tradeNo,
            CloseStatus: "1",
            TotalAmount: 85,
          });
        }
        if (urlStr.endsWith("/1.0.0/Credit/DoAction")) {
          return makeResp({
            RtnCode: 1,
            MerchantTradeNo: mtn,
            TradeNo: tradeNo,
          });
        }
        throw new Error(`Unexpected URL: ${urlStr}`);
      }) as typeof fetch);

      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => step,
          }),
        });
        const cap = await provider.capture({
          idempotencyKey: captureKey,
          token: "bind-card-r18-f5",
          passengerId: "pax-r18-f5",
          amountMinor: 8500,
          currency: "TWD",
        });
        if (cap.status === "completed") {
          state.providerCaptureRef = cap.providerRef;
        }
        step = "09_refund_attempt";
        const refundSvc = new PaymentRefundService(
          {
            withRefundOrder: async (
              _id: string,
              fn: (session: unknown) => Promise<unknown>,
            ) =>
              fn({
                load: async () => ({
                  status: state.chargeStatus,
                  provider: "ecpay",
                  providerCaptureRef: state.providerCaptureRef,
                  amountMinor: 8500,
                }),
                loadRefund: async () => state.priorRefund,
                beginRefund: async (
                  charge: unknown,
                  _actor: string,
                  reason: string,
                ) => ({
                  operation: "refund",
                  charge,
                  refund: { key: `pax:refund:${orderId}`, reason },
                }),
                finishRefund: async (
                  claim: { refund: { key: string; reason: string } },
                  res: {
                    state: "completed" | "failed" | "unknown";
                    providerRef: string | null;
                  },
                ) => {
                  state.priorRefund = {
                    key: claim.refund.key,
                    reason: claim.refund.reason,
                    state: res.state,
                    providerRef: res.providerRef,
                  };
                  if (res.state === "completed") {
                    state.chargeStatus = "refunded";
                    state.billingStatus = "refunded";
                  }
                },
              }),
          } as unknown as PaymentRefundRepository,
          { provider } as unknown as PaymentRuntime,
        );
        await refundSvc.refund(refundAdminIdentity, orderId, {
          reason: "R18 F5 refund check",
        });
        return {
          records,
          tradeNo,
          captureRefDigest: digest12(state.providerCaptureRef!),
          refundRefDigest: digest12(state.priorRefund!.providerRef!),
        };
      } finally {
        vi.restoreAllMocks();
      }
    };

    it("rejects retry_capture reusing another order's capture or refund ref digest while preserving independent digests, unprovisioned 409, null, and manual handoff", async () => {
      const run = await executeCaptureAndRefund(PRIMARY_ORDER_ID);
      const step08Calls = run.records.filter(
        (r) => r.step === "08_capture_with_card_id",
      );
      const step09Calls = run.records.filter(
        (r) => r.step === "09_refund_attempt",
      );
      const t08Start = step08Calls[0]!.startedAt;
      const t08Finish = recordsFinishIso(step08Calls);
      const t09Start = step09Calls[0]!.startedAt;
      const t09Finish = recordsFinishIso(step09Calls);

      const makeRetryWithRefundBundle = (
        recoveryCaptureRef: string | null,
        recoveryOverrides: Partial<PaymentRecoveryEvidence> = {},
      ): SrLiveFinanceEvidenceBundle => {
        const b = buildSyntheticBundle();
        const [s] = b.scenarios;
        s!.paymentOutcome.tradeNo_sha12 = digest12(run.tradeNo);
        s!.paymentOutcome.providerCaptureRef_sha12 = run.captureRefDigest;
        s!.productOrder.chargeRecordStatus = "captured";
        s!.productOrder.billingLedgerStatus = "captured";
        s!.dualLedger.chargeRecord.status = "refunded";
        s!.dualLedger.chargeRecord.providerCaptureRef_sha12 =
          run.captureRefDigest;
        (
          s!.dualLedger.chargeRecord as Record<string, unknown>
        ).providerRefundRef_sha12 = run.refundRefDigest;
        s!.dualLedger.billingPayment.status = "refunded";
        s!.dualLedger.billingPayment.providerPaymentRef_sha12 =
          run.captureRefDigest;
        (
          s!.dualLedger.billingPayment as Record<string, unknown>
        ).providerRefundRef_sha12 = run.refundRefDigest;
        b.refundRecord = {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: PRIMARY_ORDER_ID,
          paymentId: PRIMARY_PAYMENT_ID,
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          refundIdempotencyKey: `pax:refund:${PRIMARY_ORDER_ID}`,
          controllerHttpStatus: 201,
          refundReplayHttpStatus: 201,
          dbChargeStatusAfterRefund: "refunded",
          dbBillingStatusAfterRefund: "refunded",
          dbRefundJournalOutcome: "completed",
          providerRefundRef_sha12: run.refundRefDigest,
          errorCode: null,
          classification: "stage_refund_succeeded_via_product_controller",
        };
        s!.refund = {
          classification: "stage_refund_succeeded_via_product_controller",
          controllerEndpoint:
            "POST /api/passenger-app/platform/rides/:orderId/refund",
          controllerHttpStatus: 201,
          postRefundDbStatus: "refunded",
          queryTradeHttp: 200,
          queryTradeRtnCode: 1,
          queryTradeCloseStatus: "1",
          doActionAttempted: true,
          doActionHttp: 200,
          doActionRtnCode: 1,
          providerRefundRef_sha12: run.refundRefDigest,
        };
        s!.steps = [
          {
            name: "08_capture_with_card_id",
            status: "passed",
            startedAt: t08Start,
            finishedAt: t08Finish,
            outcome: {
              status: "captured",
              providerCaptureRef_sha12: run.captureRefDigest,
            },
            error: null,
          },
          {
            name: "09_refund_attempt",
            status: "passed",
            startedAt: t09Start,
            finishedAt: t09Finish,
            outcome: {
              controllerEndpoint:
                "POST /api/passenger-app/platform/rides/:orderId/refund",
              controllerHttpStatus: 201,
              refundReplayHttpStatus: 201,
              dbChargeStatusAfterRefund: "refunded",
              dbBillingStatusAfterRefund: "refunded",
              dbRefundJournalOutcome: "completed",
              providerRefundRef_sha12: run.refundRefDigest,
              errorCode: null,
            },
            error: null,
          },
        ];
        s!.calls = run.records as unknown as Record<string, unknown>[];
        b.paymentRecovery = {
          candidateSha: CURRENT_CANDIDATE_SHA,
          orderId: TIMEOUT_ORDER_ID,
          paymentId: TIMEOUT_PAYMENT_ID,
          action: "retry_capture",
          idempotencyKey: `retry-r18-${TIMEOUT_ORDER_ID}`,
          providerAdapterName: "ecpay",
          pspContractProvisioned: true,
          httpStatus: PAYMENT_RECOVERY_POST_SUCCESS_HTTP_STATUS,
          resultStatus: "completed",
          errorCode: null,
          resultingLedgerStatus: "captured",
          providerCaptureRef_sha12: recoveryCaptureRef,
          idempotentReplayVerified: true,
          ...recoveryOverrides,
        };
        return b;
      };

      // Positive control 1: independent providerCaptureRef_sha12 -> offline pass + missingEvidence + stage_refund_receipt_recorded
      const okIndependent = makeRetryWithRefundBundle(
        syntheticDigest12("r18-f5-independent-retry-cap"),
      );
      const repOk = evaluateSrLiveFinanceEvidence(okIndependent, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repOk.offlineCorrelationPassed).toBe(true);
      expect(repOk.liveAcceptancePassed).toBe(false);
      expect(repOk.missingEvidence).toContain(
        "retry_capture_psp_provider_not_provisioned",
      );
      expect(repOk.refundClassification.category).toBe(
        "stage_refund_receipt_recorded",
      );

      // Positive controls 2–4: null paymentRecovery, 409 unprovisioned denial, and manual recovery handoff
      const okNull = makeRetryWithRefundBundle(null);
      okNull.paymentRecovery = null;
      expect(
        evaluateSrLiveFinanceEvidence(okNull, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      const ok409 = makeRetryWithRefundBundle(null, {
        providerAdapterName: "UnavailablePaymentRecoveryPort",
        pspContractProvisioned: false,
        httpStatus: 409,
        resultStatus: "rejected",
        errorCode: "payment_recovery_provider_not_provisioned",
        resultingLedgerStatus: "failed",
      });
      expect(
        evaluateSrLiveFinanceEvidence(ok409, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      const okManual = makeRetryWithRefundBundle(null, {
        action: "begin_manual_recovery",
        providerAdapterName: "PlatformManualPaymentRecoveryPort",
        pspContractProvisioned: false,
        httpStatus: PAYMENT_RECOVERY_POST_SUCCESS_HTTP_STATUS,
        resultStatus: "accepted",
        errorCode: null,
        resultingLedgerStatus: "manual_recovery",
      });
      expect(
        evaluateSrLiveFinanceEvidence(okManual, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      // Negative 1: paymentRecovery.providerCaptureRef_sha12 reuses s's captureRefDigest
      const badReuseCap = makeRetryWithRefundBundle(run.captureRefDigest);
      const repBadCap = evaluateSrLiveFinanceEvidence(badReuseCap, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repBadCap.offlineCorrelationPassed).toBe(false);
      expect(repBadCap.liveAcceptancePassed).toBe(false);
      expect(repBadCap.paymentRecoveryClassification.category).toBe(
        "rejected_fabricated_retry_capture",
      );
      expect(repBadCap.rejectionCodes).toContain(
        "cross_order_capture_ref_reuse",
      );
      expect(repBadCap.rejectionCodes).toContain(
        "payment_recovery_contradictory_capture_ref",
      );

      // Negative 2: paymentRecovery.providerCaptureRef_sha12 reuses s's refundRefDigest
      const badReuseRef = makeRetryWithRefundBundle(run.refundRefDigest);
      const repBadRef = evaluateSrLiveFinanceEvidence(badReuseRef, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repBadRef.offlineCorrelationPassed).toBe(false);
      expect(repBadRef.liveAcceptancePassed).toBe(false);
      expect(repBadRef.paymentRecoveryClassification.category).toBe(
        "rejected_fabricated_retry_capture",
      );
      expect(repBadRef.refundClassification.category).toBe(
        "rejected_invalid_refund_receipt",
      );
      expect(repBadRef.rejectionCodes).toContain(
        "ledger_provider_ref_mismatch",
      );
      expect(repBadRef.rejectionCodes).toContain(
        "payment_recovery_contradictory_capture_ref",
      );
    });
  });

  describe("DA. Round-18 Finding 6 — Reject non-scalar array tradeStatus in readback calls", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";
    const captureKey = `pax:capture:${TIMEOUT_ORDER_ID}`;
    const mtn = deriveEcpayMerchantTradeNo(captureKey);

    const runReadbackWithPayload = async (payload: Record<string, unknown>) => {
      const records: EcpayCallRecord[] = [];
      const now = () => new Date();
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          data: payload,
          timestamp: Math.floor(now().getTime() / 1000),
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          now,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "08_capture_with_card_id",
          }),
        });
        const result = await provider.readCapture(captureKey);
        return { result, records };
      } finally {
        vi.restoreAllMocks();
      }
    };

    const makeBaseTimeoutCall = (t: PaymentScenarioReceipt) => ({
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
    });

    it("rejects array/nested-array tradeStatus ([2], [[2]]) on readback calls while preserving scalar '2' and 'PENDING' with source-ambiguity missingEvidence", async () => {
      // Real recorder drops non-scalar TradeStatus: [2]
      const arrayPayloadRun = await runReadbackWithPayload({
        RtnCode: 1,
        MerchantTradeNo: mtn,
        TradeStatus: [2],
      });
      expect(arrayPayloadRun.records[0]!.fields.tradeStatus).toBeUndefined();

      const declinedRun = await runReadbackWithPayload({
        RtnCode: 1,
        MerchantTradeNo: mtn,
        TradeStatus: "2",
      });
      expect(declinedRun.records[0]!.fields.tradeStatus).toBe("2");

      const pendingMaskedRun = await runReadbackWithPayload({
        RtnCode: 1,
        MerchantTradeNo: mtn,
        TradeStatus: "PENDING",
        OrderInfo: { TradeStatus: 2 },
      });
      expect(pendingMaskedRun.records[0]!.fields.tradeStatus).toBe("2");
      expect(pendingMaskedRun.records[0]!.fields.tradeStatusSource).toBe(
        "OrderInfo.TradeStatus",
      );

      const makeDeclinedBundle = (tradeStatusValue: unknown) => {
        const b = buildSyntheticBundle();
        const td = b.scenarios[2]!;
        td.timeoutResolution = "resolved_failed_via_readback";
        td.paymentOutcome.status = "failed";
        td.paymentOutcome.errorCode = "card_declined";
        td.paymentOutcome.readbackCount = 1;
        td.paymentOutcome.nextOperation = null;
        td.dualLedger.chargeRecord.status = "manual_recovery";
        td.dualLedger.chargeRecord.idempotencyOutcome = "failed";
        td.dualLedger.billingPayment.status = "manual_recovery";
        const qRec = structuredClone(
          declinedRun.records[0]!,
        ) as unknown as Record<string, unknown>;
        delete (qRec.fields as Record<string, unknown>).tradeStatusSource;
        (qRec.fields as Record<string, unknown>).tradeStatus = tradeStatusValue;
        td.calls = [makeBaseTimeoutCall(td), qRec];
        return b;
      };

      // Positive controls: scalar "2" and "PENDING"
      for (const okStatus of ["2", "PENDING"]) {
        const repOk = evaluateSrLiveFinanceEvidence(
          makeDeclinedBundle(okStatus),
          { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
        );
        expect(repOk.offlineCorrelationPassed).toBe(true);
        expect(repOk.liveAcceptancePassed).toBe(false);
        expect(repOk.missingEvidence).toContain(
          "capture_readback_trade_status_source_unrecorded_by_masker",
        );
      }

      // Negatives 1 & 2: [2] and [[2]] on resolved_failed_via_readback
      for (const badStatus of [[2], [[2]]]) {
        const repBad = evaluateSrLiveFinanceEvidence(
          makeDeclinedBundle(badStatus),
          { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
        );
        expect(repBad.offlineCorrelationPassed).toBe(false);
        expect(repBad.liveAcceptancePassed).toBe(false);
        expect(repBad.rejectionCodes).toContain("pax_source_call_mismatch");
        expect(repBad.rejectionCodes).toContain(
          "timeout_readback_failure_contract_violation",
        );
      }

      // Negative 3: [2] on unresolved timeout with outcome.status="unknown"
      const bUnknownArray = buildSyntheticBundle();
      const tu = bUnknownArray.scenarios[2]!;
      tu.timeoutResolution = "unresolved_readback_pending";
      tu.paymentOutcome.status = "unknown";
      tu.paymentOutcome.errorCode = "unknown";
      tu.paymentOutcome.readbackCount = 1;
      tu.paymentOutcome.nextOperation = "readback";
      tu.dualLedger.chargeRecord.status = "failed";
      tu.dualLedger.chargeRecord.idempotencyOutcome = "unknown";
      tu.dualLedger.billingPayment.status = "failed";
      const qArr = structuredClone(
        declinedRun.records[0]!,
      ) as unknown as Record<string, unknown>;
      (qArr.fields as Record<string, unknown>).tradeStatus = [2];
      tu.calls = [makeBaseTimeoutCall(tu), qArr];
      const repUnknownArr = evaluateSrLiveFinanceEvidence(bUnknownArray, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repUnknownArr.offlineCorrelationPassed).toBe(false);
      expect(repUnknownArr.liveAcceptancePassed).toBe(false);
      expect(repUnknownArr.rejectionCodes).toContain(
        "pax_source_call_mismatch",
      );
    });
  });

  describe("DB. Round-19 Finding 1 — Non-captured step-08 skipped, 409=false, and post-capture replay/dual-ledger contradictions", () => {
    const merchantId = "2000132";
    const hashKey = "ejCk326UnaZWKisg";
    const hashIv = "q9jcZX8Ib9LM8wYk";

    const runRecordedCapture = async (opts: {
      orderId: string;
      rtnCode: number;
      rtnMsg: string;
      tokenSeed: string;
    }) => {
      const records: EcpayCallRecord[] = [];
      const captureKey = `pax:capture:${opts.orderId}`;
      const mtn = deriveEcpayMerchantTradeNo(captureKey);
      const nowSeconds = Math.floor(Date.now() / 1000);
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const env = buildEcpayEnvelope({
          merchantId,
          hashKey,
          hashIv,
          timestamp: nowSeconds,
          data: {
            RtnCode: opts.rtnCode,
            RtnMsg: opts.rtnMsg,
            MerchantTradeNo: mtn,
            TotalAmount: 85,
          },
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);

      try {
        const provider = new EcpayPaymentProvider({
          merchantId,
          hashKey,
          hashIv,
          sandbox: true,
          fetchFn: createRecordingFetch({
            merchantId,
            hashKey,
            hashIv,
            redactor: new Redactor(),
            records,
            currentStep: () => "08_capture_with_card_id",
          }),
        });
        const captureRes = await provider.capture({
          idempotencyKey: captureKey,
          token: `synthetic-bind-card-r19-${opts.tokenSeed}`,
          amountMinor: 8500,
          currency: "TWD",
          passengerId: `pax-r19-f1-${opts.tokenSeed}`,
        });
        const disposition = captureDisposition(PAX_STAGE_CAPTURE_POLICY, {
          result: captureRes,
          attemptCount: 1,
          readbackCount: 0,
          now: new Date(nowSeconds * 1000),
        });
        return { records, captureRes, disposition };
      } finally {
        vi.restoreAllMocks();
      }
    };

    const makeR19CaptureCall = (
      sc: PaymentScenarioReceipt,
      rtnCode: number,
    ) => ({
      step: "08_capture_with_card_id",
      endpoint: "/Merchant/CreatePaymentWithCardID",
      host: new URL(ECPAY_STAGE_BASE_URL).host,
      startedAt: "2026-12-13T00:00:00.000Z",
      durationMs: 10,
      httpStatus: 200,
      transCode: 1,
      transMsg: null,
      rtnCode,
      rtnMsg: null,
      responseVerified: true,
      fields: {
        merchantTradeNo_sha12: sc.paymentOutcome.merchantTradeNo_sha12,
        totalAmount: "85",
      },
      error: null,
    });

    const makeHonestNonCapturedBaseline = (idx: 1 | 2) => {
      const b = buildSyntheticBundle();
      const sc = b.scenarios[idx]!;
      sc.acceptance = {
        capture_completed: false,
        capture_idempotency_verified: false,
        dual_ledger_single_entry_verified: false,
        electronic_receipt_verified: false,
        satisfied: false,
      };
      sc.callbackDelivery.replayCount = 1;
      if (idx === 1) {
        sc.paymentOutcome.tradeNo_sha12 = null;
        sc.calls = [makeR19CaptureCall(sc, 10000001)];
      } else {
        sc.paymentOutcome.status = "pending";
        sc.calls = [makeR19CaptureCall(sc, 10300066)];
      }
      sc.steps = [
        {
          name: "08_capture_with_card_id",
          status: "failed",
          startedAt: "2026-12-13T00:00:00.000Z",
          finishedAt: "2026-12-13T00:00:01.000Z",
          outcome: {
            status: sc.dualLedger.chargeRecord.status,
          },
          error: "capture_not_completed",
        },
      ];
      return b;
    };

    it("rejects skipped step-08, 409=false, and post-capture replay/dual-ledger claims on non-captured scenarios (fixture and real provider calls) while preserving honest failed, omitted, pre-submit decline, and captured controls", async () => {
      const declinedProviderRun = await runRecordedCapture({
        orderId: "00000000-0000-4000-8000-000000000102",
        rtnCode: 10000001,
        rtnMsg: "Declined",
        tokenSeed: "declined",
      });
      expect(declinedProviderRun.captureRes).toMatchObject({
        status: "failed",
        error: "card_declined",
        retryable: false,
      });
      expect(declinedProviderRun.disposition).toMatchObject({
        status: "manual_recovery",
        nextOperation: null,
      });
      expect(declinedProviderRun.records).toHaveLength(1);
      expect(declinedProviderRun.records[0]!.responseVerified).toBe(true);

      const pendingProviderRun = await runRecordedCapture({
        orderId: TIMEOUT_ORDER_ID,
        rtnCode: 10300066,
        rtnMsg: "Pending",
        tokenSeed: "pending",
      });
      expect(pendingProviderRun.captureRes).toEqual({ status: "pending" });
      expect(pendingProviderRun.disposition).toMatchObject({
        status: "failed",
        nextOperation: "readback",
      });
      expect(pendingProviderRun.records).toHaveLength(1);
      expect(pendingProviderRun.records[0]!.responseVerified).toBe(true);

      const makeProviderBaseline = (idx: 1 | 2) => {
        const b = makeHonestNonCapturedBaseline(idx);
        const sc = b.scenarios[idx]!;
        const run = idx === 1 ? declinedProviderRun : pendingProviderRun;
        sc.calls = structuredClone(run.records) as unknown as Record<
          string,
          unknown
        >[];
        sc.steps = [
          {
            name: "08_capture_with_card_id",
            status: "failed",
            startedAt: run.records[0]!.startedAt,
            finishedAt: recordsFinishIso(run.records),
            outcome: {
              status: sc.dualLedger.chargeRecord.status,
            },
            error: "capture_not_completed",
          },
        ];
        return b;
      };

      for (const makeBase of [
        makeHonestNonCapturedBaseline,
        makeProviderBaseline,
      ]) {
        for (const idx of [1, 2] as const) {
          // Positive control 1: honest failed 08 with omitted optional fields
          const okBase = makeBase(idx);
          const repOk = evaluateSrLiveFinanceEvidence(okBase, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          });
          expect(repOk.offlineCorrelationPassed).toBe(true);
          expect(
            repOk.scenarioResults[idx === 1 ? "declined" : "timeout"].valid,
          ).toBe(true);
          expect(repOk.liveAcceptancePassed).toBe(false);

          // Positive control 2: honest failed 08 with explicit 409=true on both acceptance and step.outcome
          const ok409 = makeBase(idx);
          (
            ok409.scenarios[idx]!.acceptance as Record<string, unknown>
          ).unsettled_card_delete_blocked_409 = true;
          (
            ok409.scenarios[idx]!.steps![0]!.outcome as Record<string, unknown>
          ).unsettledCardDeleteBlocked409 = true;
          const repOk409 = evaluateSrLiveFinanceEvidence(ok409, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          });
          expect(repOk409.offlineCorrelationPassed).toBe(true);
          expect(repOk409.liveAcceptancePassed).toBe(false);

          // Negative 1: actual 08 capture call retained while step 08 claims status="skipped"
          const skipped08 = makeBase(idx);
          skipped08.scenarios[idx]!.steps = [
            {
              name: "08_capture_with_card_id",
              status: "skipped",
              outcome: { reason: "not attempted" },
              error: null,
            },
          ];
          const repSkipped = evaluateSrLiveFinanceEvidence(skipped08, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          });
          expect(repSkipped.offlineCorrelationPassed).toBe(false);
          expect(repSkipped.liveAcceptancePassed).toBe(false);
          expect(repSkipped.rejectionCodes).toContain(
            "pax_source_step_mismatch",
          );
          expect(repSkipped.rejectionCodes).toContain(
            "pax_source_call_mismatch",
          );

          // Negative 2: acceptance.unsettled_card_delete_blocked_409 = false alongside actual 08 call
          const acc409False = makeBase(idx);
          (
            acc409False.scenarios[idx]!.acceptance as Record<string, unknown>
          ).unsettled_card_delete_blocked_409 = false;
          const repAcc409 = evaluateSrLiveFinanceEvidence(acc409False, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          });
          expect(repAcc409.offlineCorrelationPassed).toBe(false);
          expect(repAcc409.liveAcceptancePassed).toBe(false);
          expect(repAcc409.rejectionCodes).toContain(
            "pax_source_acceptance_mismatch",
          );
          expect(repAcc409.rejectionCodes).toContain(
            "pax_source_call_mismatch",
          );

          // Negative 3: step.outcome.unsettledCardDeleteBlocked409 = false alongside actual 08 call
          const step409False = makeBase(idx);
          (
            step409False.scenarios[idx]!.steps![0]!.outcome as Record<
              string,
              unknown
            >
          ).unsettledCardDeleteBlocked409 = false;
          const repStep409 = evaluateSrLiveFinanceEvidence(step409False, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          });
          expect(repStep409.offlineCorrelationPassed).toBe(false);
          expect(repStep409.liveAcceptancePassed).toBe(false);
          expect(repStep409.rejectionCodes).toContain(
            "pax_source_step_mismatch",
          );
          expect(repStep409.rejectionCodes).toContain(
            "pax_source_call_mismatch",
          );

          // Negative 4: step.outcome.captureReplayZeroExtraEcpayCalls = true on non-captured scenario
          const stepReplayTrue = makeBase(idx);
          (
            stepReplayTrue.scenarios[idx]!.steps![0]!.outcome as Record<
              string,
              unknown
            >
          ).captureReplayZeroExtraEcpayCalls = true;
          const repStepReplay = evaluateSrLiveFinanceEvidence(stepReplayTrue, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          });
          expect(repStepReplay.offlineCorrelationPassed).toBe(false);
          expect(repStepReplay.liveAcceptancePassed).toBe(false);
          expect(repStepReplay.rejectionCodes).toContain(
            "pax_source_step_mismatch",
          );
          expect(repStepReplay.rejectionCodes).toContain(
            "pax_source_ledger_mismatch",
          );
          expect(repStepReplay.rejectionCodes).toContain(
            "pax_source_acceptance_mismatch",
          );

          // Negative 5: step.outcome.billingLedgerMatchesChargeRecord = true on non-captured scenario
          const stepLedgerTrue = makeBase(idx);
          (
            stepLedgerTrue.scenarios[idx]!.steps![0]!.outcome as Record<
              string,
              unknown
            >
          ).billingLedgerMatchesChargeRecord = true;
          const repStepLedger = evaluateSrLiveFinanceEvidence(stepLedgerTrue, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          });
          expect(repStepLedger.offlineCorrelationPassed).toBe(false);
          expect(repStepLedger.liveAcceptancePassed).toBe(false);
          expect(repStepLedger.rejectionCodes).toContain(
            "pax_source_step_mismatch",
          );
          expect(repStepLedger.rejectionCodes).toContain(
            "pax_source_ledger_mismatch",
          );
          expect(repStepLedger.rejectionCodes).toContain(
            "pax_source_acceptance_mismatch",
          );

          // Negative 6: productOrder.captureReplayZeroExtraPspCalls = true on non-captured scenario
          const orderReplayTrue = makeBase(idx);
          orderReplayTrue.scenarios[
            idx
          ]!.productOrder.captureReplayZeroExtraPspCalls = true;
          const repOrderReplay = evaluateSrLiveFinanceEvidence(
            orderReplayTrue,
            {
              expectedCandidateSha: CURRENT_CANDIDATE_SHA,
            },
          );
          expect(repOrderReplay.offlineCorrelationPassed).toBe(false);
          expect(repOrderReplay.liveAcceptancePassed).toBe(false);
          expect(repOrderReplay.rejectionCodes).toContain(
            "pax_source_ledger_mismatch",
          );
          expect(repOrderReplay.rejectionCodes).toContain(
            "pax_source_acceptance_mismatch",
          );

          // Negative 7: duplicated capture call in calls[] still rejected
          const dupCall = makeBase(idx);
          dupCall.scenarios[idx]!.calls = [
            dupCall.scenarios[idx]!.calls![0]!,
            structuredClone(dupCall.scenarios[idx]!.calls![0]!),
          ];
          const repDupCall = evaluateSrLiveFinanceEvidence(dupCall, {
            expectedCandidateSha: CURRENT_CANDIDATE_SHA,
          });
          expect(repDupCall.offlineCorrelationPassed).toBe(false);
          expect(repDupCall.rejectionCodes).toContain(
            "capture_replay_extra_psp_call_detected",
          );
          expect(repDupCall.rejectionCodes).toContain(
            "invalid_capture_attempt_count",
          );
        }
      }

      // Positive control 3: local pre-submit decline with calls=[] (omitted steps and honest failed step)
      for (const withFailedStep of [false, true]) {
        const localDecline = makeHonestNonCapturedBaseline(1);
        const d = localDecline.scenarios[1]!;
        d.calls = [];
        if (!withFailedStep) {
          delete d.steps;
        }
        const repLocal = evaluateSrLiveFinanceEvidence(localDecline, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(repLocal.offlineCorrelationPassed).toBe(true);
        expect(repLocal.liveAcceptancePassed).toBe(false);
        expect(repLocal.missingEvidence).toContain(
          "declined_capture_local_pre_submit_no_psp_receipt",
        );
      }

      // Positive control 4: captured scenario[0] with passed 08 + 409=true + replay/dual-ledger=true
      const capturedOk = buildSyntheticBundle();
      const s0 = capturedOk.scenarios[0]!;
      s0.productOrder.captureReplayZeroExtraPspCalls = true;
      s0.acceptance = {
        unsettled_card_delete_blocked_409: true,
        capture_completed: true,
        capture_idempotency_verified: true,
        dual_ledger_single_entry_verified: true,
        electronic_receipt_verified: true,
      };
      s0.steps = [
        {
          name: "08_capture_with_card_id",
          status: "passed",
          startedAt: "2026-12-13T00:00:00.000Z",
          finishedAt: "2026-12-13T00:00:01.000Z",
          outcome: {
            status: "captured",
            unsettledCardDeleteBlocked409: true,
            billingLedgerMatchesChargeRecord: true,
            captureReplayZeroExtraEcpayCalls: true,
            captureReplayZeroExtraPspCalls: true,
          },
          error: null,
        },
      ];
      const repCapturedOk = evaluateSrLiveFinanceEvidence(capturedOk, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repCapturedOk.offlineCorrelationPassed).toBe(true);
      expect(repCapturedOk.liveAcceptancePassed).toBe(false);
    });
  });

  describe("DC. Round-19 Finding 2 — Callback replayCount=0 contradicting explicit Stage binding-replay evidence", () => {
    const makeStep07NoTimes = (sc: PaymentScenarioReceipt) => ({
      name: "07_bound_card_masked",
      status: "passed" as const,
      outcome: {
        paymentMethodId: sc.productOrder.paymentMethodId,
        card_last4: "2222",
        cardType: "VISA",
        isDefault: true,
        last4_matches_test_card: true,
        cipher_roundtrip: true,
        bindingCallbackReplayIdempotent: true,
        pspTokensRowCountAfterReplay: 1,
      },
      error: null,
    });

    const makeR19CaptureCall = (
      sc: PaymentScenarioReceipt,
      rtnCode: number,
    ) => ({
      step: "08_capture_with_card_id",
      endpoint: "/Merchant/CreatePaymentWithCardID",
      host: new URL(ECPAY_STAGE_BASE_URL).host,
      startedAt: "2026-12-13T00:00:00.000Z",
      durationMs: 10,
      httpStatus: 200,
      transCode: 1,
      transMsg: null,
      rtnCode,
      rtnMsg: null,
      responseVerified: true,
      fields: {
        merchantTradeNo_sha12: sc.paymentOutcome.merchantTradeNo_sha12,
        totalAmount: "85",
      },
      error: null,
    });

    const makeStageBindingBaseline = (
      idx: 1 | 2,
      replayCount: number,
    ): SrLiveFinanceEvidenceBundle => {
      const b = buildSyntheticBundle();
      const sc = b.scenarios[idx]!;
      sc.acceptance = {
        binding_idempotency_verified: true,
        capture_completed: false,
        capture_idempotency_verified: false,
        dual_ledger_single_entry_verified: false,
        electronic_receipt_verified: false,
        satisfied: false,
      };
      sc.callbackDelivery.replayCount = replayCount;
      if (idx === 1) {
        sc.paymentOutcome.tradeNo_sha12 = null;
        sc.calls = [makeR19CaptureCall(sc, 10000001)];
      } else {
        sc.paymentOutcome.status = "pending";
        sc.calls = [makeR19CaptureCall(sc, 10300066)];
      }
      sc.steps = [
        makeStep07NoTimes(sc),
        {
          name: "08_capture_with_card_id",
          status: "failed",
          startedAt: "2026-12-13T00:00:00.000Z",
          finishedAt: "2026-12-13T00:00:01.000Z",
          outcome: {
            status: sc.dualLedger.chargeRecord.status,
          },
          error: "capture_not_completed",
        },
      ];
      return b;
    };

    it("rejects callbackDelivery.replayCount=0 when Stage step 07, acceptance.binding_idempotency_verified=true, or 07 retry call is present while preserving simplified synthetic receipts without step 07", async () => {
      for (const idx of [1, 2] as const) {
        // Positive control 1: step 07 (without timestamps) + acceptance.binding_idempotency_verified=true + replayCount=3
        const okRep = evaluateSrLiveFinanceEvidence(
          makeStageBindingBaseline(idx, 3),
          { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
        );
        expect(okRep.offlineCorrelationPassed).toBe(true);
        expect(okRep.liveAcceptancePassed).toBe(false);

        // Positive control 2: simplified synthetic receipt without step 07 and without binding_idempotency_verified keeps replayCount=0
        const simplified = buildSyntheticBundle();
        expect(simplified.scenarios[idx]!.callbackDelivery.replayCount).toBe(0);
        const repSimplified = evaluateSrLiveFinanceEvidence(simplified, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(repSimplified.offlineCorrelationPassed).toBe(true);
        expect(repSimplified.liveAcceptancePassed).toBe(false);

        // Negative 1: step 07 + acceptance.binding_idempotency_verified=true + replayCount=0
        const badBoth = evaluateSrLiveFinanceEvidence(
          makeStageBindingBaseline(idx, 0),
          { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
        );
        expect(badBoth.offlineCorrelationPassed).toBe(false);
        expect(badBoth.liveAcceptancePassed).toBe(false);
        expect(badBoth.rejectionCodes).toContain(
          "missing_or_invalid_replay_count",
        );

        // Negative 2: step 07 alone (omitting acceptance.binding_idempotency_verified) + replayCount=0
        const onlyStep07 = makeStageBindingBaseline(idx, 0);
        delete (
          onlyStep07.scenarios[idx]!.acceptance as Record<string, unknown>
        ).binding_idempotency_verified;
        const badStep07 = evaluateSrLiveFinanceEvidence(onlyStep07, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(badStep07.offlineCorrelationPassed).toBe(false);
        expect(badStep07.rejectionCodes).toContain(
          "missing_or_invalid_replay_count",
        );
        expect(badStep07.rejectionCodes).toContain("pax_source_step_mismatch");

        // Negative 3: acceptance.binding_idempotency_verified=true alone (no step 07) + replayCount=0
        const onlyAcc = makeStageBindingBaseline(idx, 0);
        onlyAcc.scenarios[idx]!.steps = [onlyAcc.scenarios[idx]!.steps![1]!];
        const badAcc = evaluateSrLiveFinanceEvidence(onlyAcc, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(badAcc.offlineCorrelationPassed).toBe(false);
        expect(badAcc.rejectionCodes).toContain(
          "missing_or_invalid_replay_count",
        );
        expect(badAcc.rejectionCodes).toContain(
          "pax_source_acceptance_mismatch",
        );

        // Negative 4: 07_bound_card_masked binding-cancel retry call in calls[] + replayCount=0
        const call07Bundle = buildSyntheticBundle();
        const sc07 = call07Bundle.scenarios[idx]!;
        sc07.callbackDelivery.replayCount = 0;
        const mtn07 = syntheticDigest12(`r19-f2-bind-mtn-${idx}`);
        const tn07 = syntheticDigest12(`r19-f2-bind-tn-${idx}`);
        const c08 = makeR19CaptureCall(sc07, idx === 1 ? 10000001 : 10300066);
        if (idx === 1) {
          sc07.paymentOutcome.tradeNo_sha12 = null;
        } else {
          sc07.paymentOutcome.status = "pending";
        }
        sc07.calls = [
          {
            step: "06_three_d_verification",
            endpoint: "/1.0.0/Credit/DoAction",
            host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
            startedAt: "2026-12-12T23:59:58.000Z",
            durationMs: 10,
            httpStatus: 200,
            transCode: 1,
            transMsg: null,
            rtnCode: 10100001,
            rtnMsg: null,
            responseVerified: true,
            fields: { merchantTradeNo_sha12: mtn07, tradeNo_sha12: tn07 },
            error: null,
          },
          {
            step: "07_bound_card_masked",
            endpoint: "/1.0.0/Credit/DoAction",
            host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
            startedAt: "2026-12-12T23:59:59.000Z",
            durationMs: 10,
            httpStatus: 200,
            transCode: 1,
            transMsg: null,
            rtnCode: 1,
            rtnMsg: null,
            responseVerified: true,
            fields: { merchantTradeNo_sha12: mtn07, tradeNo_sha12: tn07 },
            error: null,
          },
          c08,
        ];
        const badCall07 = evaluateSrLiveFinanceEvidence(call07Bundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(badCall07.offlineCorrelationPassed).toBe(false);
        expect(badCall07.rejectionCodes).toContain(
          "missing_or_invalid_replay_count",
        );
        expect(badCall07.rejectionCodes).toContain("pax_source_call_mismatch");
      }

      // Real EcpayPaymentProvider.capture call paired with step 07 + binding_idempotency_verified=true + replayCount=0
      const records: EcpayCallRecord[] = [];
      const orderId = "00000000-0000-4000-8000-000000000102";
      const captureKey = `pax:capture:${orderId}`;
      const mtn = deriveEcpayMerchantTradeNo(captureKey);
      const nowSeconds = Math.floor(Date.now() / 1000);
      vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
        const env = buildEcpayEnvelope({
          merchantId: "2000132",
          hashKey: "ejCk326UnaZWKisg",
          hashIv: "q9jcZX8Ib9LM8wYk",
          timestamp: nowSeconds,
          data: {
            RtnCode: 10000001,
            RtnMsg: "Declined",
            MerchantTradeNo: mtn,
            TotalAmount: 85,
          },
        });
        return new Response(
          JSON.stringify({ ...env, TransCode: 1, TransMsg: "" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch);
      try {
        const provider = new EcpayPaymentProvider({
          merchantId: "2000132",
          hashKey: "ejCk326UnaZWKisg",
          hashIv: "q9jcZX8Ib9LM8wYk",
          sandbox: true,
          fetchFn: createRecordingFetch({
            merchantId: "2000132",
            hashKey: "ejCk326UnaZWKisg",
            hashIv: "q9jcZX8Ib9LM8wYk",
            redactor: new Redactor(),
            records,
            currentStep: () => "08_capture_with_card_id",
          }),
        });
        await provider.capture({
          idempotencyKey: captureKey,
          token: "synthetic-bind-card-r19-f2-real",
          amountMinor: 8500,
          currency: "TWD",
          passengerId: "pax-r19-f2-real",
        });
      } finally {
        vi.restoreAllMocks();
      }
      const realZeroReplay = makeStageBindingBaseline(1, 0);
      realZeroReplay.scenarios[1]!.calls = structuredClone(
        records,
      ) as unknown as Record<string, unknown>[];
      realZeroReplay.scenarios[1]!.steps![1]!.startedAt = records[0]!.startedAt;
      realZeroReplay.scenarios[1]!.steps![1]!.finishedAt =
        recordsFinishIso(records);
      const repRealZero = evaluateSrLiveFinanceEvidence(realZeroReplay, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repRealZero.offlineCorrelationPassed).toBe(false);
      expect(repRealZero.rejectionCodes).toContain(
        "missing_or_invalid_replay_count",
      );
    });
  });

  describe("DD. Round-19 Finding 3 — Synchronously awaited call end timestamp (startedAt + durationMs) against known step upper bounds", () => {
    const baseMs = Date.parse("2026-12-13T12:00:00.000Z");
    const bindMtnDigest = syntheticDigest12("r19-f3-bind-mtn");
    const bindTradeDigest = syntheticDigest12("r19-f3-bind-trade");

    const makeTimedDurationBundle = (opts?: {
      doOffsetMs?: number;
      doDurationMs?: number;
      captureOffsetMs?: number;
      captureDurationMs?: number;
      omit06Times?: boolean;
      omitAllStepTimes?: boolean;
    }): SrLiveFinanceEvidenceBundle => {
      const b = buildSyntheticBundle();
      const s = b.scenarios[0]!;
      const doOffset = opts?.doOffsetMs ?? 0;
      const doDuration = opts?.doDurationMs ?? 10;
      const capOffset = opts?.captureOffsetMs ?? 2000;
      const capDuration = opts?.captureDurationMs ?? 10;
      s.steps = [
        {
          name: "06_three_d_verification",
          status: "passed",
          ...(opts?.omitAllStepTimes || opts?.omit06Times
            ? {}
            : {
                startedAt: new Date(baseMs - 500).toISOString(),
                finishedAt: new Date(baseMs + 100).toISOString(),
              }),
          outcome: {
            controllerEndpoint:
              "POST /api/passenger-app/payment-methods/ecpay/order-result",
            controllerHttpStatus: 200,
            bindStatus: "completed",
            merchantTradeNo_sha12: bindMtnDigest,
            tradeNo_sha12: bindTradeDigest,
          },
          error: null,
        },
        {
          name: "06b_cancel_binding_authorization",
          status: "passed",
          ...(opts?.omitAllStepTimes
            ? {}
            : {
                startedAt: new Date(baseMs + 150).toISOString(),
                finishedAt: new Date(baseMs + 500).toISOString(),
              }),
          outcome: {
            invokedBy: "PaymentMethodService.verifyNotification",
            attempted: true,
            httpStatus: 200,
            transCode: 1,
            rtnCode: 1,
            rtnMsg: null,
          },
          error: null,
        },
        {
          name: "08_capture_with_card_id",
          status: "passed",
          ...(opts?.omitAllStepTimes
            ? {}
            : {
                startedAt: new Date(baseMs + 1000).toISOString(),
                finishedAt: new Date(baseMs + 3000).toISOString(),
              }),
          outcome: {
            status: "captured",
            providerCaptureRef_sha12: s.paymentOutcome.providerCaptureRef_sha12,
          },
          error: null,
        },
      ];
      s.calls = [
        {
          step: "06_three_d_verification",
          endpoint: "/1.0.0/Credit/DoAction",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: new Date(baseMs + doOffset).toISOString(),
          durationMs: doDuration,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {},
          error: null,
        },
        {
          step: "08_capture_with_card_id",
          endpoint: "/Merchant/CreatePaymentWithCardID",
          host: new URL(ECPAY_STAGE_BASE_URL).host,
          startedAt: new Date(baseMs + capOffset).toISOString(),
          durationMs: capDuration,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: s.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: s.paymentOutcome.tradeNo_sha12,
            totalAmount: "85",
          },
          error: null,
        },
      ];
      return b;
    };

    const makeRetry07TimedBundle = (
      retryDurationMs: number,
    ): SrLiveFinanceEvidenceBundle => {
      const b = makeTimedDurationBundle();
      const s = b.scenarios[0]!;
      (s.steps![1]!.outcome as Record<string, unknown>).rtnCode = 10100001;
      s.calls = [
        {
          ...(s.calls![0] as Record<string, unknown>),
          rtnCode: 10100001,
        },
        {
          step: "06_three_d_verification",
          endpoint: "/1.0.0/CreditDetail/QueryTrade",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: new Date(baseMs + 50).toISOString(),
          durationMs: 10,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: { status: "AUTHORIZED" },
          error: null,
        },
        {
          step: "07_bound_card_masked",
          endpoint: "/1.0.0/Credit/DoAction",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: new Date(baseMs + 750).toISOString(),
          durationMs: retryDurationMs,
          httpStatus: 200,
          transCode: 1,
          transMsg: null,
          rtnCode: 1,
          rtnMsg: null,
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: bindMtnDigest,
            tradeNo_sha12: bindTradeDigest,
          },
          error: null,
        },
        s.calls![1]!,
      ];
      return b;
    };

    it("rejects synchronously awaited calls whose startedAt + durationMs exceeds known step upper bounds while preserving exact boundary equality, omitted step times, flush-end durationMs=0, and 07 retries", () => {
      // Positive controls: baseline, exact upper-bound ends (DoAction 100ms, capture 1000ms), flush start with durationMs=0, and omitted step times
      for (const okOpts of [
        undefined,
        { doDurationMs: 100, captureDurationMs: 1000 },
        {
          doOffsetMs: 100,
          doDurationMs: 0,
          captureOffsetMs: 3000,
          captureDurationMs: 0,
        },
        {
          omitAllStepTimes: true,
          doDurationMs: 60000,
          captureDurationMs: 60000,
        },
      ]) {
        const repOk = evaluateSrLiveFinanceEvidence(
          makeTimedDurationBundle(okOpts),
          { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
        );
        expect(repOk.offlineCorrelationPassed).toBe(true);
        expect(repOk.liveAcceptancePassed).toBe(false);
      }

      // Positive control: 07 retry at +750ms ending exactly at 08.startedAt (+1000ms) with durationMs=250
      const repRetryOk = evaluateSrLiveFinanceEvidence(
        makeRetry07TimedBundle(250),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(repRetryOk.offlineCorrelationPassed).toBe(true);
      expect(repRetryOk.liveAcceptancePassed).toBe(false);

      // Negatives: calls[0] or calls[1] durationMs overruns (60000ms and 1ms over boundary), flush start with non-zero durationMs, omitted 06 times exceeding 06b.startedAt, and 07 retry exceeding 08.startedAt
      for (const badOpts of [
        { doDurationMs: 60000 },
        { doDurationMs: 101 },
        { captureDurationMs: 60000 },
        { captureDurationMs: 1001 },
        { doOffsetMs: 100, doDurationMs: 10 },
        { captureOffsetMs: 3000, captureDurationMs: 10 },
        { omit06Times: true, doDurationMs: 200 },
      ]) {
        const repBad = evaluateSrLiveFinanceEvidence(
          makeTimedDurationBundle(badOpts),
          { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
        );
        expect(repBad.offlineCorrelationPassed).toBe(false);
        expect(repBad.liveAcceptancePassed).toBe(false);
        expect(repBad.rejectionCodes).toContain("pax_source_call_mismatch");
        expect(repBad.rejectionCodes).toContain("pax_source_step_mismatch");
      }

      const repRetryOverrun = evaluateSrLiveFinanceEvidence(
        makeRetry07TimedBundle(251),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(repRetryOverrun.offlineCorrelationPassed).toBe(false);
      expect(repRetryOverrun.liveAcceptancePassed).toBe(false);
      expect(repRetryOverrun.rejectionCodes).toContain(
        "pax_source_call_mismatch",
      );
      expect(repRetryOverrun.rejectionCodes).toContain(
        "pax_source_step_mismatch",
      );
    });
  });

  describe("EE. PAX-PAYMENT-CORE-20261009-DEV-3 — ECPay capture response amount field extraction", () => {
    const makeCaptureAmountBundle = (
      captureFields: Record<string, unknown>,
    ): SrLiveFinanceEvidenceBundle => {
      const b = buildSyntheticBundle();
      const s = b.scenarios[0]!;
      s.calls = [
        {
          step: "08_capture_with_card_id",
          endpoint: "/Merchant/CreatePaymentWithCardID",
          host: new URL(ECPAY_STAGE_BASE_URL).host,
          startedAt: "2026-12-24T22:16:12.629Z",
          durationMs: 1365,
          httpStatus: 200,
          transCode: 1,
          transMsg: "Success!",
          rtnCode: 1,
          rtnMsg: "Success!",
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: s.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: s.paymentOutcome.tradeNo_sha12,
            tradeStatus: "1",
            ...captureFields,
          },
          error: null,
        },
      ];
      return b;
    };

    it("accepts OrderInfo.TradeAmt alone, CardInfo.Amount+OrderInfo.TradeAmt, and legacy totalAmount without field names", () => {
      for (const fields of [
        {
          responseAmountFieldNames: "OrderInfo.TradeAmt",
          tradeAmt: "85",
        },
        {
          responseAmountFieldNames: "CardInfo.Amount,OrderInfo.TradeAmt",
          tradeAmt: "85",
          amount: "85",
        },
        {
          totalAmount: "85",
        },
      ]) {
        const rep = evaluateSrLiveFinanceEvidence(
          makeCaptureAmountBundle(fields),
          { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
        );
        expect(rep.offlineCorrelationPassed).toBe(true);
        expect(rep.liveAcceptancePassed).toBe(false);
        expect(rep.rejectionCodes).toEqual([
          "synthetic_data_cannot_satisfy_live_acceptance",
        ]);
      }
    });

    it("rejects mismatched, contradictory, non-integer, unprovenanced, amount-only, and missing capture amounts with ledger_amount_mismatch", () => {
      const negativeCases: Record<string, unknown>[] = [
        { responseAmountFieldNames: "OrderInfo.TradeAmt", tradeAmt: "99" },
        {
          responseAmountFieldNames: "CardInfo.Amount,OrderInfo.TradeAmt",
          tradeAmt: "85",
          amount: "99",
        },
        {
          responseAmountFieldNames: "OrderInfo.TotalAmount,OrderInfo.TradeAmt",
          totalAmount: "85",
          tradeAmt: "99",
        },
        { responseAmountFieldNames: "OrderInfo.TradeAmt", tradeAmt: "85.5" },
        { responseAmountFieldNames: "OrderInfo.TradeAmt", tradeAmt: "abc" },
        { tradeAmt: "85" },
        { responseAmountFieldNames: "none", tradeAmt: "85" },
        {
          responseAmountFieldNames: "TradeAmt,OrderInfo.TradeAmt",
          tradeAmt: "85",
        },
        { responseAmountFieldNames: "CardInfo.Amount", amount: "85" },
        {},
      ];
      for (const fields of negativeCases) {
        const rep = evaluateSrLiveFinanceEvidence(
          makeCaptureAmountBundle(fields),
          { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
        );
        expect(rep.offlineCorrelationPassed).toBe(false);
        expect(rep.liveAcceptancePassed).toBe(false);
        expect(rep.rejectionCodes).toContain("ledger_amount_mismatch");
      }
    });

    it("keeps readback/refund totalAmount mismatch checks and deidentification leak scanning unrelaxed", () => {
      const bRefund = buildSyntheticBundle();
      const sRefund = bRefund.scenarios[0]!;
      sRefund.calls = [
        {
          step: "08_capture_with_card_id",
          endpoint: "/Merchant/CreatePaymentWithCardID",
          host: new URL(ECPAY_STAGE_BASE_URL).host,
          startedAt: "2026-12-24T22:16:12.629Z",
          durationMs: 100,
          httpStatus: 200,
          transCode: 1,
          transMsg: "Success!",
          rtnCode: 1,
          rtnMsg: "Success!",
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: sRefund.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: sRefund.paymentOutcome.tradeNo_sha12,
            responseAmountFieldNames: "OrderInfo.TradeAmt",
            tradeAmt: "85",
          },
          error: null,
        },
        {
          step: "09_refund_attempt",
          endpoint: "/1.0.0/Credit/DoAction",
          host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
          startedAt: "2026-12-24T22:16:14.269Z",
          durationMs: 100,
          httpStatus: 200,
          transCode: 1,
          transMsg: "Success!",
          rtnCode: 1,
          rtnMsg: "更新訂單成功",
          responseVerified: true,
          fields: {
            merchantTradeNo_sha12: sRefund.paymentOutcome.merchantTradeNo_sha12,
            tradeNo_sha12: sRefund.paymentOutcome.tradeNo_sha12,
            totalAmount: "99",
          },
          error: null,
        },
      ];
      const repRefund = evaluateSrLiveFinanceEvidence(bRefund, {
        expectedCandidateSha: CURRENT_CANDIDATE_SHA,
      });
      expect(repRefund.offlineCorrelationPassed).toBe(false);
      expect(repRefund.rejectionCodes).toContain("ledger_amount_mismatch");

      const repLeak = evaluateSrLiveFinanceEvidence(
        makeCaptureAmountBundle({
          responseAmountFieldNames: "OrderInfo.TradeAmt",
          tradeAmt: "85",
          note: "4000 0000 0000 0002",
        }),
        { expectedCandidateSha: CURRENT_CANDIDATE_SHA },
      );
      expect(repLeak.offlineCorrelationPassed).toBe(false);
      expect(repLeak.rejectionCodes).toContain(
        "deidentification_leak_detected",
      );
    });
  });

  describe("EF. EVIDENCE-SCAN-HASH-PHONE-FALSE-POSITIVE-20261225 — Mobile-number rule on valid hash fields", () => {
    // Synthetic values only. Each digest carries a phone-shaped digit run between hex letters.
    const SYNTHETIC_MOBILE = "0912345678";
    const MOBILE_RUN_SHA12 = `a${SYNTHETIC_MOBILE}b`;
    const LANDLINE_RUN_SHA12 = "a0223456789b";
    const MOBILE_RUN_SHA256 = `${MOBILE_RUN_SHA12}${"c".repeat(52)}`;
    const MOBILE_RUN_COMMIT_SHA = `${MOBILE_RUN_SHA12}${"c".repeat(28)}`;

    const kindsOf = (payload: unknown): string[] =>
      scanDeidentifiedPayloadForLeaks(payload).map((f) => f.kind);

    const validHashFields: Array<[string, Record<string, unknown>]> = [
      ["*_sha12", { providerCaptureRef_sha12: MOBILE_RUN_SHA12 }],
      ["*_sha256 list", { receipt_sha256: [MOBILE_RUN_SHA256] }],
      ["bare *_sha256", { receipt_sha256: MOBILE_RUN_SHA256 }],
      ["prefixed *_sha256", { receipt_sha256: `sha256:${MOBILE_RUN_SHA256}` }],
      [
        "referenceTokenHash",
        { referenceTokenHash: `sha256:${MOBILE_RUN_SHA256}` },
      ],
      ["candidateSha", { candidateSha: MOBILE_RUN_COMMIT_SHA }],
      [
        "*_sha12 with a landline run",
        { providerCaptureRef_sha12: LANDLINE_RUN_SHA12 },
      ],
    ];

    it.each(validHashFields)(
      "accepts a valid hash in a direct or nested field: %s",
      (_label, fields) => {
        expect(scanDeidentifiedPayloadForLeaks(fields)).toEqual([]);
        expect(
          scanDeidentifiedPayloadForLeaks({ steps: [{ outcome: fields }] }),
        ).toEqual([]);
      },
    );

    it.each(validHashFields)(
      "does not report a valid hash inside serialized content as a nested leak: %s",
      (_label, fields) => {
        // The outer text is still scanned as plain text, so the phone-shaped run stays
        // reported there. Only the finding from the parsed hash field goes away.
        expect(kindsOf({ note: JSON.stringify(fields) })).toEqual([
          "raw_pii_identifier",
        ]);
        expect(
          kindsOf({ note: JSON.stringify({ steps: [{ outcome: fields }] }) }),
        ).toEqual(["raw_pii_identifier"]);
      },
    );

    const blockedFields: Array<[string, Record<string, unknown>, string[]]> = [
      ["mobile in an ordinary field", { note: SYNTHETIC_MOBILE }, []],
      ["dashed mobile in an ordinary field", { note: "0912-345-678" }, []],
      [
        "hash-shaped value in an ordinary field",
        { note: MOBILE_RUN_SHA12 },
        [],
      ],
      ["bare mobile under *_sha256", { receipt_sha256: SYNTHETIC_MOBILE }, []],
      [
        "12 hex characters under *_sha256",
        { receipt_sha256: MOBILE_RUN_SHA12 },
        [],
      ],
      [
        "12 hex characters under candidateSha",
        { candidateSha: MOBILE_RUN_SHA12 },
        [],
      ],
      [
        "unprefixed digest under referenceTokenHash",
        { referenceTokenHash: MOBILE_RUN_SHA256 },
        [],
      ],
      ...[
        SYNTHETIC_MOBILE,
        "0912-345-678",
        `a${SYNTHETIC_MOBILE}`,
        `${MOBILE_RUN_SHA12}c`,
        MOBILE_RUN_SHA12.toUpperCase(),
        `g${SYNTHETIC_MOBILE}b`,
        ` ${MOBILE_RUN_SHA12}`,
      ].map((value): [string, Record<string, unknown>, string[]] => [
        `non-digest value under *_sha12 (${JSON.stringify(value)})`,
        { providerCaptureRef_sha12: value },
        ["invalid_digest12_field"],
      ]),
      [
        "non-digest item in a *_sha12 list",
        { bindCardId_sha12: [MOBILE_RUN_SHA12, SYNTHETIC_MOBILE] },
        // A list is never a valid *_sha12 value, so the list and the bad item are both
        // reported. The valid first item adds no phone finding.
        ["invalid_digest12_field", "invalid_digest12_field"],
      ],
    ];

    it.each(blockedFields)(
      "still rejects %s",
      (_label, fields, formatKinds) => {
        const expectedDirect = [...formatKinds, "raw_pii_identifier"];
        expect(kindsOf(fields)).toEqual(expectedDirect);
        expect(kindsOf({ steps: [{ outcome: fields }] })).toEqual(
          expectedDirect,
        );

        // forbidden_secret_field comes from the parsed field, raw_pii_identifier from the outer text.
        for (const content of [fields, { steps: [{ outcome: fields }] }]) {
          const findings = scanDeidentifiedPayloadForLeaks({
            note: JSON.stringify(content),
          });
          expect(findings.map((f) => f.kind)).toEqual([
            "forbidden_secret_field",
            "raw_pii_identifier",
          ]);
          expect(JSON.stringify(findings)).not.toContain(SYNTHETIC_MOBILE);
        }
      },
    );

    it("still rejects a phone-shaped run in a field name and a real leak next to a valid hash", () => {
      expect(kindsOf({ [MOBILE_RUN_SHA12]: true })).toEqual([
        "raw_pii_identifier",
      ]);
      const mixed = {
        providerCaptureRef_sha12: MOBILE_RUN_SHA12,
        note: SYNTHETIC_MOBILE,
      };
      expect(kindsOf(mixed)).toEqual(["raw_pii_identifier"]);
      expect(kindsOf({ note: JSON.stringify(mixed) })).toEqual([
        "forbidden_secret_field",
        "raw_pii_identifier",
      ]);
    });

    it("applies the same decision to the full evidence report", () => {
      const evaluateWith = (environment: Record<string, unknown>) => {
        const bundle = buildSyntheticBundle();
        bundle.scenarios[0]!.environment = environment;
        return evaluateSrLiveFinanceEvidence(bundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
      };

      const accepted = evaluateWith({ phone_sha12: MOBILE_RUN_SHA12 });
      expect(accepted.rejectionCodes).not.toContain(
        "deidentification_leak_detected",
      );
      expect(accepted.offlineCorrelationPassed).toBe(true);

      for (const environment of [
        { note: SYNTHETIC_MOBILE },
        { phone_sha12: SYNTHETIC_MOBILE },
      ]) {
        const rejected = evaluateWith(environment);
        expect(rejected.rejectionCodes).toContain(
          "deidentification_leak_detected",
        );
        expect(rejected.offlineCorrelationPassed).toBe(false);
        expect(JSON.stringify(rejected)).not.toContain(SYNTHETIC_MOBILE);
      }
    });
  });

  describe("PAX-PAYMENT-CORE-20261009-DEV-7: 5100088, 10100252, contradictory decline fields & 10300066 readback", () => {
    const makeDeclineCall = (
      mtn: string,
      rtnCode: number,
      rtnMsg: string,
    ): Record<string, unknown> => ({
      step: "08_capture_with_card_id",
      endpoint: "/Merchant/CreatePaymentWithCardID",
      host: new URL(ECPAY_STAGE_BASE_URL).host,
      startedAt: "2026-12-13T00:00:00.000Z",
      durationMs: 10,
      httpStatus: 200,
      transCode: 1,
      transMsg: "Success!",
      rtnCode,
      rtnMsg,
      responseVerified: true,
      fields: {
        merchantTradeNo_sha12: mtn,
        totalAmount: "85",
      },
      error: null,
    });

    it("requires /40262 auto-unbound codes (5100088, 10100251, 10100255, 10100256) -> invalid_method and decline codes (10100252, 10100254, 10100248) -> card_declined consistently", () => {
      for (const [rtnCode, rtnMsg, rightErr, wrongErr] of [
        [
          5100088,
          "The BindCard does not exist.",
          "invalid_method",
          "card_declined",
        ],
        [
          10100251,
          "卡片已失效，系統已自動解綁，請客戶重新綁卡後再交易",
          "invalid_method",
          "card_declined",
        ],
        [
          10100255,
          "卡片已失效，系統已自動解綁，請客戶重新綁卡後再交易",
          "invalid_method",
          "card_declined",
        ],
        [
          10100256,
          "卡片已失效，系統已自動解綁，請客戶重新綁卡後再交易",
          "invalid_method",
          "card_declined",
        ],
        [10100252, "額度不足", "card_declined", "invalid_method"],
        [
          10100254,
          "請聯繫發卡行確認交易限制",
          "card_declined",
          "invalid_method",
        ],
        [
          10100248,
          "請客戶聯繫發卡行確認原因",
          "card_declined",
          "invalid_method",
        ],
      ] as const) {
        const okBundle = buildSyntheticBundle();
        const okDeclined = okBundle.scenarios[1]!;
        okDeclined.paymentOutcome.errorCode = rightErr;
        okDeclined.paymentOutcome.tradeNo_sha12 = null;
        okDeclined.calls = [
          makeDeclineCall(
            okDeclined.paymentOutcome.merchantTradeNo_sha12!,
            rtnCode,
            rtnMsg,
          ),
        ];
        const okReport = evaluateSrLiveFinanceEvidence(okBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(okReport.offlineCorrelationPassed).toBe(true);
        expect(okReport.liveAcceptancePassed).toBe(false);

        const badBundle = structuredClone(okBundle);
        badBundle.scenarios[1]!.paymentOutcome.errorCode = wrongErr;
        const badReport = evaluateSrLiveFinanceEvidence(badBundle, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        });
        expect(badReport.offlineCorrelationPassed).toBe(false);
        expect(badReport.rejectionCodes).toContain("pax_source_call_mismatch");
      }
    });

    it("rejects contradictory decline.ledgerErrorCode, decline.providerRtnCode, and step-08 ledgerErrorCode", () => {
      const base = () => {
        const b = buildSyntheticBundle();
        const d = b.scenarios[1]!;
        d.paymentOutcome.errorCode = "invalid_method";
        d.paymentOutcome.tradeNo_sha12 = null;
        d.calls = [
          makeDeclineCall(
            d.paymentOutcome.merchantTradeNo_sha12!,
            5100088,
            "The BindCard does not exist.",
          ),
        ];
        d.steps = [
          {
            name: "08_capture_with_card_id",
            status: "failed",
            startedAt: "2026-12-13T00:00:00.000Z",
            finishedAt: "2026-12-13T00:00:01.000Z",
            outcome: {
              orderId: d.productOrder.orderId,
              paymentId: d.productOrder.paymentId,
              status: "manual_recovery",
              amountMinor: 8500,
              amountTwd: 85,
              attemptCount: 1,
              need3D: 0,
              merchantTradeNo_sha12: d.paymentOutcome.merchantTradeNo_sha12,
              tradeNo_sha12: null,
              providerCaptureRef_sha12: null,
              ledgerErrorCode: "invalid_method",
            },
            error: "capture_failed:invalid_method",
          },
        ];
        (d as unknown as Record<string, unknown>).decline = {
          providerRtnCode: 5100088,
          ledgerErrorCode: "invalid_method",
        };
        return b;
      };

      expect(
        evaluateSrLiveFinanceEvidence(base(), {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      const badDeclineErr = base();
      (
        (badDeclineErr.scenarios[1] as unknown as Record<string, unknown>)
          .decline as Record<string, unknown>
      ).ledgerErrorCode = "card_declined";
      expect(
        evaluateSrLiveFinanceEvidence(badDeclineErr, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("pax_source_call_mismatch");

      const badDeclineCode = base();
      (
        (badDeclineCode.scenarios[1] as unknown as Record<string, unknown>)
          .decline as Record<string, unknown>
      ).providerRtnCode = 10100252;
      expect(
        evaluateSrLiveFinanceEvidence(badDeclineCode, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("pax_source_call_mismatch");

      const badStepErr = base();
      (
        badStepErr.scenarios[1]!.steps![0]!.outcome as Record<string, unknown>
      ).ledgerErrorCode = "card_declined";
      expect(
        evaluateSrLiveFinanceEvidence(badStepErr, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("pax_source_step_mismatch");
    });

    it("accepts 10300066 readCapture only as unresolved_readback_pending and rejects terminal claims", () => {
      const makeReadback10300066 = (
        b: SrLiveFinanceEvidenceBundle,
      ): Record<string, unknown>[] => {
        const t = b.scenarios[2]!;
        return [
          {
            step: "08_capture_with_card_id",
            endpoint: "/Merchant/CreatePaymentWithCardID",
            host: new URL(ECPAY_STAGE_BASE_URL).host,
            startedAt: "2026-12-13T00:00:00.000Z",
            durationMs: 10,
            httpStatus: 200,
            transCode: 1,
            transMsg: "Success!",
            rtnCode: 10300066,
            rtnMsg: "交易結果待確認",
            responseVerified: true,
            fields: {
              merchantTradeNo_sha12: t.paymentOutcome.merchantTradeNo_sha12,
              totalAmount: "85",
            },
            error: null,
          },
          {
            step: "08_capture_with_card_id",
            endpoint: "/1.0.0/Cashier/QueryTrade",
            host: new URL(ECPAY_STAGE_PAYMENT_BASE_URL).host,
            startedAt: "2026-12-13T00:00:01.000Z",
            durationMs: 10,
            httpStatus: 200,
            transCode: 1,
            transMsg: "Success!",
            rtnCode: 10300066,
            rtnMsg: "交易結果待確認",
            responseVerified: true,
            fields: {
              merchantTradeNo_sha12: t.paymentOutcome.merchantTradeNo_sha12,
              totalAmount: "85",
            },
            error: null,
          },
        ];
      };

      const pendingOk = buildSyntheticBundle();
      pendingOk.scenarios[2]!.paymentOutcome.status = "pending";
      pendingOk.scenarios[2]!.paymentOutcome.readbackCount = 1;
      pendingOk.scenarios[2]!.calls = makeReadback10300066(pendingOk);
      expect(
        evaluateSrLiveFinanceEvidence(pendingOk, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).offlineCorrelationPassed,
      ).toBe(true);

      const claimedFailed = buildSyntheticBundle();
      const tf = claimedFailed.scenarios[2]!;
      tf.timeoutResolution = "resolved_failed_via_readback";
      tf.paymentOutcome.status = "failed";
      tf.paymentOutcome.errorCode = "card_declined";
      tf.paymentOutcome.readbackCount = 1;
      tf.paymentOutcome.nextOperation = null;
      tf.paymentOutcome.tradeNo_sha12 = null;
      tf.dualLedger.chargeRecord.status = "manual_recovery";
      tf.dualLedger.chargeRecord.idempotencyOutcome = "failed";
      tf.dualLedger.billingPayment.status = "manual_recovery";
      tf.calls = makeReadback10300066(claimedFailed);
      expect(
        evaluateSrLiveFinanceEvidence(claimedFailed, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("pax_source_call_mismatch");

      const claimedCaptured = buildSyntheticBundle();
      const tc = claimedCaptured.scenarios[2]!;
      tc.timeoutResolution = "resolved_captured_via_readback";
      tc.paymentOutcome.status = "completed";
      tc.paymentOutcome.errorCode = null;
      tc.paymentOutcome.readbackCount = 1;
      tc.paymentOutcome.nextOperation = null;
      tc.paymentOutcome.tradeNo_sha12 = syntheticDigest12("dev7-10300066-cap");
      tc.paymentOutcome.providerCaptureRef_sha12 = syntheticDigest12(
        "dev7-10300066-cap-ref",
      );
      tc.dualLedger.chargeRecord.status = "captured";
      tc.dualLedger.chargeRecord.idempotencyOutcome = "completed";
      tc.dualLedger.chargeRecord.providerCaptureRef_sha12 =
        tc.paymentOutcome.providerCaptureRef_sha12;
      tc.dualLedger.billingPayment.status = "captured";
      tc.dualLedger.billingPayment.providerPaymentRef_sha12 =
        tc.paymentOutcome.providerCaptureRef_sha12;
      tc.dualLedger.electronicReceipt.verified = true;
      tc.dualLedger.electronicReceipt.receiptHtmlContainsMaskedCard = true;
      tc.dualLedger.electronicReceipt.receiptPdfMagicHeader = "%PDF-1.7";
      tc.calls = makeReadback10300066(claimedCaptured);
      expect(
        evaluateSrLiveFinanceEvidence(claimedCaptured, {
          expectedCandidateSha: CURRENT_CANDIDATE_SHA,
        }).rejectionCodes,
      ).toContain("pax_source_call_mismatch");
    });
  });
});
