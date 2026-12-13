import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type {
  PartnerChannelEntryRecord,
  PartnerEligibilityIntegrationContractRecord,
} from "@drts/contracts";

import type { BootstrapRequestIdentity } from "../../../../apps/api/src/common/auth";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import type { BillingSettlementRepository } from "../../../../apps/api/src/modules/billing-settlement/billing-settlement.repository";
import { BillingSettlementService } from "../../../../apps/api/src/modules/billing-settlement/billing-settlement.service";
import { PlatformManualPaymentRecoveryPort } from "../../../../apps/api/src/modules/billing-settlement/payment-recovery.port";
import {
  BANK_CARD_INLINE_ELIGIBILITY_ADAPTER_CODE,
  BankCardInlineEligibilityAdapter,
} from "../../../../apps/api/src/modules/tenant-partner/bank-card-inline-eligibility.adapter";
import {
  REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE,
  ReferenceTokenEligibilityAdapter,
} from "../../../../apps/api/src/modules/tenant-partner/reference-token-eligibility.adapter";
import {
  PAX_PSP_STAGE_RECEIPT_SCHEMA,
  SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
  SR_LIVE_FINANCE_PARENT_TASK_ID,
  SR_LIVE_FINANCE_REQUIRED_ACCEPTANCE_KEYS,
  classifyErpReconciliationEvidence,
  classifyIssuerEligibilityEvidence,
  classifyPaymentRecoveryEvidence,
  classifyRefundEvidence,
  evaluateSrLiveFinanceEvidence,
  scanDeidentifiedPayloadForLeaks,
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

function syntheticDigest12(label: string): string {
  return createHash("sha256").update(label, "utf8").digest("hex").slice(0, 12);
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

  if (scenario === "declined") {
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
        errorCode: "card_declined",
        providerCaptureRef_sha12: null,
        merchantTradeNo_sha12: syntheticDigest12(`mtn:${orderId}`),
        tradeNo_sha12: syntheticDigest12(`trade:${orderId}`),
        attemptCount: 1,
        readbackCount: 0,
        nextOperation: null,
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
          idempotencyOutcome: "failed",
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
        merchantTradeNo_sha12: syntheticDigest12(`mtn:${orderId}`),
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
      merchantTradeNo_sha12: syntheticDigest12(`mtn:${orderId}`),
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
) {
  const payment = {
    paymentId: PRIMARY_PAYMENT_ID,
    orderId: PRIMARY_ORDER_ID,
    tripId: null,
    providerPaymentRef: null,
    status: "failed" as const,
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
    isEnabled: () => true,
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
          merchantTradeNo_sha12: syntheticDigest12(`mtn:${orderId}`),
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
          httpStatus: 200,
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
      expect(report.gates.authorized_financial_sandbox.satisfied).toBe(true);
      expect(report.gates.live_candidate_sha.satisfied).toBe(true);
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
});
