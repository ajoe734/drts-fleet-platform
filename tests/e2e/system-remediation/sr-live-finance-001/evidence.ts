/**
 * SR-LIVE-FINANCE-001-DEV — Pure offline, zero-I/O, fail-closed validator and
 * classifier for de-identified financial sandbox receipts, same-version/same-order
 * correlation, missing-evidence rejections, and distinction between demo/manual
 * paths and real issuer/payment-recovery/ERP receipts.
 *
 * Linked parent gate: `SR-LIVE-FINANCE-001` (retains all external live execution
 * and acceptance keys: `authorized_financial_sandbox`, `issuer_eligibility_receipts`,
 * `payment_recovery_reconciliation`, `live_candidate_sha`).
 */
import type {
  PartnerEligibilityDecisionSource,
  PartnerEligibilityStatus,
  PassengerPaymentStatus,
  ReconciliationIssueStatus,
  ReconciliationIssueType,
} from "@drts/contracts";
import {
  PARTNER_ELIGIBILITY_DECISION_SOURCES,
  PARTNER_ELIGIBILITY_STATUSES,
} from "@drts/contracts";
import {
  PAYMENT_RECOVERY_ACTIONS,
  type PaymentRecoveryAction,
} from "../../../../apps/api/src/modules/billing-settlement/payment-recovery.port";
import type { MoneyResult } from "../../../../apps/api/src/modules/passenger-app/payment/payment-provider.port";
import { BANK_CARD_INLINE_ELIGIBILITY_ADAPTER_CODE } from "../../../../apps/api/src/modules/tenant-partner/bank-card-inline-eligibility.adapter";
import { REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE } from "../../../../apps/api/src/modules/tenant-partner/reference-token-eligibility.adapter";
import { EVIDENCE_SCHEMA } from "../../pax-psp-sandbox/evidence";

export const SR_LIVE_FINANCE_PARENT_TASK_ID = "SR-LIVE-FINANCE-001" as const;
export const SR_LIVE_FINANCE_DEV_TASK_ID = "SR-LIVE-FINANCE-001-DEV" as const;
export const SR_LIVE_FINANCE_EVIDENCE_SCHEMA =
  "sr-live-finance-001-evidence/v1" as const;
export const PAX_PSP_STAGE_RECEIPT_SCHEMA = EVIDENCE_SCHEMA;

export const SR_LIVE_FINANCE_REQUIRED_ACCEPTANCE_KEYS = [
  "authorized_financial_sandbox",
  "issuer_eligibility_receipts",
  "payment_recovery_reconciliation",
  "live_candidate_sha",
] as const;

export const SR_LIVE_FINANCE_PAYMENT_SCENARIOS = [
  "success",
  "declined",
  "timeout",
  "duplicate_callback",
] as const;

export const DEMO_ONLY_ISSUER_ADAPTER_CODES = [
  BANK_CARD_INLINE_ELIGIBILITY_ADAPTER_CODE,
  REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE,
] as const;

export const ISSUER_UNCONFIGURED_REASON_CODES = [
  "BANK_CARD_ISSUER_INTEGRATION_NOT_CONFIGURED",
  "REFERENCE_ISSUER_INTEGRATION_NOT_CONFIGURED",
] as const;

export const MANUAL_ONLY_PAYMENT_RECOVERY_ADAPTERS = [
  "PlatformManualPaymentRecoveryPort",
  "PassengerCoreManualPaymentRecoveryPort",
  "UnavailablePaymentRecoveryPort",
] as const;

export const FULL_COMMIT_SHA_REGEX = /^[0-9a-f]{40}$/;
export const DIGEST12_REGEX = /^[0-9a-f]{12}$/;
export const SHA256_PREF_REGEX = /^sha256:[0-9a-f]{64}$/;

export type SrLiveFinanceRequiredAcceptanceKey =
  (typeof SR_LIVE_FINANCE_REQUIRED_ACCEPTANCE_KEYS)[number];

export type SrLiveFinancePaymentScenario =
  (typeof SR_LIVE_FINANCE_PAYMENT_SCENARIOS)[number];

export type SrLiveFinanceEvidenceOrigin =
  | "live_sandbox_run"
  | "synthetic_offline_fixture";

export type LeakKind =
  | "raw_card_pan"
  | "forbidden_secret_field"
  | "bearer_or_private_key"
  | "raw_pii_identifier"
  | "invalid_digest12_field";

export interface LeakFinding {
  path: string;
  kind: LeakKind;
}

export interface SandboxAuthorizationEvidence {
  authorized: boolean;
  isolatedSandbox: boolean;
  productionMoneyForbidden: boolean;
  environmentMode: "sandbox" | "stage" | "production" | "local" | "unknown";
  serverType?: "Stage" | "Prod" | null | undefined;
  sandboxFlag?: boolean | null | undefined;
  provider: string;
  authorizationRef: string | null;
  authorizationSource?:
    | "explicit_grant"
    | "timeout_fallback"
    | "unverified"
    | null
    | undefined;
  candidateSha: string;
  runUrl: string | null;
  runId: string | null;
  isSynthetic?: boolean | undefined;
}

export interface CallbackDeliveryEvidence {
  mode:
    | "public_server_to_server_callback"
    | "runner_intercepted_browser_order_result_forwarded_to_mounted_controller"
    | "fabricated"
    | "unknown";
  fabricatedCallbackUsed: boolean;
  verifiedByProductController: boolean;
  forwardedControllerHttpStatus: number | null;
  diagDecryptOk: boolean;
  diagMerchantIdMatches: boolean;
  merchantMemberIdMatches: boolean;
  replayCount: number;
  bindingCallbackReplayIdempotent: boolean;
  pspTokensRowCountAfterReplay: number;
  captureReplayZeroExtraPspCalls: boolean;
}

export interface ProductOrderCorrelationEvidence {
  orderId: string;
  paymentId: string;
  paymentMethodId: string;
  cardLast4: string;
  currency: "TWD";
  amountMinor: number;
  amountTwd?: number | null | undefined;
  captureIdempotencyKey: string;
}

export interface DualLedgerEvidence {
  chargeRecord: {
    orderId: string;
    paymentId: string;
    status: PassengerPaymentStatus;
    amountMinor: number;
    providerCaptureRef_sha12: string | null;
    rowCount: number;
    idempotencyKey: string;
    idempotencyOutcome: "pending" | "unknown" | "completed" | "failed";
  };
  billingPayment: {
    orderId: string;
    paymentId: string;
    status: PassengerPaymentStatus;
    amountMinor: number;
    providerPaymentRef_sha12: string | null;
    rowCount: number;
  };
  electronicReceipt: {
    verified: boolean;
    orderId: string;
    receiptHtmlContainsMaskedCard?: boolean | undefined;
    receiptPdfMagicHeader?: string | null | undefined;
  };
}

export interface PaymentScenarioReceipt {
  schema: typeof EVIDENCE_SCHEMA | typeof SR_LIVE_FINANCE_EVIDENCE_SCHEMA;
  candidateSha: string;
  scenario: SrLiveFinancePaymentScenario;
  timeoutResolution?:
    | "unresolved_readback_pending"
    | "resolved_captured_via_readback"
    | "resolved_failed_via_readback"
    | null
    | undefined;
  productOrder: ProductOrderCorrelationEvidence;
  callbackDelivery: CallbackDeliveryEvidence;
  paymentOutcome: {
    status: MoneyResult["status"];
    errorCode:
      | "card_declined"
      | "unavailable"
      | "invalid_method"
      | "unknown"
      | null;
    providerCaptureRef_sha12: string | null;
    merchantTradeNo_sha12: string | null;
    tradeNo_sha12: string | null;
    attemptCount: number;
    readbackCount: number;
    nextOperation: "capture" | "readback" | null;
  };
  dualLedger: DualLedgerEvidence;
  isSynthetic?: boolean | undefined;
}

export interface IssuerEligibilityEvidence {
  candidateSha: string;
  orderId: string;
  adapterCode: string;
  verificationStatus: PartnerEligibilityStatus;
  decisionSource: PartnerEligibilityDecisionSource;
  verificationReasonCode: string;
  issuerAuthorizationRef_sha12: string | null;
  referenceTokenHash: string | null;
  upstreamHttpStatus: number | null;
  issuerVendorContractStatus: "undefined_in_repo" | "contracted_and_verified";
  liveUpstreamConfirmed: boolean;
  isSynthetic?: boolean | undefined;
}

export interface PaymentRecoveryEvidence {
  candidateSha: string;
  orderId: string;
  paymentId: string;
  action: PaymentRecoveryAction;
  idempotencyKey: string;
  providerAdapterName: string;
  pspContractProvisioned: boolean;
  httpStatus: number;
  resultStatus: "accepted" | "completed" | "rejected";
  errorCode: string | null;
  resultingLedgerStatus: PassengerPaymentStatus | null;
  providerCaptureRef_sha12: string | null;
  idempotentReplayVerified: boolean;
  isSynthetic?: boolean | undefined;
}

export interface RefundRecordEvidence {
  candidateSha: string;
  orderId: string;
  paymentId: string;
  controllerEndpoint: string;
  refundIdempotencyKey: string;
  controllerHttpStatus: number | null;
  refundReplayHttpStatus: number | null;
  dbChargeStatusAfterRefund: PassengerPaymentStatus | null;
  dbBillingStatusAfterRefund: PassengerPaymentStatus | null;
  dbRefundJournalOutcome: "unknown" | "completed" | "failed" | null;
  providerRefundRef_sha12: string | null;
  errorCode: string | null;
  classification:
    | "stage_refund_succeeded_via_product_controller"
    | "stage_refund_not_supported_or_unconfirmed_in_stage"
    | "not_attempted";
  isSynthetic?: boolean | undefined;
}

export interface ErpReconciliationEvidence {
  kind:
    | "missing"
    | "internal_c074_reconciliation_issue"
    | "external_erp_receipt";
  candidateSha: string | null;
  orderId: string | null;
  erpContractStatus: "undefined_in_repo" | "contracted_and_verified";
  internalIssueId?: string | null | undefined;
  internalIssueType?: ReconciliationIssueType | null | undefined;
  internalIssueStatus?: ReconciliationIssueStatus | null | undefined;
  erpSystemContractRef?: string | null | undefined;
  reconciliationReceiptRef_sha12?: string | null | undefined;
  ledgerConsistent?: boolean | undefined;
  isSynthetic?: boolean | undefined;
}

export interface SrLiveFinanceEvidenceBundle {
  schema: typeof SR_LIVE_FINANCE_EVIDENCE_SCHEMA;
  parentTaskId: typeof SR_LIVE_FINANCE_PARENT_TASK_ID;
  candidateSha: string;
  evidenceOrigin: SrLiveFinanceEvidenceOrigin;
  sandboxAuthorization: SandboxAuthorizationEvidence | null;
  scenarios: readonly PaymentScenarioReceipt[];
  issuerEligibility: IssuerEligibilityEvidence | null;
  paymentRecovery: PaymentRecoveryEvidence | null;
  refundRecord: RefundRecordEvidence | null;
  erpReconciliation: ErpReconciliationEvidence | null;
}

export interface ValidationOutcome {
  valid: boolean;
  rejectionCodes: string[];
  missingEvidence: string[];
}

export type IssuerClassificationCategory =
  | "missing_issuer_contract_or_evidence"
  | "demo_heuristic"
  | "strict_mode_unconfigured_fail_closed"
  | "rejected_invalid_issuer_receipt"
  | "real_issuer_sandbox_receipt";

export interface IssuerClassificationResult {
  category: IssuerClassificationCategory;
  canSatisfyLiveGate: boolean;
  rejectionCodes: string[];
  missingEvidence: string[];
}

export type PaymentRecoveryClassificationCategory =
  | "missing_payment_recovery_evidence"
  | "unprovisioned_retry_capture_denial"
  | "internal_manual_recovery_handoff"
  | "rejected_fabricated_retry_capture"
  | "external_retry_capture_receipt";

export interface PaymentRecoveryClassificationResult {
  category: PaymentRecoveryClassificationCategory;
  canSatisfyLiveRetryCapture: boolean;
  rejectionCodes: string[];
  missingEvidence: string[];
}

export type RefundClassificationCategory =
  | "not_recorded"
  | "stage_refund_receipt_recorded"
  | "stage_refund_unconfirmed_or_unsupported"
  | "rejected_invalid_refund_receipt";

export interface RefundClassificationResult {
  category: RefundClassificationCategory;
  canSubstituteForRetryCapture: false;
  canSubstituteForIssuerEligibility: false;
  canSubstituteForErpReconciliation: false;
  rejectionCodes: string[];
  missingEvidence: string[];
}

export type ErpClassificationCategory =
  | "missing_erp_contract_or_receipt"
  | "internal_reconciliation_issue_only"
  | "rejected_invalid_erp_receipt"
  | "external_erp_reconciliation_receipt";

export interface ErpClassificationResult {
  category: ErpClassificationCategory;
  canSatisfyLiveErpGate: boolean;
  rejectionCodes: string[];
  missingEvidence: string[];
}

export interface GateEvaluation {
  key: SrLiveFinanceRequiredAcceptanceKey;
  satisfied: boolean;
  status: "satisfied" | "missing_evidence" | "rejected";
  reasons: string[];
}

export interface SrLiveFinanceEvaluationReport {
  parentTaskId: typeof SR_LIVE_FINANCE_PARENT_TASK_ID;
  devTaskId: typeof SR_LIVE_FINANCE_DEV_TASK_ID;
  expectedCandidateSha: string;
  isSynthetic: boolean;
  offlineCorrelationPassed: boolean;
  liveAcceptancePassed: boolean;
  leakFindings: LeakFinding[];
  rejectionCodes: string[];
  missingEvidence: string[];
  scenarioResults: Record<
    SrLiveFinancePaymentScenario,
    { present: boolean; valid: boolean; rejectionCodes: string[] }
  >;
  issuerClassification: IssuerClassificationResult;
  paymentRecoveryClassification: PaymentRecoveryClassificationResult;
  refundClassification: RefundClassificationResult;
  erpClassification: ErpClassificationResult;
  gates: Record<SrLiveFinanceRequiredAcceptanceKey, GateEvaluation>;
}

const FORBIDDEN_RAW_SECRET_KEYS = new Set([
  "hashkey",
  "hashiv",
  "merchantid",
  "bindcardid",
  "tradeno",
  "merchanttradeno",
  "merchantmemberid",
  "paytoken",
  "merchanttoken",
  "tokenenvelope",
  "referencetoken",
  "providercaptureref",
  "provider_capture_ref",
  "providerrefundref",
  "provider_refund_ref",
  "clientsecret",
  "privatekey",
  "apikey",
  "password",
  "authorization",
]);

const ALLOWED_NON_PAN_ID_KEYS = new Set([
  "candidateSha",
  "runId",
  "jobId",
  "artifactId",
  "referenceTokenHash",
]);

const NON_REAL_PROVIDERS = new Set([
  "fake",
  "mock",
  "stub",
  "sim",
  "simulator",
  "unconfigured",
  "test_double",
  "in_memory",
]);

const PLACEHOLDER_REFS = new Set([
  "",
  "tbd",
  "todo",
  "placeholder",
  "none",
  "n/a",
  "na",
  "fake",
  "mock",
  "stub",
  "dummy",
  "synthetic",
]);

const SYNTHETIC_MARKER_REGEX =
  /\b(synthetic|fixture|mock|stub|fake|dry_run|offline_only|not_real)\b/i;

const UUID_REGEX =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const PAN_DIGIT_RUN_REGEX = /(?<!\d)(?:\d[ -]?){13,19}(?!\d)/;
const BEARER_OR_KEY_REGEX =
  /(?:\bBearer\s+[A-Za-z0-9._-]{8,}|-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----)/i;
const TW_NATIONAL_ID_REGEX = /(?<![A-Za-z0-9])[A-Z][12]\d{8}(?![A-Za-z0-9])/;
const TW_MOBILE_REGEX = /(?<!\d)09\d{2}[- ]?\d{3}[- ]?\d{3}(?!\d)/;
const NON_EXAMPLE_EMAIL_REGEX =
  /[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/i;

function dedupe(items: readonly string[]): string[] {
  return [...new Set(items)];
}

export function isValidFullSha(value: unknown): value is string {
  return typeof value === "string" && FULL_COMMIT_SHA_REGEX.test(value);
}

export function isValidDigest12(value: unknown): value is string {
  return typeof value === "string" && DIGEST12_REGEX.test(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function normalizeKey(key: string): string {
  return key.toLowerCase();
}

function isAllowedDigestOrHashKey(key: string): boolean {
  return (
    ALLOWED_NON_PAN_ID_KEYS.has(key) ||
    key.endsWith("_sha12") ||
    key.endsWith("_sha256")
  );
}

/**
 * Recursively scans a de-identified evidence payload for raw PANs, secret
 * fields, bearer/private keys, raw PII identifiers, and malformed `*_sha12`
 * fields. Never echoes raw matched values in findings.
 */
export function scanDeidentifiedPayloadForLeaks(
  payload: unknown,
): LeakFinding[] {
  const findings: LeakFinding[] = [];
  const visited = new WeakSet<object>();

  function visit(
    value: unknown,
    currentPath: string,
    keyName: string | null,
  ): void {
    if (value === null || value === undefined) {
      return;
    }

    if (typeof value === "string") {
      if (keyName && keyName.endsWith("_sha12") && !isValidDigest12(value)) {
        findings.push({ path: currentPath, kind: "invalid_digest12_field" });
      }
      if (BEARER_OR_KEY_REGEX.test(value)) {
        findings.push({ path: currentPath, kind: "bearer_or_private_key" });
      }
      const valueWithoutUuids = value.replace(UUID_REGEX, " ");
      if (
        (!keyName || !isAllowedDigestOrHashKey(keyName)) &&
        PAN_DIGIT_RUN_REGEX.test(valueWithoutUuids)
      ) {
        findings.push({ path: currentPath, kind: "raw_card_pan" });
      }
      if (
        TW_NATIONAL_ID_REGEX.test(valueWithoutUuids) ||
        TW_MOBILE_REGEX.test(valueWithoutUuids) ||
        NON_EXAMPLE_EMAIL_REGEX.test(value)
      ) {
        findings.push({ path: currentPath, kind: "raw_pii_identifier" });
      }
      return;
    }

    if (typeof value !== "object") {
      return;
    }

    if (visited.has(value)) {
      return;
    }
    visited.add(value);

    if (Array.isArray(value)) {
      for (let idx = 0; idx < value.length; idx += 1) {
        visit(value[idx], `${currentPath}[${idx}]`, keyName);
      }
      return;
    }

    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const childPath = `${currentPath}.${k}`;
      const normalized = normalizeKey(k);

      if (
        FORBIDDEN_RAW_SECRET_KEYS.has(normalized) &&
        v !== null &&
        v !== undefined &&
        v !== ""
      ) {
        findings.push({ path: childPath, kind: "forbidden_secret_field" });
      }

      if (
        k.endsWith("_sha12") &&
        v !== null &&
        v !== undefined &&
        !isValidDigest12(v)
      ) {
        findings.push({ path: childPath, kind: "invalid_digest12_field" });
        continue;
      }

      visit(v, childPath, k);
    }
  }

  visit(payload, "root", null);
  return findings;
}

function hasLocalOrUnverifiedRunUrl(
  runUrl: string | null | undefined,
): boolean {
  if (!isNonEmptyString(runUrl)) {
    return true;
  }
  const trimmed = runUrl.trim().toLowerCase();
  if (!trimmed.startsWith("https://")) {
    return true;
  }
  return (
    trimmed.includes("localhost") ||
    trimmed.includes("127.0.0.1") ||
    trimmed.includes("0.0.0.0") ||
    trimmed.includes(".invalid")
  );
}

/**
 * Detects any synthetic/offline fixture indicators anywhere in the bundle.
 * Legitimate sandbox/Stage terms (`"sandbox"`, `"Stage"`, `"ecpay"`,
 * `"pax-psp-sandbox"`) are explicitly allowed without triggering false positives.
 */
export function detectSyntheticIndicators(
  bundle: SrLiveFinanceEvidenceBundle,
): boolean {
  if (bundle.evidenceOrigin !== "live_sandbox_run") {
    return true;
  }
  if (bundle.sandboxAuthorization?.isSynthetic === true) {
    return true;
  }
  if (bundle.scenarios.some((s) => s.isSynthetic === true)) {
    return true;
  }
  if (
    bundle.issuerEligibility?.isSynthetic === true ||
    bundle.paymentRecovery?.isSynthetic === true ||
    bundle.refundRecord?.isSynthetic === true ||
    bundle.erpReconciliation?.isSynthetic === true
  ) {
    return true;
  }
  const auth = bundle.sandboxAuthorization;
  if (auth) {
    if (hasLocalOrUnverifiedRunUrl(auth.runUrl)) {
      return true;
    }
    if (
      SYNTHETIC_MARKER_REGEX.test(auth.provider) ||
      (auth.authorizationRef !== null &&
        SYNTHETIC_MARKER_REGEX.test(auth.authorizationRef))
    ) {
      return true;
    }
  }
  return false;
}

export function validateSandboxAuthorization(
  auth: SandboxAuthorizationEvidence | null,
  expectedCandidateSha: string,
  evidenceOrigin: SrLiveFinanceEvidenceOrigin,
): ValidationOutcome {
  const rejectionCodes: string[] = [];
  const missingEvidence: string[] = [];

  if (!auth) {
    missingEvidence.push("missing_sandbox_authorization");
    return { valid: false, rejectionCodes, missingEvidence };
  }

  if (auth.authorizationSource === "timeout_fallback") {
    rejectionCodes.push("timeout_cannot_substitute_authorization");
  }
  if (!auth.authorized) {
    rejectionCodes.push("sandbox_not_authorized");
  }
  if (!auth.isolatedSandbox || !auth.productionMoneyForbidden) {
    rejectionCodes.push("sandbox_isolation_required");
  }
  if (
    auth.environmentMode === "production" ||
    auth.environmentMode === "local" ||
    auth.environmentMode === "unknown" ||
    auth.serverType === "Prod" ||
    auth.sandboxFlag === false
  ) {
    rejectionCodes.push("production_or_non_isolated_environment_rejected");
  }
  if (
    !isNonEmptyString(auth.provider) ||
    NON_REAL_PROVIDERS.has(auth.provider.trim().toLowerCase())
  ) {
    rejectionCodes.push("non_real_payment_provider_rejected");
  }
  if (
    !isNonEmptyString(auth.authorizationRef) ||
    PLACEHOLDER_REFS.has(auth.authorizationRef.trim().toLowerCase())
  ) {
    rejectionCodes.push("missing_authorization_ref");
  }
  if (
    !isValidFullSha(auth.candidateSha) ||
    auth.candidateSha !== expectedCandidateSha
  ) {
    rejectionCodes.push("cross_version_candidate_sha_mismatch");
  }
  if (
    evidenceOrigin === "live_sandbox_run" &&
    (hasLocalOrUnverifiedRunUrl(auth.runUrl) || !isNonEmptyString(auth.runId))
  ) {
    missingEvidence.push("missing_traceable_run_provenance");
  }

  return {
    valid: rejectionCodes.length === 0 && missingEvidence.length === 0,
    rejectionCodes: dedupe(rejectionCodes),
    missingEvidence: dedupe(missingEvidence),
  };
}

export function validatePaymentScenarioReceipt(
  receipt: PaymentScenarioReceipt,
  expectedCandidateSha: string,
): ValidationOutcome {
  const rejectionCodes: string[] = [];
  const missingEvidence: string[] = [];

  if (
    receipt.schema !== PAX_PSP_STAGE_RECEIPT_SCHEMA &&
    receipt.schema !== SR_LIVE_FINANCE_EVIDENCE_SCHEMA
  ) {
    rejectionCodes.push("invalid_receipt_schema");
  }

  if (
    !isValidFullSha(receipt.candidateSha) ||
    receipt.candidateSha !== expectedCandidateSha
  ) {
    rejectionCodes.push("cross_version_candidate_sha_mismatch");
  }

  const order = receipt.productOrder;
  const orderId = order.orderId.trim();
  const expectedPaymentId = `pax-payment:${orderId}`;
  const expectedCaptureKey = `pax:capture:${orderId}`;

  if (
    !isNonEmptyString(orderId) ||
    !isNonEmptyString(order.paymentMethodId) ||
    !/^\d{4}$/.test(order.cardLast4) ||
    order.currency !== "TWD" ||
    !Number.isSafeInteger(order.amountMinor) ||
    order.amountMinor <= 0
  ) {
    rejectionCodes.push("invalid_product_order_contract");
  }
  if (
    order.amountTwd !== null &&
    order.amountTwd !== undefined &&
    order.amountTwd * 100 !== order.amountMinor
  ) {
    rejectionCodes.push("ledger_amount_mismatch");
  }
  if (
    order.paymentId !== expectedPaymentId ||
    order.captureIdempotencyKey !== expectedCaptureKey
  ) {
    rejectionCodes.push("cross_order_correlation_mismatch");
  }

  const { chargeRecord, billingPayment, electronicReceipt } =
    receipt.dualLedger;
  if (
    chargeRecord.orderId !== orderId ||
    chargeRecord.paymentId !== expectedPaymentId ||
    chargeRecord.idempotencyKey !== expectedCaptureKey ||
    billingPayment.orderId !== orderId ||
    billingPayment.paymentId !== expectedPaymentId ||
    electronicReceipt.orderId !== orderId
  ) {
    rejectionCodes.push("cross_order_correlation_mismatch");
  }
  if (
    chargeRecord.amountMinor !== order.amountMinor ||
    billingPayment.amountMinor !== order.amountMinor
  ) {
    rejectionCodes.push("ledger_amount_mismatch");
  }
  if (chargeRecord.status !== billingPayment.status) {
    rejectionCodes.push("ledger_status_mismatch");
  }
  if (
    chargeRecord.providerCaptureRef_sha12 !==
    billingPayment.providerPaymentRef_sha12
  ) {
    rejectionCodes.push("ledger_provider_ref_mismatch");
  }
  if (chargeRecord.rowCount < 1 || billingPayment.rowCount < 1) {
    rejectionCodes.push("missing_ledger_entry");
  }
  if (chargeRecord.rowCount > 1 || billingPayment.rowCount > 1) {
    rejectionCodes.push("duplicate_ledger_entry_detected");
  }

  const cb = receipt.callbackDelivery;
  if (
    cb.fabricatedCallbackUsed ||
    cb.mode === "fabricated" ||
    cb.mode === "unknown"
  ) {
    rejectionCodes.push("fabricated_callback_rejected");
  }
  if (
    !cb.verifiedByProductController ||
    cb.forwardedControllerHttpStatus !== 200 ||
    !cb.diagDecryptOk ||
    !cb.diagMerchantIdMatches ||
    !cb.merchantMemberIdMatches
  ) {
    rejectionCodes.push("callback_controller_verification_failed");
  }

  const outcome = receipt.paymentOutcome;
  if (receipt.scenario === "success") {
    if (
      outcome.status !== "completed" ||
      outcome.errorCode !== null ||
      !isValidDigest12(outcome.providerCaptureRef_sha12) ||
      chargeRecord.providerCaptureRef_sha12 !==
        outcome.providerCaptureRef_sha12 ||
      (chargeRecord.status !== "captured" &&
        chargeRecord.status !== "refunded") ||
      chargeRecord.idempotencyOutcome !== "completed" ||
      !electronicReceipt.verified
    ) {
      rejectionCodes.push("success_scenario_contract_violation");
    }
  } else if (receipt.scenario === "declined") {
    if (
      outcome.status !== "failed" ||
      (outcome.errorCode !== "card_declined" &&
        outcome.errorCode !== "invalid_method") ||
      chargeRecord.status !== "failed" ||
      chargeRecord.idempotencyOutcome !== "failed" ||
      outcome.providerCaptureRef_sha12 !== null ||
      chargeRecord.providerCaptureRef_sha12 !== null ||
      billingPayment.providerPaymentRef_sha12 !== null ||
      electronicReceipt.verified
    ) {
      rejectionCodes.push("declined_scenario_contract_violation");
    }
  } else if (receipt.scenario === "timeout") {
    if (
      receipt.timeoutResolution !== "unresolved_readback_pending" &&
      receipt.timeoutResolution !== "resolved_captured_via_readback" &&
      receipt.timeoutResolution !== "resolved_failed_via_readback"
    ) {
      rejectionCodes.push("timeout_resolution_missing");
    } else if (receipt.timeoutResolution === "unresolved_readback_pending") {
      if (
        chargeRecord.status === "captured" ||
        chargeRecord.status === "refunded" ||
        outcome.status === "completed"
      ) {
        rejectionCodes.push("timeout_inferred_capture_forbidden");
      }
      const validNextOp =
        outcome.nextOperation === "readback" ||
        (chargeRecord.status === "manual_recovery" &&
          outcome.nextOperation === null);
      if (
        outcome.status !== "unknown" ||
        outcome.errorCode !== "unknown" ||
        chargeRecord.idempotencyOutcome !== "unknown" ||
        outcome.providerCaptureRef_sha12 !== null ||
        chargeRecord.providerCaptureRef_sha12 !== null ||
        billingPayment.providerPaymentRef_sha12 !== null ||
        !validNextOp ||
        electronicReceipt.verified
      ) {
        rejectionCodes.push("timeout_unresolved_contract_violation");
      }
    } else if (receipt.timeoutResolution === "resolved_captured_via_readback") {
      if (outcome.readbackCount < 1) {
        rejectionCodes.push("timeout_inferred_capture_forbidden");
      }
      if (
        !cb.captureReplayZeroExtraPspCalls ||
        outcome.status !== "completed" ||
        !isValidDigest12(outcome.providerCaptureRef_sha12) ||
        chargeRecord.providerCaptureRef_sha12 !==
          outcome.providerCaptureRef_sha12 ||
        chargeRecord.status !== "captured" ||
        chargeRecord.idempotencyOutcome !== "completed" ||
        !electronicReceipt.verified
      ) {
        rejectionCodes.push("timeout_readback_capture_contract_violation");
      }
    } else {
      if (
        outcome.readbackCount < 1 ||
        outcome.status !== "failed" ||
        chargeRecord.status !== "failed" ||
        outcome.providerCaptureRef_sha12 !== null ||
        chargeRecord.providerCaptureRef_sha12 !== null ||
        electronicReceipt.verified
      ) {
        rejectionCodes.push("timeout_readback_failure_contract_violation");
      }
    }
  } else if (receipt.scenario === "duplicate_callback") {
    if (
      chargeRecord.rowCount > 1 ||
      billingPayment.rowCount > 1 ||
      cb.pspTokensRowCountAfterReplay !== 1 ||
      !cb.bindingCallbackReplayIdempotent ||
      !cb.captureReplayZeroExtraPspCalls
    ) {
      rejectionCodes.push("duplicate_callback_ledger_duplication");
    }
    if (
      cb.replayCount < 1 ||
      outcome.status !== "completed" ||
      !isValidDigest12(outcome.providerCaptureRef_sha12) ||
      chargeRecord.providerCaptureRef_sha12 !==
        outcome.providerCaptureRef_sha12 ||
      (chargeRecord.status !== "captured" &&
        chargeRecord.status !== "refunded") ||
      chargeRecord.idempotencyOutcome !== "completed" ||
      !electronicReceipt.verified
    ) {
      rejectionCodes.push("duplicate_callback_contract_violation");
    }
  }

  return {
    valid: rejectionCodes.length === 0 && missingEvidence.length === 0,
    rejectionCodes: dedupe(rejectionCodes),
    missingEvidence: dedupe(missingEvidence),
  };
}

export function classifyIssuerEligibilityEvidence(
  record: IssuerEligibilityEvidence | null,
  expectedCandidateSha: string,
  expectedOrderId: string | null,
): IssuerClassificationResult {
  if (!record) {
    return {
      category: "missing_issuer_contract_or_evidence",
      canSatisfyLiveGate: false,
      rejectionCodes: [],
      missingEvidence: [
        "issuer_eligibility_receipt_missing",
        "issuer_vendor_contract_undefined_in_repo",
      ],
    };
  }

  const rejectionCodes: string[] = [];
  const missingEvidence: string[] = [];

  if (
    !isValidFullSha(record.candidateSha) ||
    record.candidateSha !== expectedCandidateSha
  ) {
    rejectionCodes.push("cross_version_candidate_sha_mismatch");
  }
  if (expectedOrderId !== null && record.orderId !== expectedOrderId) {
    rejectionCodes.push("cross_order_correlation_mismatch");
  }
  if (!PARTNER_ELIGIBILITY_STATUSES.includes(record.verificationStatus)) {
    rejectionCodes.push("invalid_issuer_verification_status");
  }
  if (!PARTNER_ELIGIBILITY_DECISION_SOURCES.includes(record.decisionSource)) {
    rejectionCodes.push("invalid_issuer_decision_source");
  }
  if (
    record.referenceTokenHash !== null &&
    !SHA256_PREF_REGEX.test(record.referenceTokenHash)
  ) {
    rejectionCodes.push("invalid_reference_token_hash");
  }

  if (rejectionCodes.length > 0) {
    return {
      category: "rejected_invalid_issuer_receipt",
      canSatisfyLiveGate: false,
      rejectionCodes: dedupe(rejectionCodes),
      missingEvidence,
    };
  }

  if (record.verificationReasonCode.startsWith("DEMO_")) {
    return {
      category: "demo_heuristic",
      canSatisfyLiveGate: false,
      rejectionCodes: [],
      missingEvidence: [
        "issuer_demo_heuristic_cannot_satisfy_live_gate",
        "issuer_vendor_contract_undefined_in_repo",
      ],
    };
  }

  if (
    record.verificationStatus === "manual_review" &&
    record.decisionSource === "manual_fallback" &&
    (ISSUER_UNCONFIGURED_REASON_CODES as readonly string[]).includes(
      record.verificationReasonCode,
    )
  ) {
    return {
      category: "strict_mode_unconfigured_fail_closed",
      canSatisfyLiveGate: false,
      rejectionCodes: [],
      missingEvidence: ["issuer_vendor_contract_undefined_in_repo"],
    };
  }

  if (
    (DEMO_ONLY_ISSUER_ADAPTER_CODES as readonly string[]).includes(
      record.adapterCode,
    )
  ) {
    return {
      category: "rejected_invalid_issuer_receipt",
      canSatisfyLiveGate: false,
      rejectionCodes: ["demo_only_adapter_cannot_produce_live_issuer_receipt"],
      missingEvidence: ["issuer_vendor_contract_undefined_in_repo"],
    };
  }

  if (record.issuerVendorContractStatus !== "contracted_and_verified") {
    missingEvidence.push("issuer_vendor_contract_undefined_in_repo");
  }
  if (
    !record.liveUpstreamConfirmed ||
    record.upstreamHttpStatus !== 200 ||
    !isValidDigest12(record.issuerAuthorizationRef_sha12) ||
    (record.decisionSource !== "issuer_realtime" &&
      record.decisionSource !== "issuer_reference_lookup")
  ) {
    missingEvidence.push("issuer_live_upstream_receipt_missing");
  }

  if (missingEvidence.length > 0) {
    return {
      category: "missing_issuer_contract_or_evidence",
      canSatisfyLiveGate: false,
      rejectionCodes: [],
      missingEvidence: dedupe(missingEvidence),
    };
  }

  return {
    category: "real_issuer_sandbox_receipt",
    canSatisfyLiveGate: true,
    rejectionCodes: [],
    missingEvidence: [],
  };
}

export function classifyPaymentRecoveryEvidence(
  record: PaymentRecoveryEvidence | null,
  expectedCandidateSha: string,
  expectedOrderId: string | null,
  expectedPaymentId: string | null,
): PaymentRecoveryClassificationResult {
  if (!record) {
    return {
      category: "missing_payment_recovery_evidence",
      canSatisfyLiveRetryCapture: false,
      rejectionCodes: [],
      missingEvidence: ["payment_recovery_receipt_missing"],
    };
  }

  const rejectionCodes: string[] = [];

  if (
    !isValidFullSha(record.candidateSha) ||
    record.candidateSha !== expectedCandidateSha
  ) {
    rejectionCodes.push("cross_version_candidate_sha_mismatch");
  }
  if (
    (expectedOrderId !== null && record.orderId !== expectedOrderId) ||
    (expectedPaymentId !== null && record.paymentId !== expectedPaymentId) ||
    record.paymentId !== `pax-payment:${record.orderId}`
  ) {
    rejectionCodes.push("cross_order_correlation_mismatch");
  }
  if (!PAYMENT_RECOVERY_ACTIONS.includes(record.action)) {
    rejectionCodes.push("invalid_payment_recovery_action");
  }
  if (!isNonEmptyString(record.idempotencyKey)) {
    rejectionCodes.push("missing_recovery_idempotency_key");
  }

  if (rejectionCodes.length > 0) {
    return {
      category: "rejected_fabricated_retry_capture",
      canSatisfyLiveRetryCapture: false,
      rejectionCodes: dedupe(rejectionCodes),
      missingEvidence: [],
    };
  }

  if (record.action === "retry_capture") {
    const isHonestUnprovisionedDenial =
      record.resultStatus === "rejected" &&
      ((record.httpStatus === 409 &&
        record.errorCode === "payment_recovery_provider_not_provisioned") ||
        (record.httpStatus === 503 &&
          record.errorCode === "PAYMENT_RECOVERY_AUTHORITY_UNAVAILABLE"));

    if (isHonestUnprovisionedDenial) {
      return {
        category: "unprovisioned_retry_capture_denial",
        canSatisfyLiveRetryCapture: false,
        rejectionCodes: [],
        missingEvidence: ["retry_capture_psp_provider_not_provisioned"],
      };
    }

    if (
      record.resultStatus !== "rejected" &&
      (!record.pspContractProvisioned ||
        (MANUAL_ONLY_PAYMENT_RECOVERY_ADAPTERS as readonly string[]).includes(
          record.providerAdapterName,
        ))
    ) {
      return {
        category: "rejected_fabricated_retry_capture",
        canSatisfyLiveRetryCapture: false,
        rejectionCodes: ["fabricated_retry_capture_rejected"],
        missingEvidence: ["retry_capture_psp_provider_not_provisioned"],
      };
    }

    if (
      record.resultStatus === "completed" &&
      record.pspContractProvisioned &&
      record.idempotentReplayVerified &&
      record.resultingLedgerStatus === "captured" &&
      isValidDigest12(record.providerCaptureRef_sha12) &&
      record.errorCode === null
    ) {
      return {
        category: "external_retry_capture_receipt",
        canSatisfyLiveRetryCapture: true,
        rejectionCodes: [],
        missingEvidence: [],
      };
    }

    return {
      category: "rejected_fabricated_retry_capture",
      canSatisfyLiveRetryCapture: false,
      rejectionCodes: ["invalid_retry_capture_receipt"],
      missingEvidence: [],
    };
  }

  if (
    record.resultStatus === "accepted" &&
    record.resultingLedgerStatus === "manual_recovery" &&
    record.idempotentReplayVerified &&
    record.errorCode === null
  ) {
    return {
      category: "internal_manual_recovery_handoff",
      canSatisfyLiveRetryCapture: false,
      rejectionCodes: [],
      missingEvidence: [
        "manual_recovery_handoff_is_not_external_psp_retry_capture",
      ],
    };
  }

  return {
    category: "rejected_fabricated_retry_capture",
    canSatisfyLiveRetryCapture: false,
    rejectionCodes: ["invalid_manual_recovery_receipt"],
    missingEvidence: [],
  };
}

export function classifyRefundEvidence(
  record: RefundRecordEvidence | null,
  expectedCandidateSha: string,
  expectedOrderId: string | null,
  expectedPaymentId: string | null,
): RefundClassificationResult {
  if (!record) {
    return {
      category: "not_recorded",
      canSubstituteForRetryCapture: false,
      canSubstituteForIssuerEligibility: false,
      canSubstituteForErpReconciliation: false,
      rejectionCodes: [],
      missingEvidence: ["refund_record_not_provided"],
    };
  }

  const rejectionCodes: string[] = [];

  if (
    !isValidFullSha(record.candidateSha) ||
    record.candidateSha !== expectedCandidateSha
  ) {
    rejectionCodes.push("cross_version_candidate_sha_mismatch");
  }
  if (
    (expectedOrderId !== null && record.orderId !== expectedOrderId) ||
    (expectedPaymentId !== null && record.paymentId !== expectedPaymentId) ||
    record.paymentId !== `pax-payment:${record.orderId}` ||
    record.refundIdempotencyKey !== `pax:refund:${record.orderId}`
  ) {
    rejectionCodes.push("cross_order_correlation_mismatch");
  }
  if (
    record.controllerEndpoint !==
    "POST /api/passenger-app/platform/rides/:orderId/refund"
  ) {
    rejectionCodes.push("invalid_refund_controller_endpoint");
  }

  if (rejectionCodes.length > 0) {
    return {
      category: "rejected_invalid_refund_receipt",
      canSubstituteForRetryCapture: false,
      canSubstituteForIssuerEligibility: false,
      canSubstituteForErpReconciliation: false,
      rejectionCodes: dedupe(rejectionCodes),
      missingEvidence: [],
    };
  }

  if (
    record.classification === "stage_refund_succeeded_via_product_controller"
  ) {
    if (
      record.controllerHttpStatus !== 201 ||
      (record.refundReplayHttpStatus !== null &&
        record.refundReplayHttpStatus !== 201) ||
      record.dbChargeStatusAfterRefund !== "refunded" ||
      record.dbBillingStatusAfterRefund !== "refunded" ||
      record.dbRefundJournalOutcome !== "completed" ||
      !isValidDigest12(record.providerRefundRef_sha12) ||
      record.errorCode !== null
    ) {
      return {
        category: "rejected_invalid_refund_receipt",
        canSubstituteForRetryCapture: false,
        canSubstituteForIssuerEligibility: false,
        canSubstituteForErpReconciliation: false,
        rejectionCodes: ["stage_refund_contract_violation"],
        missingEvidence: [],
      };
    }

    return {
      category: "stage_refund_receipt_recorded",
      canSubstituteForRetryCapture: false,
      canSubstituteForIssuerEligibility: false,
      canSubstituteForErpReconciliation: false,
      rejectionCodes: [],
      missingEvidence: [],
    };
  }

  return {
    category: "stage_refund_unconfirmed_or_unsupported",
    canSubstituteForRetryCapture: false,
    canSubstituteForIssuerEligibility: false,
    canSubstituteForErpReconciliation: false,
    rejectionCodes: [],
    missingEvidence: ["stage_refund_unconfirmed_or_not_attempted"],
  };
}

export function classifyErpReconciliationEvidence(
  record: ErpReconciliationEvidence | null,
  expectedCandidateSha: string,
  expectedOrderId: string | null,
): ErpClassificationResult {
  if (!record || record.kind === "missing") {
    return {
      category: "missing_erp_contract_or_receipt",
      canSatisfyLiveErpGate: false,
      rejectionCodes: [],
      missingEvidence: [
        "erp_provider_contract_undefined_in_repo",
        "erp_reconciliation_receipt_missing",
      ],
    };
  }

  const rejectionCodes: string[] = [];

  if (
    record.candidateSha !== null &&
    (!isValidFullSha(record.candidateSha) ||
      record.candidateSha !== expectedCandidateSha)
  ) {
    rejectionCodes.push("cross_version_candidate_sha_mismatch");
  }
  if (
    expectedOrderId !== null &&
    record.orderId !== null &&
    record.orderId !== expectedOrderId
  ) {
    rejectionCodes.push("cross_order_correlation_mismatch");
  }

  if (rejectionCodes.length > 0) {
    return {
      category: "rejected_invalid_erp_receipt",
      canSatisfyLiveErpGate: false,
      rejectionCodes: dedupe(rejectionCodes),
      missingEvidence: [],
    };
  }

  if (record.kind === "internal_c074_reconciliation_issue") {
    return {
      category: "internal_reconciliation_issue_only",
      canSatisfyLiveErpGate: false,
      rejectionCodes: [],
      missingEvidence: [
        "internal_c074_issue_is_not_external_erp_receipt",
        "erp_provider_contract_undefined_in_repo",
      ],
    };
  }

  const missingEvidence: string[] = [];
  if (record.erpContractStatus !== "contracted_and_verified") {
    missingEvidence.push("erp_provider_contract_undefined_in_repo");
  }
  if (
    !isValidFullSha(record.candidateSha) ||
    !isNonEmptyString(record.orderId) ||
    !isNonEmptyString(record.erpSystemContractRef) ||
    !isValidDigest12(record.reconciliationReceiptRef_sha12) ||
    record.ledgerConsistent !== true
  ) {
    missingEvidence.push("erp_reconciliation_receipt_missing");
  }

  if (missingEvidence.length > 0) {
    return {
      category: "missing_erp_contract_or_receipt",
      canSatisfyLiveErpGate: false,
      rejectionCodes: [],
      missingEvidence: dedupe(missingEvidence),
    };
  }

  return {
    category: "external_erp_reconciliation_receipt",
    canSatisfyLiveErpGate: true,
    rejectionCodes: [],
    missingEvidence: [],
  };
}

export function evaluateSrLiveFinanceEvidence(
  bundle: SrLiveFinanceEvidenceBundle,
  options: { expectedCandidateSha: string },
): SrLiveFinanceEvaluationReport {
  const { expectedCandidateSha } = options;
  const leakFindings = scanDeidentifiedPayloadForLeaks(bundle);
  const isSynthetic = detectSyntheticIndicators(bundle);

  const rejectionCodes: string[] = [];
  const missingEvidence: string[] = [];

  if (leakFindings.length > 0) {
    rejectionCodes.push("deidentification_leak_detected");
  }

  if (
    !isValidFullSha(expectedCandidateSha) ||
    !isValidFullSha(bundle.candidateSha) ||
    bundle.candidateSha !== expectedCandidateSha
  ) {
    rejectionCodes.push("cross_version_candidate_sha_mismatch");
  }

  const authOutcome = validateSandboxAuthorization(
    bundle.sandboxAuthorization,
    expectedCandidateSha,
    bundle.evidenceOrigin,
  );
  rejectionCodes.push(...authOutcome.rejectionCodes);
  missingEvidence.push(...authOutcome.missingEvidence);

  const scenarioResults: SrLiveFinanceEvaluationReport["scenarioResults"] = {
    success: { present: false, valid: false, rejectionCodes: [] },
    declined: { present: false, valid: false, rejectionCodes: [] },
    timeout: { present: false, valid: false, rejectionCodes: [] },
    duplicate_callback: { present: false, valid: false, rejectionCodes: [] },
  };

  for (const receipt of bundle.scenarios) {
    const slot = scenarioResults[receipt.scenario];
    const outcome = validatePaymentScenarioReceipt(
      receipt,
      expectedCandidateSha,
    );
    if (slot.present) {
      slot.rejectionCodes = dedupe([
        ...slot.rejectionCodes,
        "duplicate_scenario_entry",
        ...outcome.rejectionCodes,
      ]);
      slot.valid = false;
    } else {
      slot.present = true;
      slot.rejectionCodes = [...outcome.rejectionCodes];
      slot.valid = outcome.valid;
    }
    rejectionCodes.push(...slot.rejectionCodes);
    missingEvidence.push(...outcome.missingEvidence);
  }

  for (const scenario of SR_LIVE_FINANCE_PAYMENT_SCENARIOS) {
    if (!scenarioResults[scenario].present) {
      missingEvidence.push(`missing_scenario:${scenario}`);
    }
  }
  if (bundle.scenarios.length === 0) {
    missingEvidence.push("missing_payment_scenarios");
  }

  const anchorReceipt =
    bundle.scenarios.find((s) => s.scenario === "success") ??
    bundle.scenarios[0] ??
    null;
  const primaryOrderId = anchorReceipt?.productOrder.orderId.trim() ?? null;
  const primaryPaymentId = primaryOrderId
    ? `pax-payment:${primaryOrderId}`
    : null;

  const issuerClassification = classifyIssuerEligibilityEvidence(
    bundle.issuerEligibility,
    expectedCandidateSha,
    primaryOrderId,
  );
  rejectionCodes.push(...issuerClassification.rejectionCodes);
  missingEvidence.push(...issuerClassification.missingEvidence);

  const paymentRecoveryClassification = classifyPaymentRecoveryEvidence(
    bundle.paymentRecovery,
    expectedCandidateSha,
    primaryOrderId,
    primaryPaymentId,
  );
  rejectionCodes.push(...paymentRecoveryClassification.rejectionCodes);
  missingEvidence.push(...paymentRecoveryClassification.missingEvidence);

  const refundClassification = classifyRefundEvidence(
    bundle.refundRecord,
    expectedCandidateSha,
    primaryOrderId,
    primaryPaymentId,
  );
  rejectionCodes.push(...refundClassification.rejectionCodes);
  if (
    refundClassification.category === "stage_refund_unconfirmed_or_unsupported"
  ) {
    missingEvidence.push(...refundClassification.missingEvidence);
  }

  const erpClassification = classifyErpReconciliationEvidence(
    bundle.erpReconciliation,
    expectedCandidateSha,
    primaryOrderId,
  );
  rejectionCodes.push(...erpClassification.rejectionCodes);
  missingEvidence.push(...erpClassification.missingEvidence);

  if (isSynthetic) {
    rejectionCodes.push("synthetic_data_cannot_satisfy_live_acceptance");
  }

  const allScenariosPassed = SR_LIVE_FINANCE_PAYMENT_SCENARIOS.every(
    (scenario) =>
      scenarioResults[scenario].present && scenarioResults[scenario].valid,
  );

  const gates: Record<SrLiveFinanceRequiredAcceptanceKey, GateEvaluation> = {
    authorized_financial_sandbox: buildGate(
      "authorized_financial_sandbox",
      isSynthetic,
      leakFindings.length > 0,
      authOutcome.rejectionCodes,
      authOutcome.missingEvidence,
      authOutcome.valid,
    ),
    issuer_eligibility_receipts: buildGate(
      "issuer_eligibility_receipts",
      isSynthetic,
      leakFindings.length > 0,
      issuerClassification.rejectionCodes,
      issuerClassification.missingEvidence,
      issuerClassification.canSatisfyLiveGate,
    ),
    payment_recovery_reconciliation: buildGate(
      "payment_recovery_reconciliation",
      isSynthetic,
      leakFindings.length > 0,
      [
        ...SR_LIVE_FINANCE_PAYMENT_SCENARIOS.flatMap(
          (s) => scenarioResults[s].rejectionCodes,
        ),
        ...paymentRecoveryClassification.rejectionCodes,
        ...refundClassification.rejectionCodes,
        ...erpClassification.rejectionCodes,
      ],
      [
        ...SR_LIVE_FINANCE_PAYMENT_SCENARIOS.filter(
          (s) => !scenarioResults[s].present,
        ).map((s) => `missing_scenario:${s}`),
        ...paymentRecoveryClassification.missingEvidence,
        ...erpClassification.missingEvidence,
      ],
      allScenariosPassed &&
        paymentRecoveryClassification.canSatisfyLiveRetryCapture &&
        erpClassification.canSatisfyLiveErpGate &&
        refundClassification.rejectionCodes.length === 0,
    ),
    live_candidate_sha: buildGate(
      "live_candidate_sha",
      isSynthetic,
      leakFindings.length > 0,
      [
        ...(!isValidFullSha(expectedCandidateSha) ||
        bundle.candidateSha !== expectedCandidateSha
          ? ["cross_version_candidate_sha_mismatch"]
          : []),
        ...authOutcome.rejectionCodes.filter(
          (c) => c === "cross_version_candidate_sha_mismatch",
        ),
        ...SR_LIVE_FINANCE_PAYMENT_SCENARIOS.flatMap((s) =>
          scenarioResults[s].rejectionCodes.filter(
            (c) => c === "cross_version_candidate_sha_mismatch",
          ),
        ),
        ...issuerClassification.rejectionCodes.filter(
          (c) => c === "cross_version_candidate_sha_mismatch",
        ),
        ...paymentRecoveryClassification.rejectionCodes.filter(
          (c) => c === "cross_version_candidate_sha_mismatch",
        ),
        ...refundClassification.rejectionCodes.filter(
          (c) => c === "cross_version_candidate_sha_mismatch",
        ),
        ...erpClassification.rejectionCodes.filter(
          (c) => c === "cross_version_candidate_sha_mismatch",
        ),
      ],
      [
        ...authOutcome.missingEvidence.filter(
          (c) =>
            c === "missing_traceable_run_provenance" ||
            c === "missing_sandbox_authorization",
        ),
      ],
      isValidFullSha(expectedCandidateSha) &&
        bundle.candidateSha === expectedCandidateSha &&
        authOutcome.valid &&
        allScenariosPassed &&
        issuerClassification.rejectionCodes.length === 0 &&
        paymentRecoveryClassification.rejectionCodes.length === 0 &&
        refundClassification.rejectionCodes.length === 0 &&
        erpClassification.rejectionCodes.length === 0,
    ),
  };

  const uniqueRejections = dedupe(rejectionCodes);
  const uniqueMissing = dedupe(missingEvidence);

  const structuralRejectionCodes = uniqueRejections.filter(
    (code) => code !== "synthetic_data_cannot_satisfy_live_acceptance",
  );
  const hasAnyValidScenario = SR_LIVE_FINANCE_PAYMENT_SCENARIOS.some(
    (scenario) =>
      scenarioResults[scenario].present && scenarioResults[scenario].valid,
  );
  const allPresentScenariosValid = bundle.scenarios.every(
    (s) => scenarioResults[s.scenario].valid,
  );

  const offlineCorrelationPassed =
    leakFindings.length === 0 &&
    structuralRejectionCodes.length === 0 &&
    authOutcome.rejectionCodes.length === 0 &&
    hasAnyValidScenario &&
    allPresentScenariosValid;

  const liveAcceptancePassed =
    !isSynthetic &&
    leakFindings.length === 0 &&
    uniqueRejections.length === 0 &&
    uniqueMissing.length === 0 &&
    SR_LIVE_FINANCE_REQUIRED_ACCEPTANCE_KEYS.every((k) => gates[k].satisfied);

  return {
    parentTaskId: SR_LIVE_FINANCE_PARENT_TASK_ID,
    devTaskId: SR_LIVE_FINANCE_DEV_TASK_ID,
    expectedCandidateSha,
    isSynthetic,
    offlineCorrelationPassed,
    liveAcceptancePassed,
    leakFindings,
    rejectionCodes: uniqueRejections,
    missingEvidence: uniqueMissing,
    scenarioResults,
    issuerClassification,
    paymentRecoveryClassification,
    refundClassification,
    erpClassification,
    gates,
  };
}

function buildGate(
  key: SrLiveFinanceRequiredAcceptanceKey,
  isSynthetic: boolean,
  hasLeaks: boolean,
  gateRejections: readonly string[],
  gateMissing: readonly string[],
  conditionMet: boolean,
): GateEvaluation {
  const reasons: string[] = [];
  if (isSynthetic) {
    reasons.push("synthetic_data_cannot_satisfy_live_acceptance");
  }
  if (hasLeaks) {
    reasons.push("deidentification_leak_detected");
  }
  reasons.push(...gateRejections, ...gateMissing);

  const uniqueReasons = dedupe(reasons);
  if (
    !isSynthetic &&
    !hasLeaks &&
    gateRejections.length === 0 &&
    gateMissing.length === 0 &&
    conditionMet
  ) {
    return { key, satisfied: true, status: "satisfied", reasons: [] };
  }
  if (isSynthetic || hasLeaks || gateRejections.length > 0) {
    return {
      key,
      satisfied: false,
      status: "rejected",
      reasons: uniqueReasons,
    };
  }
  return {
    key,
    satisfied: false,
    status: "missing_evidence",
    reasons: uniqueReasons,
  };
}
