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
  RECONCILIATION_ISSUE_STATUSES,
  RECONCILIATION_ISSUE_TYPES,
} from "@drts/contracts";
import {
  deriveEcpayMerchantTradeNo,
  normalizeEcpayEnvelopeInput,
} from "../../../../apps/api/src/modules/passenger-app/payment/ecpay-cipher";
import {
  ECPAY_CAPTURE_INVALID_METHOD_CODES,
  ECPAY_CAPTURE_PENDING_CONFIRMATION_CODES,
  ECPAY_STAGE_BASE_URL,
  ECPAY_STAGE_PAYMENT_BASE_URL,
  ECPAY_UNAVAILABLE_CODES,
  minorUnitsToWholeTwd,
} from "../../../../apps/api/src/modules/passenger-app/payment/ecpay-payment-provider";
import { paymentCapturePolicyFromEnv } from "../../../../apps/api/src/modules/passenger-app/payment/payment-capture.config";
import {
  captureDisposition,
  type PaymentCapturePolicy,
} from "../../../../apps/api/src/modules/passenger-app/payment/payment-capture.policy";
import { paymentMethodId } from "../../../../apps/api/src/modules/passenger-app/payment/payment-method.service";
import type { PaymentRuntime } from "../../../../apps/api/src/modules/passenger-app/payment/payment-runtime.config";
import {
  PAYMENT_RECOVERY_ACTIONS,
  PAYMENT_RECAPTURE_POLICY_NOT_APPROVED,
  type PaymentRecoveryAction,
} from "../../../../apps/api/src/modules/billing-settlement/payment-recovery.port";
import type { MoneyResult } from "../../../../apps/api/src/modules/passenger-app/payment/payment-provider.port";
import { BANK_CARD_INLINE_ELIGIBILITY_ADAPTER_CODE } from "../../../../apps/api/src/modules/tenant-partner/bank-card-inline-eligibility.adapter";
import { REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE } from "../../../../apps/api/src/modules/tenant-partner/reference-token-eligibility.adapter";
import {
  EVIDENCE_SCHEMA,
  STAGE_TEST_CARD,
  digest12,
  extractCaptureResponseAmounts,
} from "../../pax-psp-sandbox/evidence";

export {
  extractCaptureResponseAmounts,
  type CaptureResponseAmounts,
} from "../../pax-psp-sandbox/evidence";

export const SR_LIVE_FINANCE_PARENT_TASK_ID = "SR-LIVE-FINANCE-001" as const;
export const SR_LIVE_FINANCE_DEV_TASK_ID = "SR-LIVE-FINANCE-001-DEV" as const;
export const SR_LIVE_FINANCE_EVIDENCE_SCHEMA =
  "sr-live-finance-001-evidence/v1" as const;
export const PAX_PSP_STAGE_RECEIPT_SCHEMA = EVIDENCE_SCHEMA;

export const PAX_STAGE_CAPTURE_POLICY: PaymentCapturePolicy = Object.freeze({
  retryDelaysMs: Object.freeze([0]),
  retryDefinitiveDeclines: false,
  unknownReadbackDelaysMs: Object.freeze([0, 0]),
});

export const PAYMENT_RECOVERY_POST_SUCCESS_HTTP_STATUS = 201 as const;

const ECPAY_STAGE_HOST = new URL(ECPAY_STAGE_BASE_URL).host.toLowerCase();
const ECPAY_STAGE_PAYMENT_HOST = new URL(
  ECPAY_STAGE_PAYMENT_BASE_URL,
).host.toLowerCase();
const ECPAY_STAGE_APPROVED_3DS_HOSTS = new Set([
  ECPAY_STAGE_HOST,
  "payment-stage.ecpay.com.tw",
  "cc-stage.ecpay.com.tw",
  ECPAY_STAGE_PAYMENT_HOST,
]);
const ECPAY_CAPTURE_UNAVAILABLE_CODES = ECPAY_UNAVAILABLE_CODES;
const REFUND_CONTROLLER_ENDPOINT =
  "POST /api/passenger-app/platform/rides/:orderId/refund" as const;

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

export const PROVISIONED_MANUAL_PAYMENT_RECOVERY_ADAPTERS = [
  "PlatformManualPaymentRecoveryPort",
  "PassengerCoreManualPaymentRecoveryPort",
] as const;

export const UNAVAILABLE_PAYMENT_RECOVERY_ADAPTERS = [
  "UnavailablePaymentRecoveryPort",
] as const;

export const MANUAL_ONLY_PAYMENT_RECOVERY_ADAPTERS = [
  "PlatformManualPaymentRecoveryPort",
  "PassengerCoreManualPaymentRecoveryPort",
  "UnavailablePaymentRecoveryPort",
] as const;

export const FULL_COMMIT_SHA_REGEX = /^[0-9a-f]{40}$/;
export const DIGEST12_REGEX = /^[0-9a-f]{12}$/;
export const SHA256_PREF_REGEX = /^sha256:[0-9a-f]{64}$/;
export const STRICT_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VALID_PASSENGER_PAYMENT_STATUSES = new Set<PassengerPaymentStatus>([
  "not_selected",
  "authorized",
  "captured",
  "failed",
  "refunded",
  "manual_recovery",
]);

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
  | "invalid_digest12_field"
  | "unverified_nested_payload";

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
  runAttempt?: string | null | undefined;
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
  sameOrderAndPaymentLinked?: boolean | undefined;
  chargeRecordStatus?: PassengerPaymentStatus | undefined;
  chargeRecordAttemptCount?: number | undefined;
  chargeRecordAmountMinor?: number | undefined;
  billingLedgerStatus?: PassengerPaymentStatus | undefined;
  billingLedgerAmountMinor?: number | undefined;
  chargeRecordsRowCount?: number | undefined;
  billingPaymentsRowCount?: number | undefined;
  providerCaptureRef_sha12?: string | null | undefined;
  providerCaptureRefMatchesBillingRef?: boolean | undefined;
  captureIdempotencyOutcome?:
    | "pending"
    | "unknown"
    | "completed"
    | "failed"
    | undefined;
  captureReplayZeroExtraPspCalls?: boolean | undefined;
  receiptDownloadsHttpStatus?: number | null | undefined;
  receiptHtmlHttpStatus?: number | null | undefined;
  receiptHtmlPaymentMethodDisplay?: string | null | undefined;
  receiptPdfHttpStatus?: number | null | undefined;
  receiptPdfMagicHeader?: string | null | undefined;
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
  capturePolicy?: PaymentCapturePolicy | null | undefined;
  environment?: Record<string, unknown> | null | undefined;
  acceptance?: Record<string, unknown> | null | undefined;
  steps?: readonly Record<string, unknown>[] | null | undefined;
  calls?: readonly Record<string, unknown>[] | null | undefined;
  refund?: Record<string, unknown> | null | undefined;
  runUrl?: string | null | undefined;
  runId?: string | null | undefined;
  runAttempt?: string | null | undefined;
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
  /** Single-order format. Do not submit both forms of evidence. */
  refundRecord: RefundRecordEvidence | null;
  refundRecords?: readonly RefundRecordEvidence[] | undefined;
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
  | "payment_recovery_authority_unavailable"
  | "unprovisioned_retry_capture_denial"
  | "retry_capture_policy_hold"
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
  "bindcardpaytoken",
  "providertoken",
  "merchanttoken",
  "tokenenvelope",
  "referencetoken",
  "providercaptureref",
  "providerrefundref",
  "providerpaymentref",
  "providerref",
  "issuerauthorizationref",
  "reconciliationreceiptref",
  "token",
  "threedurl",
  "nextactionurl",
  "actionurl",
  "tokenkeyring",
  "cardno",
  "cardnumber",
  "cardpan",
  "pan",
  "card6no",
  "cardcvv",
  "cvv",
  "cvc",
  "otp",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "clientsecret",
  "privatekey",
  "apikey",
  "password",
  "authorization",
  "psphashkey",
  "psphashiv",
  "pspmerchantid",
  "psptokenencryptionkeyname",
  "tokenencryptionkeyname",
  "pspapikey",
  "psptokenkeyring",
  "ecpayhashkey",
  "ecpayhashiv",
  "ecpaymerchantid",
  "credential",
  "bindcredential",
  "creditid",
  "keyring",
  "resultdata",
  "orderresultbody",
  "ciphertext",
]);

const FORBIDDEN_RAW_PII_KEYS = new Set([
  "phone",
  "phonenumber",
  "mobile",
  "mobilephone",
  "telephone",
  "consumerphone",
  "cellphone",
]);

const KNOWN_FIXED_SCHEMA_KEYS = new Set([
  "schema",
  "parentTaskId",
  "candidateSha",
  "evidenceOrigin",
  "sandboxAuthorization",
  "scenarios",
  "issuerEligibility",
  "paymentRecovery",
  "refundRecord",
  "refundRecords",
  "erpReconciliation",
  "authorized",
  "isolatedSandbox",
  "productionMoneyForbidden",
  "environmentMode",
  "serverType",
  "sandboxFlag",
  "provider",
  "authorizationRef",
  "authorizationSource",
  "runUrl",
  "runId",
  "runAttempt",
  "isSynthetic",
  "scenario",
  "timeoutResolution",
  "productOrder",
  "callbackDelivery",
  "paymentOutcome",
  "dualLedger",
  "orderId",
  "paymentId",
  "paymentMethodId",
  "cardLast4",
  "currency",
  "amountMinor",
  "amountTwd",
  "captureIdempotencyKey",
  "mode",
  "fabricatedCallbackUsed",
  "verifiedByProductController",
  "forwardedControllerHttpStatus",
  "diagDecryptOk",
  "diagMerchantIdMatches",
  "merchantMemberIdMatches",
  "replayCount",
  "bindingCallbackReplayIdempotent",
  "pspTokensRowCountAfterReplay",
  "captureReplayZeroExtraPspCalls",
  "status",
  "errorCode",
  "providerCaptureRef_sha12",
  "merchantTradeNo_sha12",
  "tradeNo_sha12",
  "attemptCount",
  "readbackCount",
  "nextOperation",
  "chargeRecord",
  "billingPayment",
  "electronicReceipt",
  "rowCount",
  "idempotencyKey",
  "idempotencyOutcome",
  "providerPaymentRef_sha12",
  "verified",
  "receiptHtmlContainsMaskedCard",
  "receiptPdfMagicHeader",
  "adapterCode",
  "verificationStatus",
  "decisionSource",
  "verificationReasonCode",
  "issuerAuthorizationRef_sha12",
  "referenceTokenHash",
  "upstreamHttpStatus",
  "issuerVendorContractStatus",
  "liveUpstreamConfirmed",
  "action",
  "providerAdapterName",
  "pspContractProvisioned",
  "httpStatus",
  "resultStatus",
  "resultingLedgerStatus",
  "idempotentReplayVerified",
  "controllerEndpoint",
  "refundIdempotencyKey",
  "controllerHttpStatus",
  "refundReplayHttpStatus",
  "dbChargeStatusAfterRefund",
  "dbBillingStatusAfterRefund",
  "dbRefundJournalOutcome",
  "providerRefundRef_sha12",
  "classification",
  "kind",
  "erpContractStatus",
  "internalIssueId",
  "internalIssueType",
  "internalIssueStatus",
  "erpSystemContractRef",
  "reconciliationReceiptRef_sha12",
  "ledgerConsistent",
  "capturePolicy",
  "retryDelaysMs",
  "retryDefinitiveDeclines",
  "unknownReadbackDelaysMs",
  "sameOrderAndPaymentLinked",
  "chargeRecordStatus",
  "chargeRecordAttemptCount",
  "chargeRecordAmountMinor",
  "billingLedgerStatus",
  "billingLedgerAmountMinor",
  "chargeRecordsRowCount",
  "billingPaymentsRowCount",
  "providerCaptureRefMatchesBillingRef",
  "captureIdempotencyOutcome",
  "receiptDownloadsHttpStatus",
  "receiptHtmlHttpStatus",
  "receiptHtmlPaymentMethodDisplay",
  "receiptPdfHttpStatus",
  "environment",
  "baseUrl",
  "paymentBaseUrl",
  "sdkScriptUrl",
  "runner",
  "runnerOs",
  "passengerId",
  "merchantMemberId_sha12",
  "testCard_last4",
  "chargeAmountTwd",
  "chargeAmountMinor",
  "isolatedPostgresDatabase",
  "sharedDevDemoPreservedOnSim",
  "sandbox",
  "acceptance",
  "bind_completed",
  "three_d_performed",
  "callback_verified_by_product_controller",
  "binding_idempotency_verified",
  "same_product_order_created",
  "booking_idempotency_verified",
  "unsettled_card_delete_blocked_409",
  "capture_completed",
  "capture_idempotency_verified",
  "dual_ledger_single_entry_verified",
  "electronic_receipt_verified",
  "refund_recorded",
  "stage_card_unbound",
  "stage_card_unbound_via_product_controller",
  "hosted_same_product_order_stage_binding_capture_and_ledger",
  "satisfied",
  "steps",
  "name",
  "startedAt",
  "finishedAt",
  "outcome",
  "error",
  "refund",
  "postRefundDbStatus",
  "queryTradeHttp",
  "queryTradeRtnCode",
  "queryTradeCloseStatus",
  "queryTradeTradeStatus",
  "doActionAttempted",
  "doActionHttp",
  "doActionRtnCode",
  "simulatedCoverage",
  "card_last4",
  "cardType",
  "expiry",
  "isDefault",
  "last4_matches_test_card",
  "cipher_roundtrip",
  "bindCardId_sha12",
  "orderPaymentMethodId",
  "bookingReplayIdempotent",
  "unsettledCardDeleteBlocked409",
  "outboxStatus",
  "outboxAttempts",
  "need3D",
  "billingLedgerMatchesChargeRecord",
  "captureReplayZeroExtraEcpayCalls",
  "receiptPdfHeader",
  "taskId",
  "acceptanceKey",
  "calls",
  "screenshots",
  "productFindings",
  "otpFrameHost",
  "sentOtpRequest",
  "orderResultMethod",
  "merchantMemberId_matches",
  "bindStatus",
  "threeDUrl_host",
  "threeDOrigin_in_default_approvedActionOrigins",
  "operationKey_present",
  "db_bind_journal_outcome",
  "db_psp_tokens_count_before_3ds",
  "tokenExpireDate",
  "rawSnakeCaseMerchantTokenPresent",
  "rawCamelCaseMerchantTokenPresent",
  "approvedActionOrigins",
  "frameHost",
  "layout",
  "holderNameFilled",
  "mount",
  "diag_normalize_ok",
  "diag_record_keys",
  "diag_merchantId_field_kind",
  "diag_merchantId_matches",
  "diag_header_field_kind",
  "diag_header_string_parsed_ok",
  "diag_header_is_object",
  "diag_timestamp_present",
  "diag_timestamp_is_safe_integer",
  "diag_timestamp_skew_seconds",
  "diag_timestamp_within_window",
  "diag_transCode_field_present",
  "diag_transCode_is_safe_integer",
  "diag_data_field_kind",
  "diag_data_field_length",
  "diag_data_field_base64_like",
  "diag_decrypt_ok",
  "diag_decrypted_keys",
  "callbackBodyKind",
  "callbackBodyLength",
  "callbackTopLevelKeys",
  "callbackFormKeys",
  "callbackHasResultData",
  "callbackResultDataKind",
  "callbackHasFlatHeaderField",
  "interceptedMethod",
  "interceptedPath",
  "forwardedControllerEndpoint",
  "explanation",
  "step",
  "endpoint",
  "host",
  "durationMs",
  "transCode",
  "transMsg",
  "rtnCode",
  "rtnMsg",
  "responseVerified",
  "fields",
  "totalAmount",
  "tradeAmt",
  "amount",
  "responseAmountFieldNames",
  "tradeStatus",
  "tradeStatusSource",
  "closeStatus",
  "closeStatusSource",
  "rtnValuePresent",
  "statusSource",
  "rtnValueAmount",
  "rtnValueAmountSource",
  "rtnValueCloseDataSource",
  "rtnValueCloseDataCount",
  "rtnValueCloseDataStatuses",
  "rtnValueCloseDataAmounts",
  "rtnValueCloseDataTruncated",
  "tradeState",
  "tradeStateSource",
  "refundStatus",
  "refundStatusSource",
  "refundAmount",
  "refundAmountSource",
  "threeDUrl_present",
  "merchantToken_present",
  "accepted",
  "payToken_length",
  "sdkError",
  "triggeredByButton",
  "triggeredByLink",
  "invokedBy",
  "attempted",
  "unbound",
  "controllerRemoved",
  "fallbackDirectUnbind",
  "dbTokenStatus",
  "dbTokenEnvelopeCleared",
  "orderHistoryPreserved",
  "ledgerHistoryPreserved",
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
  /(?:^|[^a-z0-9])(synthetic|fixture|mock|stub|fake|dry[_-]?run|offline[_-]?only|not[_-]?real)(?:[^a-z0-9]|$)/i;

const UUID_REGEX =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const PAN_DIGIT_RUN_REGEX = /(?<!\d)(?:\d[ -]?){13,19}(?!\d)/;
const BEARER_OR_KEY_REGEX =
  /(?:\bBearer\s+[A-Za-z0-9._-]{8,}|-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----)/i;
const RAW_ECPAY_ID_REGEX =
  /(?<![A-Za-z0-9])(?:mbr_[0-9a-f]{32}|DR[0-9A-F]{18})(?![A-Za-z0-9])/;
const TW_NATIONAL_ID_REGEX = /(?<![A-Za-z0-9])[A-Z][12]\d{8}(?![A-Za-z0-9])/;
const TW_MOBILE_REGEX = /(?<!\d)09\d{2}[- ]?\d{3}[- ]?\d{3}(?!\d)/;
const TW_PHONE_REGEX =
  /(?<!\d)(?:\+?886[- ]?0?(?:9\d{2}[- ]?\d{3}[- ]?\d{3}|[2-8]\d[- ]?\d{3,4}[- ]?\d{3,4})|0[2-8]\d?[- ]?\d{3,4}[- ]?\d{4})(?!\d)/;
const NON_EXAMPLE_EMAIL_REGEX =
  /[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/i;
const RECEIPT_PAYMENT_METHOD_DISPLAY_REGEX =
  /^(?:測試卡|[A-Za-z0-9_-](?:[A-Za-z0-9 _-]{0,38}[A-Za-z0-9_-])?) ••••(\d{4})$/;
const KEY_RING_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;
const BASE64_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;

function dedupe(items: readonly string[]): string[] {
  return [...new Set(items)];
}

export function isValidFullSha(value: unknown): value is string {
  return typeof value === "string" && FULL_COMMIT_SHA_REGEX.test(value);
}

export function isValidDigest12(value: unknown): value is string {
  return typeof value === "string" && DIGEST12_REGEX.test(value);
}

export function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && STRICT_UUID_REGEX.test(value);
}

function normalizeCanonicalUuid(value: unknown): string | null {
  if (!isValidUuid(value)) {
    return null;
  }
  return paymentMethodId(value);
}

function normalizeOrderId(value: unknown): string | null {
  if (!isNonEmptyString(value)) {
    return null;
  }
  const trimmed = value.trim();
  return isValidUuid(trimmed) ? paymentMethodId(trimmed) : trimmed;
}

function normalizePrefixedUuidKey(
  value: unknown,
  prefix: "pax-payment:" | "pax:capture:" | "pax:refund:",
): string | null {
  if (!isNonEmptyString(value)) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.startsWith(prefix)) {
    const suffix = trimmed.slice(prefix.length);
    if (isValidUuid(suffix)) {
      return `${prefix}${paymentMethodId(suffix)}`;
    }
  }
  return trimmed;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isPaxRecorderScalar(
  value: unknown,
): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function isHttpStatus(value: unknown): value is number {
  return isSafeInt(value) && value >= 100 && value <= 599;
}

function isHttpOkStatus(value: unknown): value is number {
  return isSafeInt(value) && value >= 200 && value <= 299;
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, "");
}

function isStrictlyValidHashValue(
  keyName: string | null,
  value: string,
): boolean {
  if (!keyName) {
    return false;
  }
  if (keyName === "candidateSha") {
    return isValidFullSha(value);
  }
  if (keyName === "referenceTokenHash") {
    return SHA256_PREF_REGEX.test(value);
  }
  if (keyName.endsWith("_sha256")) {
    return /^(?:sha256:)?[0-9a-f]{64}$/.test(value);
  }
  if (keyName.endsWith("_sha12")) {
    return isValidDigest12(value);
  }
  return false;
}

function isPaymentTokenKeyRingObject(obj: Record<string, unknown>): boolean {
  if (
    typeof obj.activeKeyId !== "string" ||
    !KEY_RING_ID_REGEX.test(obj.activeKeyId) ||
    !isPlainObject(obj.keys)
  ) {
    return false;
  }
  const entries = Object.entries(obj.keys);
  if (entries.length === 0) {
    return false;
  }
  let hasActiveKey = false;
  for (const [id, val] of entries) {
    if (
      !KEY_RING_ID_REGEX.test(id) ||
      typeof val !== "string" ||
      !BASE64_REGEX.test(val)
    ) {
      return false;
    }
    const decoded = Buffer.from(val, "base64");
    if (decoded.toString("base64") !== val || decoded.length !== 32) {
      return false;
    }
    if (id === obj.activeKeyId) {
      hasActiveKey = true;
    }
  }
  return hasActiveKey;
}

function isSerializedPaymentTokenKeyRing(text: string): boolean {
  const trimmed = text.trim();
  if (
    !trimmed.startsWith("{") ||
    !trimmed.includes('"activeKeyId"') ||
    !trimmed.includes('"keys"')
  ) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isPlainObject(parsed) && isPaymentTokenKeyRingObject(parsed);
  } catch {
    return false;
  }
}

function isEcpayEnvelopeObject(obj: Record<string, unknown>): boolean {
  let hasHeaderOrTransCode = false;
  let hasEncryptedData = false;
  for (const [k, v] of Object.entries(obj)) {
    const normalized = normalizeKey(k);
    if (
      normalized === "rqheader" ||
      normalized === "rpheader" ||
      normalized === "transcode"
    ) {
      hasHeaderOrTransCode = true;
    }
    if (
      (normalized === "data" || normalized === "resultdata") &&
      v !== null &&
      v !== undefined &&
      v !== ""
    ) {
      hasEncryptedData = true;
    }
  }
  return hasHeaderOrTransCode && hasEncryptedData;
}

function isEncryptedPaymentTokenObject(obj: Record<string, unknown>): boolean {
  if (
    obj.version !== 1 ||
    typeof obj.keyId !== "string" ||
    !KEY_RING_ID_REGEX.test(obj.keyId) ||
    typeof obj.nonce !== "string" ||
    !BASE64_REGEX.test(obj.nonce) ||
    typeof obj.tag !== "string" ||
    !BASE64_REGEX.test(obj.tag) ||
    typeof obj.ciphertext !== "string" ||
    !BASE64_REGEX.test(obj.ciphertext)
  ) {
    return false;
  }
  const nonceBuf = Buffer.from(obj.nonce, "base64");
  const tagBuf = Buffer.from(obj.tag, "base64");
  const cipherBuf = Buffer.from(obj.ciphertext, "base64");
  return (
    nonceBuf.toString("base64") === obj.nonce &&
    nonceBuf.length === 12 &&
    tagBuf.toString("base64") === obj.tag &&
    tagBuf.length === 16 &&
    cipherBuf.toString("base64") === obj.ciphertext &&
    cipherBuf.length > 0
  );
}

const MAX_NESTED_PAYLOAD_SCAN_DEPTH = 16;

type SerializedScanResult = "clean" | "leak" | "depth_exceeded";

function mergeSerializedScanResult(
  a: SerializedScanResult,
  b: SerializedScanResult,
): SerializedScanResult {
  if (a === "leak" || b === "leak") {
    return "leak";
  }
  if (a === "depth_exceeded" || b === "depth_exceeded") {
    return "depth_exceeded";
  }
  return "clean";
}

function stripErrorPrefixes(text: string): string[] {
  const candidates: string[] = [];
  let current = text.trim();
  for (let i = 0; i < 4; i += 1) {
    const match = /^[A-Za-z_$][A-Za-z0-9_$.-]{0,63}:\s+([\s\S]+)$/.exec(
      current,
    );
    if (!match || !match[1]) {
      break;
    }
    const stripped = match[1].trim();
    if (!stripped || stripped === current) {
      break;
    }
    candidates.push(stripped);
    current = stripped;
  }
  return candidates;
}

function looksLikeSerializedStructuredText(text: string): boolean {
  const toCheck = [text.trim(), ...stripErrorPrefixes(text)];
  for (const candidate of toCheck) {
    if (!candidate) {
      continue;
    }
    if (
      (candidate.startsWith("{") && candidate.endsWith("}")) ||
      (candidate.startsWith("[") && candidate.endsWith("]")) ||
      (candidate.startsWith('"') &&
        candidate.endsWith('"') &&
        candidate.length >= 2)
    ) {
      return true;
    }
    if (
      (candidate.includes("{") || candidate.includes("[")) &&
      (candidate.includes(":") || candidate.includes('"'))
    ) {
      return true;
    }
    if (/(?:^|[&\s?,;])([A-Za-z0-9_.-]+)=([^&\s]+)/.test(candidate)) {
      return true;
    }
  }
  return false;
}

function scanSerializedKeyValueSnippetForLeaks(text: string): boolean {
  const pairRegexes = [
    /(?:\\?["'])([A-Za-z0-9_.-]{2,64})(?:\\?["'])\s*(?::|=>)/g,
    /(?<=^|[{[,;(\s])([A-Za-z_][A-Za-z0-9_.-]{1,63})\s*(?::|=>)/g,
  ];
  let hasEnvelopeHeader = false;
  let hasEnvelopeData = false;
  let hasKeyRingActiveId = false;
  let hasKeyRingKeys = false;
  for (const pairRegex of pairRegexes) {
    for (const match of text.matchAll(pairRegex)) {
      const rawKey = match[1];
      if (!rawKey) {
        continue;
      }
      const valueStart = (match.index ?? 0) + match[0].length;
      const rawVal =
        text
          .slice(valueStart)
          .match(/^[^,}\]\r\n]*/)?.[0]
          ?.trim() ?? "";
      const isEmptyValue =
        rawVal === "" ||
        rawVal === '""' ||
        rawVal === "''" ||
        rawVal === '\\"\\"' ||
        rawVal === "\\'\\'" ||
        /^null(?:\b|$)/i.test(rawVal) ||
        /^undefined(?:\b|$)/i.test(rawVal);
      if (isEmptyValue) {
        continue;
      }
      const normKey = normalizeKey(rawKey);
      if (
        FORBIDDEN_RAW_SECRET_KEYS.has(normKey) ||
        FORBIDDEN_RAW_PII_KEYS.has(normKey)
      ) {
        return true;
      }
      if (
        normKey === "rqheader" ||
        normKey === "rpheader" ||
        normKey === "transcode"
      ) {
        hasEnvelopeHeader = true;
      }
      if (normKey === "data" || normKey === "resultdata") {
        hasEnvelopeData = true;
      }
      if (normKey === "activekeyid") {
        hasKeyRingActiveId = true;
      }
      if (normKey === "keys") {
        hasKeyRingKeys = true;
      }
      if (
        (hasEnvelopeHeader && hasEnvelopeData) ||
        (hasKeyRingActiveId && hasKeyRingKeys)
      ) {
        return true;
      }
    }
  }
  return false;
}

function extractEmbeddedJsonCandidates(text: string): {
  candidates: string[];
  limitExceeded: boolean;
  hasUnclosedStructured: boolean;
} {
  const candidates: string[] = [];
  const stack: string[] = [];
  let start = -1;
  let inString = false;
  let stringStart = -1;
  let escaped = false;
  let limitExceeded = false;
  let hasUnclosedStructured = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
        stringStart = -1;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      stringStart = i;
      continue;
    }
    if (ch === "{" || ch === "[") {
      if (stack.length === 0) {
        start = i;
      }
      stack.push(ch === "{" ? "}" : "]");
    } else if ((ch === "}" || ch === "]") && stack.length > 0) {
      const expected = stack[stack.length - 1];
      if (ch === expected) {
        stack.pop();
        if (stack.length === 0 && start >= 0) {
          const slice = text.slice(start, i + 1);
          if (slice.length > 2) {
            if (candidates.length < 16) {
              candidates.push(slice);
            } else {
              limitExceeded = true;
            }
          }
          start = -1;
        }
      } else {
        if (
          start >= 0 &&
          looksLikeSerializedStructuredText(text.slice(start, i + 1))
        ) {
          hasUnclosedStructured = true;
        }
        stack.length = 0;
        start = -1;
      }
    }
  }

  if (
    stack.length > 0 &&
    start >= 0 &&
    looksLikeSerializedStructuredText(text.slice(start))
  ) {
    hasUnclosedStructured = true;
  } else if (inString && stringStart >= 0) {
    const tail = text.slice(stringStart);
    if (
      tail.includes("{") ||
      tail.includes("[") ||
      tail.includes('\\"') ||
      /"[A-Za-z0-9_.-]{2,64}"\s*:/.test(tail)
    ) {
      hasUnclosedStructured = true;
    }
  }

  const quotedMatches = text.match(/"(?:\\.|[^"\\]){4,}"/g);
  if (quotedMatches) {
    let added = 0;
    for (const q of quotedMatches) {
      if (q.includes("{") || q.includes("[") || q.includes('\\"')) {
        if (added >= 8 || candidates.length >= 24) {
          limitExceeded = true;
          break;
        }
        candidates.push(q);
        added += 1;
      }
    }
  }
  return { candidates, limitExceeded, hasUnclosedStructured };
}

function scanNestedValueForLeaks(
  value: unknown,
  visited = new WeakSet<object>(),
  depth = 0,
  keyName: string | null = null,
): SerializedScanResult {
  if (typeof value === "string") {
    const digitsOnly = value.replace(/[\s-]/g, "");
    const withoutUuids = value.replace(UUID_REGEX, " ");
    const skipHashPatterns = isStrictlyValidHashValue(keyName, value);
    if (
      BEARER_OR_KEY_REGEX.test(value) ||
      RAW_ECPAY_ID_REGEX.test(value) ||
      isSerializedPaymentTokenKeyRing(value) ||
      digitsOnly.includes(STAGE_TEST_CARD.number) ||
      (!skipHashPatterns && PAN_DIGIT_RUN_REGEX.test(withoutUuids)) ||
      TW_NATIONAL_ID_REGEX.test(withoutUuids) ||
      (!skipHashPatterns && TW_MOBILE_REGEX.test(withoutUuids)) ||
      (!skipHashPatterns && TW_PHONE_REGEX.test(withoutUuids)) ||
      NON_EXAMPLE_EMAIL_REGEX.test(value)
    ) {
      return "leak";
    }
    return scanSerializedPayloadString(value, visited, depth + 1);
  }
  if (Array.isArray(value)) {
    if (visited.has(value)) {
      return "clean";
    }
    if (depth >= MAX_NESTED_PAYLOAD_SCAN_DEPTH) {
      return value.length > 0 ? "depth_exceeded" : "clean";
    }
    visited.add(value);
    let result: SerializedScanResult = "clean";
    for (const item of value) {
      result = mergeSerializedScanResult(
        result,
        scanNestedValueForLeaks(item, visited, depth + 1, keyName),
      );
      if (result === "leak") {
        return "leak";
      }
    }
    return result;
  }
  if (!isPlainObject(value)) {
    return "clean";
  }
  if (visited.has(value)) {
    return "clean";
  }
  if (
    isPaymentTokenKeyRingObject(value) ||
    isEncryptedPaymentTokenObject(value) ||
    isEcpayEnvelopeObject(value)
  ) {
    return "leak";
  }
  const entries = Object.entries(value);
  if (depth >= MAX_NESTED_PAYLOAD_SCAN_DEPTH) {
    return entries.length > 0 ? "depth_exceeded" : "clean";
  }
  visited.add(value);
  const looksLikeEcpayEnvelope = isEcpayEnvelopeObject(value);
  let result: SerializedScanResult = "clean";
  for (const [k, v] of entries) {
    const normalized = normalizeKey(k);
    if (
      (FORBIDDEN_RAW_SECRET_KEYS.has(normalized) ||
        FORBIDDEN_RAW_PII_KEYS.has(normalized) ||
        (looksLikeEcpayEnvelope && normalized === "data")) &&
      v !== null &&
      v !== undefined &&
      v !== ""
    ) {
      return "leak";
    }
    if (!KNOWN_FIXED_SCHEMA_KEYS.has(k)) {
      result = mergeSerializedScanResult(
        result,
        scanNestedValueForLeaks(k, visited, depth + 1, null),
      );
      if (result === "leak") {
        return "leak";
      }
    }
    result = mergeSerializedScanResult(
      result,
      scanNestedValueForLeaks(v, visited, depth + 1, k),
    );
    if (result === "leak") {
      return "leak";
    }
  }
  return result;
}

function scanSerializedPayloadString(
  text: string,
  visited = new WeakSet<object>(),
  depth = 0,
): SerializedScanResult {
  const trimmed = text.trim();
  if (!trimmed) {
    return "clean";
  }
  if (depth >= MAX_NESTED_PAYLOAD_SCAN_DEPTH) {
    return looksLikeSerializedStructuredText(trimmed)
      ? "depth_exceeded"
      : "clean";
  }

  let result: SerializedScanResult = "clean";
  const candidates = [trimmed, ...stripErrorPrefixes(trimmed)];

  for (const cand of candidates) {
    if (
      (cand.includes(":") || cand.includes("=>")) &&
      scanSerializedKeyValueSnippetForLeaks(cand)
    ) {
      return "leak";
    }
    const looksJsonObject = cand.startsWith("{") && cand.endsWith("}");
    const looksJsonArray = cand.startsWith("[") && cand.endsWith("]");
    const looksJsonString =
      cand.startsWith('"') && cand.endsWith('"') && cand.length >= 2;
    const looksJsonValue = looksJsonObject || looksJsonArray || looksJsonString;

    if (looksJsonObject) {
      try {
        const normalized = normalizeEcpayEnvelopeInput(cand);
        if (isPlainObject(normalized)) {
          result = mergeSerializedScanResult(
            result,
            scanNestedValueForLeaks(normalized, visited, depth + 1),
          );
          if (result === "leak") {
            return "leak";
          }
        }
      } catch {
        // Fall back to direct JSON/form inspection for partial or non-standard payloads.
      }
    }

    let parsedFullJson = false;
    if (looksJsonValue) {
      try {
        const parsed: unknown = JSON.parse(cand);
        if (
          typeof parsed === "string" ||
          isPlainObject(parsed) ||
          Array.isArray(parsed)
        ) {
          parsedFullJson = true;
          result = mergeSerializedScanResult(
            result,
            scanNestedValueForLeaks(parsed, visited, depth + 1),
          );
          if (result === "leak") {
            return "leak";
          }
        }
      } catch {
        // Fall through to embedded JSON / form inspection.
      }
    }

    if (
      !parsedFullJson &&
      (cand.includes("{") || cand.includes("[") || cand.includes('"'))
    ) {
      const extracted = extractEmbeddedJsonCandidates(cand);
      for (const embedded of extracted.candidates) {
        try {
          const parsed: unknown = JSON.parse(embedded);
          if (
            typeof parsed === "string" ||
            isPlainObject(parsed) ||
            Array.isArray(parsed)
          ) {
            result = mergeSerializedScanResult(
              result,
              scanNestedValueForLeaks(parsed, visited, depth + 1),
            );
            if (result === "leak") {
              return "leak";
            }
          }
        } catch {
          // Ignore malformed non-JSON bracketed snippets.
        }
      }
      if (extracted.limitExceeded || extracted.hasUnclosedStructured) {
        result = mergeSerializedScanResult(result, "depth_exceeded");
      }
    }

    if (cand.includes("=")) {
      try {
        const normalized = normalizeEcpayEnvelopeInput(cand);
        if (isPlainObject(normalized)) {
          result = mergeSerializedScanResult(
            result,
            scanNestedValueForLeaks(normalized, visited, depth + 1),
          );
          if (result === "leak") {
            return "leak";
          }
        }
      } catch {
        // Fall back to form entry inspection for non-ECPay form values.
      }
      const params = new URLSearchParams(cand);
      for (const [k, v] of params.entries()) {
        if (!v) {
          continue;
        }
        const normKey = normalizeKey(k);
        if (
          FORBIDDEN_RAW_SECRET_KEYS.has(normKey) ||
          FORBIDDEN_RAW_PII_KEYS.has(normKey)
        ) {
          return "leak";
        }
        result = mergeSerializedScanResult(
          result,
          scanNestedValueForLeaks(v, visited, depth + 1, k),
        );
        if (result === "leak") {
          return "leak";
        }
      }
      const kvRegex = /([A-Za-z0-9_.-]+)=([^&\s]+)/g;
      for (const match of cand.matchAll(kvRegex)) {
        const k = match[1];
        const v = match[2];
        if (!k || !v || v === "=") {
          continue;
        }
        const normKey = normalizeKey(k);
        if (
          FORBIDDEN_RAW_SECRET_KEYS.has(normKey) ||
          FORBIDDEN_RAW_PII_KEYS.has(normKey)
        ) {
          return "leak";
        }
        result = mergeSerializedScanResult(
          result,
          scanNestedValueForLeaks(v, visited, depth + 1, k),
        );
        if (result === "leak") {
          return "leak";
        }
      }
    }
  }

  return result;
}

/**
 * Recursively scans a de-identified evidence payload for raw PANs, secret
 * fields, bearer/private keys, raw PII identifiers, and malformed `*_sha12`
 * fields. Never echoes raw matched values in findings or paths.
 */
export function scanDeidentifiedPayloadForLeaks(
  payload: unknown,
): LeakFinding[] {
  const findings: LeakFinding[] = [];
  const visited = new WeakSet<object>();

  function scanKeyOrStringText(
    text: string,
    targetPath: string,
    keyName: string | null,
    allowStrictHashSkip: boolean,
  ): void {
    if (BEARER_OR_KEY_REGEX.test(text)) {
      findings.push({ path: targetPath, kind: "bearer_or_private_key" });
    }
    const serializedScan = scanSerializedPayloadString(text);
    if (
      RAW_ECPAY_ID_REGEX.test(text) ||
      isSerializedPaymentTokenKeyRing(text) ||
      serializedScan === "leak"
    ) {
      findings.push({ path: targetPath, kind: "forbidden_secret_field" });
    } else if (serializedScan === "depth_exceeded") {
      findings.push({ path: targetPath, kind: "unverified_nested_payload" });
    }
    const digitsOnly = text.replace(/[\s-]/g, "");
    const withoutUuids = text.replace(UUID_REGEX, " ");
    const skipPanRegex =
      allowStrictHashSkip && isStrictlyValidHashValue(keyName, text);
    if (
      digitsOnly.includes(STAGE_TEST_CARD.number) ||
      (!skipPanRegex && PAN_DIGIT_RUN_REGEX.test(withoutUuids))
    ) {
      findings.push({ path: targetPath, kind: "raw_card_pan" });
    }
    if (
      TW_NATIONAL_ID_REGEX.test(withoutUuids) ||
      (!skipPanRegex && TW_MOBILE_REGEX.test(withoutUuids)) ||
      (!skipPanRegex && TW_PHONE_REGEX.test(withoutUuids)) ||
      NON_EXAMPLE_EMAIL_REGEX.test(text)
    ) {
      findings.push({ path: targetPath, kind: "raw_pii_identifier" });
    }
  }

  function visit(
    value: unknown,
    currentPath: string,
    keyName: string | null,
    inArray: boolean,
  ): void {
    if (value === null || value === undefined) {
      return;
    }

    if (typeof value === "string") {
      if (
        inArray &&
        keyName &&
        keyName.endsWith("_sha12") &&
        !isValidDigest12(value)
      ) {
        findings.push({ path: currentPath, kind: "invalid_digest12_field" });
      }
      scanKeyOrStringText(value, currentPath, keyName, true);
      return;
    }

    if (typeof value === "number" || typeof value === "bigint") {
      if (typeof value === "bigint" || Number.isFinite(value)) {
        const text =
          typeof value === "bigint" ? value.toString() : String(value);
        const digitsOnly = text.replace(/[\s-]/g, "");
        if (
          digitsOnly.includes(STAGE_TEST_CARD.number) ||
          PAN_DIGIT_RUN_REGEX.test(text)
        ) {
          findings.push({ path: currentPath, kind: "raw_card_pan" });
        }
        if (TW_MOBILE_REGEX.test(text)) {
          findings.push({ path: currentPath, kind: "raw_pii_identifier" });
        }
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
        visit(value[idx], `${currentPath}[${idx}]`, keyName, true);
      }
      return;
    }

    const record = value as Record<string, unknown>;
    if (
      isPaymentTokenKeyRingObject(record) ||
      isEncryptedPaymentTokenObject(record) ||
      isEcpayEnvelopeObject(record)
    ) {
      findings.push({ path: currentPath, kind: "forbidden_secret_field" });
    }

    for (const [k, v] of Object.entries(record)) {
      const normalized = normalizeKey(k);
      const isForbiddenKey = FORBIDDEN_RAW_SECRET_KEYS.has(normalized);
      const isForbiddenPiiKey = FORBIDDEN_RAW_PII_KEYS.has(normalized);
      const isKnownFixedKey = KNOWN_FIXED_SCHEMA_KEYS.has(k);
      const safeSegment =
        isKnownFixedKey || isForbiddenKey || isForbiddenPiiKey
          ? k
          : "[REDACTED_KEY]";
      const childPath = `${currentPath}.${safeSegment}`;

      if (!isKnownFixedKey) {
        scanKeyOrStringText(k, childPath, null, false);
      }

      if (isForbiddenKey && v !== null && v !== undefined && v !== "") {
        findings.push({ path: childPath, kind: "forbidden_secret_field" });
      }
      if (isForbiddenPiiKey && v !== null && v !== undefined && v !== "") {
        findings.push({ path: childPath, kind: "raw_pii_identifier" });
      }

      if (
        k.endsWith("_sha12") &&
        v !== null &&
        v !== undefined &&
        !isValidDigest12(v)
      ) {
        findings.push({ path: childPath, kind: "invalid_digest12_field" });
      }

      visit(v, childPath, k, false);
    }
  }

  visit(payload, "root", null, false);
  return findings;
}

interface ParsedTraceableRunUrl {
  url: URL;
  githubActionsRunId: string | null;
  githubActionsRunAttempt: string | null;
}

function parseTraceableRunUrl(
  runUrl: string | null | undefined,
): ParsedTraceableRunUrl | null {
  if (!isNonEmptyString(runUrl)) {
    return null;
  }
  const raw = runUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    !host.includes(".") ||
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "[::1]" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".invalid") ||
    host.endsWith(".example")
  ) {
    return null;
  }
  if (parsed.pathname.length <= 1) {
    return null;
  }
  if (parsed.pathname.includes("/actions/runs/") || host === "github.com") {
    const match =
      /^\/[^/]+\/[^/]+\/actions\/runs\/(\d+)(?:\/attempts\/([1-9]\d*))?\/?$/.exec(
        parsed.pathname,
      );
    if (!match) {
      return null;
    }
    return {
      url: parsed,
      githubActionsRunId: match[1]!,
      githubActionsRunAttempt: match[2] ?? null,
    };
  }
  return {
    url: parsed,
    githubActionsRunId: null,
    githubActionsRunAttempt: null,
  };
}

function doesRunIdMatchParsedUrl(
  parsedRun: ParsedTraceableRunUrl,
  trimmedRunId: string,
): boolean {
  if (/^local/i.test(trimmedRunId)) {
    return false;
  }
  if (parsedRun.githubActionsRunId !== null) {
    return (
      /^\d+$/.test(trimmedRunId) &&
      parsedRun.githubActionsRunId === trimmedRunId
    );
  }
  const segments = parsedRun.url.pathname.split("/").filter(Boolean);
  return segments.includes(trimmedRunId);
}

function validateRunProvenanceSelf(source: {
  runUrl?: unknown;
  runId?: unknown;
  runAttempt?: unknown;
}): string[] {
  const codes: string[] = [];
  const hasRunUrlField = source.runUrl !== undefined && source.runUrl !== null;
  const parsedRun = isNonEmptyString(source.runUrl)
    ? parseTraceableRunUrl(source.runUrl)
    : null;
  if (hasRunUrlField && parsedRun === null) {
    codes.push("invalid_run_url");
  }

  const hasRunIdField = source.runId !== undefined && source.runId !== null;
  const trimmedRunId = isNonEmptyString(source.runId)
    ? source.runId.trim()
    : null;
  if (hasRunIdField) {
    if (!trimmedRunId || /^local/i.test(trimmedRunId)) {
      codes.push("run_url_run_id_mismatch");
    } else if (
      parsedRun !== null &&
      !doesRunIdMatchParsedUrl(parsedRun, trimmedRunId)
    ) {
      codes.push("run_url_run_id_mismatch");
    }
  }

  const hasRunAttemptField =
    source.runAttempt !== undefined && source.runAttempt !== null;
  const trimmedRunAttempt = isNonEmptyString(source.runAttempt)
    ? source.runAttempt.trim()
    : null;
  if (hasRunAttemptField) {
    if (!trimmedRunAttempt || !/^[1-9]\d*$/.test(trimmedRunAttempt)) {
      codes.push("run_url_run_attempt_mismatch");
    } else if (
      parsedRun !== null &&
      parsedRun.githubActionsRunAttempt !== null &&
      trimmedRunAttempt !== parsedRun.githubActionsRunAttempt
    ) {
      codes.push("run_url_run_attempt_mismatch");
    }
  }

  return dedupe(codes);
}

function hasLocalOrUnverifiedRunUrl(
  runUrl: string | null | undefined,
): boolean {
  return parseTraceableRunUrl(runUrl) === null;
}

/**
 * Detects any synthetic/offline fixture indicators anywhere in the bundle.
 * Legitimate sandbox/Stage terms (`"sandbox"`, `"Stage"`, `"ecpay"`,
 * `"pax-psp-sandbox"`) are explicitly allowed without triggering false positives.
 */
export function detectSyntheticIndicators(
  bundle: SrLiveFinanceEvidenceBundle,
): boolean {
  if (!isPlainObject(bundle)) {
    return true;
  }
  if (bundle.evidenceOrigin !== "live_sandbox_run") {
    return true;
  }
  if (
    isPlainObject(bundle.sandboxAuthorization) &&
    bundle.sandboxAuthorization.isSynthetic === true
  ) {
    return true;
  }
  if (
    Array.isArray(bundle.scenarios) &&
    bundle.scenarios.some((s) => isPlainObject(s) && s.isSynthetic === true)
  ) {
    return true;
  }
  if (
    (isPlainObject(bundle.issuerEligibility) &&
      bundle.issuerEligibility.isSynthetic === true) ||
    (isPlainObject(bundle.paymentRecovery) &&
      bundle.paymentRecovery.isSynthetic === true) ||
    (isPlainObject(bundle.refundRecord) &&
      bundle.refundRecord.isSynthetic === true) ||
    (Array.isArray(bundle.refundRecords) &&
      bundle.refundRecords.some(
        (record) => isPlainObject(record) && record.isSynthetic === true,
      )) ||
    (isPlainObject(bundle.erpReconciliation) &&
      bundle.erpReconciliation.isSynthetic === true)
  ) {
    return true;
  }
  const auth = bundle.sandboxAuthorization;
  if (isPlainObject(auth)) {
    if (hasLocalOrUnverifiedRunUrl(auth.runUrl)) {
      return true;
    }
    if (
      (isNonEmptyString(auth.provider) &&
        SYNTHETIC_MARKER_REGEX.test(auth.provider)) ||
      (isNonEmptyString(auth.authorizationRef) &&
        SYNTHETIC_MARKER_REGEX.test(auth.authorizationRef)) ||
      (isNonEmptyString(auth.runUrl) &&
        SYNTHETIC_MARKER_REGEX.test(auth.runUrl)) ||
      (isNonEmptyString(auth.runId) && SYNTHETIC_MARKER_REGEX.test(auth.runId))
    ) {
      return true;
    }
  }
  if (isPlainObject(bundle.issuerEligibility)) {
    const ie = bundle.issuerEligibility;
    if (
      (isNonEmptyString(ie.adapterCode) &&
        SYNTHETIC_MARKER_REGEX.test(ie.adapterCode)) ||
      (isNonEmptyString(ie.verificationReasonCode) &&
        SYNTHETIC_MARKER_REGEX.test(ie.verificationReasonCode))
    ) {
      return true;
    }
  }
  if (isPlainObject(bundle.paymentRecovery)) {
    const pr = bundle.paymentRecovery;
    if (
      (isNonEmptyString(pr.providerAdapterName) &&
        SYNTHETIC_MARKER_REGEX.test(pr.providerAdapterName)) ||
      (isNonEmptyString(pr.idempotencyKey) &&
        SYNTHETIC_MARKER_REGEX.test(pr.idempotencyKey))
    ) {
      return true;
    }
  }
  if (isPlainObject(bundle.erpReconciliation)) {
    const erp = bundle.erpReconciliation;
    if (
      (isNonEmptyString(erp.erpSystemContractRef) &&
        SYNTHETIC_MARKER_REGEX.test(erp.erpSystemContractRef)) ||
      (isNonEmptyString(erp.internalIssueId) &&
        SYNTHETIC_MARKER_REGEX.test(erp.internalIssueId))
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

  if (!isPlainObject(auth)) {
    rejectionCodes.push("missing_sandbox_authorization");
    missingEvidence.push("missing_sandbox_authorization");
    return { valid: false, rejectionCodes, missingEvidence };
  }

  if (auth.authorizationSource === "timeout_fallback") {
    rejectionCodes.push("timeout_cannot_substitute_authorization");
  } else if (auth.authorizationSource !== "explicit_grant") {
    rejectionCodes.push("sandbox_authorization_unverified");
  }
  if (auth.authorized !== true) {
    rejectionCodes.push("sandbox_not_authorized");
  }
  if (auth.isolatedSandbox !== true || auth.productionMoneyForbidden !== true) {
    rejectionCodes.push("sandbox_isolation_required");
  }
  if (
    (auth.environmentMode !== "sandbox" && auth.environmentMode !== "stage") ||
    auth.serverType === "Prod" ||
    (auth.serverType !== undefined &&
      auth.serverType !== null &&
      auth.serverType !== "Stage") ||
    auth.sandboxFlag === false ||
    (auth.sandboxFlag !== undefined &&
      auth.sandboxFlag !== null &&
      !isBoolean(auth.sandboxFlag))
  ) {
    rejectionCodes.push("production_or_non_isolated_environment_rejected");
  }
  if (auth.serverType == null || auth.sandboxFlag == null) {
    rejectionCodes.push("missing_stage_isolation_evidence");
    missingEvidence.push("missing_stage_isolation_evidence");
  }
  if (
    !isNonEmptyString(auth.provider) ||
    NON_REAL_PROVIDERS.has(auth.provider.trim().toLowerCase())
  ) {
    rejectionCodes.push("non_real_payment_provider_rejected");
  } else if (auth.provider.trim().toLowerCase() !== "ecpay") {
    rejectionCodes.push("unsupported_stage_payment_provider");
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
  const parsedRun = parseTraceableRunUrl(auth.runUrl);
  const trimmedRunId = isNonEmptyString(auth.runId) ? auth.runId.trim() : null;
  const selfProvenanceCodes = validateRunProvenanceSelf(auth);
  rejectionCodes.push(...selfProvenanceCodes);
  if (evidenceOrigin === "live_sandbox_run") {
    if (!parsedRun || !trimmedRunId || selfProvenanceCodes.length > 0) {
      missingEvidence.push("missing_traceable_run_provenance");
    }
  }

  return {
    valid: rejectionCodes.length === 0 && missingEvidence.length === 0,
    rejectionCodes: dedupe(rejectionCodes),
    missingEvidence: dedupe(missingEvidence),
  };
}

function validateEcpayCapturePolicy(
  policy: unknown,
): PaymentCapturePolicy | null {
  try {
    const serialized = JSON.stringify(policy);
    if (!serialized) {
      return null;
    }
    return paymentCapturePolicyFromEnv(
      {
        PAX_PAYMENT_CAPTURE_ENABLED: "true",
        PAX_PAYMENT_CAPTURE_POLICY: serialized,
      },
      {
        provider: { name: "ecpay", available: true },
        cipher: {},
      } as unknown as PaymentRuntime,
    );
  } catch {
    return null;
  }
}

function normalizePaxRefundClassification(
  value: unknown,
):
  | "stage_refund_succeeded_via_product_controller"
  | "stage_refund_not_supported_or_unconfirmed_in_stage"
  | "not_attempted"
  | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (
    trimmed === "stage_refund_succeeded_via_product_controller" ||
    trimmed === "not_attempted"
  ) {
    return trimmed;
  }
  if (
    trimmed === "stage_refund_not_supported_or_unconfirmed_in_stage" ||
    trimmed.startsWith("stage_refund_not_supported_or_unconfirmed_in_stage —")
  ) {
    return "stage_refund_not_supported_or_unconfirmed_in_stage";
  }
  return null;
}

interface ParsedRefundStep {
  status: "passed" | "failed" | "skipped";
  outcome: Record<string, unknown>;
  validSucceededTuple: boolean;
  validUnconfirmedTuple: boolean;
}

interface ParsedReceiptCall {
  index: number;
  step: string;
  endpoint: string;
  host: string;
  startedAt: string;
  durationMs: number;
  httpStatus: number | null;
  transCode: number | null;
  rtnCode: number | null;
  rtnMsg: string | null;
  responseVerified: boolean;
  fields: Record<string, unknown>;
  error: string | null;
}

type ReadbackCallClassification =
  | {
      kind: "completed";
      tradeNo_sha12: string;
      hasValidTradeStatus: true;
      unavailableCode: false;
      sourceAmbiguous: boolean;
    }
  | {
      kind: "pending";
      hasValidTradeStatus: boolean;
      unavailableCode: boolean;
      sourceAmbiguous: boolean;
    }
  | {
      kind: "declined";
      hasValidTradeStatus: true;
      unavailableCode: false;
      sourceAmbiguous: boolean;
    }
  | {
      kind: "unknown";
      hasValidTradeStatus: boolean;
      unavailableCode: boolean;
      sourceAmbiguous: boolean;
    }
  | {
      kind: "invalid_source";
      hasValidTradeStatus: false;
      unavailableCode: false;
      sourceAmbiguous: false;
    };

interface RefundCallSummary {
  doActionAttempted: boolean;
  doActionHttp: number | null;
  doActionRtnCode: number | null;
  queryTradeHttp: number | null;
  queryTradeRtnCode: number | null;
  queryTradeCloseStatus: string | null;
  queryTradeTradeStatus: string | null;
}

type RefundCallsOutcome =
  | { kind: "none" }
  | { kind: "invalid_sequence" }
  | ({
      kind: "completed";
      httpStatus: 201;
      dbStatus: "refunded";
      journalOutcome: "completed";
      errorCode: null;
      maskedLifecycleUnrecorded?: boolean;
    } & RefundCallSummary)
  | ({
      kind: "failed";
      httpStatus: 409;
      dbStatus: "captured";
      journalOutcome: "failed";
      errorCode: "payment_refund_failed";
      maskedLifecycleUnrecorded?: boolean;
    } & RefundCallSummary)
  | ({
      kind: "unknown";
      httpStatus: 503;
      dbStatus: "captured";
      journalOutcome: "unknown";
      errorCode: "payment_processing_pending";
      maskedLifecycleUnrecorded?: boolean;
    } & RefundCallSummary)
  | ({
      kind: "ambiguous_refunded_masked_fields";
    } & RefundCallSummary)
  | ({
      kind: "ambiguous_query_only";
      maskedSource: "status" | "closeStatus" | null;
    } & RefundCallSummary);

function isApprovedStage3dsHost(value: unknown): boolean {
  return (
    isNonEmptyString(value) &&
    ECPAY_STAGE_APPROVED_3DS_HOSTS.has(value.trim().toLowerCase())
  );
}

function isAllowedStageCardFrameHost(value: unknown): boolean {
  if (!isNonEmptyString(value)) {
    return false;
  }
  const host = value.trim().toLowerCase();
  if (ECPAY_STAGE_APPROVED_3DS_HOSTS.has(host)) {
    return true;
  }
  if (host === "127.0.0.1" || host === "localhost" || host === "[::1]") {
    return true;
  }
  const localWithPort = /^(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)$/.exec(host);
  if (localWithPort) {
    const port = Number(localWithPort[1]);
    return Number.isSafeInteger(port) && port >= 1 && port <= 65535;
  }
  return false;
}

function isVerifiedOkEcpayCall(c: {
  httpStatus: number | null;
  transCode: number | null;
  responseVerified: boolean;
  error: string | null;
}): boolean {
  return (
    isHttpOkStatus(c.httpStatus) &&
    (c.transCode === 1 || c.transCode === null) &&
    c.responseVerified === true &&
    c.error === null
  );
}

const ALLOWED_TRADE_STATUS_SOURCES = new Set([
  "OrderInfo.TradeStatus",
  "TradeStatus",
]);

function classifyEcpayReadbackCall(
  q: ParsedReceiptCall,
): ReadbackCallClassification {
  if (!isVerifiedOkEcpayCall(q) || q.rtnCode === null) {
    return {
      kind: "unknown",
      hasValidTradeStatus: false,
      unavailableCode: false,
      sourceAmbiguous: false,
    };
  }
  if (ECPAY_CAPTURE_PENDING_CONFIRMATION_CODES.has(q.rtnCode)) {
    return {
      kind: "pending",
      hasValidTradeStatus: false,
      unavailableCode: false,
      sourceAmbiguous: false,
    };
  }
  const hasSourceKey =
    Object.hasOwn(q.fields, "tradeStatusSource") &&
    q.fields.tradeStatusSource !== undefined;
  const hasLowerTradeStatus =
    Object.hasOwn(q.fields, "tradeStatus") &&
    q.fields.tradeStatus !== undefined;
  const hasUpperTradeStatus =
    Object.hasOwn(q.fields, "TradeStatus") &&
    q.fields.TradeStatus !== undefined;

  if (hasSourceKey) {
    if (
      typeof q.fields.tradeStatusSource !== "string" ||
      !ALLOWED_TRADE_STATUS_SOURCES.has(q.fields.tradeStatusSource)
    ) {
      return {
        kind: "invalid_source",
        hasValidTradeStatus: false,
        unavailableCode: false,
        sourceAmbiguous: false,
      };
    }
    if (
      hasLowerTradeStatus &&
      hasUpperTradeStatus &&
      String(q.fields.tradeStatus).trim() !==
        String(q.fields.TradeStatus).trim()
    ) {
      return {
        kind: "invalid_source",
        hasValidTradeStatus: false,
        unavailableCode: false,
        sourceAmbiguous: false,
      };
    }
  }

  const rawTradeStatus = hasLowerTradeStatus
    ? q.fields.tradeStatus
    : q.fields.TradeStatus;
  if (
    typeof rawTradeStatus !== "string" &&
    (typeof rawTradeStatus !== "number" || !Number.isFinite(rawTradeStatus))
  ) {
    if (hasSourceKey) {
      return {
        kind: "invalid_source",
        hasValidTradeStatus: false,
        unavailableCode: false,
        sourceAmbiguous: false,
      };
    }
    return {
      kind: "unknown",
      hasValidTradeStatus: false,
      unavailableCode: false,
      sourceAmbiguous: false,
    };
  }
  const trimmedTradeStatus = String(rawTradeStatus).trim();
  if (trimmedTradeStatus === "") {
    if (hasSourceKey) {
      return {
        kind: "invalid_source",
        hasValidTradeStatus: false,
        unavailableCode: false,
        sourceAmbiguous: false,
      };
    }
    return {
      kind: "unknown",
      hasValidTradeStatus: false,
      unavailableCode: false,
      sourceAmbiguous: false,
    };
  }
  // When tradeStatusSource is recorded by maskedResponseFields, it follows
  // EcpayPaymentProvider.readCapture precedence (OrderInfo.TradeStatus ?? data.TradeStatus),
  // so sourceAmbiguous is false. Legacy receipts without tradeStatusSource stay ambiguous.
  const sourceAmbiguous = !hasSourceKey;
  const unavailableCode =
    q.rtnCode !== null &&
    q.rtnCode !== 1 &&
    ECPAY_CAPTURE_UNAVAILABLE_CODES.has(q.rtnCode);
  const tradeStatus = Number(trimmedTradeStatus);
  if (!Number.isSafeInteger(tradeStatus)) {
    const maskedScalarAmbiguous =
      sourceAmbiguous &&
      typeof rawTradeStatus === "string" &&
      /^[A-Za-z0-9_一-鿿]{1,24}$/.test(trimmedTradeStatus);
    return {
      kind: "unknown",
      hasValidTradeStatus: false,
      unavailableCode,
      sourceAmbiguous: maskedScalarAmbiguous,
    };
  }
  if (
    q.rtnCode === 1 &&
    tradeStatus === 1 &&
    isValidDigest12(q.fields.tradeNo_sha12)
  ) {
    return {
      kind: "completed",
      tradeNo_sha12: q.fields.tradeNo_sha12,
      hasValidTradeStatus: true,
      unavailableCode: false,
      sourceAmbiguous,
    };
  }
  if (tradeStatus === 1) {
    // Missing TradeNo on RtnCode=1 or contradictory RtnCode!=1 with TradeStatus=1.
    return {
      kind: "unknown",
      hasValidTradeStatus: true,
      unavailableCode,
      sourceAmbiguous,
    };
  }
  if (tradeStatus === 0) {
    return {
      kind: "pending",
      hasValidTradeStatus: true,
      unavailableCode,
      sourceAmbiguous,
    };
  }
  if (unavailableCode) {
    return {
      kind: "unknown",
      hasValidTradeStatus: true,
      unavailableCode: true,
      sourceAmbiguous,
    };
  }
  return {
    kind: "declined",
    hasValidTradeStatus: true,
    unavailableCode: false,
    sourceAmbiguous,
  };
}

type RefundParsedCloseState =
  | "REFUNDED"
  | "FAILED"
  | "PENDING_CLOSE"
  | "CLOSED"
  | "AUTHORIZED"
  | null;

function parseRtnValueStatus(rawStatus: unknown): RefundParsedCloseState {
  if (
    typeof rawStatus !== "string" &&
    (typeof rawStatus !== "number" || !Number.isFinite(rawStatus))
  ) {
    return null;
  }
  const normalized = String(rawStatus).trim().toUpperCase();
  if (!normalized) {
    return null;
  }
  if (
    ["CANCELLED", "UNAUTHORIZED", "REFUNDED", "VOIDED"].includes(normalized)
  ) {
    return "REFUNDED";
  }
  if (["FAILED", "REFUND_FAILED"].includes(normalized)) {
    return "FAILED";
  }
  if (
    [
      "TOBECLOSED",
      "PENDING_CLOSE",
      "PENDING",
      "CLOSING",
      "要關帳",
      "2",
    ].includes(normalized)
  ) {
    return "PENDING_CLOSE";
  }
  if (["CLOSED", "已關帳", "1"].includes(normalized)) {
    return "CLOSED";
  }
  if (["AUTHORIZED", "UNCLOSED", "已授權", "0"].includes(normalized)) {
    return "AUTHORIZED";
  }
  return null;
}

function parseRawCloseStatus(rawCloseStatus: unknown): RefundParsedCloseState {
  if (
    typeof rawCloseStatus !== "string" &&
    (typeof rawCloseStatus !== "number" || !Number.isFinite(rawCloseStatus))
  ) {
    return null;
  }
  const normalized = String(rawCloseStatus).trim().toUpperCase();
  if (!normalized) {
    return null;
  }
  if (["REFUNDED", "CANCELLED", "VOIDED"].includes(normalized)) {
    return "REFUNDED";
  }
  if (normalized === "REFUND_FAILED") {
    return "FAILED";
  }
  if (
    ["E", "PENDING_CLOSE", "CLOSING", "TOBECLOSED", "2"].includes(normalized)
  ) {
    return "PENDING_CLOSE";
  }
  if (["N", "AUTHORIZED", "UNCLOSED", "0"].includes(normalized)) {
    return "AUTHORIZED";
  }
  if (["R", "CLOSED", "1"].includes(normalized)) {
    return "CLOSED";
  }
  return null;
}

function parseRefundCloseState(q: ParsedReceiptCall): {
  state: RefundParsedCloseState;
  hasVisibleField: boolean;
  source: "status" | "closeStatus" | null;
} {
  let hasVisibleField = false;
  let hasNonEmptyStatusField = false;
  const rawStatus = Object.hasOwn(q.fields, "status")
    ? q.fields.status
    : q.fields.Status;
  if (
    (typeof rawStatus === "string" ||
      (typeof rawStatus === "number" && Number.isFinite(rawStatus))) &&
    String(rawStatus).trim() !== ""
  ) {
    hasVisibleField = true;
    hasNonEmptyStatusField = true;
    const statusState = parseRtnValueStatus(rawStatus);
    if (statusState !== null) {
      return { state: statusState, hasVisibleField: true, source: "status" };
    }
  }
  const rawClose = Object.hasOwn(q.fields, "closeStatus")
    ? q.fields.closeStatus
    : q.fields.CloseStatus;
  if (
    (typeof rawClose === "string" ||
      (typeof rawClose === "number" && Number.isFinite(rawClose))) &&
    String(rawClose).trim() !== ""
  ) {
    return {
      state: parseRawCloseStatus(rawClose),
      hasVisibleField: true,
      source: "closeStatus",
    };
  }
  return {
    state: null,
    hasVisibleField,
    source: hasNonEmptyStatusField ? "status" : null,
  };
}

const CREDIT_PROVENANCE_KEYS = [
  "rtnValuePresent",
  "statusSource",
  "rtnValueAmount",
  "rtnValueAmountSource",
  "rtnValueCloseDataSource",
  "rtnValueCloseDataCount",
  "rtnValueCloseDataStatuses",
  "rtnValueCloseDataAmounts",
  "rtnValueCloseDataTruncated",
  "closeStatusSource",
  "tradeState",
  "tradeStateSource",
  "refundStatus",
  "refundStatusSource",
  "refundAmount",
  "refundAmountSource",
] as const;

const ALLOWED_CREDIT_STATUS_SOURCES = new Set([
  "RtnValue.Status",
  "RtnValue.status",
  "Status",
]);
const ALLOWED_RTN_VALUE_AMOUNT_SOURCES = new Set([
  "RtnValue.amount",
  "RtnValue.Amount",
]);
const ALLOWED_CLOSE_DATA_SOURCES = new Set([
  "RtnValue.CloseData",
  "RtnValue.close_data",
]);
const ALLOWED_CLOSE_STATUS_SOURCES = new Set([
  "CardInfo.CloseStatus",
  "OrderInfo.CloseStatus",
  "CloseStatus",
  "RtnValue.CloseStatus",
]);
const ALLOWED_TRADE_STATE_SOURCES = new Set([
  "OrderInfo.TradeState",
  "TradeState",
]);
const ALLOWED_REFUND_STATUS_SOURCES = new Set([
  "OrderInfo.RefundStatus",
  "CardInfo.RefundStatus",
  "RefundStatus",
  "OrderInfo.CancelStatus",
  "CardInfo.CancelStatus",
  "CancelStatus",
  "OrderInfo.BackStatus",
  "CardInfo.BackStatus",
  "BackStatus",
]);
const ALLOWED_REFUND_AMOUNT_SOURCES = new Set([
  "OrderInfo.RefundAmount",
  "CardInfo.RefundAmount",
  "RefundAmount",
  "OrderInfo.TotalAmount",
  "TotalAmount",
]);

function hasAnyCreditProvenanceKey(fields: Record<string, unknown>): boolean {
  return CREDIT_PROVENANCE_KEYS.some(
    (key) => Object.hasOwn(fields, key) && fields[key] !== undefined,
  );
}

function hasOwnDefined(fields: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(fields, key) && fields[key] !== undefined;
}

function parseMaskedIntStringOrNaN(raw: unknown): number {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : NaN;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : NaN;
    }
  }
  return NaN;
}

function isValidMaskedAmountScalar(raw: unknown): boolean {
  return (
    raw === "invalid" || Number.isSafeInteger(parseMaskedIntStringOrNaN(raw))
  );
}

type CreditLifecycleProvenanceResult =
  | { kind: "legacy" }
  | { kind: "invalid" }
  | { kind: "truncated" }
  | {
      kind: "resolved";
      rtnValuePresent: boolean;
      rtnValueStatus: string | null;
      closeState: RefundParsedCloseState;
    };

function parseCreditLifecycleWithProvenance(
  fields: Record<string, unknown>,
  expectedTwd: number | null,
): CreditLifecycleProvenanceResult {
  if (!hasAnyCreditProvenanceKey(fields)) {
    return { kind: "legacy" };
  }
  if (typeof fields.rtnValuePresent !== "boolean") {
    return { kind: "invalid" };
  }
  const rtnValuePresent = fields.rtnValuePresent;

  // Reject conflicting case-variant scalar keys.
  if (
    hasOwnDefined(fields, "status") &&
    hasOwnDefined(fields, "Status") &&
    String(fields.status).trim() !== String(fields.Status).trim()
  ) {
    return { kind: "invalid" };
  }
  if (
    hasOwnDefined(fields, "closeStatus") &&
    hasOwnDefined(fields, "CloseStatus") &&
    String(fields.closeStatus).trim() !== String(fields.CloseStatus).trim()
  ) {
    return { kind: "invalid" };
  }

  // Validate status / statusSource
  let statusSource: string | null = null;
  let statusVal: string | null = null;
  if (hasOwnDefined(fields, "statusSource")) {
    if (
      typeof fields.statusSource !== "string" ||
      !ALLOWED_CREDIT_STATUS_SOURCES.has(fields.statusSource)
    ) {
      return { kind: "invalid" };
    }
    statusSource = fields.statusSource;
    if (statusSource.startsWith("RtnValue.") && !rtnValuePresent) {
      return { kind: "invalid" };
    }
    const rawStatus = hasOwnDefined(fields, "status")
      ? fields.status
      : fields.Status;
    if (
      (typeof rawStatus !== "string" &&
        (typeof rawStatus !== "number" || !Number.isFinite(rawStatus))) ||
      String(rawStatus).trim() === ""
    ) {
      return { kind: "invalid" };
    }
    statusVal = String(rawStatus).trim();
  } else if (
    hasOwnDefined(fields, "status") ||
    hasOwnDefined(fields, "Status")
  ) {
    return { kind: "invalid" };
  }

  // Validate rtnValueAmount / rtnValueCloseData*
  if (!rtnValuePresent) {
    if (
      hasOwnDefined(fields, "rtnValueAmount") ||
      hasOwnDefined(fields, "rtnValueAmountSource") ||
      hasOwnDefined(fields, "rtnValueCloseDataSource") ||
      hasOwnDefined(fields, "rtnValueCloseDataCount") ||
      hasOwnDefined(fields, "rtnValueCloseDataStatuses") ||
      hasOwnDefined(fields, "rtnValueCloseDataAmounts") ||
      hasOwnDefined(fields, "rtnValueCloseDataTruncated")
    ) {
      return { kind: "invalid" };
    }
  } else {
    if (hasOwnDefined(fields, "rtnValueAmountSource")) {
      if (
        typeof fields.rtnValueAmountSource !== "string" ||
        !ALLOWED_RTN_VALUE_AMOUNT_SOURCES.has(fields.rtnValueAmountSource) ||
        !hasOwnDefined(fields, "rtnValueAmount") ||
        !isValidMaskedAmountScalar(fields.rtnValueAmount)
      ) {
        return { kind: "invalid" };
      }
    } else if (hasOwnDefined(fields, "rtnValueAmount")) {
      return { kind: "invalid" };
    }
    if (fields.rtnValueCloseDataTruncated === true) {
      return { kind: "truncated" };
    }
    if (
      hasOwnDefined(fields, "rtnValueCloseDataTruncated") &&
      typeof fields.rtnValueCloseDataTruncated !== "boolean"
    ) {
      return { kind: "invalid" };
    }
    if (
      !isSafeInt(fields.rtnValueCloseDataCount) ||
      fields.rtnValueCloseDataCount < 0
    ) {
      return { kind: "invalid" };
    }
    const count = fields.rtnValueCloseDataCount;
    if (count === 0) {
      if (
        hasOwnDefined(fields, "rtnValueCloseDataSource") ||
        hasOwnDefined(fields, "rtnValueCloseDataStatuses") ||
        hasOwnDefined(fields, "rtnValueCloseDataAmounts")
      ) {
        return { kind: "invalid" };
      }
    } else {
      if (
        typeof fields.rtnValueCloseDataSource !== "string" ||
        !ALLOWED_CLOSE_DATA_SOURCES.has(fields.rtnValueCloseDataSource) ||
        typeof fields.rtnValueCloseDataStatuses !== "string" ||
        typeof fields.rtnValueCloseDataAmounts !== "string"
      ) {
        return { kind: "invalid" };
      }
      const statuses = fields.rtnValueCloseDataStatuses.split(",");
      const amounts = fields.rtnValueCloseDataAmounts.split(",");
      if (statuses.length !== count || amounts.length !== count) {
        return { kind: "invalid" };
      }
      if (
        statuses.some((s) => s.trim() === "") ||
        amounts.some((a) => {
          const t = a.trim();
          return t !== "inherit" && !isValidMaskedAmountScalar(t);
        })
      ) {
        return { kind: "invalid" };
      }
    }
  }

  // Validate closeStatus / closeStatusSource
  let closeStatusSource: string | null = null;
  let closeStatusVal: string | null = null;
  if (hasOwnDefined(fields, "closeStatusSource")) {
    if (
      typeof fields.closeStatusSource !== "string" ||
      !ALLOWED_CLOSE_STATUS_SOURCES.has(fields.closeStatusSource)
    ) {
      return { kind: "invalid" };
    }
    closeStatusSource = fields.closeStatusSource;
    if (closeStatusSource.startsWith("RtnValue.") && !rtnValuePresent) {
      return { kind: "invalid" };
    }
    const rawClose = hasOwnDefined(fields, "closeStatus")
      ? fields.closeStatus
      : fields.CloseStatus;
    if (
      (typeof rawClose !== "string" &&
        (typeof rawClose !== "number" || !Number.isFinite(rawClose))) ||
      String(rawClose).trim() === ""
    ) {
      return { kind: "invalid" };
    }
    closeStatusVal = String(rawClose).trim();
  } else if (
    hasOwnDefined(fields, "closeStatus") ||
    hasOwnDefined(fields, "CloseStatus")
  ) {
    return { kind: "invalid" };
  }

  // Validate tradeState / tradeStateSource
  let tradeStateSource: string | null = null;
  let tradeStateVal: string | null = null;
  if (hasOwnDefined(fields, "tradeStateSource")) {
    if (
      typeof fields.tradeStateSource !== "string" ||
      !ALLOWED_TRADE_STATE_SOURCES.has(fields.tradeStateSource)
    ) {
      return { kind: "invalid" };
    }
    tradeStateSource = fields.tradeStateSource;
    const rawTs = fields.tradeState;
    if (
      (typeof rawTs !== "string" &&
        (typeof rawTs !== "number" || !Number.isFinite(rawTs))) ||
      String(rawTs).trim() === ""
    ) {
      return { kind: "invalid" };
    }
    tradeStateVal = String(rawTs).trim();
  } else if (hasOwnDefined(fields, "tradeState")) {
    return { kind: "invalid" };
  }

  // Product CloseStatus shadows TradeState; only RtnValue.CloseStatus may coexist.
  if (
    tradeStateSource !== null &&
    closeStatusSource !== null &&
    closeStatusSource !== "RtnValue.CloseStatus"
  ) {
    return { kind: "invalid" };
  }

  // Validate refundStatus / refundStatusSource
  let refundStatusSource: string | null = null;
  let refundStatusRaw: unknown = undefined;
  if (hasOwnDefined(fields, "refundStatusSource")) {
    if (
      typeof fields.refundStatusSource !== "string" ||
      !ALLOWED_REFUND_STATUS_SOURCES.has(fields.refundStatusSource) ||
      !hasOwnDefined(fields, "refundStatus") ||
      !(
        (typeof fields.refundStatus === "string" &&
          fields.refundStatus.trim() !== "") ||
        (typeof fields.refundStatus === "number" &&
          Number.isFinite(fields.refundStatus))
      )
    ) {
      return { kind: "invalid" };
    }
    refundStatusSource = fields.refundStatusSource;
    refundStatusRaw = fields.refundStatus;
  } else if (hasOwnDefined(fields, "refundStatus")) {
    return { kind: "invalid" };
  }

  // Validate refundAmount / refundAmountSource
  let refundAmountVal = 0;
  if (hasOwnDefined(fields, "refundAmountSource")) {
    if (
      typeof fields.refundAmountSource !== "string" ||
      !ALLOWED_REFUND_AMOUNT_SOURCES.has(fields.refundAmountSource) ||
      !hasOwnDefined(fields, "refundAmount") ||
      !isValidMaskedAmountScalar(fields.refundAmount)
    ) {
      return { kind: "invalid" };
    }
    refundAmountVal = parseMaskedIntStringOrNaN(fields.refundAmount);
  } else if (hasOwnDefined(fields, "refundAmount")) {
    return { kind: "invalid" };
  }

  const rtnValueStatus =
    statusSource === "RtnValue.Status" || statusSource === "RtnValue.status"
      ? statusVal
      : null;

  // Execute exact EcpayPaymentProvider.parseCreditLifecycle precedence
  // (apps/api/src/modules/passenger-app/payment/ecpay-payment-provider.ts:1377-1526).
  if (rtnValuePresent) {
    const baseAmount = hasOwnDefined(fields, "rtnValueAmount")
      ? parseMaskedIntStringOrNaN(fields.rtnValueAmount)
      : NaN;
    const count = fields.rtnValueCloseDataCount as number;
    if (count > 0) {
      const statuses = (fields.rtnValueCloseDataStatuses as string).split(",");
      const amounts = (fields.rtnValueCloseDataAmounts as string).split(",");
      for (let i = 0; i < count; i += 1) {
        const entryStatus = statuses[i]!.trim().toUpperCase();
        const entryAmountToken = amounts[i]!.trim();
        const entryAmount =
          entryAmountToken === "inherit"
            ? baseAmount
            : parseMaskedIntStringOrNaN(entryAmountToken);
        if (
          [
            "REFUNDED",
            "CANCELLED",
            "UNAUTHORIZED",
            "BACK",
            "VOIDED",
            "R",
            "N",
          ].includes(entryStatus) &&
          Number.isSafeInteger(entryAmount) &&
          entryAmount > 0 &&
          (expectedTwd === null || entryAmount >= expectedTwd)
        ) {
          return {
            kind: "resolved",
            rtnValuePresent: true,
            rtnValueStatus,
            closeState: "REFUNDED",
          };
        }
        if (["FAILED", "REFUND_FAILED"].includes(entryStatus)) {
          return {
            kind: "resolved",
            rtnValuePresent: true,
            rtnValueStatus,
            closeState: "FAILED",
          };
        }
        if (
          [
            "TOBECLOSED",
            "PENDING_CLOSE",
            "PENDING",
            "CLOSING",
            "要關帳",
            "2",
          ].includes(entryStatus)
        ) {
          return {
            kind: "resolved",
            rtnValuePresent: true,
            rtnValueStatus,
            closeState: "PENDING_CLOSE",
          };
        }
        if (["CLOSED", "已關帳", "1"].includes(entryStatus)) {
          return {
            kind: "resolved",
            rtnValuePresent: true,
            rtnValueStatus,
            closeState: "CLOSED",
          };
        }
      }
    }

    if (rtnValueStatus !== null) {
      const upperRtnStatus = rtnValueStatus.toUpperCase();
      if (
        ["CANCELLED", "UNAUTHORIZED", "REFUNDED", "VOIDED"].includes(
          upperRtnStatus,
        ) &&
        Number.isSafeInteger(baseAmount) &&
        baseAmount > 0 &&
        (expectedTwd === null || baseAmount >= expectedTwd)
      ) {
        return {
          kind: "resolved",
          rtnValuePresent: true,
          rtnValueStatus,
          closeState: "REFUNDED",
        };
      }
      const parsedRtnState = parseRtnValueStatus(upperRtnStatus);
      if (parsedRtnState !== null && parsedRtnState !== "REFUNDED") {
        return {
          kind: "resolved",
          rtnValuePresent: true,
          rtnValueStatus,
          closeState: parsedRtnState,
        };
      }
    }
  }

  // Fallback outside RtnValue (ecpay-payment-provider.ts:1462-1526).
  if (refundStatusSource !== null) {
    const numRefundStatus = Number(refundStatusRaw);
    if (numRefundStatus === -1) {
      return {
        kind: "resolved",
        rtnValuePresent,
        rtnValueStatus,
        closeState: "FAILED",
      };
    }
    if (
      numRefundStatus === 1 &&
      Number.isSafeInteger(refundAmountVal) &&
      refundAmountVal > 0 &&
      (expectedTwd === null || refundAmountVal >= expectedTwd)
    ) {
      return {
        kind: "resolved",
        rtnValuePresent,
        rtnValueStatus,
        closeState: "REFUNDED",
      };
    }
  }

  const effectiveCloseStatus =
    closeStatusSource === "CardInfo.CloseStatus" ||
    closeStatusSource === "OrderInfo.CloseStatus" ||
    closeStatusSource === "CloseStatus"
      ? closeStatusVal
      : tradeStateSource !== null
        ? tradeStateVal
        : null;
  if (effectiveCloseStatus === null) {
    return {
      kind: "resolved",
      rtnValuePresent,
      rtnValueStatus,
      closeState: null,
    };
  }
  const normalizedClose = effectiveCloseStatus.toUpperCase();
  if (
    ["REFUNDED", "CANCELLED", "VOIDED"].includes(normalizedClose) &&
    Number.isSafeInteger(refundAmountVal) &&
    refundAmountVal > 0 &&
    (expectedTwd === null || refundAmountVal >= expectedTwd)
  ) {
    return {
      kind: "resolved",
      rtnValuePresent,
      rtnValueStatus,
      closeState: "REFUNDED",
    };
  }
  const parsedClose = parseRawCloseStatus(normalizedClose);
  return {
    kind: "resolved",
    rtnValuePresent,
    rtnValueStatus,
    closeState: parsedClose === "REFUNDED" ? null : parsedClose,
  };
}

function hasRecordedRefundQueryWithProvenance(calls: unknown): boolean {
  if (!Array.isArray(calls)) {
    return false;
  }
  const queries = calls.filter(
    (c): c is Record<string, unknown> =>
      isPlainObject(c) &&
      typeof c.step === "string" &&
      c.step.trim() === "09_refund_attempt" &&
      typeof c.endpoint === "string" &&
      c.endpoint.trim() === "/1.0.0/CreditDetail/QueryTrade",
  );
  if (queries.length !== 1) {
    return false;
  }
  const q = queries[0]!;
  return isPlainObject(q.fields) && hasAnyCreditProvenanceKey(q.fields);
}

function classifyRefundCalls(
  refundQueryCalls: readonly ParsedReceiptCall[],
  refundDoActionCalls: readonly ParsedReceiptCall[],
  expectedTwd: number | null = null,
): RefundCallsOutcome {
  if (refundQueryCalls.length === 0 && refundDoActionCalls.length === 0) {
    return { kind: "none" };
  }
  if (refundQueryCalls.length !== 1 || refundDoActionCalls.length > 2) {
    return { kind: "invalid_sequence" };
  }

  const q = refundQueryCalls[0]!;
  if (refundDoActionCalls.length > 0) {
    const firstDo = refundDoActionCalls[0]!;
    if (q.index > firstDo.index) {
      return { kind: "invalid_sequence" };
    }
    const qMs = Date.parse(q.startedAt);
    const doMs = Date.parse(firstDo.startedAt);
    if (Number.isFinite(qMs) && Number.isFinite(doMs) && doMs < qMs) {
      return { kind: "invalid_sequence" };
    }
  }
  if (refundDoActionCalls.length === 2) {
    const prev = refundDoActionCalls[0]!;
    const curr = refundDoActionCalls[1]!;
    const prevMs = Date.parse(prev.startedAt);
    const currMs = Date.parse(curr.startedAt);
    if (Number.isFinite(prevMs) && Number.isFinite(currMs) && currMs < prevMs) {
      return { kind: "invalid_sequence" };
    }
    if (!isVerifiedOkEcpayCall(prev) || prev.rtnCode !== 1) {
      return { kind: "invalid_sequence" };
    }
  }

  const lastDoAction = refundDoActionCalls.at(-1);
  const callSummary: RefundCallSummary = {
    doActionAttempted: refundDoActionCalls.length > 0,
    doActionHttp: lastDoAction?.httpStatus ?? null,
    doActionRtnCode: lastDoAction?.rtnCode ?? null,
    queryTradeHttp: q.httpStatus,
    queryTradeRtnCode: q.rtnCode,
    queryTradeCloseStatus:
      typeof q.fields.closeStatus === "string"
        ? q.fields.closeStatus
        : typeof q.fields.CloseStatus === "string"
          ? q.fields.CloseStatus
          : null,
    queryTradeTradeStatus:
      typeof q.fields.tradeStatus === "string"
        ? q.fields.tradeStatus
        : typeof q.fields.TradeStatus === "string"
          ? q.fields.TradeStatus
          : null,
  };

  const makeCompleted = (
    maskedLifecycleUnrecorded = false,
  ): RefundCallsOutcome => ({
    kind: "completed",
    httpStatus: 201,
    dbStatus: "refunded",
    journalOutcome: "completed",
    errorCode: null,
    ...(maskedLifecycleUnrecorded ? { maskedLifecycleUnrecorded: true } : {}),
    ...callSummary,
  });
  const makeFailed = (
    maskedLifecycleUnrecorded = false,
  ): RefundCallsOutcome => ({
    kind: "failed",
    httpStatus: 409,
    dbStatus: "captured",
    journalOutcome: "failed",
    errorCode: "payment_refund_failed",
    ...(maskedLifecycleUnrecorded ? { maskedLifecycleUnrecorded: true } : {}),
    ...callSummary,
  });
  const makeUnknown = (
    maskedLifecycleUnrecorded = false,
  ): RefundCallsOutcome => ({
    kind: "unknown",
    httpStatus: 503,
    dbStatus: "captured",
    journalOutcome: "unknown",
    errorCode: "payment_processing_pending",
    ...(maskedLifecycleUnrecorded ? { maskedLifecycleUnrecorded: true } : {}),
    ...callSummary,
  });
  const outcomeFromAction = (
    a: ParsedReceiptCall,
    maskedLifecycleUnrecorded = false,
  ): RefundCallsOutcome => {
    if (!isVerifiedOkEcpayCall(a) || a.rtnCode === null) {
      return makeUnknown(maskedLifecycleUnrecorded);
    }
    return a.rtnCode === 1
      ? makeCompleted(maskedLifecycleUnrecorded)
      : makeFailed(maskedLifecycleUnrecorded);
  };

  if (!isVerifiedOkEcpayCall(q)) {
    return refundDoActionCalls.length > 0
      ? { kind: "invalid_sequence" }
      : makeUnknown();
  }
  if (q.rtnCode !== null && q.rtnCode !== 1) {
    return refundDoActionCalls.length > 0
      ? { kind: "invalid_sequence" }
      : makeFailed();
  }
  if (q.rtnCode === null && q.rtnMsg !== null && q.rtnMsg !== "") {
    return refundDoActionCalls.length > 0
      ? { kind: "invalid_sequence" }
      : makeFailed();
  }

  const prov = parseCreditLifecycleWithProvenance(q.fields, expectedTwd);
  if (prov.kind === "invalid") {
    return { kind: "invalid_sequence" };
  }
  if (prov.kind === "resolved") {
    // Match EcpayPaymentProvider.refund queryRtnCode check
    // (ecpay-payment-provider.ts:1598-1610).
    if (
      q.rtnCode === null &&
      !(prov.rtnValuePresent && (q.rtnMsg === "" || q.rtnMsg === null))
    ) {
      return refundDoActionCalls.length > 0
        ? { kind: "invalid_sequence" }
        : makeFailed(false);
    }
    if (prov.closeState === "REFUNDED") {
      return refundDoActionCalls.length > 0
        ? { kind: "invalid_sequence" }
        : makeCompleted(false);
    }
    if (prov.closeState === "FAILED") {
      return refundDoActionCalls.length > 0
        ? { kind: "invalid_sequence" }
        : makeFailed(false);
    }
    if (prov.closeState === null) {
      return refundDoActionCalls.length > 0
        ? { kind: "invalid_sequence" }
        : makeUnknown(false);
    }
    if (prov.closeState === "AUTHORIZED" || prov.closeState === "CLOSED") {
      return refundDoActionCalls.length !== 1
        ? { kind: "invalid_sequence" }
        : outcomeFromAction(refundDoActionCalls[0]!, false);
    }
    // PENDING_CLOSE requires ["E", "N"] (2 actions, or 1 failed action).
    if (refundDoActionCalls.length === 0) {
      return { kind: "invalid_sequence" };
    }
    if (
      refundDoActionCalls.length === 1 &&
      isVerifiedOkEcpayCall(refundDoActionCalls[0]!) &&
      refundDoActionCalls[0]!.rtnCode === 1
    ) {
      return { kind: "invalid_sequence" };
    }
    return outcomeFromAction(
      refundDoActionCalls[refundDoActionCalls.length - 1]!,
      false,
    );
  }
  if (prov.kind === "truncated") {
    return refundDoActionCalls.length > 0
      ? outcomeFromAction(
          refundDoActionCalls[refundDoActionCalls.length - 1]!,
          true,
        )
      : {
          kind: "ambiguous_query_only",
          maskedSource: "status",
          ...callSummary,
        };
  }

  const {
    state: closeState,
    hasVisibleField,
    source,
  } = parseRefundCloseState(q);
  if (refundDoActionCalls.length > 0) {
    // EcpayPaymentProvider.parseCreditLifecycle prioritizes RtnValue.close_data
    // (and RtnValue.Status/status) over top-level CloseStatus even when RtnCode=1,
    // while createRecordingFetch's maskedResponseFields omits RtnValue.close_data
    // and whether RtnValue existed. Therefore CloseStatus="1"/"2"/etc. + RtnCode=1
    // cannot distinguish pure CloseStatus from RtnValue.close_data overrides; keep
    // sequence/count<=2/first-action-success/final-outcome/ledger checks intact and
    // record masker missingEvidence whenever visible closeState would naively disagree.
    const naiveMismatch =
      source === "status" ||
      q.rtnCode === null ||
      closeState === null ||
      closeState === "REFUNDED" ||
      closeState === "FAILED" ||
      ((closeState === "CLOSED" || closeState === "AUTHORIZED") &&
        refundDoActionCalls.length !== 1) ||
      (closeState === "PENDING_CLOSE" &&
        refundDoActionCalls.length === 1 &&
        isVerifiedOkEcpayCall(refundDoActionCalls[0]!) &&
        refundDoActionCalls[0]!.rtnCode === 1);
    return outcomeFromAction(
      refundDoActionCalls[refundDoActionCalls.length - 1]!,
      naiveMismatch,
    );
  }
  if (closeState === "REFUNDED") {
    // createRecordingFetch's maskedResponseFields omits higher-priority
    // RefundStatus/CancelStatus/BackStatus (-1 => failed) and RefundAmount
    // (< expectedTwd => unknown), so CloseStatus=REFUNDED (even with
    // TotalAmount=expectedTwd) cannot deterministically conclude completed.
    return { kind: "ambiguous_refunded_masked_fields", ...callSummary };
  }
  if (closeState === "FAILED") {
    return {
      kind: "ambiguous_query_only",
      maskedSource: source ?? "closeStatus",
      ...callSummary,
    };
  }
  if (
    closeState === "CLOSED" ||
    closeState === "AUTHORIZED" ||
    closeState === "PENDING_CLOSE"
  ) {
    // Masker merges top-level Status/CloseStatus and RtnValue.Status/CloseStatus
    // and omits RtnValue.close_data and RefundStatus/CancelStatus/BackStatus,
    // while EcpayPaymentProvider.parseCreditLifecycle ignores top-level Status
    // and RtnValue.CloseStatus (returning unknown / 503 when only those appear).
    return {
      kind: "ambiguous_query_only",
      maskedSource: source ?? "closeStatus",
      ...callSummary,
    };
  }

  // closeState === null with 0 DoActions:
  // createRecordingFetch omits RefundStatus/CancelStatus/BackStatus,
  // RtnValue.close_data, and lowercase RtnValue.status, so a verified
  // query-only response without a resolved closeState may be completed,
  // failed, or unknown.
  void hasVisibleField;
  return {
    kind: "ambiguous_query_only",
    maskedSource: null,
    ...callSummary,
  };
}

function extractCallsMemberIdDigests(receipt: { calls?: unknown }): string[] {
  if (!Array.isArray(receipt.calls)) {
    return [];
  }
  const found: string[] = [];
  for (const rawCall of receipt.calls) {
    if (!isPlainObject(rawCall) || !isPlainObject(rawCall.fields)) {
      continue;
    }
    if (isValidDigest12(rawCall.fields.merchantMemberId_sha12)) {
      found.push(rawCall.fields.merchantMemberId_sha12);
    }
  }
  return dedupe(found);
}

interface ExtractedRefundFact {
  classification?: string;
  controllerEndpoint?: unknown;
  controllerHttpStatus?: unknown;
  refundReplayHttpStatus?: unknown;
  dbChargeStatusAfterRefund?: unknown;
  dbBillingStatusAfterRefund?: unknown;
  dbRefundJournalOutcome?: unknown;
  providerRefundRef_sha12?: unknown;
  errorCode?: unknown;
  doActionAttempted?: unknown;
  doActionHttp?: unknown;
  doActionRtnCode?: unknown;
  queryTradeHttp?: unknown;
  queryTradeRtnCode?: unknown;
  queryTradeCloseStatus?: unknown;
  queryTradeTradeStatus?: unknown;
  refundRecorded?: boolean;
  callsOutcome: RefundCallsOutcome;
}

function acceptanceClaimsRefundRecorded(
  acc: Record<string, unknown> | null,
): boolean {
  return (
    acc !== null &&
    (acc.refund_recorded === true ||
      acc.satisfied === true ||
      acc.hosted_same_product_order_stage_binding_capture_and_ledger === true)
  );
}

function acceptanceClaimsThreeDPerformed(
  acc: Record<string, unknown> | null,
): boolean {
  return (
    acc !== null &&
    (acc.three_d_performed === true ||
      acc.satisfied === true ||
      acc.hosted_same_product_order_stage_binding_capture_and_ledger === true)
  );
}

function extractReceiptRefundFact(receipt: {
  productOrder?: unknown;
  refund?: unknown;
  steps?: unknown;
  calls?: unknown;
  acceptance?: unknown;
}): ExtractedRefundFact | null {
  const ref = isPlainObject(receipt.refund) ? receipt.refund : null;
  const hasNonEmptyRefund = ref !== null && Object.keys(ref).length > 0;
  let step09: { status: unknown; outcome: Record<string, unknown> } | null =
    null;
  if (Array.isArray(receipt.steps)) {
    for (const s of receipt.steps) {
      if (
        isPlainObject(s) &&
        typeof s.name === "string" &&
        s.name.trim() === "09_refund_attempt"
      ) {
        step09 = {
          status: s.status,
          outcome: isPlainObject(s.outcome) ? s.outcome : {},
        };
        break;
      }
    }
  }
  const refundQueryCalls: ParsedReceiptCall[] = [];
  const refundDoActionCalls: ParsedReceiptCall[] = [];
  if (Array.isArray(receipt.calls)) {
    for (let idx = 0; idx < receipt.calls.length; idx += 1) {
      const c = receipt.calls[idx];
      if (
        !isPlainObject(c) ||
        typeof c.step !== "string" ||
        c.step.trim() !== "09_refund_attempt" ||
        typeof c.endpoint !== "string"
      ) {
        continue;
      }
      const parsed: ParsedReceiptCall = {
        index: idx,
        step: c.step.trim(),
        endpoint: c.endpoint.trim(),
        host: typeof c.host === "string" ? c.host.trim().toLowerCase() : "",
        startedAt: typeof c.startedAt === "string" ? c.startedAt : "",
        durationMs:
          typeof c.durationMs === "number" &&
          Number.isFinite(c.durationMs) &&
          c.durationMs >= 0
            ? c.durationMs
            : 0,
        httpStatus: isHttpStatus(c.httpStatus) ? c.httpStatus : null,
        transCode: isSafeInt(c.transCode) ? c.transCode : null,
        rtnCode: isSafeInt(c.rtnCode) ? c.rtnCode : null,
        rtnMsg: typeof c.rtnMsg === "string" ? c.rtnMsg : null,
        responseVerified: c.responseVerified === true,
        fields: isPlainObject(c.fields) ? c.fields : {},
        error: typeof c.error === "string" ? c.error : null,
      };
      if (parsed.endpoint === "/1.0.0/CreditDetail/QueryTrade") {
        refundQueryCalls.push(parsed);
      } else if (parsed.endpoint === "/1.0.0/Credit/DoAction") {
        refundDoActionCalls.push(parsed);
      }
    }
  }
  const orderObj = isPlainObject(receipt.productOrder)
    ? receipt.productOrder
    : null;
  const refundExpectedTwd =
    orderObj !== null && isSafeInt(orderObj.amountMinor)
      ? minorUnitsToWholeTwd(orderObj.amountMinor)
      : orderObj !== null && isSafeInt(orderObj.amountTwd)
        ? orderObj.amountTwd
        : null;
  const callsOutcome = classifyRefundCalls(
    refundQueryCalls,
    refundDoActionCalls,
    refundExpectedTwd,
  );
  const hasExplicitAcceptanceRefund =
    isPlainObject(receipt.acceptance) &&
    Object.hasOwn(receipt.acceptance, "refund_recorded") &&
    isBoolean(receipt.acceptance.refund_recorded);
  const hasAcceptanceRefund =
    hasExplicitAcceptanceRefund ||
    (isPlainObject(receipt.acceptance) &&
      acceptanceClaimsRefundRecorded(receipt.acceptance));

  if (
    !hasNonEmptyRefund &&
    step09 === null &&
    callsOutcome.kind === "none" &&
    !hasAcceptanceRefund
  ) {
    return null;
  }

  const fact: ExtractedRefundFact = { callsOutcome };
  const assignIfOwn = (
    targetKey: keyof Omit<
      ExtractedRefundFact,
      "callsOutcome" | "classification" | "refundRecorded"
    >,
    source: Record<string, unknown> | null,
    sourceKey: string,
  ): void => {
    if (
      source !== null &&
      Object.hasOwn(source, sourceKey) &&
      source[sourceKey] !== undefined
    ) {
      fact[targetKey] = source[sourceKey];
    }
  };

  if (hasNonEmptyRefund && ref) {
    if (
      Object.hasOwn(ref, "classification") &&
      ref.classification !== undefined
    ) {
      fact.classification =
        normalizePaxRefundClassification(ref.classification) ??
        String(ref.classification);
    }
    assignIfOwn("controllerEndpoint", ref, "controllerEndpoint");
    assignIfOwn("controllerHttpStatus", ref, "controllerHttpStatus");
    assignIfOwn("dbChargeStatusAfterRefund", ref, "postRefundDbStatus");
    assignIfOwn("dbBillingStatusAfterRefund", ref, "postRefundDbStatus");
    assignIfOwn("providerRefundRef_sha12", ref, "providerRefundRef_sha12");
    assignIfOwn("doActionAttempted", ref, "doActionAttempted");
    assignIfOwn("doActionHttp", ref, "doActionHttp");
    assignIfOwn("doActionRtnCode", ref, "doActionRtnCode");
    assignIfOwn("queryTradeHttp", ref, "queryTradeHttp");
    assignIfOwn("queryTradeRtnCode", ref, "queryTradeRtnCode");
    assignIfOwn("queryTradeCloseStatus", ref, "queryTradeCloseStatus");
    assignIfOwn("queryTradeTradeStatus", ref, "queryTradeTradeStatus");
  }
  if (step09 !== null) {
    if (fact.classification === undefined && step09.status === "skipped") {
      fact.classification = "not_attempted";
    }
    const so = step09.outcome;
    assignIfOwn("controllerEndpoint", so, "controllerEndpoint");
    assignIfOwn("controllerHttpStatus", so, "controllerHttpStatus");
    assignIfOwn("refundReplayHttpStatus", so, "refundReplayHttpStatus");
    assignIfOwn("dbChargeStatusAfterRefund", so, "dbChargeStatusAfterRefund");
    assignIfOwn("dbBillingStatusAfterRefund", so, "dbBillingStatusAfterRefund");
    assignIfOwn("dbRefundJournalOutcome", so, "dbRefundJournalOutcome");
    assignIfOwn("providerRefundRef_sha12", so, "providerRefundRef_sha12");
    assignIfOwn("errorCode", so, "errorCode");
  }
  if (hasAcceptanceRefund && isPlainObject(receipt.acceptance)) {
    fact.refundRecorded = hasExplicitAcceptanceRefund
      ? (receipt.acceptance.refund_recorded as boolean)
      : true;
  }
  if (
    callsOutcome.kind === "completed" ||
    callsOutcome.kind === "failed" ||
    callsOutcome.kind === "unknown"
  ) {
    if (fact.controllerHttpStatus === undefined) {
      fact.controllerHttpStatus = callsOutcome.httpStatus;
    }
    if (fact.dbChargeStatusAfterRefund === undefined) {
      fact.dbChargeStatusAfterRefund = callsOutcome.dbStatus;
    }
    if (fact.dbBillingStatusAfterRefund === undefined) {
      fact.dbBillingStatusAfterRefund = callsOutcome.dbStatus;
    }
    if (fact.dbRefundJournalOutcome === undefined) {
      fact.dbRefundJournalOutcome = callsOutcome.journalOutcome;
    }
    if (fact.errorCode === undefined) {
      fact.errorCode = callsOutcome.errorCode;
    }
  }
  if (
    callsOutcome.kind === "completed" ||
    callsOutcome.kind === "failed" ||
    callsOutcome.kind === "unknown" ||
    callsOutcome.kind === "ambiguous_refunded_masked_fields" ||
    callsOutcome.kind === "ambiguous_query_only"
  ) {
    if (fact.doActionAttempted === undefined) {
      fact.doActionAttempted = callsOutcome.doActionAttempted;
    }
    if (fact.doActionHttp === undefined) {
      fact.doActionHttp = callsOutcome.doActionHttp;
    }
    if (fact.doActionRtnCode === undefined) {
      fact.doActionRtnCode = callsOutcome.doActionRtnCode;
    }
    if (fact.queryTradeHttp === undefined) {
      fact.queryTradeHttp = callsOutcome.queryTradeHttp;
    }
    if (fact.queryTradeRtnCode === undefined) {
      fact.queryTradeRtnCode = callsOutcome.queryTradeRtnCode;
    }
    if (fact.queryTradeCloseStatus === undefined) {
      fact.queryTradeCloseStatus = callsOutcome.queryTradeCloseStatus;
    }
    if (fact.queryTradeTradeStatus === undefined) {
      fact.queryTradeTradeStatus = callsOutcome.queryTradeTradeStatus;
    }
  }
  return fact;
}

function extractReceiptRefundRefDigests(receipt: {
  refund?: unknown;
  steps?: unknown;
  dualLedger?: unknown;
}): string[] {
  const refs: string[] = [];
  if (
    isPlainObject(receipt.refund) &&
    isValidDigest12(receipt.refund.providerRefundRef_sha12)
  ) {
    refs.push(receipt.refund.providerRefundRef_sha12);
  }
  if (Array.isArray(receipt.steps)) {
    for (const s of receipt.steps) {
      if (
        isPlainObject(s) &&
        typeof s.name === "string" &&
        s.name.trim() === "09_refund_attempt" &&
        isPlainObject(s.outcome) &&
        isValidDigest12(s.outcome.providerRefundRef_sha12)
      ) {
        refs.push(s.outcome.providerRefundRef_sha12);
      }
    }
  }
  if (isPlainObject(receipt.dualLedger)) {
    const cr = receipt.dualLedger.chargeRecord;
    if (isPlainObject(cr) && isValidDigest12(cr.providerRefundRef_sha12)) {
      refs.push(cr.providerRefundRef_sha12);
    }
    const bp = receipt.dualLedger.billingPayment;
    if (isPlainObject(bp) && isValidDigest12(bp.providerRefundRef_sha12)) {
      refs.push(bp.providerRefundRef_sha12);
    }
  }
  return dedupe(refs);
}

function extractReceiptBindCardIdDigests(receipt: {
  steps?: unknown;
  calls?: unknown;
  callbackDelivery?: unknown;
}): string[] {
  const ids: string[] = [];
  if (
    isPlainObject(receipt.callbackDelivery) &&
    isValidDigest12(receipt.callbackDelivery.bindCardId_sha12)
  ) {
    ids.push(receipt.callbackDelivery.bindCardId_sha12);
  }
  if (Array.isArray(receipt.steps)) {
    for (const s of receipt.steps) {
      if (
        isPlainObject(s) &&
        isPlainObject(s.outcome) &&
        isValidDigest12(s.outcome.bindCardId_sha12)
      ) {
        ids.push(s.outcome.bindCardId_sha12);
      }
    }
  }
  if (Array.isArray(receipt.calls)) {
    for (const c of receipt.calls) {
      if (
        isPlainObject(c) &&
        isPlainObject(c.fields) &&
        isValidDigest12(c.fields.bindCardId_sha12)
      ) {
        ids.push(c.fields.bindCardId_sha12);
      }
    }
  }
  return dedupe(ids);
}

function refundFactsConflict(
  a: ExtractedRefundFact,
  b: ExtractedRefundFact,
): boolean {
  const keys: Array<keyof Omit<ExtractedRefundFact, "callsOutcome">> = [
    "classification",
    "controllerEndpoint",
    "controllerHttpStatus",
    "refundReplayHttpStatus",
    "dbChargeStatusAfterRefund",
    "dbBillingStatusAfterRefund",
    "dbRefundJournalOutcome",
    "providerRefundRef_sha12",
    "errorCode",
    "doActionAttempted",
    "doActionHttp",
    "doActionRtnCode",
    "queryTradeHttp",
    "queryTradeRtnCode",
    "queryTradeCloseStatus",
    "queryTradeTradeStatus",
    "refundRecorded",
  ];
  for (const key of keys) {
    if (a[key] !== undefined && b[key] !== undefined && a[key] !== b[key]) {
      return true;
    }
  }
  if (
    a.callsOutcome.kind !== "none" &&
    b.callsOutcome.kind !== "none" &&
    JSON.stringify(a.callsOutcome) !== JSON.stringify(b.callsOutcome)
  ) {
    return true;
  }
  return false;
}

function isReceiptRefundEligible(receipt: PaymentScenarioReceipt): boolean {
  const { chargeRecord, billingPayment } = receipt.dualLedger;
  return (
    (chargeRecord.status === "captured" ||
      chargeRecord.status === "refunded") &&
    (billingPayment.status === "captured" ||
      billingPayment.status === "refunded") &&
    isValidDigest12(chargeRecord.providerCaptureRef_sha12) &&
    isValidDigest12(receipt.paymentOutcome.providerCaptureRef_sha12)
  );
}

function extractStep06MemberIdDigest(receipt: {
  steps?: unknown;
}): string | null {
  if (!Array.isArray(receipt.steps)) {
    return null;
  }
  for (const rawStep of receipt.steps) {
    if (
      !isPlainObject(rawStep) ||
      !isNonEmptyString(rawStep.name) ||
      rawStep.name.trim() !== "06_three_d_verification" ||
      !isPlainObject(rawStep.outcome)
    ) {
      continue;
    }
    if (isValidDigest12(rawStep.outcome.merchantMemberId_sha12)) {
      return rawStep.outcome.merchantMemberId_sha12;
    }
  }
  return null;
}

interface ParsedStep10Summary {
  status: "passed" | "failed" | "skipped";
  outcome: Record<string, unknown>;
  viaController: boolean;
  viaFallback: boolean;
}

interface ParsedStep06bSummary {
  status: "passed" | "failed" | "skipped";
  outcome: Record<string, unknown>;
  startMs: number | null;
  finishMs: number | null;
}

function hasSameOrderConfirmedRefundProof(
  receipt: PaymentScenarioReceipt,
  options?: {
    hasSameOrderConfirmedBundleRefundRecord?: boolean;
  },
): boolean {
  if (options !== undefined) {
    return options.hasSameOrderConfirmedBundleRefundRecord === true;
  }
  const hasConfirmedRefundSummary =
    isPlainObject(receipt.refund) &&
    normalizePaxRefundClassification(receipt.refund.classification) ===
      "stage_refund_succeeded_via_product_controller" &&
    receipt.refund.controllerHttpStatus === 201 &&
    receipt.refund.postRefundDbStatus === "refunded";
  const hasConfirmedStep09 =
    Array.isArray(receipt.steps) &&
    receipt.steps.some(
      (step) =>
        isPlainObject(step) &&
        typeof step.name === "string" &&
        step.name.trim() === "09_refund_attempt" &&
        step.status === "passed" &&
        isPlainObject(step.outcome) &&
        step.outcome.controllerEndpoint === REFUND_CONTROLLER_ENDPOINT &&
        step.outcome.controllerHttpStatus === 201 &&
        step.outcome.refundReplayHttpStatus === 201 &&
        step.outcome.dbChargeStatusAfterRefund === "refunded" &&
        step.outcome.dbBillingStatusAfterRefund === "refunded" &&
        step.outcome.dbRefundJournalOutcome === "completed" &&
        isValidDigest12(step.outcome.providerRefundRef_sha12) &&
        (step.outcome.errorCode ?? null) === null,
    );
  return hasConfirmedRefundSummary || hasConfirmedStep09;
}

function extractReceiptBindingTradeDigests(receipt: {
  steps?: unknown;
  calls?: unknown;
}): {
  merchantTradeNos: string[];
  tradeNos: string[];
} {
  const merchantTradeNos: string[] = [];
  const tradeNos: string[] = [];
  if (Array.isArray(receipt.steps)) {
    for (const s of receipt.steps) {
      if (
        !isPlainObject(s) ||
        !isNonEmptyString(s.name) ||
        !isPlainObject(s.outcome)
      ) {
        continue;
      }
      const stepName = s.name.trim();
      if (
        stepName === "04_get_bind_card_pay_token" ||
        stepName === "06_three_d_verification"
      ) {
        if (isValidDigest12(s.outcome.merchantTradeNo_sha12)) {
          merchantTradeNos.push(s.outcome.merchantTradeNo_sha12);
        }
        if (
          stepName === "06_three_d_verification" &&
          isValidDigest12(s.outcome.tradeNo_sha12)
        ) {
          tradeNos.push(s.outcome.tradeNo_sha12);
        }
      }
    }
  }
  if (Array.isArray(receipt.calls)) {
    for (const c of receipt.calls) {
      if (
        !isPlainObject(c) ||
        !isNonEmptyString(c.step) ||
        !isNonEmptyString(c.endpoint) ||
        !isPlainObject(c.fields)
      ) {
        continue;
      }
      const stepName = c.step.trim();
      const endpoint = c.endpoint.trim();
      const isBindPhaseCall =
        endpoint === "/Merchant/GetTokenbyBindingCard" ||
        endpoint === "/Merchant/CreateBindCard" ||
        ((endpoint === "/1.0.0/Credit/DoAction" ||
          endpoint === "/1.0.0/CreditDetail/QueryTrade") &&
          (stepName === "04_get_bind_card_pay_token" ||
            stepName === "05_create_bind_card" ||
            stepName === "06_three_d_verification" ||
            stepName === "07_bound_card_masked"));
      if (!isBindPhaseCall) {
        continue;
      }
      if (isValidDigest12(c.fields.merchantTradeNo_sha12)) {
        merchantTradeNos.push(c.fields.merchantTradeNo_sha12);
      }
      if (isValidDigest12(c.fields.tradeNo_sha12)) {
        tradeNos.push(c.fields.tradeNo_sha12);
      }
    }
  }
  return {
    merchantTradeNos: dedupe(merchantTradeNos),
    tradeNos: dedupe(tradeNos),
  };
}

function extractReceiptCaptureReadbackTradeDigests(
  receipt: {
    paymentOutcome?: unknown;
    steps?: unknown;
    calls?: unknown;
  },
  canonicalOrderId: string | null,
): {
  merchantTradeNos: string[];
  tradeNos: string[];
} {
  const merchantTradeNos: string[] = [];
  const tradeNos: string[] = [];
  if (canonicalOrderId !== null) {
    merchantTradeNos.push(
      digest12(deriveEcpayMerchantTradeNo(`pax:capture:${canonicalOrderId}`)),
    );
  }
  if (isPlainObject(receipt.paymentOutcome)) {
    if (isValidDigest12(receipt.paymentOutcome.merchantTradeNo_sha12)) {
      merchantTradeNos.push(receipt.paymentOutcome.merchantTradeNo_sha12);
    }
    if (isValidDigest12(receipt.paymentOutcome.tradeNo_sha12)) {
      tradeNos.push(receipt.paymentOutcome.tradeNo_sha12);
    }
  }
  if (Array.isArray(receipt.steps)) {
    for (const s of receipt.steps) {
      if (
        isPlainObject(s) &&
        isNonEmptyString(s.name) &&
        s.name.trim() === "08_capture_with_card_id" &&
        isPlainObject(s.outcome)
      ) {
        if (isValidDigest12(s.outcome.merchantTradeNo_sha12)) {
          merchantTradeNos.push(s.outcome.merchantTradeNo_sha12);
        }
        if (isValidDigest12(s.outcome.tradeNo_sha12)) {
          tradeNos.push(s.outcome.tradeNo_sha12);
        }
      }
    }
  }
  if (Array.isArray(receipt.calls)) {
    for (const c of receipt.calls) {
      if (
        !isPlainObject(c) ||
        !isNonEmptyString(c.step) ||
        !isNonEmptyString(c.endpoint) ||
        !isPlainObject(c.fields)
      ) {
        continue;
      }
      const stepName = c.step.trim();
      const endpoint = c.endpoint.trim();
      const isCaptureOrRefundCall =
        endpoint === "/Merchant/CreatePaymentWithCardID" ||
        endpoint === "/1.0.0/Cashier/QueryTrade" ||
        ((endpoint === "/1.0.0/Credit/DoAction" ||
          endpoint === "/1.0.0/CreditDetail/QueryTrade") &&
          stepName === "09_refund_attempt");
      if (!isCaptureOrRefundCall) {
        continue;
      }
      if (isValidDigest12(c.fields.merchantTradeNo_sha12)) {
        merchantTradeNos.push(c.fields.merchantTradeNo_sha12);
      }
      if (isValidDigest12(c.fields.tradeNo_sha12)) {
        tradeNos.push(c.fields.tradeNo_sha12);
      }
    }
  }
  return {
    merchantTradeNos: dedupe(merchantTradeNos),
    tradeNos: dedupe(tradeNos),
  };
}

interface PaxStepTimeWindow {
  order: number | null;
  startMs: number | null;
  finishMs: number | null;
}

interface PaxReceiptStepSummary {
  refundSteps: ParsedRefundStep[];
  stepWindows: Map<string, PaxStepTimeWindow>;
  step04MerchantTradeNoSha12: string | null;
  step05IndicatesThreeD: boolean;
  step05ClaimsCompleted: boolean;
  step05IndicatesDirectBind: boolean;
  step06PresentNonSkipped: boolean;
  step06CanCancelBindingAuth: boolean | null;
  step06FinishMs: number | null;
  step06MerchantTradeNoSha12: string | null;
  step06TradeNoSha12: string | null;
  step06b: ParsedStep06bSummary | null;
  step08Status: "passed" | "failed" | "skipped" | null;
  step08UnsettledBlocked409: boolean | null;
  step10: ParsedStep10Summary | null;
}

const PAX_STEP_CANONICAL_ORDER: Readonly<Record<string, number>> = {
  "01_create_binding_session": 1,
  "02_mount_web_js_sdk": 2,
  "03_enter_stage_card_in_ecpay_iframe": 3,
  "04_get_bind_card_pay_token": 4,
  "05_create_bind_card": 5,
  "06_three_d_verification": 6,
  "06b_cancel_binding_authorization": 7,
  "07_bound_card_masked": 8,
  "08_capture_with_card_id": 9,
  "09_refund_attempt": 10,
  "10_unbind_stage_card": 11,
};

function validatePaxReceiptSteps(
  receipt: PaymentScenarioReceipt,
  canonicalOrderId: string | null,
  expectedPaymentId: string,
  rejectionCodes: string[],
  hasConfirmedSameOrderRefund: boolean,
): PaxReceiptStepSummary {
  const refundSteps: ParsedRefundStep[] = [];
  const stepWindows = new Map<string, PaxStepTimeWindow>();
  const emptySummary: PaxReceiptStepSummary = {
    refundSteps,
    stepWindows,
    step04MerchantTradeNoSha12: null,
    step05IndicatesThreeD: false,
    step05ClaimsCompleted: false,
    step05IndicatesDirectBind: false,
    step06PresentNonSkipped: false,
    step06CanCancelBindingAuth: null,
    step06FinishMs: null,
    step06MerchantTradeNoSha12: null,
    step06TradeNoSha12: null,
    step06b: null,
    step08Status: null,
    step08UnsettledBlocked409: null,
    step10: null,
  };
  if (!Object.hasOwn(receipt, "steps") || receipt.steps === undefined) {
    return emptySummary;
  }
  if (!Array.isArray(receipt.steps)) {
    rejectionCodes.push("pax_source_step_mismatch");
    return emptySummary;
  }

  const order = receipt.productOrder;
  const rawOrder = order as unknown as Record<string, unknown>;
  const cb = receipt.callbackDelivery;
  const outcome = receipt.paymentOutcome;
  const { chargeRecord, billingPayment, electronicReceipt } =
    receipt.dualLedger;
  const canonicalMethodId = normalizeCanonicalUuid(order.paymentMethodId);
  const expectedCaptureMerchantTradeNoSha12 =
    canonicalOrderId !== null
      ? digest12(deriveEcpayMerchantTradeNo(`pax:capture:${canonicalOrderId}`))
      : null;
  const refundEligible = isReceiptRefundEligible(receipt);
  const seenSingletonSteps = new Set<string>();
  const seenCanonicalSteps: Array<{
    order: number;
    startMs: number | null;
    finishMs: number | null;
  }> = [];
  const stepBindCardIds: string[] = [];
  let step04MerchantTradeNoSha12: string | null = null;
  let step05Outcome: Record<string, unknown> | null = null;
  let step06Outcome: Record<string, unknown> | null = null;
  let step06NonSkipped = false;
  let step06CanCancelBindingAuth: boolean | null = null;
  let step06FinishMs: number | null = null;
  let step06MerchantTradeNoSha12: string | null = null;
  let step06TradeNoSha12: string | null = null;
  let step06bSummary: ParsedStep06bSummary | null = null;
  let step07Outcome: Record<string, unknown> | null = null;
  let step08Status: "passed" | "failed" | "skipped" | null = null;
  let step08UnsettledBlocked409: boolean | null = null;
  let step10Summary: ParsedStep10Summary | null = null;

  for (const rawStep of receipt.steps) {
    if (
      !isPlainObject(rawStep) ||
      !isNonEmptyString(rawStep.name) ||
      (rawStep.status !== "passed" &&
        rawStep.status !== "failed" &&
        rawStep.status !== "skipped") ||
      (rawStep.outcome !== undefined && !isPlainObject(rawStep.outcome))
    ) {
      rejectionCodes.push("pax_source_step_mismatch");
      continue;
    }

    if (
      Object.hasOwn(rawStep, "error") &&
      rawStep.error !== undefined &&
      rawStep.error !== null
    ) {
      if (
        typeof rawStep.error !== "string" ||
        rawStep.status === "passed" ||
        rawStep.status === "skipped"
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
    }

    const stepName = rawStep.name.trim();
    const stepOutcome = isPlainObject(rawStep.outcome) ? rawStep.outcome : {};
    let startMs: number | null = null;
    if (
      Object.hasOwn(rawStep, "startedAt") &&
      rawStep.startedAt !== undefined &&
      rawStep.startedAt !== null
    ) {
      if (typeof rawStep.startedAt !== "string") {
        rejectionCodes.push("pax_source_step_mismatch");
      } else {
        const parsedStart = Date.parse(rawStep.startedAt);
        if (!Number.isFinite(parsedStart)) {
          rejectionCodes.push("pax_source_step_mismatch");
        } else {
          startMs = parsedStart;
        }
      }
    }
    let finishMs: number | null = null;
    if (
      Object.hasOwn(rawStep, "finishedAt") &&
      rawStep.finishedAt !== undefined &&
      rawStep.finishedAt !== null
    ) {
      if (typeof rawStep.finishedAt !== "string") {
        rejectionCodes.push("pax_source_step_mismatch");
      } else {
        const parsedFinish = Date.parse(rawStep.finishedAt);
        if (!Number.isFinite(parsedFinish)) {
          rejectionCodes.push("pax_source_step_mismatch");
        } else {
          finishMs = parsedFinish;
        }
      }
    }
    if (startMs !== null && finishMs !== null && finishMs < startMs) {
      rejectionCodes.push("pax_source_step_mismatch");
    }

    const canonicalStepOrder = Object.hasOwn(PAX_STEP_CANONICAL_ORDER, stepName)
      ? PAX_STEP_CANONICAL_ORDER[stepName]!
      : null;
    if (canonicalStepOrder !== null) {
      if (seenSingletonSteps.has(stepName)) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      seenSingletonSteps.add(stepName);
      for (const prev of seenCanonicalSteps) {
        if (canonicalStepOrder < prev.order) {
          rejectionCodes.push("pax_source_step_mismatch");
        } else if (canonicalStepOrder > prev.order) {
          if (
            (prev.startMs !== null &&
              startMs !== null &&
              startMs < prev.startMs) ||
            (prev.finishMs !== null &&
              startMs !== null &&
              startMs < prev.finishMs) ||
            (prev.startMs !== null &&
              finishMs !== null &&
              finishMs < prev.startMs) ||
            (prev.finishMs !== null &&
              finishMs !== null &&
              finishMs < prev.finishMs)
          ) {
            rejectionCodes.push("pax_source_step_mismatch");
          }
        }
      }
      seenCanonicalSteps.push({
        order: canonicalStepOrder,
        startMs,
        finishMs,
      });
    }
    if (!stepWindows.has(stepName)) {
      stepWindows.set(stepName, {
        order: canonicalStepOrder,
        startMs,
        finishMs,
      });
    }

    if (
      Object.hasOwn(stepOutcome, "bindCardId_sha12") &&
      stepOutcome.bindCardId_sha12 !== undefined &&
      stepOutcome.bindCardId_sha12 !== null
    ) {
      if (!isValidDigest12(stepOutcome.bindCardId_sha12)) {
        rejectionCodes.push("pax_source_step_mismatch");
      } else {
        stepBindCardIds.push(stepOutcome.bindCardId_sha12);
      }
    }

    if (stepName === "02_mount_web_js_sdk") {
      if (rawStep.status !== "passed") {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "mount") &&
        stepOutcome.mount !== undefined &&
        stepOutcome.mount !== "ready"
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      continue;
    }

    if (stepName === "03_enter_stage_card_in_ecpay_iframe") {
      if (rawStep.status !== "passed") {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "frameHost") &&
        stepOutcome.frameHost !== undefined &&
        !isAllowedStageCardFrameHost(stepOutcome.frameHost)
      ) {
        rejectionCodes.push("production_or_non_isolated_environment_rejected");
        rejectionCodes.push("pax_environment_isolation_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "card_last4") &&
        stepOutcome.card_last4 !== undefined &&
        (typeof stepOutcome.card_last4 !== "string" ||
          !/^\d{4}$/.test(stepOutcome.card_last4) ||
          stepOutcome.card_last4 !== order.cardLast4 ||
          stepOutcome.card_last4 !== STAGE_TEST_CARD.last4)
      ) {
        rejectionCodes.push("payment_method_card_last4_mismatch");
        rejectionCodes.push("pax_source_step_mismatch");
      }
      continue;
    }

    if (stepName === "04_get_bind_card_pay_token") {
      if (rawStep.status !== "passed") {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "accepted") &&
        stepOutcome.accepted !== undefined &&
        stepOutcome.accepted !== true
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "payToken_length") &&
        stepOutcome.payToken_length !== undefined &&
        (!isSafeInt(stepOutcome.payToken_length) ||
          stepOutcome.payToken_length < 16 ||
          stepOutcome.payToken_length > 2048)
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "rtnCode") &&
        stepOutcome.rtnCode !== undefined &&
        stepOutcome.rtnCode !== null &&
        stepOutcome.rtnCode !== 1
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "sdkError") &&
        stepOutcome.sdkError !== undefined &&
        stepOutcome.sdkError !== null &&
        stepOutcome.sdkError !== ""
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "merchantTradeNo_sha12") &&
        stepOutcome.merchantTradeNo_sha12 !== undefined &&
        stepOutcome.merchantTradeNo_sha12 !== null
      ) {
        if (!isValidDigest12(stepOutcome.merchantTradeNo_sha12)) {
          rejectionCodes.push("pax_source_step_mismatch");
        } else {
          step04MerchantTradeNoSha12 = stepOutcome.merchantTradeNo_sha12;
          if (
            step04MerchantTradeNoSha12 === outcome.merchantTradeNo_sha12 ||
            (expectedCaptureMerchantTradeNoSha12 !== null &&
              step04MerchantTradeNoSha12 ===
                expectedCaptureMerchantTradeNoSha12)
          ) {
            rejectionCodes.push("merchant_trade_no_correlation_mismatch");
            rejectionCodes.push("pax_source_step_mismatch");
          }
        }
      }
      continue;
    }

    if (stepName === "01_create_binding_session") {
      if (rawStep.status !== "passed") {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "controllerEndpoint") &&
        stepOutcome.controllerEndpoint !== undefined &&
        stepOutcome.controllerEndpoint !==
          "GET /api/passenger-app/payment-methods?binding_session=1"
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "httpStatus") &&
        stepOutcome.httpStatus !== undefined &&
        stepOutcome.httpStatus !== 200
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "provider") &&
        stepOutcome.provider !== undefined &&
        (!isNonEmptyString(stepOutcome.provider) ||
          stepOutcome.provider.trim().toLowerCase() !== "ecpay")
      ) {
        rejectionCodes.push("pax_environment_isolation_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "serverType") &&
        stepOutcome.serverType !== undefined &&
        stepOutcome.serverType !== "Stage"
      ) {
        rejectionCodes.push("production_or_non_isolated_environment_rejected");
        rejectionCodes.push("pax_environment_isolation_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "sandbox") &&
        stepOutcome.sandbox !== undefined &&
        stepOutcome.sandbox !== true
      ) {
        rejectionCodes.push("production_or_non_isolated_environment_rejected");
        rejectionCodes.push("pax_environment_isolation_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "merchantToken_present") &&
        stepOutcome.merchantToken_present !== undefined &&
        stepOutcome.merchantToken_present !== true
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "sdkScriptUrl") &&
        stepOutcome.sdkScriptUrl !== undefined &&
        stepOutcome.sdkScriptUrl !==
          `${ECPAY_STAGE_BASE_URL}/Scripts/sdk-1.0.0.js`
      ) {
        rejectionCodes.push("production_or_non_isolated_environment_rejected");
        rejectionCodes.push("pax_environment_isolation_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "approvedActionOrigins") &&
        stepOutcome.approvedActionOrigins !== undefined
      ) {
        let validOrigins = Array.isArray(stepOutcome.approvedActionOrigins);
        if (validOrigins) {
          for (const origin of stepOutcome.approvedActionOrigins as unknown[]) {
            if (typeof origin !== "string") {
              validOrigins = false;
              break;
            }
            try {
              const parsedOrigin = new URL(origin);
              if (
                parsedOrigin.protocol !== "https:" ||
                !ECPAY_STAGE_APPROVED_3DS_HOSTS.has(
                  parsedOrigin.host.toLowerCase(),
                )
              ) {
                validOrigins = false;
                break;
              }
            } catch {
              validOrigins = false;
              break;
            }
          }
        }
        if (!validOrigins) {
          rejectionCodes.push(
            "production_or_non_isolated_environment_rejected",
          );
          rejectionCodes.push("pax_environment_isolation_mismatch");
        }
      }
      continue;
    }

    if (stepName === "05_create_bind_card") {
      step05Outcome = stepOutcome;
      if (rawStep.status !== "passed") {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "controllerEndpoint") &&
        stepOutcome.controllerEndpoint !== undefined &&
        stepOutcome.controllerEndpoint !==
          "POST /api/passenger-app/payment-methods"
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "httpStatus") &&
        stepOutcome.httpStatus !== undefined &&
        stepOutcome.httpStatus !== 201
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "status") &&
        stepOutcome.status !== undefined &&
        stepOutcome.status !== "action_required" &&
        stepOutcome.status !== "completed"
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "operationKey_present") &&
        stepOutcome.operationKey_present !== undefined &&
        typeof stepOutcome.operationKey_present !== "boolean"
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "threeDUrl_host") &&
        stepOutcome.threeDUrl_host !== undefined &&
        !isApprovedStage3dsHost(stepOutcome.threeDUrl_host)
      ) {
        rejectionCodes.push("production_or_non_isolated_environment_rejected");
        rejectionCodes.push("pax_environment_isolation_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "db_bind_journal_outcome") &&
        stepOutcome.db_bind_journal_outcome !== undefined &&
        stepOutcome.db_bind_journal_outcome !== "action_required" &&
        stepOutcome.db_bind_journal_outcome !== "completed"
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
        rejectionCodes.push("callback_controller_verification_failed");
      }
      if (
        Object.hasOwn(stepOutcome, "db_psp_tokens_count_before_3ds") &&
        stepOutcome.db_psp_tokens_count_before_3ds !== undefined &&
        (!isSafeInt(stepOutcome.db_psp_tokens_count_before_3ds) ||
          stepOutcome.db_psp_tokens_count_before_3ds < 0)
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      continue;
    }

    if (stepName === "06_three_d_verification") {
      step06Outcome = stepOutcome;
      if (finishMs !== null) {
        step06FinishMs = finishMs;
      }
      if (rawStep.status !== "skipped") {
        step06NonSkipped = true;
      }
      if (rawStep.status !== "passed") {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "diag_normalize_ok") &&
        stepOutcome.diag_normalize_ok !== undefined &&
        stepOutcome.diag_normalize_ok !== true
      ) {
        rejectionCodes.push("callback_controller_verification_failed");
      }
      if (
        Object.hasOwn(stepOutcome, "diag_merchantId_field_kind") &&
        stepOutcome.diag_merchantId_field_kind !== undefined &&
        stepOutcome.diag_merchantId_field_kind !== "string"
      ) {
        rejectionCodes.push("callback_controller_verification_failed");
      }
      if (
        Object.hasOwn(stepOutcome, "diag_merchantId_matches") &&
        stepOutcome.diag_merchantId_matches !== undefined &&
        (stepOutcome.diag_merchantId_matches !== true ||
          stepOutcome.diag_merchantId_matches !== cb.diagMerchantIdMatches)
      ) {
        rejectionCodes.push("callback_controller_verification_failed");
      }
      if (
        Object.hasOwn(stepOutcome, "diag_data_field_kind") &&
        stepOutcome.diag_data_field_kind !== undefined &&
        stepOutcome.diag_data_field_kind !== "string"
      ) {
        rejectionCodes.push("callback_controller_verification_failed");
      }
      if (
        Object.hasOwn(stepOutcome, "diag_decrypt_ok") &&
        stepOutcome.diag_decrypt_ok !== undefined &&
        (stepOutcome.diag_decrypt_ok !== true ||
          stepOutcome.diag_decrypt_ok !== cb.diagDecryptOk)
      ) {
        rejectionCodes.push("callback_controller_verification_failed");
      }
      if (
        Object.hasOwn(stepOutcome, "diag_decrypted_keys") &&
        stepOutcome.diag_decrypted_keys !== undefined
      ) {
        if (typeof stepOutcome.diag_decrypted_keys !== "string") {
          rejectionCodes.push("callback_controller_verification_failed");
        } else {
          const decryptedKeys = new Set(
            stepOutcome.diag_decrypted_keys
              .split(",")
              .map((k) => k.trim())
              .filter((k) => k.length > 0),
          );
          step06CanCancelBindingAuth =
            decryptedKeys.has("OrderInfo") ||
            (decryptedKeys.has("MerchantTradeNo") &&
              decryptedKeys.has("TradeNo"));
          const hasRtnCode = decryptedKeys.has("RtnCode");
          const hasMerchantMemberAttribution =
            decryptedKeys.has("MerchantMemberID") ||
            decryptedKeys.has("ConsumerInfo");
          const hasNestedCardInfo = decryptedKeys.has("CardInfo");
          const hasFlatExpiry =
            (decryptedKeys.has("CardValidMM") &&
              decryptedKeys.has("CardValidYY")) ||
            (decryptedKeys.has("ExpiryMonth") &&
              decryptedKeys.has("ExpiryYear")) ||
            decryptedKeys.has("ExpireDate") ||
            decryptedKeys.has("CardValidYYMM");
          const hasFlatBoundCard =
            decryptedKeys.has("BindCardID") &&
            decryptedKeys.has("Card4No") &&
            hasFlatExpiry;
          if (
            !hasRtnCode ||
            !hasMerchantMemberAttribution ||
            (!hasNestedCardInfo && !hasFlatBoundCard)
          ) {
            rejectionCodes.push("callback_controller_verification_failed");
          }
        }
      }
      if (
        Object.hasOwn(stepOutcome, "diag_header_field_kind") &&
        stepOutcome.diag_header_field_kind !== undefined &&
        stepOutcome.diag_header_field_kind !== "undefined" &&
        stepOutcome.diag_header_field_kind !== "object" &&
        stepOutcome.diag_header_field_kind !== "string"
      ) {
        rejectionCodes.push("callback_controller_verification_failed");
      }
      if (
        Object.hasOwn(stepOutcome, "diag_header_string_parsed_ok") &&
        stepOutcome.diag_header_string_parsed_ok !== undefined &&
        stepOutcome.diag_header_string_parsed_ok !== true
      ) {
        rejectionCodes.push("callback_controller_verification_failed");
      }
      if (
        stepOutcome.diag_header_field_kind === "string" &&
        stepOutcome.diag_header_string_parsed_ok !== true
      ) {
        rejectionCodes.push("callback_controller_verification_failed");
      }
      if (
        Object.hasOwn(stepOutcome, "diag_header_is_object") &&
        stepOutcome.diag_header_is_object !== undefined
      ) {
        if (!isBoolean(stepOutcome.diag_header_is_object)) {
          rejectionCodes.push("callback_controller_verification_failed");
        } else if (
          stepOutcome.diag_header_is_object === true &&
          (stepOutcome.diag_timestamp_present !== true ||
            stepOutcome.diag_timestamp_is_safe_integer !== true ||
            stepOutcome.diag_timestamp_within_window !== true)
        ) {
          rejectionCodes.push("callback_controller_verification_failed");
        }
      }
      if (
        Object.hasOwn(stepOutcome, "diag_timestamp_present") &&
        stepOutcome.diag_timestamp_present !== undefined &&
        stepOutcome.diag_timestamp_present !== true
      ) {
        rejectionCodes.push("callback_controller_verification_failed");
      }
      if (
        Object.hasOwn(stepOutcome, "diag_timestamp_is_safe_integer") &&
        stepOutcome.diag_timestamp_is_safe_integer !== undefined &&
        stepOutcome.diag_timestamp_is_safe_integer !== true
      ) {
        rejectionCodes.push("callback_controller_verification_failed");
      }
      if (
        Object.hasOwn(stepOutcome, "diag_timestamp_skew_seconds") &&
        stepOutcome.diag_timestamp_skew_seconds !== undefined &&
        (!isSafeInt(stepOutcome.diag_timestamp_skew_seconds) ||
          stepOutcome.diag_timestamp_skew_seconds < 0 ||
          stepOutcome.diag_timestamp_skew_seconds > 600)
      ) {
        rejectionCodes.push("callback_controller_verification_failed");
      }
      if (
        Object.hasOwn(stepOutcome, "diag_timestamp_within_window") &&
        stepOutcome.diag_timestamp_within_window !== undefined &&
        stepOutcome.diag_timestamp_within_window !== true
      ) {
        rejectionCodes.push("callback_controller_verification_failed");
      }
      if (
        Object.hasOwn(stepOutcome, "diag_transCode_field_present") &&
        stepOutcome.diag_transCode_field_present !== undefined
      ) {
        if (
          !isBoolean(stepOutcome.diag_transCode_field_present) ||
          (stepOutcome.diag_transCode_field_present === true &&
            stepOutcome.diag_transCode_is_safe_integer !== true)
        ) {
          rejectionCodes.push("callback_controller_verification_failed");
        }
      }
      if (
        Object.hasOwn(stepOutcome, "diag_transCode_is_safe_integer") &&
        stepOutcome.diag_transCode_is_safe_integer !== undefined &&
        stepOutcome.diag_transCode_is_safe_integer !== true
      ) {
        rejectionCodes.push("callback_controller_verification_failed");
      }
      if (
        Object.hasOwn(stepOutcome, "merchantMemberId_matches") &&
        stepOutcome.merchantMemberId_matches !== undefined &&
        (stepOutcome.merchantMemberId_matches !== true ||
          stepOutcome.merchantMemberId_matches !== cb.merchantMemberIdMatches)
      ) {
        rejectionCodes.push("callback_controller_verification_failed");
      }
      if (
        Object.hasOwn(stepOutcome, "merchantMemberId_sha12") &&
        stepOutcome.merchantMemberId_sha12 !== undefined
      ) {
        if (!isValidDigest12(stepOutcome.merchantMemberId_sha12)) {
          rejectionCodes.push("pax_source_step_mismatch");
        } else if (
          isPlainObject(receipt.environment) &&
          isValidDigest12(receipt.environment.merchantMemberId_sha12) &&
          stepOutcome.merchantMemberId_sha12 !==
            receipt.environment.merchantMemberId_sha12
        ) {
          rejectionCodes.push("payment_owner_mismatch");
        }
      }
      if (
        Object.hasOwn(stepOutcome, "controllerHttpStatus") &&
        stepOutcome.controllerHttpStatus !== undefined &&
        (stepOutcome.controllerHttpStatus !== 200 ||
          stepOutcome.controllerHttpStatus !== cb.forwardedControllerHttpStatus)
      ) {
        rejectionCodes.push("callback_controller_verification_failed");
      }
      if (
        Object.hasOwn(stepOutcome, "bindStatus") &&
        stepOutcome.bindStatus !== undefined &&
        stepOutcome.bindStatus !== "completed"
      ) {
        rejectionCodes.push("callback_controller_verification_failed");
      }
      const rawCb = cb as unknown as Record<string, unknown>;
      const hasStepOrderResultMethod =
        Object.hasOwn(stepOutcome, "orderResultMethod") &&
        stepOutcome.orderResultMethod !== undefined;
      if (hasStepOrderResultMethod) {
        if (stepOutcome.orderResultMethod === null) {
          if (rawStep.status === "passed") {
            rejectionCodes.push("callback_controller_verification_failed");
            rejectionCodes.push("pax_source_step_mismatch");
          }
        } else if (
          typeof stepOutcome.orderResultMethod !== "string" ||
          !["POST", "GET"].includes(
            stepOutcome.orderResultMethod.trim().toUpperCase(),
          )
        ) {
          rejectionCodes.push("callback_controller_verification_failed");
          rejectionCodes.push("pax_source_step_mismatch");
        }
      }
      const hasCbInterceptedMethod =
        Object.hasOwn(rawCb, "interceptedMethod") &&
        rawCb.interceptedMethod !== undefined;
      if (hasStepOrderResultMethod && hasCbInterceptedMethod) {
        const stepMethodNorm =
          typeof stepOutcome.orderResultMethod === "string"
            ? stepOutcome.orderResultMethod.trim().toUpperCase()
            : null;
        const cbMethodNorm =
          typeof rawCb.interceptedMethod === "string"
            ? rawCb.interceptedMethod.trim().toUpperCase()
            : null;
        if (
          stepOutcome.orderResultMethod !== rawCb.interceptedMethod &&
          (stepMethodNorm === null ||
            cbMethodNorm === null ||
            stepMethodNorm !== cbMethodNorm)
        ) {
          rejectionCodes.push("callback_controller_verification_failed");
          rejectionCodes.push("pax_source_step_mismatch");
        }
      }
      const cbEndpoint =
        Object.hasOwn(rawCb, "forwardedControllerEndpoint") &&
        rawCb.forwardedControllerEndpoint !== undefined
          ? rawCb.forwardedControllerEndpoint
          : undefined;
      const stepEndpoint =
        Object.hasOwn(stepOutcome, "controllerEndpoint") &&
        stepOutcome.controllerEndpoint !== undefined
          ? stepOutcome.controllerEndpoint
          : undefined;
      if (stepEndpoint !== undefined) {
        const validBindEndpoint =
          stepEndpoint ===
            "POST /api/passenger-app/payment-methods/ecpay/order-result" ||
          stepEndpoint ===
            "POST /api/passenger-app/payment-methods/ecpay/callback";
        const expectedModeEndpoint =
          cb.mode ===
          "runner_intercepted_browser_order_result_forwarded_to_mounted_controller"
            ? stepEndpoint ===
              "POST /api/passenger-app/payment-methods/ecpay/order-result"
            : cb.mode === "public_server_to_server_callback"
              ? stepEndpoint ===
                "POST /api/passenger-app/payment-methods/ecpay/callback"
              : true;
        const matchesCbEndpoint =
          cbEndpoint === undefined || cbEndpoint === stepEndpoint;
        if (!validBindEndpoint || !expectedModeEndpoint || !matchesCbEndpoint) {
          rejectionCodes.push("callback_controller_verification_failed");
        }
      }
      const effectiveBindEndpoint =
        stepEndpoint ??
        cbEndpoint ??
        (cb.mode === "public_server_to_server_callback"
          ? "POST /api/passenger-app/payment-methods/ecpay/callback"
          : undefined);
      if (
        effectiveBindEndpoint ===
        "POST /api/passenger-app/payment-methods/ecpay/callback"
      ) {
        const orderResultOnlyFields = [
          "bindStatus",
          "paymentMethodId",
          "card_last4",
          "cardType",
          "isDefault",
        ] as const;
        if (
          orderResultOnlyFields.some(
            (field) =>
              Object.hasOwn(stepOutcome, field) &&
              stepOutcome[field] !== undefined &&
              stepOutcome[field] !== null,
          )
        ) {
          rejectionCodes.push("callback_controller_verification_failed");
          rejectionCodes.push("pax_source_step_mismatch");
        }
      }
      if (
        Object.hasOwn(stepOutcome, "paymentMethodId") &&
        stepOutcome.paymentMethodId !== undefined &&
        normalizeCanonicalUuid(stepOutcome.paymentMethodId) !==
          canonicalMethodId
      ) {
        rejectionCodes.push("cross_order_correlation_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "card_last4") &&
        stepOutcome.card_last4 !== undefined &&
        stepOutcome.card_last4 !== order.cardLast4
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "sentOtpRequest") &&
        stepOutcome.sentOtpRequest !== undefined &&
        !isBoolean(stepOutcome.sentOtpRequest)
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "merchantTradeNo_sha12") &&
        stepOutcome.merchantTradeNo_sha12 !== undefined &&
        stepOutcome.merchantTradeNo_sha12 !== null
      ) {
        if (!isValidDigest12(stepOutcome.merchantTradeNo_sha12)) {
          rejectionCodes.push("pax_source_step_mismatch");
        } else {
          step06MerchantTradeNoSha12 = stepOutcome.merchantTradeNo_sha12;
          if (
            step06MerchantTradeNoSha12 === outcome.merchantTradeNo_sha12 ||
            (expectedCaptureMerchantTradeNoSha12 !== null &&
              step06MerchantTradeNoSha12 ===
                expectedCaptureMerchantTradeNoSha12)
          ) {
            rejectionCodes.push("merchant_trade_no_correlation_mismatch");
            rejectionCodes.push("pax_source_step_mismatch");
          }
        }
      }
      if (
        Object.hasOwn(stepOutcome, "tradeNo_sha12") &&
        stepOutcome.tradeNo_sha12 !== undefined &&
        stepOutcome.tradeNo_sha12 !== null
      ) {
        if (!isValidDigest12(stepOutcome.tradeNo_sha12)) {
          rejectionCodes.push("pax_source_step_mismatch");
        } else {
          step06TradeNoSha12 = stepOutcome.tradeNo_sha12;
          if (
            outcome.tradeNo_sha12 !== null &&
            step06TradeNoSha12 === outcome.tradeNo_sha12
          ) {
            rejectionCodes.push("missing_or_invalid_trade_no_digest");
            rejectionCodes.push("pax_source_step_mismatch");
          }
        }
      }
      if (
        Object.hasOwn(stepOutcome, "otpFrameHost") &&
        stepOutcome.otpFrameHost !== undefined &&
        !isApprovedStage3dsHost(stepOutcome.otpFrameHost)
      ) {
        rejectionCodes.push("production_or_non_isolated_environment_rejected");
        rejectionCodes.push("pax_environment_isolation_mismatch");
      }
      continue;
    }

    if (stepName === "06b_cancel_binding_authorization") {
      if (
        (Object.hasOwn(stepOutcome, "invokedBy") &&
          stepOutcome.invokedBy !== undefined &&
          stepOutcome.invokedBy !==
            "PaymentMethodService.verifyNotification") ||
        (Object.hasOwn(stepOutcome, "attempted") &&
          stepOutcome.attempted !== undefined &&
          !isBoolean(stepOutcome.attempted)) ||
        (Object.hasOwn(stepOutcome, "httpStatus") &&
          stepOutcome.httpStatus !== undefined &&
          stepOutcome.httpStatus !== null &&
          !isHttpStatus(stepOutcome.httpStatus)) ||
        (Object.hasOwn(stepOutcome, "transCode") &&
          stepOutcome.transCode !== undefined &&
          stepOutcome.transCode !== null &&
          !isSafeInt(stepOutcome.transCode)) ||
        (Object.hasOwn(stepOutcome, "rtnCode") &&
          stepOutcome.rtnCode !== undefined &&
          stepOutcome.rtnCode !== null &&
          !isSafeInt(stepOutcome.rtnCode)) ||
        (Object.hasOwn(stepOutcome, "rtnMsg") &&
          stepOutcome.rtnMsg !== undefined &&
          stepOutcome.rtnMsg !== null &&
          typeof stepOutcome.rtnMsg !== "string")
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (rawStep.status === "passed") {
        if (
          Object.hasOwn(stepOutcome, "attempted") &&
          stepOutcome.attempted !== undefined &&
          stepOutcome.attempted !== true
        ) {
          rejectionCodes.push("pax_source_step_mismatch");
        }
      } else if (
        stepOutcome.attempted === true ||
        (stepOutcome.httpStatus !== undefined &&
          stepOutcome.httpStatus !== null) ||
        (stepOutcome.transCode !== undefined &&
          stepOutcome.transCode !== null) ||
        (stepOutcome.rtnCode !== undefined && stepOutcome.rtnCode !== null) ||
        (stepOutcome.rtnMsg !== undefined && stepOutcome.rtnMsg !== null)
      ) {
        if (rawStep.status === "skipped") {
          rejectionCodes.push("pax_source_step_mismatch");
        }
      }
      if (
        stepOutcome.attempted === false &&
        ((stepOutcome.httpStatus !== undefined &&
          stepOutcome.httpStatus !== null) ||
          (stepOutcome.transCode !== undefined &&
            stepOutcome.transCode !== null) ||
          (stepOutcome.rtnCode !== undefined && stepOutcome.rtnCode !== null) ||
          (stepOutcome.rtnMsg !== undefined && stepOutcome.rtnMsg !== null))
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "httpStatus") &&
        stepOutcome.httpStatus === null &&
        ((Object.hasOwn(stepOutcome, "transCode") &&
          stepOutcome.transCode !== undefined &&
          stepOutcome.transCode !== null) ||
          (Object.hasOwn(stepOutcome, "rtnCode") &&
            stepOutcome.rtnCode !== undefined &&
            stepOutcome.rtnCode !== null) ||
          (Object.hasOwn(stepOutcome, "rtnMsg") &&
            stepOutcome.rtnMsg !== undefined &&
            stepOutcome.rtnMsg !== null))
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      step06bSummary = {
        status: rawStep.status,
        outcome: stepOutcome,
        startMs,
        finishMs,
      };
      continue;
    }

    if (stepName === "07_bound_card_masked") {
      step07Outcome = stepOutcome;
      if (rawStep.status !== "passed") {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "isDefault") &&
        stepOutcome.isDefault !== undefined &&
        stepOutcome.isDefault !== true
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "paymentMethodId") &&
        stepOutcome.paymentMethodId !== undefined &&
        normalizeCanonicalUuid(stepOutcome.paymentMethodId) !==
          canonicalMethodId
      ) {
        rejectionCodes.push("cross_order_correlation_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "card_last4") &&
        stepOutcome.card_last4 !== undefined &&
        stepOutcome.card_last4 !== order.cardLast4
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "last4_matches_test_card") &&
        stepOutcome.last4_matches_test_card !== undefined &&
        stepOutcome.last4_matches_test_card !== true
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "cipher_roundtrip") &&
        stepOutcome.cipher_roundtrip !== undefined &&
        stepOutcome.cipher_roundtrip !== true
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "bindingCallbackReplayIdempotent") &&
        stepOutcome.bindingCallbackReplayIdempotent !== undefined &&
        (stepOutcome.bindingCallbackReplayIdempotent !== true ||
          stepOutcome.bindingCallbackReplayIdempotent !==
            cb.bindingCallbackReplayIdempotent)
      ) {
        rejectionCodes.push("binding_callback_replay_not_idempotent");
      }
      if (
        Object.hasOwn(stepOutcome, "pspTokensRowCountAfterReplay") &&
        stepOutcome.pspTokensRowCountAfterReplay !== undefined &&
        (!isSafeInt(stepOutcome.pspTokensRowCountAfterReplay) ||
          stepOutcome.pspTokensRowCountAfterReplay !== 1 ||
          stepOutcome.pspTokensRowCountAfterReplay !==
            cb.pspTokensRowCountAfterReplay)
      ) {
        rejectionCodes.push("invalid_psp_tokens_row_count");
      }
      if (!isSafeInt(cb.replayCount) || cb.replayCount < 1) {
        rejectionCodes.push("missing_or_invalid_replay_count");
        rejectionCodes.push("pax_source_step_mismatch");
        if (
          stepOutcome.bindingCallbackReplayIdempotent === true ||
          stepOutcome.pspTokensRowCountAfterReplay !== undefined
        ) {
          rejectionCodes.push("binding_callback_replay_not_idempotent");
        }
      }
    } else if (stepName === "08_capture_with_card_id") {
      step08Status = rawStep.status;
      const expectsPassedCapture =
        receipt.scenario === "success" ||
        receipt.scenario === "duplicate_callback" ||
        (receipt.scenario === "timeout" &&
          receipt.timeoutResolution === "resolved_captured_via_readback");
      if (expectsPassedCapture && rawStep.status !== "passed") {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (!expectsPassedCapture && rawStep.status !== "failed") {
        rejectionCodes.push("pax_source_step_mismatch");
        if (rawStep.status === "passed") {
          rejectionCodes.push("ledger_status_mismatch");
        }
      }
      if (
        Object.hasOwn(stepOutcome, "orderId") &&
        stepOutcome.orderId !== undefined &&
        (canonicalOrderId === null ||
          normalizeCanonicalUuid(stepOutcome.orderId) !== canonicalOrderId)
      ) {
        rejectionCodes.push("cross_order_correlation_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "paymentId") &&
        stepOutcome.paymentId !== undefined &&
        (canonicalOrderId === null ||
          normalizePrefixedUuidKey(stepOutcome.paymentId, "pax-payment:") !==
            expectedPaymentId)
      ) {
        rejectionCodes.push("cross_order_correlation_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "orderPaymentMethodId") &&
        stepOutcome.orderPaymentMethodId !== undefined &&
        normalizeCanonicalUuid(stepOutcome.orderPaymentMethodId) !==
          canonicalMethodId
      ) {
        rejectionCodes.push("cross_order_correlation_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "paymentMethodId") &&
        stepOutcome.paymentMethodId !== undefined &&
        normalizeCanonicalUuid(stepOutcome.paymentMethodId) !==
          canonicalMethodId
      ) {
        rejectionCodes.push("cross_order_correlation_mismatch");
      }
      const isPostRefundConfirmedLedger =
        chargeRecord.status === "refunded" &&
        billingPayment.status === "refunded" &&
        hasConfirmedSameOrderRefund;
      if (
        Object.hasOwn(stepOutcome, "status") &&
        stepOutcome.status !== undefined
      ) {
        const expectedStep08Status = isPostRefundConfirmedLedger
          ? "captured"
          : chargeRecord.status;
        if (stepOutcome.status !== expectedStep08Status) {
          rejectionCodes.push("ledger_status_mismatch");
          rejectionCodes.push("pax_source_step_mismatch");
        }
        if (
          (Object.hasOwn(rawOrder, "chargeRecordStatus") &&
            rawOrder.chargeRecordStatus !== undefined &&
            rawOrder.chargeRecordStatus !== stepOutcome.status) ||
          (Object.hasOwn(rawOrder, "billingLedgerStatus") &&
            rawOrder.billingLedgerStatus !== undefined &&
            rawOrder.billingLedgerStatus !== stepOutcome.status)
        ) {
          rejectionCodes.push("ledger_status_mismatch");
          rejectionCodes.push("pax_source_step_mismatch");
        }
      } else if (
        isPostRefundConfirmedLedger &&
        ((Object.hasOwn(rawOrder, "chargeRecordStatus") &&
          rawOrder.chargeRecordStatus !== undefined &&
          rawOrder.chargeRecordStatus !== "captured") ||
          (Object.hasOwn(rawOrder, "billingLedgerStatus") &&
            rawOrder.billingLedgerStatus !== undefined &&
            rawOrder.billingLedgerStatus !== "captured"))
      ) {
        rejectionCodes.push("ledger_status_mismatch");
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "amountMinor") &&
        stepOutcome.amountMinor !== undefined &&
        (!isSafeInt(stepOutcome.amountMinor) ||
          stepOutcome.amountMinor !== order.amountMinor)
      ) {
        rejectionCodes.push("ledger_amount_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "amountTwd") &&
        stepOutcome.amountTwd !== undefined &&
        (!isSafeInt(stepOutcome.amountTwd) ||
          !isSafeInt(order.amountMinor) ||
          stepOutcome.amountTwd * 100 !== order.amountMinor)
      ) {
        rejectionCodes.push("ledger_amount_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "attemptCount") &&
        stepOutcome.attemptCount !== undefined &&
        (!isSafeInt(stepOutcome.attemptCount) ||
          stepOutcome.attemptCount !== outcome.attemptCount)
      ) {
        rejectionCodes.push("invalid_capture_attempt_count");
      }
      if (
        Object.hasOwn(stepOutcome, "need3D") &&
        stepOutcome.need3D !== undefined &&
        stepOutcome.need3D !== 0
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "merchantTradeNo_sha12") &&
        stepOutcome.merchantTradeNo_sha12 !== undefined &&
        (!isValidDigest12(stepOutcome.merchantTradeNo_sha12) ||
          stepOutcome.merchantTradeNo_sha12 !== outcome.merchantTradeNo_sha12)
      ) {
        rejectionCodes.push("merchant_trade_no_correlation_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "ledgerErrorCode") &&
        stepOutcome.ledgerErrorCode !== undefined &&
        stepOutcome.ledgerErrorCode !== outcome.errorCode
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "tradeNo_sha12") &&
        stepOutcome.tradeNo_sha12 !== undefined &&
        stepOutcome.tradeNo_sha12 !== outcome.tradeNo_sha12
      ) {
        rejectionCodes.push("missing_or_invalid_trade_no_digest");
      }
      if (
        Object.hasOwn(stepOutcome, "providerCaptureRef_sha12") &&
        stepOutcome.providerCaptureRef_sha12 !== undefined &&
        (stepOutcome.providerCaptureRef_sha12 !==
          outcome.providerCaptureRef_sha12 ||
          stepOutcome.providerCaptureRef_sha12 !==
            chargeRecord.providerCaptureRef_sha12)
      ) {
        rejectionCodes.push("ledger_provider_ref_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "billingLedgerMatchesChargeRecord") &&
        stepOutcome.billingLedgerMatchesChargeRecord !== undefined
      ) {
        if (!expectsPassedCapture) {
          rejectionCodes.push("pax_source_step_mismatch");
          rejectionCodes.push("pax_source_ledger_mismatch");
          if (
            isPlainObject(receipt.acceptance) &&
            receipt.acceptance.dual_ledger_single_entry_verified === false
          ) {
            rejectionCodes.push("pax_source_acceptance_mismatch");
          }
        } else if (stepOutcome.billingLedgerMatchesChargeRecord !== true) {
          rejectionCodes.push("pax_source_ledger_mismatch");
        }
      }
      for (const replayKey of [
        "captureReplayZeroExtraEcpayCalls",
        "captureReplayZeroExtraPspCalls",
      ] as const) {
        if (
          Object.hasOwn(stepOutcome, replayKey) &&
          stepOutcome[replayKey] !== undefined
        ) {
          if (!expectsPassedCapture) {
            if (stepOutcome[replayKey] === true) {
              rejectionCodes.push("pax_source_step_mismatch");
              rejectionCodes.push("pax_source_ledger_mismatch");
              if (
                isPlainObject(receipt.acceptance) &&
                receipt.acceptance.capture_idempotency_verified === false
              ) {
                rejectionCodes.push("pax_source_acceptance_mismatch");
              }
            } else {
              rejectionCodes.push("capture_replay_extra_psp_call_detected");
              rejectionCodes.push("pax_source_step_mismatch");
            }
          } else if (
            stepOutcome[replayKey] !== true ||
            stepOutcome[replayKey] !== cb.captureReplayZeroExtraPspCalls
          ) {
            rejectionCodes.push("capture_replay_extra_psp_call_detected");
          }
        }
      }
      if (
        Object.hasOwn(stepOutcome, "bookingReplayIdempotent") &&
        stepOutcome.bookingReplayIdempotent !== undefined &&
        stepOutcome.bookingReplayIdempotent !== true
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "receiptHtmlContainsMaskedCard") &&
        stepOutcome.receiptHtmlContainsMaskedCard !== undefined &&
        stepOutcome.receiptHtmlContainsMaskedCard !== electronicReceipt.verified
      ) {
        rejectionCodes.push("electronic_receipt_contract_violation");
      }
      if (
        Object.hasOwn(stepOutcome, "receiptPdfHeader") &&
        stepOutcome.receiptPdfHeader !== undefined &&
        stepOutcome.receiptPdfHeader !==
          (electronicReceipt.verified ? "%PDF-1.7" : null)
      ) {
        rejectionCodes.push("electronic_receipt_contract_violation");
      }
      if (
        Object.hasOwn(stepOutcome, "unsettledCardDeleteBlocked409") &&
        stepOutcome.unsettledCardDeleteBlocked409 !== undefined
      ) {
        if (stepOutcome.unsettledCardDeleteBlocked409 !== true) {
          rejectionCodes.push("pax_source_step_mismatch");
        }
        if (isBoolean(stepOutcome.unsettledCardDeleteBlocked409)) {
          step08UnsettledBlocked409 = stepOutcome.unsettledCardDeleteBlocked409;
        }
      }
      if (
        Object.hasOwn(stepOutcome, "outboxStatus") &&
        stepOutcome.outboxStatus !== undefined &&
        rawStep.status === "passed" &&
        stepOutcome.outboxStatus !== "delivered"
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(stepOutcome, "outboxAttempts") &&
        stepOutcome.outboxAttempts !== undefined &&
        rawStep.status === "passed" &&
        (!isSafeInt(stepOutcome.outboxAttempts) ||
          stepOutcome.outboxAttempts < 1)
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
    } else if (stepName === "10_unbind_stage_card") {
      if (
        (Object.hasOwn(stepOutcome, "controllerEndpoint") &&
          stepOutcome.controllerEndpoint !== undefined &&
          stepOutcome.controllerEndpoint !==
            "DELETE /api/passenger-app/payment-methods/:id") ||
        (Object.hasOwn(stepOutcome, "controllerHttpStatus") &&
          stepOutcome.controllerHttpStatus !== undefined &&
          stepOutcome.controllerHttpStatus !== null &&
          !isHttpStatus(stepOutcome.controllerHttpStatus)) ||
        (Object.hasOwn(stepOutcome, "controllerRemoved") &&
          stepOutcome.controllerRemoved !== undefined &&
          !isBoolean(stepOutcome.controllerRemoved)) ||
        (Object.hasOwn(stepOutcome, "fallbackDirectUnbind") &&
          stepOutcome.fallbackDirectUnbind !== undefined &&
          !isBoolean(stepOutcome.fallbackDirectUnbind)) ||
        (Object.hasOwn(stepOutcome, "unbound") &&
          stepOutcome.unbound !== undefined &&
          !isBoolean(stepOutcome.unbound)) ||
        (Object.hasOwn(stepOutcome, "dbTokenEnvelopeCleared") &&
          stepOutcome.dbTokenEnvelopeCleared !== undefined &&
          !isBoolean(stepOutcome.dbTokenEnvelopeCleared)) ||
        (Object.hasOwn(stepOutcome, "orderHistoryPreserved") &&
          stepOutcome.orderHistoryPreserved !== undefined &&
          !isBoolean(stepOutcome.orderHistoryPreserved)) ||
        (Object.hasOwn(stepOutcome, "ledgerHistoryPreserved") &&
          stepOutcome.ledgerHistoryPreserved !== undefined &&
          !isBoolean(stepOutcome.ledgerHistoryPreserved)) ||
        (Object.hasOwn(stepOutcome, "dbTokenStatus") &&
          stepOutcome.dbTokenStatus !== undefined &&
          stepOutcome.dbTokenStatus !== null &&
          typeof stepOutcome.dbTokenStatus !== "string")
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }

      const hasControllerFailure =
        (Object.hasOwn(stepOutcome, "controllerHttpStatus") &&
          stepOutcome.controllerHttpStatus !== undefined &&
          stepOutcome.controllerHttpStatus !== 200) ||
        stepOutcome.controllerRemoved === false;
      const hasControllerSuccess =
        stepOutcome.controllerHttpStatus === 200 &&
        stepOutcome.controllerRemoved !== false;
      const viaFallback =
        stepOutcome.fallbackDirectUnbind === true || hasControllerFailure;
      const viaController =
        rawStep.status === "passed" &&
        hasControllerSuccess &&
        stepOutcome.fallbackDirectUnbind !== true;

      if (rawStep.status === "passed") {
        if (
          (Object.hasOwn(stepOutcome, "unbound") &&
            stepOutcome.unbound !== undefined &&
            stepOutcome.unbound !== true) ||
          (Object.hasOwn(stepOutcome, "dbTokenStatus") &&
            stepOutcome.dbTokenStatus !== undefined &&
            stepOutcome.dbTokenStatus !== "removed") ||
          (Object.hasOwn(stepOutcome, "dbTokenEnvelopeCleared") &&
            stepOutcome.dbTokenEnvelopeCleared !== undefined &&
            stepOutcome.dbTokenEnvelopeCleared !== true) ||
          (Object.hasOwn(stepOutcome, "orderHistoryPreserved") &&
            stepOutcome.orderHistoryPreserved !== undefined &&
            stepOutcome.orderHistoryPreserved !== true) ||
          (Object.hasOwn(stepOutcome, "ledgerHistoryPreserved") &&
            stepOutcome.ledgerHistoryPreserved !== undefined &&
            stepOutcome.ledgerHistoryPreserved !== true) ||
          (hasControllerFailure && stepOutcome.fallbackDirectUnbind !== true) ||
          (hasControllerSuccess && stepOutcome.fallbackDirectUnbind === true)
        ) {
          rejectionCodes.push("pax_source_step_mismatch");
        }
      } else if (rawStep.status === "failed") {
        if (
          stepOutcome.unbound === true ||
          stepOutcome.controllerRemoved === true ||
          stepOutcome.fallbackDirectUnbind === true ||
          stepOutcome.controllerHttpStatus === 200 ||
          stepOutcome.dbTokenEnvelopeCleared === true
        ) {
          rejectionCodes.push("pax_source_step_mismatch");
        }
      } else {
        if (
          stepOutcome.unbound === true ||
          stepOutcome.controllerRemoved === true ||
          stepOutcome.fallbackDirectUnbind === true ||
          (stepOutcome.controllerHttpStatus !== undefined &&
            stepOutcome.controllerHttpStatus !== null)
        ) {
          rejectionCodes.push("pax_source_step_mismatch");
        }
      }

      step10Summary = {
        status: rawStep.status,
        outcome: stepOutcome,
        viaController,
        viaFallback,
      };
    } else if (stepName === "09_refund_attempt") {
      const hasInvalidStructure =
        (Object.hasOwn(stepOutcome, "controllerEndpoint") &&
          stepOutcome.controllerEndpoint !== undefined &&
          stepOutcome.controllerEndpoint !== null &&
          typeof stepOutcome.controllerEndpoint !== "string") ||
        (Object.hasOwn(stepOutcome, "controllerHttpStatus") &&
          stepOutcome.controllerHttpStatus !== undefined &&
          stepOutcome.controllerHttpStatus !== null &&
          !isHttpStatus(stepOutcome.controllerHttpStatus)) ||
        (Object.hasOwn(stepOutcome, "refundReplayHttpStatus") &&
          stepOutcome.refundReplayHttpStatus !== undefined &&
          stepOutcome.refundReplayHttpStatus !== null &&
          !isHttpStatus(stepOutcome.refundReplayHttpStatus)) ||
        (Object.hasOwn(stepOutcome, "dbChargeStatusAfterRefund") &&
          stepOutcome.dbChargeStatusAfterRefund !== undefined &&
          stepOutcome.dbChargeStatusAfterRefund !== null &&
          !VALID_PASSENGER_PAYMENT_STATUSES.has(
            stepOutcome.dbChargeStatusAfterRefund as PassengerPaymentStatus,
          )) ||
        (Object.hasOwn(stepOutcome, "dbBillingStatusAfterRefund") &&
          stepOutcome.dbBillingStatusAfterRefund !== undefined &&
          stepOutcome.dbBillingStatusAfterRefund !== null &&
          !VALID_PASSENGER_PAYMENT_STATUSES.has(
            stepOutcome.dbBillingStatusAfterRefund as PassengerPaymentStatus,
          )) ||
        (Object.hasOwn(stepOutcome, "dbRefundJournalOutcome") &&
          stepOutcome.dbRefundJournalOutcome !== undefined &&
          stepOutcome.dbRefundJournalOutcome !== null &&
          stepOutcome.dbRefundJournalOutcome !== "unknown" &&
          stepOutcome.dbRefundJournalOutcome !== "completed" &&
          stepOutcome.dbRefundJournalOutcome !== "failed") ||
        (Object.hasOwn(stepOutcome, "providerRefundRef_sha12") &&
          stepOutcome.providerRefundRef_sha12 !== undefined &&
          stepOutcome.providerRefundRef_sha12 !== null &&
          !isValidDigest12(stepOutcome.providerRefundRef_sha12)) ||
        (Object.hasOwn(stepOutcome, "errorCode") &&
          stepOutcome.errorCode !== undefined &&
          stepOutcome.errorCode !== null &&
          !isNonEmptyString(stepOutcome.errorCode));
      if (hasInvalidStructure) {
        rejectionCodes.push("invalid_refund_receipt_structure");
      }
      if (
        Object.hasOwn(stepOutcome, "controllerEndpoint") &&
        typeof stepOutcome.controllerEndpoint === "string" &&
        stepOutcome.controllerEndpoint !== REFUND_CONTROLLER_ENDPOINT
      ) {
        rejectionCodes.push("invalid_refund_controller_endpoint");
      }
      if (
        Object.hasOwn(stepOutcome, "dbChargeStatusAfterRefund") &&
        stepOutcome.dbChargeStatusAfterRefund !== undefined &&
        Object.hasOwn(stepOutcome, "dbBillingStatusAfterRefund") &&
        stepOutcome.dbBillingStatusAfterRefund !== undefined &&
        stepOutcome.dbChargeStatusAfterRefund !==
          stepOutcome.dbBillingStatusAfterRefund
      ) {
        rejectionCodes.push("stage_refund_ledger_mismatch");
      }

      const validSucceededTuple =
        stepOutcome.controllerEndpoint === REFUND_CONTROLLER_ENDPOINT &&
        stepOutcome.controllerHttpStatus === 201 &&
        stepOutcome.refundReplayHttpStatus === 201 &&
        stepOutcome.dbChargeStatusAfterRefund === "refunded" &&
        stepOutcome.dbBillingStatusAfterRefund === "refunded" &&
        stepOutcome.dbRefundJournalOutcome === "completed" &&
        isValidDigest12(stepOutcome.providerRefundRef_sha12) &&
        (stepOutcome.errorCode ?? null) === null;
      const validUnconfirmedTuple =
        stepOutcome.controllerEndpoint === REFUND_CONTROLLER_ENDPOINT &&
        stepOutcome.dbChargeStatusAfterRefund === "captured" &&
        stepOutcome.dbBillingStatusAfterRefund === "captured" &&
        (stepOutcome.providerRefundRef_sha12 ?? null) === null &&
        (stepOutcome.refundReplayHttpStatus ?? null) === null &&
        ((stepOutcome.controllerHttpStatus === 409 &&
          stepOutcome.errorCode === "payment_refund_failed" &&
          stepOutcome.dbRefundJournalOutcome === "failed") ||
          (stepOutcome.controllerHttpStatus === 503 &&
            stepOutcome.errorCode === "payment_processing_pending" &&
            stepOutcome.dbRefundJournalOutcome === "unknown") ||
          (stepOutcome.controllerHttpStatus === 503 &&
            stepOutcome.errorCode === "payment_provider_unavailable" &&
            (stepOutcome.dbRefundJournalOutcome ?? null) === null));

      if (rawStep.status === "failed") {
        rejectionCodes.push("pax_source_step_mismatch");
        if (
          !refundEligible &&
          Object.values(stepOutcome).some((v) => v !== null && v !== undefined)
        ) {
          rejectionCodes.push("refund_target_not_captured");
        }
      } else if (rawStep.status === "skipped") {
        const hasExecutedFields =
          (stepOutcome.controllerHttpStatus !== undefined &&
            stepOutcome.controllerHttpStatus !== null) ||
          (stepOutcome.refundReplayHttpStatus !== undefined &&
            stepOutcome.refundReplayHttpStatus !== null) ||
          (stepOutcome.dbRefundJournalOutcome !== undefined &&
            stepOutcome.dbRefundJournalOutcome !== null) ||
          (stepOutcome.providerRefundRef_sha12 !== undefined &&
            stepOutcome.providerRefundRef_sha12 !== null) ||
          (stepOutcome.errorCode !== undefined &&
            stepOutcome.errorCode !== null) ||
          stepOutcome.dbChargeStatusAfterRefund === "refunded" ||
          stepOutcome.dbBillingStatusAfterRefund === "refunded";
        if (hasExecutedFields) {
          rejectionCodes.push("stage_refund_contract_violation");
          if (!refundEligible) {
            rejectionCodes.push("refund_target_not_captured");
          }
        }
      } else {
        if (!refundEligible) {
          rejectionCodes.push("refund_target_not_captured");
        }
        if (
          validUnconfirmedTuple &&
          (chargeRecord.status === "refunded" ||
            billingPayment.status === "refunded")
        ) {
          rejectionCodes.push("pax_source_refund_mismatch");
        }
        if (!validSucceededTuple && !validUnconfirmedTuple) {
          rejectionCodes.push("stage_refund_contract_violation");
        }
      }

      if (
        isPlainObject(receipt.acceptance) &&
        Object.hasOwn(receipt.acceptance, "refund_recorded") &&
        receipt.acceptance.refund_recorded !== undefined
      ) {
        if (!refundEligible && receipt.acceptance.refund_recorded === true) {
          rejectionCodes.push("refund_target_not_captured");
        }
        if (
          rawStep.status === "passed" &&
          receipt.acceptance.refund_recorded !== true
        ) {
          rejectionCodes.push("pax_source_refund_mismatch");
        }
        if (
          rawStep.status === "skipped" &&
          receipt.acceptance.refund_recorded !== false
        ) {
          rejectionCodes.push("pax_source_refund_mismatch");
        }
      }

      refundSteps.push({
        status: rawStep.status,
        outcome: stepOutcome,
        validSucceededTuple,
        validUnconfirmedTuple,
      });
    }
  }

  const acceptanceClaims3ds =
    isPlainObject(receipt.acceptance) &&
    acceptanceClaimsThreeDPerformed(receipt.acceptance);
  if (step05Outcome !== null) {
    const s05Status =
      Object.hasOwn(step05Outcome, "status") &&
      step05Outcome.status !== undefined
        ? step05Outcome.status
        : undefined;
    const s05Journal =
      Object.hasOwn(step05Outcome, "db_bind_journal_outcome") &&
      step05Outcome.db_bind_journal_outcome !== undefined
        ? step05Outcome.db_bind_journal_outcome
        : undefined;
    const s05TokensCount =
      Object.hasOwn(step05Outcome, "db_psp_tokens_count_before_3ds") &&
      isSafeInt(step05Outcome.db_psp_tokens_count_before_3ds)
        ? step05Outcome.db_psp_tokens_count_before_3ds
        : undefined;
    if (
      s05Status !== undefined &&
      s05Journal !== undefined &&
      s05Status !== s05Journal
    ) {
      rejectionCodes.push("pax_source_step_mismatch");
      rejectionCodes.push("callback_controller_verification_failed");
    }
    if (s05TokensCount !== undefined) {
      if (
        (isSafeInt(cb.pspTokensRowCountAfterReplay) &&
          s05TokensCount > cb.pspTokensRowCountAfterReplay) ||
        (step07Outcome !== null &&
          isSafeInt(step07Outcome.pspTokensRowCountAfterReplay) &&
          s05TokensCount > step07Outcome.pspTokensRowCountAfterReplay)
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
        rejectionCodes.push("invalid_psp_tokens_row_count");
      }
      if (
        (s05Status === "completed" || s05Journal === "completed") &&
        s05TokensCount !== 1
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
        if (s05TokensCount > 1) {
          rejectionCodes.push("invalid_psp_tokens_row_count");
        }
      }
      if (
        (s05Status === "action_required" || s05Journal === "action_required") &&
        s05TokensCount !== 0
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
    }
    const threeDOccurred =
      step06Outcome !== null ||
      (Object.hasOwn(step05Outcome, "threeDUrl_host") &&
        step05Outcome.threeDUrl_host !== undefined &&
        step05Outcome.threeDUrl_host !== null) ||
      acceptanceClaims3ds;
    if (threeDOccurred) {
      if (
        Object.hasOwn(step05Outcome, "status") &&
        step05Outcome.status !== undefined &&
        step05Outcome.status !== "action_required"
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        Object.hasOwn(step05Outcome, "db_bind_journal_outcome") &&
        step05Outcome.db_bind_journal_outcome !== undefined &&
        step05Outcome.db_bind_journal_outcome !== "action_required"
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
        rejectionCodes.push("callback_controller_verification_failed");
      }
      if (
        Object.hasOwn(step05Outcome, "db_psp_tokens_count_before_3ds") &&
        step05Outcome.db_psp_tokens_count_before_3ds !== undefined &&
        step05Outcome.db_psp_tokens_count_before_3ds !== 0
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (acceptanceClaims3ds) {
        const claimsDirectBind =
          step05Outcome.status === "completed" ||
          step05Outcome.db_bind_journal_outcome === "completed" ||
          (isSafeInt(step05Outcome.db_psp_tokens_count_before_3ds) &&
            step05Outcome.db_psp_tokens_count_before_3ds > 0);
        if (claimsDirectBind) {
          rejectionCodes.push("pax_source_acceptance_mismatch");
        }
      }
    }
  }

  if (step06Outcome !== null && step07Outcome !== null) {
    if (
      isNonEmptyString(step06Outcome.cardType) &&
      isNonEmptyString(step07Outcome.cardType) &&
      step06Outcome.cardType.trim() !== step07Outcome.cardType.trim()
    ) {
      rejectionCodes.push("pax_source_step_mismatch");
    }
    if (
      isBoolean(step06Outcome.isDefault) &&
      isBoolean(step07Outcome.isDefault) &&
      step06Outcome.isDefault !== step07Outcome.isDefault
    ) {
      rejectionCodes.push("pax_source_step_mismatch");
    }
  }

  if (dedupe(stepBindCardIds).length > 1) {
    rejectionCodes.push("payment_method_bind_card_mismatch");
    rejectionCodes.push("pax_source_step_mismatch");
  }

  const step05IndicatesThreeD =
    step05Outcome !== null &&
    (step05Outcome.status === "action_required" ||
      step05Outcome.db_bind_journal_outcome === "action_required" ||
      step05Outcome.db_psp_tokens_count_before_3ds === 0 ||
      (Object.hasOwn(step05Outcome, "threeDUrl_host") &&
        step05Outcome.threeDUrl_host !== undefined &&
        step05Outcome.threeDUrl_host !== null));
  const step05ClaimsCompleted =
    step05Outcome !== null &&
    (step05Outcome.status === "completed" ||
      step05Outcome.db_bind_journal_outcome === "completed");
  const step05IndicatesDirectBind =
    step05Outcome !== null &&
    (step05ClaimsCompleted ||
      (isSafeInt(step05Outcome.db_psp_tokens_count_before_3ds) &&
        step05Outcome.db_psp_tokens_count_before_3ds > 0));

  if (step06bSummary !== null) {
    const so06b = step06bSummary.outcome;
    const claimsAttemptedCancel =
      step06bSummary.status === "passed" ||
      so06b.attempted === true ||
      (so06b.httpStatus !== undefined && so06b.httpStatus !== null) ||
      (so06b.transCode !== undefined && so06b.transCode !== null) ||
      (so06b.rtnCode !== undefined && so06b.rtnCode !== null) ||
      (so06b.rtnMsg !== undefined && so06b.rtnMsg !== null);
    if (
      (step06CanCancelBindingAuth === false && claimsAttemptedCancel) ||
      (step05IndicatesDirectBind &&
        (step06bSummary.status !== "skipped" || claimsAttemptedCancel))
    ) {
      rejectionCodes.push("pax_source_step_mismatch");
    }
  }

  if (
    step04MerchantTradeNoSha12 !== null &&
    step06MerchantTradeNoSha12 !== null &&
    step04MerchantTradeNoSha12 !== step06MerchantTradeNoSha12
  ) {
    rejectionCodes.push("merchant_trade_no_correlation_mismatch");
    rejectionCodes.push("pax_source_step_mismatch");
  }

  return {
    refundSteps,
    stepWindows,
    step04MerchantTradeNoSha12,
    step05IndicatesThreeD,
    step05ClaimsCompleted,
    step05IndicatesDirectBind,
    step06PresentNonSkipped: step06NonSkipped,
    step06CanCancelBindingAuth,
    step06FinishMs,
    step06MerchantTradeNoSha12,
    step06TradeNoSha12,
    step06b: step06bSummary,
    step08Status,
    step08UnsettledBlocked409,
    step10: step10Summary,
  };
}

function validatePaxReceiptRefund(
  receipt: PaymentScenarioReceipt,
  refundSteps: readonly ParsedRefundStep[],
  rejectionCodes: string[],
  missingEvidence: string[],
): void {
  const refundEligible = isReceiptRefundEligible(receipt);
  if (
    !Object.hasOwn(receipt, "refund") ||
    receipt.refund === undefined ||
    receipt.refund === null
  ) {
    return;
  }
  if (!isPlainObject(receipt.refund)) {
    rejectionCodes.push("pax_source_refund_mismatch");
    return;
  }
  const ref = receipt.refund;
  if (Object.keys(ref).length === 0) {
    return;
  }

  if (
    Object.hasOwn(ref, "controllerEndpoint") &&
    ref.controllerEndpoint !== undefined &&
    ref.controllerEndpoint !== REFUND_CONTROLLER_ENDPOINT
  ) {
    rejectionCodes.push("invalid_refund_controller_endpoint");
  }
  if (
    Object.hasOwn(ref, "controllerHttpStatus") &&
    ref.controllerHttpStatus !== undefined &&
    ref.controllerHttpStatus !== null &&
    !isHttpStatus(ref.controllerHttpStatus)
  ) {
    rejectionCodes.push("invalid_refund_receipt_structure");
  }
  if (
    Object.hasOwn(ref, "postRefundDbStatus") &&
    ref.postRefundDbStatus !== undefined &&
    ref.postRefundDbStatus !== null &&
    !VALID_PASSENGER_PAYMENT_STATUSES.has(
      ref.postRefundDbStatus as PassengerPaymentStatus,
    )
  ) {
    rejectionCodes.push("invalid_refund_receipt_structure");
  }
  if (
    Object.hasOwn(ref, "providerRefundRef_sha12") &&
    ref.providerRefundRef_sha12 !== undefined &&
    ref.providerRefundRef_sha12 !== null &&
    !isValidDigest12(ref.providerRefundRef_sha12)
  ) {
    rejectionCodes.push("invalid_refund_receipt_structure");
  }
  if (
    (Object.hasOwn(ref, "doActionAttempted") &&
      ref.doActionAttempted !== undefined &&
      !isBoolean(ref.doActionAttempted)) ||
    (Object.hasOwn(ref, "doActionHttp") &&
      ref.doActionHttp !== undefined &&
      ref.doActionHttp !== null &&
      !isHttpStatus(ref.doActionHttp)) ||
    (Object.hasOwn(ref, "doActionRtnCode") &&
      ref.doActionRtnCode !== undefined &&
      ref.doActionRtnCode !== null &&
      !isSafeInt(ref.doActionRtnCode)) ||
    (Object.hasOwn(ref, "queryTradeHttp") &&
      ref.queryTradeHttp !== undefined &&
      ref.queryTradeHttp !== null &&
      !isHttpStatus(ref.queryTradeHttp)) ||
    (Object.hasOwn(ref, "queryTradeRtnCode") &&
      ref.queryTradeRtnCode !== undefined &&
      ref.queryTradeRtnCode !== null &&
      !isSafeInt(ref.queryTradeRtnCode)) ||
    (Object.hasOwn(ref, "queryTradeCloseStatus") &&
      ref.queryTradeCloseStatus !== undefined &&
      ref.queryTradeCloseStatus !== null &&
      typeof ref.queryTradeCloseStatus !== "string") ||
    (Object.hasOwn(ref, "queryTradeTradeStatus") &&
      ref.queryTradeTradeStatus !== undefined &&
      ref.queryTradeTradeStatus !== null &&
      typeof ref.queryTradeTradeStatus !== "string")
  ) {
    rejectionCodes.push("invalid_refund_receipt_structure");
  }

  if (
    (Object.hasOwn(ref, "doActionHttp") &&
      ref.doActionHttp === null &&
      Object.hasOwn(ref, "doActionRtnCode") &&
      ref.doActionRtnCode !== undefined &&
      ref.doActionRtnCode !== null) ||
    (Object.hasOwn(ref, "queryTradeHttp") &&
      ref.queryTradeHttp === null &&
      ((Object.hasOwn(ref, "queryTradeRtnCode") &&
        ref.queryTradeRtnCode !== undefined &&
        ref.queryTradeRtnCode !== null) ||
        (Object.hasOwn(ref, "queryTradeCloseStatus") &&
          ref.queryTradeCloseStatus !== undefined &&
          ref.queryTradeCloseStatus !== null) ||
        (Object.hasOwn(ref, "queryTradeTradeStatus") &&
          ref.queryTradeTradeStatus !== undefined &&
          ref.queryTradeTradeStatus !== null)))
  ) {
    rejectionCodes.push("stage_refund_contract_violation");
  }

  const { chargeRecord, billingPayment } = receipt.dualLedger;
  const hasDoActionResponse =
    (Object.hasOwn(ref, "doActionHttp") &&
      ref.doActionHttp !== undefined &&
      ref.doActionHttp !== null) ||
    (Object.hasOwn(ref, "doActionRtnCode") &&
      ref.doActionRtnCode !== undefined &&
      ref.doActionRtnCode !== null);
  const effectiveDoActionAttempted =
    ref.doActionAttempted === true || hasDoActionResponse;
  const normalizedClass = Object.hasOwn(ref, "classification")
    ? normalizePaxRefundClassification(ref.classification)
    : null;
  if (normalizedClass === null) {
    rejectionCodes.push("invalid_refund_classification");
  } else if (
    normalizedClass === "stage_refund_succeeded_via_product_controller"
  ) {
    if (!refundEligible) {
      rejectionCodes.push("refund_target_not_captured");
    }
    if (
      ref.controllerEndpoint !== REFUND_CONTROLLER_ENDPOINT ||
      ref.controllerHttpStatus !== 201 ||
      ref.postRefundDbStatus !== "refunded"
    ) {
      rejectionCodes.push("stage_refund_contract_violation");
    }
    if (
      !hasRecordedRefundQueryWithProvenance(receipt.calls) &&
      Object.hasOwn(ref, "queryTradeCloseStatus") &&
      ref.queryTradeCloseStatus !== undefined &&
      ref.queryTradeCloseStatus !== null &&
      typeof ref.queryTradeCloseStatus === "string"
    ) {
      const closeState =
        parseRawCloseStatus(ref.queryTradeCloseStatus) ??
        parseRtnValueStatus(ref.queryTradeCloseStatus);
      if (
        ref.doActionAttempted === true &&
        (closeState === "FAILED" || closeState === "REFUNDED")
      ) {
        missingEvidence.push(
          "refund_query_trade_lifecycle_unrecorded_by_masker",
        );
      }
      if (
        ref.doActionAttempted === false &&
        (closeState === "CLOSED" ||
          closeState === "AUTHORIZED" ||
          closeState === "PENDING_CLOSE" ||
          closeState === "REFUNDED" ||
          closeState === "FAILED")
      ) {
        missingEvidence.push(
          "refund_query_trade_refund_status_unrecorded_by_masker",
          "refund_query_trade_amount_unrecorded_by_masker",
        );
      }
    }
    if (effectiveDoActionAttempted) {
      if (
        (Object.hasOwn(ref, "doActionHttp") && ref.doActionHttp === null) ||
        (Object.hasOwn(ref, "doActionRtnCode") && ref.doActionRtnCode === null)
      ) {
        rejectionCodes.push("stage_refund_contract_violation");
      }
    }
    if (ref.doActionAttempted === false) {
      if (
        (ref.doActionHttp !== undefined && ref.doActionHttp !== null) ||
        (ref.doActionRtnCode !== undefined && ref.doActionRtnCode !== null)
      ) {
        rejectionCodes.push("stage_refund_contract_violation");
      }
      if (
        (ref.queryTradeHttp === undefined || ref.queryTradeHttp === null) &&
        (ref.queryTradeRtnCode === undefined || ref.queryTradeRtnCode === null)
      ) {
        rejectionCodes.push("stage_refund_contract_violation");
      }
    }
    if (
      Object.hasOwn(ref, "doActionHttp") &&
      ref.doActionHttp !== undefined &&
      ref.doActionHttp !== null &&
      !isHttpOkStatus(ref.doActionHttp)
    ) {
      rejectionCodes.push("stage_refund_contract_violation");
    }
    if (
      Object.hasOwn(ref, "doActionRtnCode") &&
      ref.doActionRtnCode !== undefined &&
      ref.doActionRtnCode !== null &&
      ref.doActionRtnCode !== 1
    ) {
      rejectionCodes.push("stage_refund_contract_violation");
    }
    if (
      Object.hasOwn(ref, "queryTradeHttp") &&
      ref.queryTradeHttp !== undefined &&
      (ref.queryTradeHttp === null || !isHttpOkStatus(ref.queryTradeHttp))
    ) {
      rejectionCodes.push("stage_refund_contract_violation");
    }
    if (
      Object.hasOwn(ref, "queryTradeRtnCode") &&
      ref.queryTradeRtnCode !== undefined &&
      ref.queryTradeRtnCode !== null &&
      ref.queryTradeRtnCode !== 1
    ) {
      rejectionCodes.push("stage_refund_contract_violation");
    }
    for (const rs of refundSteps) {
      if (rs.status !== "passed" || !rs.validSucceededTuple) {
        rejectionCodes.push("pax_source_refund_mismatch");
      }
    }
  } else if (
    normalizedClass === "stage_refund_not_supported_or_unconfirmed_in_stage"
  ) {
    if (!refundEligible) {
      rejectionCodes.push("refund_target_not_captured");
    }
    if (
      (Object.hasOwn(ref, "controllerEndpoint") &&
        ref.controllerEndpoint !== undefined &&
        ref.controllerEndpoint !== REFUND_CONTROLLER_ENDPOINT) ||
      (ref.controllerHttpStatus !== 409 && ref.controllerHttpStatus !== 503) ||
      ref.postRefundDbStatus !== "captured"
    ) {
      rejectionCodes.push("stage_refund_contract_violation");
    }
    if (
      ref.controllerHttpStatus === 409 &&
      Object.hasOwn(ref, "doActionRtnCode") &&
      ref.doActionRtnCode === 1
    ) {
      rejectionCodes.push("stage_refund_contract_violation");
    }
    if (ref.doActionAttempted === false) {
      if (
        (ref.doActionHttp !== undefined && ref.doActionHttp !== null) ||
        (ref.doActionRtnCode !== undefined && ref.doActionRtnCode !== null)
      ) {
        rejectionCodes.push("stage_refund_contract_violation");
      }
      if (
        ref.controllerHttpStatus === 409 &&
        ((Object.hasOwn(ref, "queryTradeHttp") &&
          ref.queryTradeHttp === null) ||
          (ref.queryTradeHttp === null && ref.queryTradeRtnCode === null))
      ) {
        rejectionCodes.push("stage_refund_contract_violation");
      }
    }
    if (effectiveDoActionAttempted) {
      if (
        (Object.hasOwn(ref, "queryTradeHttp") &&
          ref.queryTradeHttp !== undefined &&
          (ref.queryTradeHttp === null ||
            !isHttpOkStatus(ref.queryTradeHttp))) ||
        (Object.hasOwn(ref, "queryTradeRtnCode") &&
          ref.queryTradeRtnCode !== undefined &&
          ref.queryTradeRtnCode !== null &&
          ref.queryTradeRtnCode !== 1)
      ) {
        rejectionCodes.push("stage_refund_contract_violation");
      }
      if (
        ref.controllerHttpStatus === 409 &&
        Object.hasOwn(ref, "doActionHttp") &&
        ref.doActionHttp !== undefined &&
        (ref.doActionHttp === null || !isHttpOkStatus(ref.doActionHttp))
      ) {
        rejectionCodes.push("stage_refund_contract_violation");
      }
    }
    if (ref.controllerHttpStatus === 409) {
      if (
        (Object.hasOwn(ref, "queryTradeHttp") &&
          ref.queryTradeHttp !== undefined &&
          (ref.queryTradeHttp === null ||
            !isHttpOkStatus(ref.queryTradeHttp))) ||
        (ref.doActionHttp !== undefined &&
          ref.doActionHttp !== null &&
          !isHttpOkStatus(ref.doActionHttp))
      ) {
        rejectionCodes.push("stage_refund_contract_violation");
      }
    }
    if (ref.controllerHttpStatus === 503) {
      if (
        !effectiveDoActionAttempted &&
        typeof ref.queryTradeCloseStatus === "string"
      ) {
        const closeState =
          parseRawCloseStatus(ref.queryTradeCloseStatus) ??
          parseRtnValueStatus(ref.queryTradeCloseStatus);
        if (
          (closeState === "CLOSED" ||
            closeState === "AUTHORIZED" ||
            closeState === "PENDING_CLOSE") &&
          ref.queryTradeRtnCode === 1 &&
          (ref.queryTradeHttp === undefined ||
            isHttpOkStatus(ref.queryTradeHttp))
        ) {
          const refundQueryRawCalls = Array.isArray(receipt.calls)
            ? receipt.calls.filter(
                (c): c is Record<string, unknown> =>
                  isPlainObject(c) &&
                  typeof c.step === "string" &&
                  c.step.trim() === "09_refund_attempt" &&
                  typeof c.endpoint === "string" &&
                  c.endpoint.trim() === "/1.0.0/CreditDetail/QueryTrade",
              )
            : [];
          if (refundQueryRawCalls.length === 1) {
            const rq = refundQueryRawCalls[0]!;
            const isQueryVerifiedOk =
              isHttpOkStatus(rq.httpStatus) &&
              (rq.transCode === 1 || rq.transCode === null) &&
              rq.responseVerified === true &&
              rq.error === null;
            if (
              isQueryVerifiedOk &&
              !(
                isPlainObject(rq.fields) && hasAnyCreditProvenanceKey(rq.fields)
              )
            ) {
              // Legacy receipts only: RtnValue.CloseStatus is ignored by
              // EcpayPaymentProvider.parseCreditLifecycle while legacy
              // maskedResponseFields merged it with top-level CloseStatus.
              missingEvidence.push(
                "refund_query_trade_field_source_unrecorded_by_masker",
                "refund_query_trade_lifecycle_unrecorded_by_masker",
              );
            }
          } else if (refundQueryRawCalls.length === 0) {
            missingEvidence.push(
              "refund_query_trade_transport_status_unrecorded",
              "refund_query_trade_field_source_unrecorded_by_masker",
            );
          }
        }
      }
      const isPrePspStep = refundSteps.some(
        (rs) =>
          rs.status === "passed" &&
          rs.outcome.errorCode === "payment_provider_unavailable",
      );
      if (
        isPrePspStep &&
        (ref.doActionAttempted === true ||
          (ref.doActionHttp !== undefined && ref.doActionHttp !== null) ||
          (ref.doActionRtnCode !== undefined && ref.doActionRtnCode !== null) ||
          (ref.queryTradeHttp !== undefined && ref.queryTradeHttp !== null) ||
          (ref.queryTradeRtnCode !== undefined &&
            ref.queryTradeRtnCode !== null) ||
          (ref.queryTradeCloseStatus !== undefined &&
            ref.queryTradeCloseStatus !== null) ||
          (ref.queryTradeTradeStatus !== undefined &&
            ref.queryTradeTradeStatus !== null))
      ) {
        rejectionCodes.push("stage_refund_contract_violation");
        rejectionCodes.push("pax_source_refund_mismatch");
      }
    }
    if (
      chargeRecord.status === "refunded" ||
      billingPayment.status === "refunded"
    ) {
      rejectionCodes.push("pax_source_refund_mismatch");
    }
    for (const rs of refundSteps) {
      if (
        rs.status !== "passed" ||
        !rs.validUnconfirmedTuple ||
        rs.outcome.controllerHttpStatus !== ref.controllerHttpStatus
      ) {
        rejectionCodes.push("pax_source_refund_mismatch");
      }
    }
  } else {
    if (
      (Object.hasOwn(ref, "controllerHttpStatus") &&
        ref.controllerHttpStatus !== undefined &&
        ref.controllerHttpStatus !== null) ||
      (Object.hasOwn(ref, "postRefundDbStatus") &&
        ref.postRefundDbStatus !== undefined &&
        ref.postRefundDbStatus !== null &&
        ref.postRefundDbStatus !== "captured") ||
      (Object.hasOwn(ref, "doActionAttempted") &&
        ref.doActionAttempted !== undefined &&
        ref.doActionAttempted !== false) ||
      (Object.hasOwn(ref, "doActionHttp") &&
        ref.doActionHttp !== undefined &&
        ref.doActionHttp !== null) ||
      (Object.hasOwn(ref, "doActionRtnCode") &&
        ref.doActionRtnCode !== undefined &&
        ref.doActionRtnCode !== null) ||
      (Object.hasOwn(ref, "queryTradeHttp") &&
        ref.queryTradeHttp !== undefined &&
        ref.queryTradeHttp !== null) ||
      (Object.hasOwn(ref, "queryTradeRtnCode") &&
        ref.queryTradeRtnCode !== undefined &&
        ref.queryTradeRtnCode !== null) ||
      (Object.hasOwn(ref, "queryTradeCloseStatus") &&
        ref.queryTradeCloseStatus !== undefined &&
        ref.queryTradeCloseStatus !== null) ||
      (Object.hasOwn(ref, "queryTradeTradeStatus") &&
        ref.queryTradeTradeStatus !== undefined &&
        ref.queryTradeTradeStatus !== null)
    ) {
      rejectionCodes.push("stage_refund_contract_violation");
    }
    if (
      chargeRecord.status === "refunded" ||
      billingPayment.status === "refunded"
    ) {
      rejectionCodes.push("pax_source_refund_mismatch");
    }
    for (const rs of refundSteps) {
      if (rs.status !== "skipped") {
        rejectionCodes.push("pax_source_refund_mismatch");
      }
    }
  }

  if (
    normalizedClass !== null &&
    isPlainObject(receipt.acceptance) &&
    Object.hasOwn(receipt.acceptance, "refund_recorded") &&
    receipt.acceptance.refund_recorded !== undefined &&
    receipt.acceptance.refund_recorded !== (normalizedClass !== "not_attempted")
  ) {
    rejectionCodes.push("pax_source_refund_mismatch");
  }

  for (const rs of refundSteps) {
    const stepOutcome = rs.outcome;
    if (
      Object.hasOwn(ref, "controllerHttpStatus") &&
      ref.controllerHttpStatus !== undefined &&
      Object.hasOwn(stepOutcome, "controllerHttpStatus") &&
      stepOutcome.controllerHttpStatus !== undefined &&
      ref.controllerHttpStatus !== stepOutcome.controllerHttpStatus
    ) {
      rejectionCodes.push("pax_source_refund_mismatch");
    }
    if (
      Object.hasOwn(ref, "postRefundDbStatus") &&
      ref.postRefundDbStatus !== undefined &&
      ((Object.hasOwn(stepOutcome, "dbChargeStatusAfterRefund") &&
        stepOutcome.dbChargeStatusAfterRefund !== undefined &&
        ref.postRefundDbStatus !== stepOutcome.dbChargeStatusAfterRefund) ||
        (Object.hasOwn(stepOutcome, "dbBillingStatusAfterRefund") &&
          stepOutcome.dbBillingStatusAfterRefund !== undefined &&
          ref.postRefundDbStatus !== stepOutcome.dbBillingStatusAfterRefund))
    ) {
      rejectionCodes.push("pax_source_refund_mismatch");
    }
    if (
      Object.hasOwn(ref, "providerRefundRef_sha12") &&
      ref.providerRefundRef_sha12 !== undefined &&
      Object.hasOwn(stepOutcome, "providerRefundRef_sha12") &&
      stepOutcome.providerRefundRef_sha12 !== undefined &&
      ref.providerRefundRef_sha12 !== stepOutcome.providerRefundRef_sha12
    ) {
      rejectionCodes.push("pax_source_refund_mismatch");
    }
  }
  if (
    normalizedClass !== null &&
    normalizedClass !== "stage_refund_succeeded_via_product_controller" &&
    Object.hasOwn(ref, "providerRefundRef_sha12") &&
    ref.providerRefundRef_sha12 !== undefined &&
    ref.providerRefundRef_sha12 !== null
  ) {
    rejectionCodes.push("stage_refund_contract_violation");
  }
}

function parseWholeTwdScalar(value: unknown): number | null {
  if (isSafeInt(value)) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function validateBindingCancelAttemptSequence(
  calls: readonly ParsedReceiptCall[],
  maxAttempts: number,
): {
  valid: boolean;
  confirmedByDoAction: boolean;
  ambiguousQueryCancelStatus: boolean;
} {
  let prevMs = -Infinity;
  for (const c of calls) {
    const ms = Date.parse(c.startedAt);
    if (Number.isFinite(ms)) {
      if (ms < prevMs) {
        return {
          valid: false,
          confirmedByDoAction: false,
          ambiguousQueryCancelStatus: false,
        };
      }
      prevMs = ms;
    }
  }

  let i = 0;
  let attempts = 0;
  let confirmedByDoAction = false;
  let ambiguousQueryCancelStatus = false;
  while (i < calls.length) {
    if (confirmedByDoAction) {
      return {
        valid: false,
        confirmedByDoAction: true,
        ambiguousQueryCancelStatus,
      };
    }
    const doCall = calls[i]!;
    if (doCall.endpoint !== "/1.0.0/Credit/DoAction") {
      return { valid: false, confirmedByDoAction, ambiguousQueryCancelStatus };
    }
    i += 1;
    attempts += 1;
    if (attempts > maxAttempts) {
      return { valid: false, confirmedByDoAction, ambiguousQueryCancelStatus };
    }
    if (isVerifiedOkEcpayCall(doCall)) {
      if (doCall.rtnCode === 1) {
        confirmedByDoAction = true;
      } else {
        const queryCall = calls[i];
        if (
          !queryCall ||
          queryCall.endpoint !== "/1.0.0/CreditDetail/QueryTrade" ||
          doCall.index >= queryCall.index
        ) {
          return {
            valid: false,
            confirmedByDoAction,
            ambiguousQueryCancelStatus,
          };
        }
        const doMs = Date.parse(doCall.startedAt);
        const queryMs = Date.parse(queryCall.startedAt);
        if (
          Number.isFinite(doMs) &&
          Number.isFinite(queryMs) &&
          queryMs < doMs
        ) {
          return {
            valid: false,
            confirmedByDoAction,
            ambiguousQueryCancelStatus,
          };
        }
        i += 1;
        if (isVerifiedOkEcpayCall(queryCall)) {
          const prov = parseCreditLifecycleWithProvenance(
            queryCall.fields,
            null,
          );
          if (prov.kind === "invalid") {
            return {
              valid: false,
              confirmedByDoAction,
              ambiguousQueryCancelStatus,
            };
          }
          if (prov.kind === "resolved") {
            // Match EcpayPaymentProvider.cancelBindingAuthorization
            // (ecpay-payment-provider.ts:611-624): inspect ONLY RtnValue.Status/status.
            if (
              prov.rtnValuePresent &&
              prov.rtnValueStatus !== null &&
              ["CANCELLED", "UNAUTHORIZED", "VOIDED"].includes(
                prov.rtnValueStatus.trim().toUpperCase(),
              )
            ) {
              confirmedByDoAction = true;
            }
          } else {
            const rawStatus = Object.hasOwn(queryCall.fields, "status")
              ? queryCall.fields.status
              : queryCall.fields.Status;
            if (
              typeof rawStatus === "string" &&
              ["CANCELLED", "UNAUTHORIZED", "VOIDED"].includes(
                rawStatus.trim().toUpperCase(),
              )
            ) {
              // Legacy receipt without provenance: top-level Status vs RtnValue.Status
              // is ambiguous. Preserve source ambiguity as missingEvidence.
              ambiguousQueryCancelStatus = true;
            }
          }
        }
      }
    }
  }

  return { valid: true, confirmedByDoAction, ambiguousQueryCancelStatus };
}

function validatePaxReceiptCalls(
  receipt: PaymentScenarioReceipt,
  expectedMerchantTradeNoSha12: string | null,
  stepSummary: PaxReceiptStepSummary,
  rejectionCodes: string[],
  missingEvidence: string[],
  options?: {
    hasSameOrderActiveBundleRefundRecord?: boolean;
    hasSameOrderPrePsp503BundleRefundRecord?: boolean;
  },
): void {
  if (
    !Object.hasOwn(receipt, "calls") ||
    receipt.calls === undefined ||
    receipt.calls === null
  ) {
    return;
  }
  if (!Array.isArray(receipt.calls)) {
    rejectionCodes.push("pax_source_call_mismatch");
    return;
  }

  const order = receipt.productOrder;
  const outcome = receipt.paymentOutcome;
  const { chargeRecord, billingPayment } = receipt.dualLedger;
  const refundSteps = stepSummary.refundSteps;
  const refundEligible = isReceiptRefundEligible(receipt);
  const envMemberId =
    isPlainObject(receipt.environment) &&
    isValidDigest12(receipt.environment.merchantMemberId_sha12)
      ? receipt.environment.merchantMemberId_sha12
      : extractStep06MemberIdDigest(receipt);
  const expectedTwd = isSafeInt(order.amountMinor)
    ? minorUnitsToWholeTwd(order.amountMinor)
    : null;

  const bindingSessionCalls: ParsedReceiptCall[] = [];
  const createBindCardCalls: ParsedReceiptCall[] = [];
  const directBindCancelCalls: ParsedReceiptCall[] = [];
  const step06CancelCalls: ParsedReceiptCall[] = [];
  const step07CancelCalls: ParsedReceiptCall[] = [];
  const captureCalls: ParsedReceiptCall[] = [];
  const readbackCalls: ParsedReceiptCall[] = [];
  const refundQueryCalls: ParsedReceiptCall[] = [];
  const refundDoActionCalls: ParsedReceiptCall[] = [];
  const unbindCalls: ParsedReceiptCall[] = [];
  const stepBindCardIds = Array.isArray(receipt.steps)
    ? dedupe(
        receipt.steps
          .map((s) =>
            isPlainObject(s) &&
            isPlainObject(s.outcome) &&
            isValidDigest12(s.outcome.bindCardId_sha12)
              ? s.outcome.bindCardId_sha12
              : null,
          )
          .filter((v): v is string => v !== null),
      )
    : [];
  let hasRefundCall = false;
  let firstCallMemberId: string | null = null;
  let firstCallBindCardId: string | null = null;

  for (let idx = 0; idx < receipt.calls.length; idx += 1) {
    const rawCall = receipt.calls[idx];
    const parsedCallStartMs =
      isPlainObject(rawCall) && isNonEmptyString(rawCall.startedAt)
        ? Date.parse(rawCall.startedAt)
        : Number.NaN;
    if (
      !isPlainObject(rawCall) ||
      !isNonEmptyString(rawCall.step) ||
      !isNonEmptyString(rawCall.endpoint) ||
      !rawCall.endpoint.trim().startsWith("/") ||
      !isNonEmptyString(rawCall.host) ||
      !isNonEmptyString(rawCall.startedAt) ||
      !Number.isFinite(parsedCallStartMs) ||
      typeof rawCall.durationMs !== "number" ||
      !Number.isFinite(rawCall.durationMs) ||
      rawCall.durationMs < 0 ||
      !Number.isFinite(parsedCallStartMs + rawCall.durationMs) ||
      (rawCall.httpStatus !== null && !isHttpStatus(rawCall.httpStatus)) ||
      (rawCall.transCode !== null && !isSafeInt(rawCall.transCode)) ||
      (rawCall.transMsg !== null && typeof rawCall.transMsg !== "string") ||
      (rawCall.rtnCode !== null && !isSafeInt(rawCall.rtnCode)) ||
      (rawCall.rtnMsg !== null && typeof rawCall.rtnMsg !== "string") ||
      !isBoolean(rawCall.responseVerified) ||
      !isPlainObject(rawCall.fields) ||
      (rawCall.error !== null && typeof rawCall.error !== "string")
    ) {
      rejectionCodes.push("pax_source_call_mismatch");
      continue;
    }

    const step = rawCall.step.trim();
    const endpoint = rawCall.endpoint.trim();
    const host = rawCall.host.trim().toLowerCase();
    const fields = rawCall.fields;
    if (
      Object.values(fields).some(
        (v) => v !== undefined && !isPaxRecorderScalar(v),
      )
    ) {
      rejectionCodes.push("pax_source_call_mismatch");
    }
    const parsedCallEndMs = parsedCallStartMs + rawCall.durationMs;
    const ownWindow = stepSummary.stepWindows.get(step);
    if (ownWindow !== undefined) {
      if (
        (ownWindow.startMs !== null && parsedCallStartMs < ownWindow.startMs) ||
        (ownWindow.finishMs !== null &&
          (parsedCallStartMs > ownWindow.finishMs ||
            parsedCallEndMs > ownWindow.finishMs))
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
        rejectionCodes.push("pax_source_step_mismatch");
      }
    }
    const callStepOrder = Object.hasOwn(PAX_STEP_CANONICAL_ORDER, step)
      ? PAX_STEP_CANONICAL_ORDER[step]!
      : null;
    if (callStepOrder !== null) {
      for (const [otherName, otherWin] of stepSummary.stepWindows.entries()) {
        if (otherWin.order === null || otherName === step) {
          continue;
        }
        if (otherWin.order < callStepOrder) {
          if (
            (otherWin.startMs !== null &&
              parsedCallStartMs < otherWin.startMs) ||
            (otherWin.finishMs !== null &&
              parsedCallStartMs < otherWin.finishMs)
          ) {
            rejectionCodes.push("pax_source_call_mismatch");
            rejectionCodes.push("pax_source_step_mismatch");
          }
        } else if (otherWin.order > callStepOrder) {
          if (
            (otherWin.startMs !== null &&
              (parsedCallStartMs > otherWin.startMs ||
                parsedCallEndMs > otherWin.startMs)) ||
            (otherWin.finishMs !== null &&
              (parsedCallStartMs > otherWin.finishMs ||
                parsedCallEndMs > otherWin.finishMs))
          ) {
            rejectionCodes.push("pax_source_call_mismatch");
            rejectionCodes.push("pax_source_step_mismatch");
          }
        }
      }
    }
    if (
      (rawCall.httpStatus === null &&
        (rawCall.transCode !== null ||
          rawCall.transMsg !== null ||
          rawCall.rtnCode !== null ||
          rawCall.rtnMsg !== null ||
          rawCall.responseVerified === true ||
          Object.keys(fields).length > 0)) ||
      (rawCall.responseVerified === false &&
        (rawCall.rtnCode !== null ||
          rawCall.rtnMsg !== null ||
          Object.keys(fields).length > 0))
    ) {
      rejectionCodes.push("pax_source_call_mismatch");
    }
    const callObj: ParsedReceiptCall = {
      index: idx,
      step,
      endpoint,
      host,
      startedAt: rawCall.startedAt,
      durationMs: rawCall.durationMs,
      httpStatus: rawCall.httpStatus,
      transCode: rawCall.transCode,
      rtnCode: rawCall.rtnCode,
      rtnMsg: rawCall.rtnMsg,
      responseVerified: rawCall.responseVerified,
      fields,
      error: rawCall.error,
    };

    let expectedHost: string | null = null;
    let category:
      | "capture"
      | "capture_readback"
      | "binding_or_unbind"
      | "credit_query_or_action"
      | null = null;

    if (endpoint === "/Merchant/CreatePaymentWithCardID") {
      expectedHost = ECPAY_STAGE_HOST;
      category = "capture";
    } else if (
      endpoint === "/Merchant/GetTokenbyBindingCard" ||
      endpoint === "/Merchant/CreateBindCard" ||
      endpoint === "/Merchant/DeleteMemberBindCard"
    ) {
      expectedHost = ECPAY_STAGE_HOST;
      category = "binding_or_unbind";
    } else if (endpoint === "/1.0.0/Cashier/QueryTrade") {
      expectedHost = ECPAY_STAGE_PAYMENT_HOST;
      category = "capture_readback";
    } else if (
      endpoint === "/1.0.0/CreditDetail/QueryTrade" ||
      endpoint === "/1.0.0/Credit/DoAction"
    ) {
      expectedHost = ECPAY_STAGE_PAYMENT_HOST;
      category = "credit_query_or_action";
    } else {
      rejectionCodes.push("pax_source_call_mismatch");
      continue;
    }

    if (host !== expectedHost) {
      rejectionCodes.push("production_or_non_isolated_environment_rejected");
      rejectionCodes.push("pax_environment_isolation_mismatch");
    }

    if (
      Object.hasOwn(fields, "merchantMemberId_sha12") &&
      fields.merchantMemberId_sha12 !== undefined &&
      fields.merchantMemberId_sha12 !== null
    ) {
      if (!isValidDigest12(fields.merchantMemberId_sha12)) {
        rejectionCodes.push("pax_source_call_mismatch");
      } else {
        if (firstCallMemberId === null) {
          firstCallMemberId = fields.merchantMemberId_sha12;
        } else if (fields.merchantMemberId_sha12 !== firstCallMemberId) {
          rejectionCodes.push("payment_owner_mismatch");
        }
        if (
          envMemberId !== null &&
          fields.merchantMemberId_sha12 !== envMemberId
        ) {
          rejectionCodes.push("payment_owner_mismatch");
        }
      }
    }

    if (
      Object.hasOwn(fields, "bindCardId_sha12") &&
      fields.bindCardId_sha12 !== undefined &&
      fields.bindCardId_sha12 !== null
    ) {
      if (!isValidDigest12(fields.bindCardId_sha12)) {
        rejectionCodes.push("pax_source_call_mismatch");
      } else {
        if (firstCallBindCardId === null) {
          firstCallBindCardId = fields.bindCardId_sha12;
        } else if (fields.bindCardId_sha12 !== firstCallBindCardId) {
          rejectionCodes.push("payment_method_bind_card_mismatch");
          rejectionCodes.push("pax_source_call_mismatch");
        }
        if (stepBindCardIds.some((id) => id !== fields.bindCardId_sha12)) {
          rejectionCodes.push("payment_method_bind_card_mismatch");
          rejectionCodes.push("pax_source_call_mismatch");
        }
      }
    }

    if (
      Object.hasOwn(fields, "card_last4") &&
      fields.card_last4 !== undefined &&
      fields.card_last4 !== null &&
      (typeof fields.card_last4 !== "string" ||
        !/^\d{4}$/.test(fields.card_last4) ||
        fields.card_last4 !== order.cardLast4)
    ) {
      rejectionCodes.push("payment_method_card_last4_mismatch");
      rejectionCodes.push("pax_source_call_mismatch");
    }

    if (category === "capture") {
      if (step !== "08_capture_with_card_id") {
        rejectionCodes.push("pax_source_call_mismatch");
      }
      captureCalls.push(callObj);
    } else if (category === "capture_readback") {
      if (step !== "08_capture_with_card_id") {
        rejectionCodes.push("pax_source_call_mismatch");
      }
      readbackCalls.push(callObj);
    } else if (category === "binding_or_unbind") {
      if (endpoint === "/Merchant/GetTokenbyBindingCard") {
        if (
          step !== "01_create_binding_session" ||
          !isVerifiedOkEcpayCall(callObj) ||
          callObj.rtnCode !== 1 ||
          fields.merchantToken_present !== true
        ) {
          rejectionCodes.push("pax_source_call_mismatch");
        }
        bindingSessionCalls.push(callObj);
      } else if (endpoint === "/Merchant/CreateBindCard") {
        const hasValidDirectBindCardInfo =
          isValidDigest12(fields.bindCardId_sha12) &&
          typeof fields.card_last4 === "string" &&
          /^\d{4}$/.test(fields.card_last4) &&
          fields.card_last4 === order.cardLast4;
        if (
          (step !== "04_get_bind_card_pay_token" &&
            step !== "05_create_bind_card") ||
          !isVerifiedOkEcpayCall(callObj) ||
          callObj.rtnCode !== 1 ||
          (fields.threeDUrl_present !== true && !hasValidDirectBindCardInfo)
        ) {
          rejectionCodes.push("pax_source_call_mismatch");
        }
        createBindCardCalls.push(callObj);
      } else {
        if (step !== "10_unbind_stage_card") {
          rejectionCodes.push("pax_source_call_mismatch");
        }
        unbindCalls.push(callObj);
      }
    } else {
      if (step === "09_refund_attempt") {
        hasRefundCall = true;
        if (!refundEligible) {
          rejectionCodes.push("refund_target_not_captured");
        }
        if (
          Object.hasOwn(fields, "merchantTradeNo_sha12") &&
          fields.merchantTradeNo_sha12 !== undefined &&
          fields.merchantTradeNo_sha12 !== null &&
          (fields.merchantTradeNo_sha12 !== outcome.merchantTradeNo_sha12 ||
            (expectedMerchantTradeNoSha12 !== null &&
              fields.merchantTradeNo_sha12 !== expectedMerchantTradeNoSha12))
        ) {
          rejectionCodes.push("merchant_trade_no_correlation_mismatch");
        }
        if (
          Object.hasOwn(fields, "tradeNo_sha12") &&
          fields.tradeNo_sha12 !== undefined &&
          fields.tradeNo_sha12 !== null &&
          outcome.tradeNo_sha12 !== null &&
          fields.tradeNo_sha12 !== outcome.tradeNo_sha12
        ) {
          rejectionCodes.push("missing_or_invalid_trade_no_digest");
        }
        if (
          Object.hasOwn(fields, "totalAmount") &&
          fields.totalAmount !== undefined &&
          fields.totalAmount !== null
        ) {
          const refundCallTwd = parseWholeTwdScalar(fields.totalAmount);
          if (
            refundCallTwd === null ||
            expectedTwd === null ||
            refundCallTwd !== expectedTwd
          ) {
            rejectionCodes.push("ledger_amount_mismatch");
          }
        }
        if (endpoint === "/1.0.0/CreditDetail/QueryTrade") {
          refundQueryCalls.push(callObj);
        } else {
          refundDoActionCalls.push(callObj);
        }
      } else if (
        step === "06_three_d_verification" ||
        step === "07_bound_card_masked"
      ) {
        if (
          Object.hasOwn(fields, "merchantTradeNo_sha12") &&
          fields.merchantTradeNo_sha12 !== undefined &&
          fields.merchantTradeNo_sha12 !== null &&
          !isValidDigest12(fields.merchantTradeNo_sha12)
        ) {
          rejectionCodes.push("merchant_trade_no_correlation_mismatch");
          rejectionCodes.push("pax_source_call_mismatch");
        }
        if (
          Object.hasOwn(fields, "tradeNo_sha12") &&
          fields.tradeNo_sha12 !== undefined &&
          fields.tradeNo_sha12 !== null &&
          !isValidDigest12(fields.tradeNo_sha12)
        ) {
          rejectionCodes.push("missing_or_invalid_trade_no_digest");
          rejectionCodes.push("pax_source_call_mismatch");
        }
        if (step === "07_bound_card_masked") {
          step07CancelCalls.push(callObj);
        } else {
          step06CancelCalls.push(callObj);
        }
      } else if (
        step === "04_get_bind_card_pay_token" ||
        step === "05_create_bind_card"
      ) {
        if (
          Object.hasOwn(fields, "merchantTradeNo_sha12") &&
          fields.merchantTradeNo_sha12 !== undefined &&
          fields.merchantTradeNo_sha12 !== null &&
          !isValidDigest12(fields.merchantTradeNo_sha12)
        ) {
          rejectionCodes.push("merchant_trade_no_correlation_mismatch");
          rejectionCodes.push("pax_source_call_mismatch");
        }
        if (
          Object.hasOwn(fields, "tradeNo_sha12") &&
          fields.tradeNo_sha12 !== undefined &&
          fields.tradeNo_sha12 !== null &&
          !isValidDigest12(fields.tradeNo_sha12)
        ) {
          rejectionCodes.push("missing_or_invalid_trade_no_digest");
          rejectionCodes.push("pax_source_call_mismatch");
        }
        directBindCancelCalls.push(callObj);
      } else {
        rejectionCodes.push("pax_source_call_mismatch");
      }
    }
  }

  if (bindingSessionCalls.length > 0 && createBindCardCalls.length > 0) {
    const maxSessionIdx = Math.max(...bindingSessionCalls.map((c) => c.index));
    const minBindIdx = Math.min(...createBindCardCalls.map((c) => c.index));
    if (maxSessionIdx > minBindIdx) {
      rejectionCodes.push("pax_source_call_mismatch");
    }
    const lastSessionMs = Date.parse(
      bindingSessionCalls[bindingSessionCalls.length - 1]!.startedAt,
    );
    const firstBindMs = Date.parse(createBindCardCalls[0]!.startedAt);
    if (
      Number.isFinite(lastSessionMs) &&
      Number.isFinite(firstBindMs) &&
      firstBindMs < lastSessionMs
    ) {
      rejectionCodes.push("pax_source_call_mismatch");
    }
  }
  const priorBindCalls = [...bindingSessionCalls, ...createBindCardCalls];
  if (priorBindCalls.length > 0 && captureCalls.length > 0) {
    const maxBindIdx = Math.max(...priorBindCalls.map((c) => c.index));
    const minCaptureIdx = Math.min(...captureCalls.map((c) => c.index));
    if (maxBindIdx > minCaptureIdx) {
      rejectionCodes.push("pax_source_call_mismatch");
    }
    const lastBindMs = Date.parse(
      priorBindCalls[priorBindCalls.length - 1]!.startedAt,
    );
    const firstCaptureMs = Date.parse(captureCalls[0]!.startedAt);
    if (
      Number.isFinite(lastBindMs) &&
      Number.isFinite(firstCaptureMs) &&
      firstCaptureMs < lastBindMs
    ) {
      rejectionCodes.push("pax_source_call_mismatch");
    }
  }

  if (captureCalls.length > 0 && readbackCalls.length > 0) {
    const maxCaptureIdx = Math.max(...captureCalls.map((c) => c.index));
    const minReadbackIdx = Math.min(...readbackCalls.map((q) => q.index));
    if (maxCaptureIdx > minReadbackIdx) {
      rejectionCodes.push("pax_source_call_mismatch");
    }
    const lastCaptureMs = Date.parse(
      captureCalls[captureCalls.length - 1]!.startedAt,
    );
    const firstReadbackMs = Date.parse(readbackCalls[0]!.startedAt);
    if (
      Number.isFinite(lastCaptureMs) &&
      Number.isFinite(firstReadbackMs) &&
      firstReadbackMs < lastCaptureMs
    ) {
      rejectionCodes.push("pax_source_call_mismatch");
    }
  }
  for (let i = 1; i < readbackCalls.length; i += 1) {
    const prevMs = Date.parse(readbackCalls[i - 1]!.startedAt);
    const currMs = Date.parse(readbackCalls[i]!.startedAt);
    if (Number.isFinite(prevMs) && Number.isFinite(currMs) && currMs < prevMs) {
      rejectionCodes.push("pax_source_call_mismatch");
    }
  }

  for (const bcc of createBindCardCalls) {
    const isThreeDCall = bcc.fields.threeDUrl_present === true;
    if (!isThreeDCall) {
      if (
        stepSummary.step05IndicatesThreeD ||
        stepSummary.step06PresentNonSkipped
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        isPlainObject(receipt.acceptance) &&
        acceptanceClaimsThreeDPerformed(receipt.acceptance)
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
        rejectionCodes.push("pax_source_acceptance_mismatch");
      }
    } else if (
      stepSummary.step05ClaimsCompleted ||
      stepSummary.step05IndicatesDirectBind
    ) {
      rejectionCodes.push("pax_source_call_mismatch");
      rejectionCodes.push("pax_source_step_mismatch");
    }
  }

  if (directBindCancelCalls.length > 0) {
    const directBindCall =
      createBindCardCalls.length === 1 &&
      createBindCardCalls[0]!.fields.threeDUrl_present !== true
        ? createBindCardCalls[0]!
        : null;
    if (
      directBindCall === null ||
      step06CancelCalls.length > 0 ||
      step07CancelCalls.length > 0 ||
      stepSummary.step06PresentNonSkipped ||
      stepSummary.step05IndicatesThreeD ||
      directBindCancelCalls.some((c) => c.step !== directBindCall.step)
    ) {
      rejectionCodes.push("pax_source_call_mismatch");
      if (
        stepSummary.step06PresentNonSkipped ||
        stepSummary.step05IndicatesThreeD
      ) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
    } else {
      const bindMtn = isValidDigest12(
        directBindCall.fields.merchantTradeNo_sha12,
      )
        ? directBindCall.fields.merchantTradeNo_sha12
        : null;
      const bindTn = isValidDigest12(directBindCall.fields.tradeNo_sha12)
        ? directBindCall.fields.tradeNo_sha12
        : null;
      if (bindMtn === null) {
        rejectionCodes.push("merchant_trade_no_correlation_mismatch");
        rejectionCodes.push("pax_source_call_mismatch");
      }
      if (bindTn === null) {
        rejectionCodes.push("missing_or_invalid_trade_no_digest");
        rejectionCodes.push("pax_source_call_mismatch");
      }
      const seenDirectMtn = bindMtn ? [bindMtn] : [];
      const seenDirectTn = bindTn ? [bindTn] : [];
      const bindAmountTwd =
        Object.hasOwn(directBindCall.fields, "totalAmount") &&
        directBindCall.fields.totalAmount !== undefined &&
        directBindCall.fields.totalAmount !== null
          ? parseWholeTwdScalar(directBindCall.fields.totalAmount)
          : null;
      for (const dc of directBindCancelCalls) {
        if (isValidDigest12(dc.fields.merchantTradeNo_sha12)) {
          seenDirectMtn.push(dc.fields.merchantTradeNo_sha12);
        }
        if (isValidDigest12(dc.fields.tradeNo_sha12)) {
          seenDirectTn.push(dc.fields.tradeNo_sha12);
        }
        if (
          bindAmountTwd !== null &&
          Object.hasOwn(dc.fields, "totalAmount") &&
          dc.fields.totalAmount !== undefined &&
          dc.fields.totalAmount !== null
        ) {
          const dcAmountTwd = parseWholeTwdScalar(dc.fields.totalAmount);
          if (dcAmountTwd === null || dcAmountTwd !== bindAmountTwd) {
            rejectionCodes.push("pax_source_call_mismatch");
          }
        }
      }
      if (dedupe(seenDirectMtn).length > 1) {
        rejectionCodes.push("merchant_trade_no_correlation_mismatch");
        rejectionCodes.push("pax_source_call_mismatch");
      }
      if (dedupe(seenDirectTn).length > 1) {
        rejectionCodes.push("missing_or_invalid_trade_no_digest");
        rejectionCodes.push("pax_source_call_mismatch");
      }
      if (
        (bindMtn !== null && bindMtn === outcome.merchantTradeNo_sha12) ||
        (bindTn !== null &&
          outcome.tradeNo_sha12 !== null &&
          bindTn === outcome.tradeNo_sha12)
      ) {
        rejectionCodes.push("merchant_trade_no_correlation_mismatch");
        rejectionCodes.push("pax_source_call_mismatch");
      }

      const minDirectCancelIdx = Math.min(
        ...directBindCancelCalls.map((c) => c.index),
      );
      if (directBindCall.index >= minDirectCancelIdx) {
        rejectionCodes.push("pax_source_call_mismatch");
      }
      const bindMs = Date.parse(directBindCall.startedAt);
      const firstDirectCancelMs = Math.min(
        ...directBindCancelCalls
          .map((c) => Date.parse(c.startedAt))
          .filter((ms) => Number.isFinite(ms)),
      );
      if (
        Number.isFinite(bindMs) &&
        Number.isFinite(firstDirectCancelMs) &&
        firstDirectCancelMs < bindMs
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
      }

      const postDirectBindCalls = [
        ...captureCalls,
        ...readbackCalls,
        ...refundQueryCalls,
        ...refundDoActionCalls,
      ];
      if (postDirectBindCalls.length > 0) {
        const maxDirectCancelIdx = Math.max(
          ...directBindCancelCalls.map((c) => c.index),
        );
        const minPostIdx = Math.min(...postDirectBindCalls.map((c) => c.index));
        if (maxDirectCancelIdx >= minPostIdx) {
          rejectionCodes.push("pax_source_call_mismatch");
        }
        const lastDirectCancelMs = Math.max(
          ...directBindCancelCalls
            .map((c) => Date.parse(c.startedAt))
            .filter((ms) => Number.isFinite(ms)),
        );
        const firstPostMs = Math.min(
          ...postDirectBindCalls
            .map((c) => Date.parse(c.startedAt))
            .filter((ms) => Number.isFinite(ms)),
        );
        if (
          Number.isFinite(lastDirectCancelMs) &&
          Number.isFinite(firstPostMs) &&
          firstPostMs < lastDirectCancelMs
        ) {
          rejectionCodes.push("pax_source_call_mismatch");
        }
      }

      const directBindCancelResult = validateBindingCancelAttemptSequence(
        directBindCancelCalls,
        1,
      );
      if (!directBindCancelResult.valid) {
        rejectionCodes.push("pax_source_call_mismatch");
      }
      if (directBindCancelResult.ambiguousQueryCancelStatus) {
        missingEvidence.push(
          "binding_cancel_query_trade_status_source_unrecorded_by_masker",
        );
      }
    }
  }

  const hasNonThreeDCreateBindCardCall = createBindCardCalls.some(
    (bcc) => bcc.fields.threeDUrl_present !== true,
  );
  const hasDirectBindProof =
    stepSummary.step05IndicatesDirectBind || hasNonThreeDCreateBindCardCall;

  const bindingCancelCalls = [...step06CancelCalls, ...step07CancelCalls];
  if (hasDirectBindProof && bindingCancelCalls.length > 0) {
    rejectionCodes.push("pax_source_call_mismatch");
    if (stepSummary.step05IndicatesDirectBind) {
      rejectionCodes.push("pax_source_step_mismatch");
    }
  }
  if (hasNonThreeDCreateBindCardCall && stepSummary.step06b !== null) {
    const so06b = stepSummary.step06b.outcome;
    const claimsAttemptedCancel =
      stepSummary.step06b.status === "passed" ||
      so06b.attempted === true ||
      (so06b.httpStatus !== undefined && so06b.httpStatus !== null) ||
      (so06b.transCode !== undefined && so06b.transCode !== null) ||
      (so06b.rtnCode !== undefined && so06b.rtnCode !== null) ||
      (so06b.rtnMsg !== undefined && so06b.rtnMsg !== null);
    if (stepSummary.step06b.status !== "skipped" || claimsAttemptedCancel) {
      rejectionCodes.push("pax_source_call_mismatch");
      rejectionCodes.push("pax_source_step_mismatch");
    }
  }
  if (
    stepSummary.step06CanCancelBindingAuth === false &&
    bindingCancelCalls.length > 0
  ) {
    rejectionCodes.push("pax_source_call_mismatch");
    rejectionCodes.push("pax_source_step_mismatch");
  }
  const seenBindingMerchantTradeNos: string[] = [];
  if (stepSummary.step04MerchantTradeNoSha12 !== null) {
    seenBindingMerchantTradeNos.push(stepSummary.step04MerchantTradeNoSha12);
    if (
      stepSummary.step04MerchantTradeNoSha12 ===
        outcome.merchantTradeNo_sha12 ||
      (expectedMerchantTradeNoSha12 !== null &&
        stepSummary.step04MerchantTradeNoSha12 === expectedMerchantTradeNoSha12)
    ) {
      rejectionCodes.push("merchant_trade_no_correlation_mismatch");
      rejectionCodes.push("pax_source_step_mismatch");
    }
  }
  if (stepSummary.step06MerchantTradeNoSha12 !== null) {
    seenBindingMerchantTradeNos.push(stepSummary.step06MerchantTradeNoSha12);
    if (
      stepSummary.step06MerchantTradeNoSha12 ===
        outcome.merchantTradeNo_sha12 ||
      (expectedMerchantTradeNoSha12 !== null &&
        stepSummary.step06MerchantTradeNoSha12 === expectedMerchantTradeNoSha12)
    ) {
      rejectionCodes.push("merchant_trade_no_correlation_mismatch");
      rejectionCodes.push("pax_source_step_mismatch");
    }
  }
  const seenBindingTradeNos: string[] = [];
  if (stepSummary.step06TradeNoSha12 !== null) {
    seenBindingTradeNos.push(stepSummary.step06TradeNoSha12);
    if (
      outcome.tradeNo_sha12 !== null &&
      stepSummary.step06TradeNoSha12 === outcome.tradeNo_sha12
    ) {
      rejectionCodes.push("missing_or_invalid_trade_no_digest");
      rejectionCodes.push("pax_source_step_mismatch");
    }
  }
  const allBindingTradeCalls = [
    ...bindingSessionCalls,
    ...createBindCardCalls,
    ...directBindCancelCalls,
    ...bindingCancelCalls,
  ];
  for (const bc of allBindingTradeCalls) {
    if (isValidDigest12(bc.fields.merchantTradeNo_sha12)) {
      seenBindingMerchantTradeNos.push(bc.fields.merchantTradeNo_sha12);
      if (
        bc.fields.merchantTradeNo_sha12 === outcome.merchantTradeNo_sha12 ||
        (expectedMerchantTradeNoSha12 !== null &&
          bc.fields.merchantTradeNo_sha12 === expectedMerchantTradeNoSha12)
      ) {
        rejectionCodes.push("merchant_trade_no_correlation_mismatch");
        rejectionCodes.push("pax_source_call_mismatch");
      }
    }
    if (isValidDigest12(bc.fields.tradeNo_sha12)) {
      seenBindingTradeNos.push(bc.fields.tradeNo_sha12);
      if (
        outcome.tradeNo_sha12 !== null &&
        bc.fields.tradeNo_sha12 === outcome.tradeNo_sha12
      ) {
        rejectionCodes.push("missing_or_invalid_trade_no_digest");
        rejectionCodes.push("pax_source_call_mismatch");
      }
    }
  }
  const seenBindingMtnSet = new Set(seenBindingMerchantTradeNos);
  const seenBindingTradeNoSet = new Set(seenBindingTradeNos);
  for (const cc of [
    ...captureCalls,
    ...readbackCalls,
    ...refundQueryCalls,
    ...refundDoActionCalls,
  ]) {
    if (
      isValidDigest12(cc.fields.merchantTradeNo_sha12) &&
      seenBindingMtnSet.has(cc.fields.merchantTradeNo_sha12)
    ) {
      rejectionCodes.push("merchant_trade_no_correlation_mismatch");
      rejectionCodes.push("pax_source_call_mismatch");
    }
    if (
      isValidDigest12(cc.fields.tradeNo_sha12) &&
      seenBindingTradeNoSet.has(cc.fields.tradeNo_sha12)
    ) {
      rejectionCodes.push("missing_or_invalid_trade_no_digest");
      rejectionCodes.push("pax_source_call_mismatch");
    }
  }
  if (dedupe(seenBindingMerchantTradeNos).length > 1) {
    rejectionCodes.push("merchant_trade_no_correlation_mismatch");
    rejectionCodes.push("pax_source_call_mismatch");
  }
  if (dedupe(seenBindingTradeNos).length > 1) {
    rejectionCodes.push("missing_or_invalid_trade_no_digest");
    rejectionCodes.push("pax_source_call_mismatch");
  }
  const step06CancelResult = validateBindingCancelAttemptSequence(
    step06CancelCalls,
    1,
  );
  if (!step06CancelResult.valid) {
    rejectionCodes.push("pax_source_call_mismatch");
  }
  if (step06CancelResult.ambiguousQueryCancelStatus) {
    missingEvidence.push(
      "binding_cancel_query_trade_status_source_unrecorded_by_masker",
    );
  }
  if (step07CancelCalls.length > 0) {
    if (
      step06CancelCalls.length === 0 ||
      !step06CancelResult.valid ||
      step06CancelResult.confirmedByDoAction
    ) {
      rejectionCodes.push("pax_source_call_mismatch");
    } else {
      const max06Idx = Math.max(...step06CancelCalls.map((c) => c.index));
      const min07Idx = Math.min(...step07CancelCalls.map((c) => c.index));
      if (max06Idx > min07Idx) {
        rejectionCodes.push("pax_source_call_mismatch");
      }
      const last06Ms = Math.max(
        ...step06CancelCalls
          .map((c) => Date.parse(c.startedAt))
          .filter((ms) => Number.isFinite(ms)),
      );
      const first07Ms = Math.min(
        ...step07CancelCalls
          .map((c) => Date.parse(c.startedAt))
          .filter((ms) => Number.isFinite(ms)),
      );
      if (
        Number.isFinite(last06Ms) &&
        Number.isFinite(first07Ms) &&
        first07Ms < last06Ms
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
      }
    }
    if (
      !isSafeInt(receipt.callbackDelivery?.replayCount) ||
      receipt.callbackDelivery.replayCount < 1
    ) {
      rejectionCodes.push("missing_or_invalid_replay_count");
      rejectionCodes.push("pax_source_call_mismatch");
    }
    const maxStep07Attempts = Math.max(
      3,
      isSafeInt(receipt.callbackDelivery?.replayCount)
        ? receipt.callbackDelivery.replayCount
        : 0,
    );
    const step07CancelResult = validateBindingCancelAttemptSequence(
      step07CancelCalls,
      maxStep07Attempts,
    );
    if (!step07CancelResult.valid) {
      rejectionCodes.push("pax_source_call_mismatch");
    }
    if (step07CancelResult.ambiguousQueryCancelStatus) {
      missingEvidence.push(
        "binding_cancel_query_trade_status_source_unrecorded_by_masker",
      );
    }
  }
  if (priorBindCalls.length > 0 && bindingCancelCalls.length > 0) {
    const maxBindIdx = Math.max(...priorBindCalls.map((c) => c.index));
    const minCancelIdx = Math.min(...bindingCancelCalls.map((c) => c.index));
    if (maxBindIdx > minCancelIdx) {
      rejectionCodes.push("pax_source_call_mismatch");
    }
    const lastBindMs = Math.max(
      ...priorBindCalls
        .map((c) => Date.parse(c.startedAt))
        .filter((ms) => Number.isFinite(ms)),
    );
    const firstCancelMs = Math.min(
      ...bindingCancelCalls
        .map((c) => Date.parse(c.startedAt))
        .filter((ms) => Number.isFinite(ms)),
    );
    if (
      Number.isFinite(lastBindMs) &&
      Number.isFinite(firstCancelMs) &&
      firstCancelMs < lastBindMs
    ) {
      rejectionCodes.push("pax_source_call_mismatch");
    }
  }
  if (bindingCancelCalls.length > 0 && captureCalls.length > 0) {
    const maxCancelIdx = Math.max(...bindingCancelCalls.map((c) => c.index));
    const minCaptureIdx = Math.min(...captureCalls.map((c) => c.index));
    if (maxCancelIdx > minCaptureIdx) {
      rejectionCodes.push("pax_source_call_mismatch");
    }
    const lastCancelMs = Math.max(
      ...bindingCancelCalls
        .map((c) => Date.parse(c.startedAt))
        .filter((ms) => Number.isFinite(ms)),
    );
    const firstCaptureMs = Date.parse(captureCalls[0]!.startedAt);
    if (
      Number.isFinite(lastCancelMs) &&
      Number.isFinite(firstCaptureMs) &&
      firstCaptureMs < lastCancelMs
    ) {
      rejectionCodes.push("pax_source_call_mismatch");
    }
  }
  if (stepSummary.step06b !== null) {
    const s06b = stepSummary.step06b;
    const so = s06b.outcome;
    const firstCancel =
      step06CancelCalls.find(
        (c) =>
          c.step === "06_three_d_verification" &&
          c.endpoint === "/1.0.0/Credit/DoAction",
      ) ?? null;
    if (firstCancel === null) {
      const claimsAttemptedCancel =
        s06b.status === "passed" ||
        so.attempted === true ||
        (so.httpStatus !== undefined && so.httpStatus !== null) ||
        (so.transCode !== undefined && so.transCode !== null) ||
        (so.rtnCode !== undefined && so.rtnCode !== null) ||
        (so.rtnMsg !== undefined && so.rtnMsg !== null);
      if (claimsAttemptedCancel) {
        rejectionCodes.push("pax_source_call_mismatch");
        rejectionCodes.push("pax_source_step_mismatch");
      }
    } else {
      if (stepSummary.step06CanCancelBindingAuth === false) {
        rejectionCodes.push("pax_source_call_mismatch");
        rejectionCodes.push("pax_source_step_mismatch");
      }
      const firstCancelMs = Date.parse(firstCancel.startedAt);
      const firstCancelEndMs = firstCancelMs + firstCancel.durationMs;
      if (
        Number.isFinite(firstCancelMs) &&
        ((s06b.startMs !== null &&
          (firstCancelMs > s06b.startMs || firstCancelEndMs > s06b.startMs)) ||
          (s06b.finishMs !== null &&
            (firstCancelMs > s06b.finishMs ||
              firstCancelEndMs > s06b.finishMs)) ||
          (stepSummary.step06FinishMs !== null &&
            (firstCancelMs > stepSummary.step06FinishMs ||
              firstCancelEndMs > stepSummary.step06FinishMs)))
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        s06b.finishMs !== null &&
        step06CancelCalls.some((c) => {
          if (c.endpoint !== "/1.0.0/Credit/DoAction") {
            return false;
          }
          const ms = Date.parse(c.startedAt);
          return (
            Number.isFinite(ms) &&
            (ms > s06b.finishMs! || ms + c.durationMs > s06b.finishMs!)
          );
        })
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
        rejectionCodes.push("pax_source_step_mismatch");
      }
      const mirrorPairs: Array<[string, unknown]> = [
        ["httpStatus", firstCancel.httpStatus],
        ["transCode", firstCancel.transCode],
        ["rtnCode", firstCancel.rtnCode],
        ["rtnMsg", firstCancel.rtnMsg],
      ];
      if (
        so.attempted === false ||
        mirrorPairs.some(
          ([field, expected]) =>
            Object.hasOwn(so, field) &&
            so[field] !== undefined &&
            so[field] !== expected,
        )
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
        rejectionCodes.push("pax_source_step_mismatch");
      }
    }
  }

  const acc = isPlainObject(receipt.acceptance) ? receipt.acceptance : null;
  const step10 = stepSummary.step10;

  if (unbindCalls.length === 0) {
    const step10ClaimsUnbind =
      step10 !== null &&
      (step10.status === "passed" ||
        step10.outcome.unbound === true ||
        step10.outcome.controllerRemoved === true ||
        step10.outcome.fallbackDirectUnbind === true ||
        step10.outcome.controllerHttpStatus === 200 ||
        step10.outcome.dbTokenStatus === "removed" ||
        step10.outcome.dbTokenEnvelopeCleared === true);
    const accClaimsUnbind =
      acc !== null &&
      (acc.stage_card_unbound === true ||
        acc.stage_card_unbound_via_product_controller === true ||
        acc.hosted_same_product_order_stage_binding_capture_and_ledger ===
          true ||
        acc.satisfied === true);
    if (step10ClaimsUnbind || accClaimsUnbind) {
      rejectionCodes.push("pax_source_call_mismatch");
      if (step10ClaimsUnbind) {
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (accClaimsUnbind) {
        rejectionCodes.push("pax_source_acceptance_mismatch");
      }
    }
  }

  if (unbindCalls.length > 0) {
    const priorUnbindCalls = [
      ...priorBindCalls,
      ...bindingCancelCalls,
      ...captureCalls,
      ...readbackCalls,
      ...refundQueryCalls,
      ...refundDoActionCalls,
    ];
    if (priorUnbindCalls.length > 0) {
      const maxPriorIdx = Math.max(...priorUnbindCalls.map((c) => c.index));
      const minUnbindIdx = Math.min(...unbindCalls.map((c) => c.index));
      if (minUnbindIdx < maxPriorIdx) {
        rejectionCodes.push("pax_source_call_mismatch");
      }
      const lastPriorMs = Math.max(
        ...priorUnbindCalls
          .map((c) => Date.parse(c.startedAt))
          .filter((ms) => Number.isFinite(ms)),
      );
      const firstUnbindMs = Date.parse(unbindCalls[0]!.startedAt);
      if (
        Number.isFinite(lastPriorMs) &&
        Number.isFinite(firstUnbindMs) &&
        firstUnbindMs < lastPriorMs
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
      }
    }
    const isUnbindCallSucceeded = (c: ParsedReceiptCall): boolean =>
      isVerifiedOkEcpayCall(c) && c.rtnCode === 1;
    if (unbindCalls.length > 2) {
      rejectionCodes.push("pax_source_call_mismatch");
    } else if (unbindCalls.length === 2) {
      const firstMs = Date.parse(unbindCalls[0]!.startedAt);
      const secondMs = Date.parse(unbindCalls[1]!.startedAt);
      if (
        (Number.isFinite(firstMs) &&
          Number.isFinite(secondMs) &&
          secondMs < firstMs) ||
        isUnbindCallSucceeded(unbindCalls[0]!)
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
      }
    }

    const lastUnbindSucceeded = isUnbindCallSucceeded(
      unbindCalls[unbindCalls.length - 1]!,
    );
    const firstUnbindFailed = !isUnbindCallSucceeded(unbindCalls[0]!);

    if (!lastUnbindSucceeded) {
      if (
        step10 !== null &&
        (step10.status === "passed" ||
          step10.outcome.unbound === true ||
          step10.outcome.controllerRemoved === true ||
          step10.outcome.controllerHttpStatus === 200 ||
          step10.outcome.fallbackDirectUnbind === true ||
          step10.outcome.dbTokenStatus === "removed" ||
          step10.outcome.dbTokenEnvelopeCleared === true)
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        acc !== null &&
        (acc.stage_card_unbound === true ||
          acc.stage_card_unbound_via_product_controller === true ||
          acc.hosted_same_product_order_stage_binding_capture_and_ledger ===
            true ||
          acc.satisfied === true)
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
        rejectionCodes.push("pax_source_acceptance_mismatch");
      }
      const failureExplicitlyRecorded =
        step10?.status === "failed" ||
        (acc !== null && acc.stage_card_unbound === false);
      if (!failureExplicitlyRecorded) {
        rejectionCodes.push("pax_source_call_mismatch");
      }
    } else if (firstUnbindFailed) {
      if (
        step10 !== null &&
        (step10.outcome.controllerRemoved === true ||
          step10.outcome.controllerHttpStatus === 200 ||
          step10.outcome.fallbackDirectUnbind === false)
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
        rejectionCodes.push("pax_source_step_mismatch");
      }
      if (
        acc !== null &&
        (acc.stage_card_unbound_via_product_controller === true ||
          acc.hosted_same_product_order_stage_binding_capture_and_ledger ===
            true ||
          acc.satisfied === true)
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
        rejectionCodes.push("pax_source_acceptance_mismatch");
      }
    }
  }

  const hasNonEmptyRefundSummary =
    isPlainObject(receipt.refund) && Object.keys(receipt.refund).length > 0;
  const refundSummaryNorm = hasNonEmptyRefundSummary
    ? normalizePaxRefundClassification(
        (receipt.refund as Record<string, unknown>).classification,
      )
    : null;
  const hasActiveRefundSummary =
    hasNonEmptyRefundSummary &&
    refundSummaryNorm !== null &&
    refundSummaryNorm !== "not_attempted";
  const hasPassedStep09 = refundSteps.some((rs) => rs.status === "passed");
  const hasSameOrderActiveBundleRefundRecord =
    options?.hasSameOrderActiveBundleRefundRecord === true;
  const hasSameOrderPrePsp503BundleRefundRecord =
    options?.hasSameOrderPrePsp503BundleRefundRecord === true;

  if (!hasRefundCall) {
    if (acceptanceClaimsRefundRecorded(acc)) {
      const hasPrePsp503Step09 = refundSteps.some(
        (rs) =>
          rs.status === "passed" &&
          rs.outcome.controllerHttpStatus === 503 &&
          rs.outcome.errorCode === "payment_provider_unavailable" &&
          (rs.outcome.dbRefundJournalOutcome ?? null) === null,
      );
      const hasPrePsp503Summary =
        refundSummaryNorm ===
          "stage_refund_not_supported_or_unconfirmed_in_stage" &&
        isPlainObject(receipt.refund) &&
        receipt.refund.controllerHttpStatus === 503;
      if (
        !hasPrePsp503Step09 &&
        !hasPrePsp503Summary &&
        !hasSameOrderPrePsp503BundleRefundRecord
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
        rejectionCodes.push("pax_source_acceptance_mismatch");
        rejectionCodes.push("pax_source_refund_mismatch");
      }
    }
    if (hasNonEmptyRefundSummary && isPlainObject(receipt.refund)) {
      const ref = receipt.refund;
      const zeroCallMirrorFields: Array<[string, unknown]> = [
        ["doActionAttempted", false],
        ["doActionHttp", null],
        ["doActionRtnCode", null],
        ["queryTradeHttp", null],
        ["queryTradeRtnCode", null],
        ["queryTradeCloseStatus", null],
        ["queryTradeTradeStatus", null],
      ];
      for (const [field, expected] of zeroCallMirrorFields) {
        if (
          Object.hasOwn(ref, field) &&
          ref[field] !== undefined &&
          ref[field] !== expected
        ) {
          rejectionCodes.push("pax_source_call_mismatch");
          rejectionCodes.push("pax_source_refund_mismatch");
        }
      }
    }
    const claimsSucceededRefund =
      refundSummaryNorm === "stage_refund_succeeded_via_product_controller" ||
      refundSteps.some(
        (rs) => rs.status === "passed" && rs.validSucceededTuple,
      ) ||
      chargeRecord.status === "refunded" ||
      billingPayment.status === "refunded";
    if (claimsSucceededRefund) {
      rejectionCodes.push("pax_source_call_mismatch");
      rejectionCodes.push("pax_source_refund_mismatch");
      rejectionCodes.push("stage_refund_contract_violation");
    } else if (
      refundSummaryNorm ===
        "stage_refund_not_supported_or_unconfirmed_in_stage" ||
      hasPassedStep09
    ) {
      // Without any 09_refund_attempt ECPay calls, only a pre-PSP 503
      // payment_provider_unavailable failure (no refund journal) is valid.
      if (
        hasNonEmptyRefundSummary &&
        isPlainObject(receipt.refund) &&
        receipt.refund.controllerHttpStatus !== 503
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
        rejectionCodes.push("pax_source_refund_mismatch");
      }
      for (const rs of refundSteps) {
        if (rs.status !== "passed") {
          continue;
        }
        const so = rs.outcome;
        const isPrePspUnavailable =
          so.controllerHttpStatus === 503 &&
          so.errorCode === "payment_provider_unavailable" &&
          (so.dbRefundJournalOutcome ?? null) === null;
        if (!isPrePspUnavailable) {
          rejectionCodes.push("pax_source_call_mismatch");
          rejectionCodes.push("pax_source_refund_mismatch");
        }
      }
    }
  }

  if (hasRefundCall) {
    const allRefundCalls = [...refundQueryCalls, ...refundDoActionCalls];
    const priorCaptureOrReadback = [...captureCalls, ...readbackCalls];
    if (priorCaptureOrReadback.length > 0 && allRefundCalls.length > 0) {
      const maxCaptureOrReadbackIdx = Math.max(
        ...priorCaptureOrReadback.map((c) => c.index),
      );
      const minRefundIdx = Math.min(...allRefundCalls.map((c) => c.index));
      if (minRefundIdx < maxCaptureOrReadbackIdx) {
        rejectionCodes.push("pax_source_call_mismatch");
      }
      const lastPriorMs = Math.max(
        ...priorCaptureOrReadback
          .map((c) => Date.parse(c.startedAt))
          .filter((ms) => Number.isFinite(ms)),
      );
      const firstRefundMs = Math.min(
        ...allRefundCalls
          .map((c) => Date.parse(c.startedAt))
          .filter((ms) => Number.isFinite(ms)),
      );
      if (
        Number.isFinite(lastPriorMs) &&
        Number.isFinite(firstRefundMs) &&
        firstRefundMs < lastPriorMs
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
      }
    }

    if (acc && acc.refund_recorded === false) {
      rejectionCodes.push("pax_source_call_mismatch");
      rejectionCodes.push("pax_source_acceptance_mismatch");
    }
    if (refundSummaryNorm === "not_attempted") {
      rejectionCodes.push("pax_source_call_mismatch");
      rejectionCodes.push("pax_source_refund_mismatch");
    } else if (
      !hasActiveRefundSummary &&
      !hasPassedStep09 &&
      !hasSameOrderActiveBundleRefundRecord
    ) {
      rejectionCodes.push("pax_source_call_mismatch");
      rejectionCodes.push("pax_source_refund_mismatch");
    }

    const callsOutcome = classifyRefundCalls(
      refundQueryCalls,
      refundDoActionCalls,
      expectedTwd,
    );
    if (callsOutcome.kind === "invalid_sequence") {
      rejectionCodes.push("pax_source_call_mismatch");
      rejectionCodes.push("pax_source_refund_mismatch");
    } else if (callsOutcome.kind !== "none") {
      if (callsOutcome.kind === "ambiguous_refunded_masked_fields") {
        missingEvidence.push("refund_query_trade_amount_unrecorded_by_masker");
        missingEvidence.push(
          "refund_query_trade_refund_status_unrecorded_by_masker",
        );
        missingEvidence.push(
          "refund_query_trade_field_source_unrecorded_by_masker",
        );
      } else if (callsOutcome.kind === "ambiguous_query_only") {
        if (callsOutcome.maskedSource === "closeStatus") {
          missingEvidence.push(
            "refund_query_trade_refund_status_unrecorded_by_masker",
            "refund_query_trade_amount_unrecorded_by_masker",
            "refund_query_trade_field_source_unrecorded_by_masker",
          );
        } else if (callsOutcome.maskedSource === "status") {
          missingEvidence.push(
            "refund_query_trade_lifecycle_unrecorded_by_masker",
            "refund_query_trade_field_source_unrecorded_by_masker",
          );
        } else {
          missingEvidence.push(
            "refund_query_trade_lifecycle_unrecorded_by_masker",
          );
        }
      } else if (
        (callsOutcome.kind === "completed" ||
          callsOutcome.kind === "failed" ||
          callsOutcome.kind === "unknown") &&
        callsOutcome.maskedLifecycleUnrecorded === true
      ) {
        missingEvidence.push(
          "refund_query_trade_lifecycle_unrecorded_by_masker",
        );
      }

      if (
        (callsOutcome.kind === "failed" || callsOutcome.kind === "unknown") &&
        (chargeRecord.status === "refunded" ||
          billingPayment.status === "refunded")
      ) {
        rejectionCodes.push("pax_source_refund_mismatch");
        rejectionCodes.push("stage_refund_ledger_mismatch");
      }

      if (hasNonEmptyRefundSummary && isPlainObject(receipt.refund)) {
        const ref = receipt.refund;
        if (
          callsOutcome.kind === "ambiguous_refunded_masked_fields" ||
          callsOutcome.kind === "ambiguous_query_only"
        ) {
          const isValidCompletedSummary =
            refundSummaryNorm ===
              "stage_refund_succeeded_via_product_controller" &&
            (!Object.hasOwn(ref, "controllerHttpStatus") ||
              ref.controllerHttpStatus === undefined ||
              ref.controllerHttpStatus === 201) &&
            (!Object.hasOwn(ref, "postRefundDbStatus") ||
              ref.postRefundDbStatus === undefined ||
              ref.postRefundDbStatus === "refunded");
          const isValidUnconfirmedSummary =
            refundSummaryNorm ===
              "stage_refund_not_supported_or_unconfirmed_in_stage" &&
            (!Object.hasOwn(ref, "controllerHttpStatus") ||
              ref.controllerHttpStatus === undefined ||
              ref.controllerHttpStatus === 409 ||
              ref.controllerHttpStatus === 503) &&
            (!Object.hasOwn(ref, "postRefundDbStatus") ||
              ref.postRefundDbStatus === undefined ||
              ref.postRefundDbStatus === "captured");
          if (!isValidCompletedSummary && !isValidUnconfirmedSummary) {
            rejectionCodes.push("pax_source_call_mismatch");
            rejectionCodes.push("pax_source_refund_mismatch");
            if (
              refundSummaryNorm ===
              "stage_refund_succeeded_via_product_controller"
            ) {
              rejectionCodes.push("stage_refund_contract_violation");
            }
          }
        } else {
          const expectedClass =
            callsOutcome.kind === "completed"
              ? "stage_refund_succeeded_via_product_controller"
              : "stage_refund_not_supported_or_unconfirmed_in_stage";
          if (refundSummaryNorm !== expectedClass) {
            rejectionCodes.push("pax_source_call_mismatch");
            rejectionCodes.push("pax_source_refund_mismatch");
            if (
              refundSummaryNorm ===
              "stage_refund_succeeded_via_product_controller"
            ) {
              rejectionCodes.push("stage_refund_contract_violation");
            }
          }
          if (
            Object.hasOwn(ref, "controllerHttpStatus") &&
            ref.controllerHttpStatus !== undefined &&
            ref.controllerHttpStatus !== callsOutcome.httpStatus
          ) {
            rejectionCodes.push("pax_source_call_mismatch");
            rejectionCodes.push("pax_source_refund_mismatch");
          }
          if (
            Object.hasOwn(ref, "postRefundDbStatus") &&
            ref.postRefundDbStatus !== undefined &&
            ref.postRefundDbStatus !== callsOutcome.dbStatus
          ) {
            rejectionCodes.push("pax_source_call_mismatch");
            rejectionCodes.push("pax_source_refund_mismatch");
          }
        }

        const mirrorFields: Array<[string, unknown]> = [
          ["doActionAttempted", callsOutcome.doActionAttempted],
          ["doActionHttp", callsOutcome.doActionHttp],
          ["doActionRtnCode", callsOutcome.doActionRtnCode],
          ["queryTradeHttp", callsOutcome.queryTradeHttp],
          ["queryTradeRtnCode", callsOutcome.queryTradeRtnCode],
          ["queryTradeCloseStatus", callsOutcome.queryTradeCloseStatus],
          ["queryTradeTradeStatus", callsOutcome.queryTradeTradeStatus],
        ];
        for (const [field, expected] of mirrorFields) {
          if (
            Object.hasOwn(ref, field) &&
            ref[field] !== undefined &&
            ref[field] !== expected
          ) {
            rejectionCodes.push("pax_source_call_mismatch");
            rejectionCodes.push("pax_source_refund_mismatch");
          }
        }
      }

      for (const rs of refundSteps) {
        if (rs.status !== "passed") {
          rejectionCodes.push("pax_source_call_mismatch");
          rejectionCodes.push("pax_source_refund_mismatch");
          continue;
        }
        const so = rs.outcome;
        let mismatchStep = false;
        if (
          callsOutcome.kind === "ambiguous_refunded_masked_fields" ||
          callsOutcome.kind === "ambiguous_query_only"
        ) {
          const validAmbiguousMasked =
            rs.validUnconfirmedTuple &&
            so.errorCode !== "payment_provider_unavailable";
          mismatchStep = !rs.validSucceededTuple && !validAmbiguousMasked;
        } else {
          mismatchStep =
            (Object.hasOwn(so, "controllerHttpStatus") &&
              so.controllerHttpStatus !== undefined &&
              so.controllerHttpStatus !== callsOutcome.httpStatus) ||
            (Object.hasOwn(so, "dbChargeStatusAfterRefund") &&
              so.dbChargeStatusAfterRefund !== undefined &&
              so.dbChargeStatusAfterRefund !== callsOutcome.dbStatus) ||
            (Object.hasOwn(so, "dbBillingStatusAfterRefund") &&
              so.dbBillingStatusAfterRefund !== undefined &&
              so.dbBillingStatusAfterRefund !== callsOutcome.dbStatus) ||
            (Object.hasOwn(so, "dbRefundJournalOutcome") &&
              so.dbRefundJournalOutcome !== undefined &&
              so.dbRefundJournalOutcome !== callsOutcome.journalOutcome) ||
            (Object.hasOwn(so, "errorCode") &&
              so.errorCode !== undefined &&
              so.errorCode !== callsOutcome.errorCode);
        }
        if (mismatchStep) {
          rejectionCodes.push("pax_source_call_mismatch");
          rejectionCodes.push("pax_source_refund_mismatch");
          if (so.controllerHttpStatus === 201) {
            rejectionCodes.push("stage_refund_contract_violation");
          }
        }
      }
    }
  }

  const isInvalidAmountLocalDecline =
    receipt.scenario === "declined" &&
    outcome.tradeNo_sha12 === null &&
    expectedTwd === null;
  const isPreSubmitLocalDeclineEligible =
    receipt.scenario === "declined" &&
    outcome.tradeNo_sha12 === null &&
    outcome.attemptCount === 1 &&
    outcome.readbackCount === 0 &&
    (outcome.errorCode === "invalid_method" ||
      outcome.errorCode === "card_declined");
  const expectedCaptureCount = isInvalidAmountLocalDecline
    ? 0
    : isSafeInt(outcome.attemptCount)
      ? outcome.attemptCount
      : -1;
  if (expectedCaptureCount >= 0) {
    if (captureCalls.length > expectedCaptureCount) {
      rejectionCodes.push("capture_replay_extra_psp_call_detected");
      rejectionCodes.push("invalid_capture_attempt_count");
    } else if (captureCalls.length !== expectedCaptureCount) {
      if (isPreSubmitLocalDeclineEligible && captureCalls.length === 0) {
        missingEvidence.push(
          "declined_capture_local_pre_submit_no_psp_receipt",
        );
      } else {
        rejectionCodes.push("pax_source_call_mismatch");
      }
    } else if (isInvalidAmountLocalDecline && captureCalls.length === 0) {
      missingEvidence.push("declined_capture_local_pre_submit_no_psp_receipt");
    }
  }
  if (captureCalls.length > 0 || readbackCalls.length > 0) {
    if (stepSummary.step08Status === "skipped") {
      rejectionCodes.push("pax_source_call_mismatch");
      rejectionCodes.push("pax_source_step_mismatch");
    }
    if (stepSummary.step08UnsettledBlocked409 === false) {
      rejectionCodes.push("pax_source_call_mismatch");
      rejectionCodes.push("pax_source_step_mismatch");
    }
    if (acc !== null && acc.unsettled_card_delete_blocked_409 === false) {
      rejectionCodes.push("pax_source_call_mismatch");
      rejectionCodes.push("pax_source_acceptance_mismatch");
    }
  }

  const seenCaptureAndReadbackTradeNos: string[] = [];
  for (const c of captureCalls) {
    const isVerifiedOkEnvelope = isVerifiedOkEcpayCall(c);

    if (
      Object.hasOwn(c.fields, "merchantTradeNo_sha12") &&
      c.fields.merchantTradeNo_sha12 !== undefined
    ) {
      if (
        !isValidDigest12(c.fields.merchantTradeNo_sha12) ||
        c.fields.merchantTradeNo_sha12 !== outcome.merchantTradeNo_sha12 ||
        (expectedMerchantTradeNoSha12 !== null &&
          c.fields.merchantTradeNo_sha12 !== expectedMerchantTradeNoSha12)
      ) {
        rejectionCodes.push("merchant_trade_no_correlation_mismatch");
      }
    } else if (isVerifiedOkEnvelope && c.rtnCode === 1) {
      rejectionCodes.push("merchant_trade_no_correlation_mismatch");
    }

    if (
      Object.hasOwn(c.fields, "tradeNo_sha12") &&
      c.fields.tradeNo_sha12 !== undefined &&
      c.fields.tradeNo_sha12 !== null &&
      isValidDigest12(c.fields.tradeNo_sha12)
    ) {
      seenCaptureAndReadbackTradeNos.push(c.fields.tradeNo_sha12);
    }

    if (
      receipt.scenario === "success" ||
      receipt.scenario === "duplicate_callback"
    ) {
      if (
        !isValidDigest12(c.fields.tradeNo_sha12) ||
        c.fields.tradeNo_sha12 !== outcome.tradeNo_sha12
      ) {
        rejectionCodes.push("missing_or_invalid_trade_no_digest");
      }
    } else if (
      Object.hasOwn(c.fields, "tradeNo_sha12") &&
      c.fields.tradeNo_sha12 !== undefined &&
      c.fields.tradeNo_sha12 !== null &&
      (!isValidDigest12(c.fields.tradeNo_sha12) ||
        (outcome.tradeNo_sha12 !== null &&
          c.fields.tradeNo_sha12 !== outcome.tradeNo_sha12))
    ) {
      rejectionCodes.push("missing_or_invalid_trade_no_digest");
    }

    const captureAmounts = extractCaptureResponseAmounts(c.fields);
    const hasCaptureAmountMismatch = captureAmounts.values.some((rawValue) => {
      const callTwd = parseWholeTwdScalar(rawValue);
      return (
        callTwd === null || expectedTwd === null || callTwd !== expectedTwd
      );
    });
    if (
      hasCaptureAmountMismatch ||
      (!captureAmounts.hasPrimaryAmount &&
        isVerifiedOkEnvelope &&
        c.rtnCode === 1)
    ) {
      rejectionCodes.push("ledger_amount_mismatch");
    }

    if (
      receipt.scenario === "success" ||
      receipt.scenario === "duplicate_callback"
    ) {
      if (!isVerifiedOkEnvelope || c.rtnCode !== 1) {
        rejectionCodes.push("pax_source_call_mismatch");
      }
    } else if (receipt.scenario === "declined") {
      if (
        !isVerifiedOkEnvelope ||
        c.rtnCode === null ||
        c.rtnCode === 1 ||
        ECPAY_CAPTURE_PENDING_CONFIRMATION_CODES.has(c.rtnCode)
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
      } else {
        const mappedError = ECPAY_CAPTURE_INVALID_METHOD_CODES.has(c.rtnCode)
          ? "invalid_method"
          : ECPAY_CAPTURE_UNAVAILABLE_CODES.has(c.rtnCode)
            ? "unavailable"
            : "card_declined";
        if (mappedError !== outcome.errorCode) {
          rejectionCodes.push("pax_source_call_mismatch");
        }
      }
    } else if (receipt.scenario === "timeout") {
      const isIndeterminateCode =
        isVerifiedOkEnvelope &&
        (c.rtnCode === null ||
          ECPAY_CAPTURE_PENDING_CONFIRMATION_CODES.has(c.rtnCode) ||
          (c.rtnCode === 1 && !isValidDigest12(c.fields.tradeNo_sha12)));
      const isDefinitiveCaptureOrDecline =
        isVerifiedOkEnvelope && !isIndeterminateCode;
      if (isDefinitiveCaptureOrDecline) {
        rejectionCodes.push("pax_source_call_mismatch");
      } else if (
        receipt.timeoutResolution === "unresolved_readback_pending" &&
        outcome.readbackCount === 0
      ) {
        const isPendingCode =
          isVerifiedOkEnvelope &&
          c.rtnCode !== null &&
          ECPAY_CAPTURE_PENDING_CONFIRMATION_CODES.has(c.rtnCode);
        if (isPendingCode && outcome.status !== "pending") {
          rejectionCodes.push("pax_source_call_mismatch");
        } else if (!isPendingCode && outcome.status !== "unknown") {
          rejectionCodes.push("pax_source_call_mismatch");
        }
      }
    }
  }

  if (receipt.scenario === "declined") {
    const rawDecline = (receipt as unknown as Record<string, unknown>).decline;
    if (isPlainObject(rawDecline)) {
      if (
        Object.hasOwn(rawDecline, "ledgerErrorCode") &&
        rawDecline.ledgerErrorCode !== undefined &&
        rawDecline.ledgerErrorCode !== outcome.errorCode
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
      }
      if (
        Object.hasOwn(rawDecline, "providerRtnCode") &&
        rawDecline.providerRtnCode !== undefined &&
        captureCalls.length === 1 &&
        rawDecline.providerRtnCode !== captureCalls[0]!.rtnCode
      ) {
        rejectionCodes.push("pax_source_call_mismatch");
      }
    }
  }

  if (
    isSafeInt(outcome.readbackCount) &&
    readbackCalls.length !== outcome.readbackCount
  ) {
    rejectionCodes.push("pax_source_call_mismatch");
  }

  for (let i = 0; i < readbackCalls.length; i += 1) {
    const q = readbackCalls[i]!;
    if (
      Object.hasOwn(q.fields, "merchantTradeNo_sha12") &&
      q.fields.merchantTradeNo_sha12 !== undefined &&
      (!isValidDigest12(q.fields.merchantTradeNo_sha12) ||
        q.fields.merchantTradeNo_sha12 !== outcome.merchantTradeNo_sha12 ||
        (expectedMerchantTradeNoSha12 !== null &&
          q.fields.merchantTradeNo_sha12 !== expectedMerchantTradeNoSha12))
    ) {
      rejectionCodes.push("merchant_trade_no_correlation_mismatch");
    }
    // A capture whose response was lost is supported by the last
    // QueryTrade answer. Intermediate pending responses may omit amounts.
    const amounts = extractCaptureResponseAmounts(q.fields);
    const confirmsCapture =
      receipt.timeoutResolution === "resolved_captured_via_readback" &&
      i === readbackCalls.length - 1;
    if (
      (confirmsCapture && !amounts.hasPrimaryAmount) ||
      amounts.values.some(
        (value) =>
          expectedTwd === null || parseWholeTwdScalar(value) !== expectedTwd,
      )
    ) {
      rejectionCodes.push("ledger_amount_mismatch");
    }
    if (
      Object.hasOwn(q.fields, "tradeNo_sha12") &&
      q.fields.tradeNo_sha12 !== undefined &&
      q.fields.tradeNo_sha12 !== null
    ) {
      if (isValidDigest12(q.fields.tradeNo_sha12)) {
        seenCaptureAndReadbackTradeNos.push(q.fields.tradeNo_sha12);
      }
      if (
        !isValidDigest12(q.fields.tradeNo_sha12) ||
        (outcome.tradeNo_sha12 !== null &&
          q.fields.tradeNo_sha12 !== outcome.tradeNo_sha12)
      ) {
        rejectionCodes.push("missing_or_invalid_trade_no_digest");
      }
    }
    if (i < readbackCalls.length - 1) {
      const qClass = classifyEcpayReadbackCall(q);
      if (qClass.kind === "invalid_source") {
        rejectionCodes.push("pax_source_call_mismatch");
      } else if (qClass.sourceAmbiguous) {
        missingEvidence.push(
          "capture_readback_trade_status_source_unrecorded_by_masker",
        );
      } else if (qClass.kind !== "pending" && qClass.kind !== "unknown") {
        rejectionCodes.push("pax_source_call_mismatch");
      }
    }
  }
  if (dedupe(seenCaptureAndReadbackTradeNos).length > 1) {
    rejectionCodes.push("missing_or_invalid_trade_no_digest");
    rejectionCodes.push("pax_source_call_mismatch");
  }

  if (readbackCalls.length > 0) {
    if (receipt.scenario !== "timeout") {
      rejectionCodes.push("pax_source_call_mismatch");
    } else {
      const lastQ = readbackCalls[readbackCalls.length - 1]!;
      const lastClass = classifyEcpayReadbackCall(lastQ);
      if (lastClass.kind === "invalid_source") {
        rejectionCodes.push("pax_source_call_mismatch");
        if (receipt.timeoutResolution === "resolved_failed_via_readback") {
          rejectionCodes.push("timeout_readback_failure_contract_violation");
        } else if (
          receipt.timeoutResolution === "unresolved_readback_pending"
        ) {
          rejectionCodes.push("timeout_unresolved_contract_violation");
        }
      } else if (lastClass.sourceAmbiguous) {
        missingEvidence.push(
          "capture_readback_trade_status_source_unrecorded_by_masker",
        );
        const canHaveNumericOrderInfoTradeStatus = true;
        if (receipt.timeoutResolution === "resolved_captured_via_readback") {
          if (
            !isVerifiedOkEcpayCall(lastQ) ||
            lastQ.rtnCode !== 1 ||
            !canHaveNumericOrderInfoTradeStatus ||
            !isValidDigest12(lastQ.fields.tradeNo_sha12) ||
            lastQ.fields.tradeNo_sha12 !== outcome.tradeNo_sha12
          ) {
            rejectionCodes.push("pax_source_call_mismatch");
          }
        } else if (
          receipt.timeoutResolution === "resolved_failed_via_readback"
        ) {
          if (
            outcome.errorCode !== "card_declined" ||
            !isVerifiedOkEcpayCall(lastQ) ||
            lastQ.rtnCode === null ||
            ECPAY_CAPTURE_PENDING_CONFIRMATION_CODES.has(lastQ.rtnCode) ||
            !canHaveNumericOrderInfoTradeStatus ||
            lastClass.unavailableCode
          ) {
            rejectionCodes.push("pax_source_call_mismatch");
            rejectionCodes.push("timeout_readback_failure_contract_violation");
          }
        } else {
          if (outcome.status !== "unknown" && outcome.status !== "pending") {
            rejectionCodes.push("pax_source_call_mismatch");
            rejectionCodes.push("timeout_unresolved_contract_violation");
          }
        }
      } else if (
        receipt.timeoutResolution === "resolved_captured_via_readback"
      ) {
        if (
          lastClass.kind !== "completed" ||
          lastClass.tradeNo_sha12 !== outcome.tradeNo_sha12
        ) {
          rejectionCodes.push("pax_source_call_mismatch");
        }
      } else if (receipt.timeoutResolution === "resolved_failed_via_readback") {
        if (
          outcome.errorCode !== "card_declined" ||
          lastClass.kind !== "declined"
        ) {
          rejectionCodes.push("pax_source_call_mismatch");
          rejectionCodes.push("timeout_readback_failure_contract_violation");
        }
      } else {
        if (lastClass.kind === "pending") {
          if (outcome.status !== "pending") {
            rejectionCodes.push("pax_source_call_mismatch");
            rejectionCodes.push("timeout_unresolved_contract_violation");
          }
        } else if (lastClass.kind === "unknown") {
          if (outcome.status !== "unknown") {
            rejectionCodes.push("pax_source_call_mismatch");
            rejectionCodes.push("timeout_unresolved_contract_violation");
          }
        } else {
          rejectionCodes.push("pax_source_call_mismatch");
          rejectionCodes.push("timeout_unresolved_contract_violation");
        }
      }
    }
  }
}

export function validatePaymentScenarioReceipt(
  receipt: PaymentScenarioReceipt,
  expectedCandidateSha: string,
  options?: {
    hasSameOrderActiveBundleRefundRecord?: boolean;
    hasSameOrderPrePsp503BundleRefundRecord?: boolean;
    hasSameOrderNotAttemptedBundleRefundRecord?: boolean;
    hasSameOrderConfirmedBundleRefundRecord?: boolean;
  },
): ValidationOutcome {
  const rejectionCodes: string[] = [];
  const missingEvidence: string[] = [];

  if (!isPlainObject(receipt)) {
    return {
      valid: false,
      rejectionCodes: ["invalid_receipt_structure"],
      missingEvidence,
    };
  }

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

  if (
    typeof receipt.scenario !== "string" ||
    !(SR_LIVE_FINANCE_PAYMENT_SCENARIOS as readonly string[]).includes(
      receipt.scenario,
    )
  ) {
    rejectionCodes.push("invalid_payment_scenario");
  }

  const order = receipt.productOrder;
  const cb = receipt.callbackDelivery;
  const outcome = receipt.paymentOutcome;
  const ledger = receipt.dualLedger;

  if (!isPlainObject(order)) {
    rejectionCodes.push("missing_product_order_evidence");
  }
  if (!isPlainObject(cb)) {
    rejectionCodes.push("missing_callback_delivery_evidence");
  }
  if (!isPlainObject(outcome)) {
    rejectionCodes.push("missing_payment_outcome_evidence");
  }
  if (!isPlainObject(ledger)) {
    rejectionCodes.push("missing_dual_ledger_evidence");
  } else {
    if (!isPlainObject(ledger.chargeRecord)) {
      rejectionCodes.push("missing_charge_record_evidence");
    }
    if (!isPlainObject(ledger.billingPayment)) {
      rejectionCodes.push("missing_billing_payment_evidence");
    }
    if (!isPlainObject(ledger.electronicReceipt)) {
      rejectionCodes.push("missing_electronic_receipt_evidence");
    }
  }

  if (
    !isPlainObject(order) ||
    !isPlainObject(cb) ||
    !isPlainObject(outcome) ||
    !isPlainObject(ledger) ||
    !isPlainObject(ledger.chargeRecord) ||
    !isPlainObject(ledger.billingPayment) ||
    !isPlainObject(ledger.electronicReceipt)
  ) {
    return {
      valid: false,
      rejectionCodes: dedupe(rejectionCodes),
      missingEvidence: dedupe(missingEvidence),
    };
  }

  const canonicalOrderId = normalizeCanonicalUuid(order.orderId);
  const orderIdValid = canonicalOrderId !== null;
  const expectedPaymentId = orderIdValid
    ? `pax-payment:${canonicalOrderId}`
    : "";
  const expectedCaptureKey = orderIdValid
    ? `pax:capture:${canonicalOrderId}`
    : "";

  if (
    !orderIdValid ||
    normalizeCanonicalUuid(order.paymentMethodId) === null ||
    typeof order.cardLast4 !== "string" ||
    !/^\d{4}$/.test(order.cardLast4) ||
    order.currency !== "TWD" ||
    !isSafeInt(order.amountMinor) ||
    order.amountMinor <= 0
  ) {
    rejectionCodes.push("invalid_product_order_contract");
  }
  if (order.amountTwd !== null && order.amountTwd !== undefined) {
    if (
      !isSafeInt(order.amountTwd) ||
      !isSafeInt(order.amountMinor) ||
      order.amountTwd * 100 !== order.amountMinor
    ) {
      rejectionCodes.push("ledger_amount_mismatch");
    }
  }
  const isSubmittedToEcpayStage =
    receipt.scenario === "success" ||
    receipt.scenario === "duplicate_callback" ||
    receipt.scenario === "timeout" ||
    outcome.status === "completed" ||
    outcome.status === "pending" ||
    outcome.status === "unknown" ||
    (isSafeInt(outcome.readbackCount) && outcome.readbackCount > 0) ||
    outcome.tradeNo_sha12 !== null;
  if (isSubmittedToEcpayStage) {
    const wholeTwd = isSafeInt(order.amountMinor)
      ? minorUnitsToWholeTwd(order.amountMinor)
      : null;
    if (wholeTwd === null) {
      rejectionCodes.push("invalid_ecpay_capture_amount");
    } else if (
      order.amountTwd !== null &&
      order.amountTwd !== undefined &&
      order.amountTwd !== wholeTwd
    ) {
      rejectionCodes.push("ledger_amount_mismatch");
    }
  }
  if (
    !orderIdValid ||
    order.paymentId !== expectedPaymentId ||
    order.captureIdempotencyKey !== expectedCaptureKey
  ) {
    rejectionCodes.push("cross_order_correlation_mismatch");
  }

  const { chargeRecord, billingPayment, electronicReceipt } = ledger;
  if (
    !orderIdValid ||
    normalizeCanonicalUuid(chargeRecord.orderId) !== canonicalOrderId ||
    chargeRecord.paymentId !== expectedPaymentId ||
    chargeRecord.idempotencyKey !== expectedCaptureKey ||
    normalizeCanonicalUuid(billingPayment.orderId) !== canonicalOrderId ||
    billingPayment.paymentId !== expectedPaymentId ||
    normalizeCanonicalUuid(electronicReceipt.orderId) !== canonicalOrderId
  ) {
    rejectionCodes.push("cross_order_correlation_mismatch");
  }
  if (
    !isSafeInt(chargeRecord.amountMinor) ||
    !isSafeInt(billingPayment.amountMinor) ||
    chargeRecord.amountMinor !== order.amountMinor ||
    billingPayment.amountMinor !== order.amountMinor
  ) {
    rejectionCodes.push("ledger_amount_mismatch");
  }
  if (
    !isNonEmptyString(chargeRecord.status) ||
    !isNonEmptyString(billingPayment.status) ||
    chargeRecord.status !== billingPayment.status
  ) {
    rejectionCodes.push("ledger_status_mismatch");
  }
  if (
    (chargeRecord.providerCaptureRef_sha12 !== null &&
      !isValidDigest12(chargeRecord.providerCaptureRef_sha12)) ||
    (billingPayment.providerPaymentRef_sha12 !== null &&
      !isValidDigest12(billingPayment.providerPaymentRef_sha12)) ||
    chargeRecord.providerCaptureRef_sha12 !==
      billingPayment.providerPaymentRef_sha12
  ) {
    rejectionCodes.push("ledger_provider_ref_mismatch");
  }
  const rawChargeRecord = chargeRecord as unknown as Record<string, unknown>;
  const rawBillingPayment = billingPayment as unknown as Record<
    string,
    unknown
  >;
  const hasChargeRefundRef =
    Object.hasOwn(rawChargeRecord, "providerRefundRef_sha12") &&
    rawChargeRecord.providerRefundRef_sha12 !== undefined;
  const hasBillingRefundRef =
    Object.hasOwn(rawBillingPayment, "providerRefundRef_sha12") &&
    rawBillingPayment.providerRefundRef_sha12 !== undefined;
  if (hasChargeRefundRef) {
    const crRef = rawChargeRecord.providerRefundRef_sha12;
    if (crRef !== null && !isValidDigest12(crRef)) {
      rejectionCodes.push("ledger_provider_ref_mismatch");
      rejectionCodes.push("pax_source_refund_mismatch");
    } else if (crRef !== null && chargeRecord.status !== "refunded") {
      rejectionCodes.push("stage_refund_contract_violation");
      rejectionCodes.push("pax_source_refund_mismatch");
    } else if (crRef === null && chargeRecord.status === "refunded") {
      rejectionCodes.push("stage_refund_contract_violation");
      rejectionCodes.push("pax_source_refund_mismatch");
    }
  }
  if (hasBillingRefundRef) {
    const bpRef = rawBillingPayment.providerRefundRef_sha12;
    if (bpRef !== null && !isValidDigest12(bpRef)) {
      rejectionCodes.push("ledger_provider_ref_mismatch");
      rejectionCodes.push("pax_source_refund_mismatch");
    } else if (bpRef !== null && billingPayment.status !== "refunded") {
      rejectionCodes.push("stage_refund_contract_violation");
      rejectionCodes.push("pax_source_refund_mismatch");
    } else if (bpRef === null && billingPayment.status === "refunded") {
      rejectionCodes.push("stage_refund_contract_violation");
      rejectionCodes.push("pax_source_refund_mismatch");
    }
  }
  if (
    hasChargeRefundRef &&
    hasBillingRefundRef &&
    rawChargeRecord.providerRefundRef_sha12 !==
      rawBillingPayment.providerRefundRef_sha12
  ) {
    rejectionCodes.push("ledger_provider_ref_mismatch");
    rejectionCodes.push("pax_source_refund_mismatch");
  }
  if (extractReceiptRefundRefDigests(receipt).length > 1) {
    rejectionCodes.push("ledger_provider_ref_mismatch");
    rejectionCodes.push("pax_source_refund_mismatch");
  }
  const receiptCaptureRefs = new Set<string>(
    [
      outcome.providerCaptureRef_sha12,
      chargeRecord.providerCaptureRef_sha12,
      billingPayment.providerPaymentRef_sha12,
      (order as unknown as Record<string, unknown>).providerCaptureRef_sha12,
      ...(Array.isArray(receipt.steps)
        ? receipt.steps
            .filter(
              (s) =>
                isPlainObject(s) &&
                typeof s.name === "string" &&
                s.name.trim() === "08_capture_with_card_id" &&
                isPlainObject(s.outcome),
            )
            .map(
              (s) =>
                (s.outcome as Record<string, unknown>).providerCaptureRef_sha12,
            )
        : []),
    ].filter((ref): ref is string => isValidDigest12(ref)),
  );
  if (
    extractReceiptRefundRefDigests(receipt).some((ref) =>
      receiptCaptureRefs.has(ref),
    )
  ) {
    rejectionCodes.push("ledger_provider_ref_mismatch");
    rejectionCodes.push("pax_source_refund_mismatch");
  }
  if (
    !isSafeInt(chargeRecord.rowCount) ||
    !isSafeInt(billingPayment.rowCount)
  ) {
    rejectionCodes.push("missing_ledger_row_count");
  } else {
    if (chargeRecord.rowCount < 1 || billingPayment.rowCount < 1) {
      rejectionCodes.push("missing_ledger_entry");
    }
    if (chargeRecord.rowCount > 1 || billingPayment.rowCount > 1) {
      rejectionCodes.push("duplicate_ledger_entry_detected");
    }
  }

  if (
    cb.fabricatedCallbackUsed !== false ||
    cb.mode === "fabricated" ||
    cb.mode === "unknown" ||
    (cb.mode !== "public_server_to_server_callback" &&
      cb.mode !==
        "runner_intercepted_browser_order_result_forwarded_to_mounted_controller")
  ) {
    rejectionCodes.push("fabricated_callback_rejected");
  }
  if (
    cb.verifiedByProductController !== true ||
    cb.forwardedControllerHttpStatus !== 200 ||
    cb.diagDecryptOk !== true ||
    cb.diagMerchantIdMatches !== true ||
    cb.merchantMemberIdMatches !== true
  ) {
    rejectionCodes.push("callback_controller_verification_failed");
  }
  const rawCb = cb as unknown as Record<string, unknown>;
  if (
    Object.hasOwn(rawCb, "forwardedControllerEndpoint") &&
    rawCb.forwardedControllerEndpoint !== undefined
  ) {
    const expectedForwardedEndpoint =
      cb.mode ===
      "runner_intercepted_browser_order_result_forwarded_to_mounted_controller"
        ? "POST /api/passenger-app/payment-methods/ecpay/order-result"
        : cb.mode === "public_server_to_server_callback"
          ? "POST /api/passenger-app/payment-methods/ecpay/callback"
          : null;
    if (
      expectedForwardedEndpoint === null ||
      rawCb.forwardedControllerEndpoint !== expectedForwardedEndpoint
    ) {
      rejectionCodes.push("callback_controller_verification_failed");
    }
  }
  if (
    Object.hasOwn(rawCb, "interceptedPath") &&
    rawCb.interceptedPath !== undefined &&
    cb.mode ===
      "runner_intercepted_browser_order_result_forwarded_to_mounted_controller" &&
    rawCb.interceptedPath !==
      "/api/passenger-app/payment-methods/ecpay/order-result"
  ) {
    rejectionCodes.push("callback_controller_verification_failed");
  }
  if (
    Object.hasOwn(rawCb, "interceptedMethod") &&
    rawCb.interceptedMethod !== undefined
  ) {
    if (rawCb.interceptedMethod === null) {
      if (
        cb.mode ===
        "runner_intercepted_browser_order_result_forwarded_to_mounted_controller"
      ) {
        rejectionCodes.push("callback_controller_verification_failed");
      }
    } else if (
      typeof rawCb.interceptedMethod !== "string" ||
      !["POST", "GET"].includes(rawCb.interceptedMethod.trim().toUpperCase())
    ) {
      rejectionCodes.push("callback_controller_verification_failed");
    }
  }
  if (
    !isBoolean(cb.bindingCallbackReplayIdempotent) ||
    !isBoolean(cb.captureReplayZeroExtraPspCalls)
  ) {
    rejectionCodes.push("invalid_callback_delivery_contract");
  } else if (cb.bindingCallbackReplayIdempotent !== true) {
    rejectionCodes.push("binding_callback_replay_not_idempotent");
  }
  if (!isSafeInt(cb.replayCount) || cb.replayCount < 0) {
    rejectionCodes.push("missing_or_invalid_replay_count");
  }
  if (
    !isSafeInt(cb.pspTokensRowCountAfterReplay) ||
    cb.pspTokensRowCountAfterReplay !== 1
  ) {
    rejectionCodes.push("invalid_psp_tokens_row_count");
  }

  if (!isSafeInt(outcome.attemptCount) || outcome.attemptCount < 1) {
    rejectionCodes.push("invalid_capture_attempt_count");
  }
  if (!isSafeInt(outcome.readbackCount) || outcome.readbackCount < 0) {
    rejectionCodes.push("invalid_readback_count");
  }

  let effectivePolicy: PaymentCapturePolicy | null = null;
  if (
    Object.hasOwn(receipt, "capturePolicy") &&
    receipt.capturePolicy !== undefined &&
    receipt.capturePolicy !== null
  ) {
    effectivePolicy = validateEcpayCapturePolicy(receipt.capturePolicy);
    if (effectivePolicy === null) {
      rejectionCodes.push("invalid_ecpay_capture_policy");
    }
  } else if (receipt.schema === PAX_PSP_STAGE_RECEIPT_SCHEMA) {
    effectivePolicy = PAX_STAGE_CAPTURE_POLICY;
  }

  const hasConfirmedSameOrderRefund = hasSameOrderConfirmedRefundProof(
    receipt,
    options,
  );
  const dualLedgerBothRefunded =
    chargeRecord.status === "refunded" && billingPayment.status === "refunded";
  const allowStep08CapturedSnapshot =
    dualLedgerBothRefunded && hasConfirmedSameOrderRefund;
  const validCapturedOrRefundedLedger =
    (chargeRecord.status === "captured" &&
      billingPayment.status === "captured") ||
    allowStep08CapturedSnapshot;
  const expectedCaptureCompleted =
    receipt.scenario === "success" ||
    receipt.scenario === "duplicate_callback" ||
    (receipt.scenario === "timeout" &&
      receipt.timeoutResolution === "resolved_captured_via_readback");

  const rawOrder = order as unknown as Record<string, unknown>;
  if (
    Object.hasOwn(rawOrder, "sameOrderAndPaymentLinked") &&
    rawOrder.sameOrderAndPaymentLinked !== undefined &&
    rawOrder.sameOrderAndPaymentLinked !== true
  ) {
    rejectionCodes.push("cross_order_correlation_mismatch");
  }
  if (
    Object.hasOwn(rawOrder, "providerCaptureRefMatchesBillingRef") &&
    rawOrder.providerCaptureRefMatchesBillingRef !== undefined &&
    rawOrder.providerCaptureRefMatchesBillingRef !== true
  ) {
    rejectionCodes.push("ledger_provider_ref_mismatch");
  }
  if (
    Object.hasOwn(rawOrder, "chargeRecordStatus") &&
    rawOrder.chargeRecordStatus !== undefined &&
    Object.hasOwn(rawOrder, "billingLedgerStatus") &&
    rawOrder.billingLedgerStatus !== undefined &&
    rawOrder.chargeRecordStatus !== rawOrder.billingLedgerStatus
  ) {
    rejectionCodes.push("ledger_status_mismatch");
  }
  if (
    Object.hasOwn(rawOrder, "chargeRecordStatus") &&
    rawOrder.chargeRecordStatus !== undefined &&
    rawOrder.chargeRecordStatus !==
      (allowStep08CapturedSnapshot ? "captured" : chargeRecord.status)
  ) {
    rejectionCodes.push("ledger_status_mismatch");
  }
  if (
    Object.hasOwn(rawOrder, "billingLedgerStatus") &&
    rawOrder.billingLedgerStatus !== undefined &&
    rawOrder.billingLedgerStatus !==
      (allowStep08CapturedSnapshot ? "captured" : billingPayment.status)
  ) {
    rejectionCodes.push("ledger_status_mismatch");
  }
  if (
    Object.hasOwn(rawOrder, "chargeRecordAttemptCount") &&
    rawOrder.chargeRecordAttemptCount !== undefined &&
    (!isSafeInt(rawOrder.chargeRecordAttemptCount) ||
      rawOrder.chargeRecordAttemptCount !== outcome.attemptCount)
  ) {
    rejectionCodes.push("invalid_capture_attempt_count");
  }
  if (
    Object.hasOwn(rawOrder, "chargeRecordAmountMinor") &&
    rawOrder.chargeRecordAmountMinor !== undefined &&
    (!isSafeInt(rawOrder.chargeRecordAmountMinor) ||
      rawOrder.chargeRecordAmountMinor !== order.amountMinor ||
      rawOrder.chargeRecordAmountMinor !== chargeRecord.amountMinor)
  ) {
    rejectionCodes.push("ledger_amount_mismatch");
  }
  if (
    Object.hasOwn(rawOrder, "billingLedgerAmountMinor") &&
    rawOrder.billingLedgerAmountMinor !== undefined &&
    (!isSafeInt(rawOrder.billingLedgerAmountMinor) ||
      rawOrder.billingLedgerAmountMinor !== order.amountMinor ||
      rawOrder.billingLedgerAmountMinor !== billingPayment.amountMinor)
  ) {
    rejectionCodes.push("ledger_amount_mismatch");
  }
  if (
    Object.hasOwn(rawOrder, "chargeRecordsRowCount") &&
    rawOrder.chargeRecordsRowCount !== undefined
  ) {
    if (!isSafeInt(rawOrder.chargeRecordsRowCount)) {
      rejectionCodes.push("pax_source_ledger_mismatch");
    } else {
      if (rawOrder.chargeRecordsRowCount < 1) {
        rejectionCodes.push("missing_ledger_entry");
      }
      if (rawOrder.chargeRecordsRowCount > 1) {
        rejectionCodes.push("duplicate_ledger_entry_detected");
      }
      if (rawOrder.chargeRecordsRowCount !== chargeRecord.rowCount) {
        rejectionCodes.push("pax_source_ledger_mismatch");
      }
    }
  }
  if (
    Object.hasOwn(rawOrder, "billingPaymentsRowCount") &&
    rawOrder.billingPaymentsRowCount !== undefined
  ) {
    if (!isSafeInt(rawOrder.billingPaymentsRowCount)) {
      rejectionCodes.push("pax_source_ledger_mismatch");
    } else {
      if (rawOrder.billingPaymentsRowCount < 1) {
        rejectionCodes.push("missing_ledger_entry");
      }
      if (rawOrder.billingPaymentsRowCount > 1) {
        rejectionCodes.push("duplicate_ledger_entry_detected");
      }
      if (rawOrder.billingPaymentsRowCount !== billingPayment.rowCount) {
        rejectionCodes.push("pax_source_ledger_mismatch");
      }
    }
  }
  if (
    Object.hasOwn(rawOrder, "providerCaptureRef_sha12") &&
    rawOrder.providerCaptureRef_sha12 !== undefined &&
    ((rawOrder.providerCaptureRef_sha12 !== null &&
      !isValidDigest12(rawOrder.providerCaptureRef_sha12)) ||
      rawOrder.providerCaptureRef_sha12 !==
        chargeRecord.providerCaptureRef_sha12 ||
      rawOrder.providerCaptureRef_sha12 !== outcome.providerCaptureRef_sha12)
  ) {
    rejectionCodes.push("ledger_provider_ref_mismatch");
  }
  if (
    Object.hasOwn(rawOrder, "captureIdempotencyOutcome") &&
    rawOrder.captureIdempotencyOutcome !== undefined &&
    rawOrder.captureIdempotencyOutcome !== chargeRecord.idempotencyOutcome
  ) {
    rejectionCodes.push("pax_source_ledger_mismatch");
  }
  if (
    Object.hasOwn(rawOrder, "captureReplayZeroExtraPspCalls") &&
    rawOrder.captureReplayZeroExtraPspCalls !== undefined
  ) {
    if (!expectedCaptureCompleted) {
      if (rawOrder.captureReplayZeroExtraPspCalls === true) {
        rejectionCodes.push("pax_source_ledger_mismatch");
        if (
          isPlainObject(receipt.acceptance) &&
          receipt.acceptance.capture_idempotency_verified === false
        ) {
          rejectionCodes.push("pax_source_acceptance_mismatch");
        }
      } else {
        rejectionCodes.push("capture_replay_extra_psp_call_detected");
      }
    } else if (
      rawOrder.captureReplayZeroExtraPspCalls !== true ||
      rawOrder.captureReplayZeroExtraPspCalls !==
        cb.captureReplayZeroExtraPspCalls
    ) {
      rejectionCodes.push("capture_replay_extra_psp_call_detected");
    }
  }
  if (
    Object.hasOwn(rawOrder, "receiptDownloadsHttpStatus") &&
    rawOrder.receiptDownloadsHttpStatus !== undefined &&
    electronicReceipt.verified === true &&
    rawOrder.receiptDownloadsHttpStatus !== 200
  ) {
    rejectionCodes.push("electronic_receipt_contract_violation");
  }
  if (
    Object.hasOwn(rawOrder, "receiptHtmlHttpStatus") &&
    rawOrder.receiptHtmlHttpStatus !== undefined
  ) {
    if (electronicReceipt.verified === true) {
      if (rawOrder.receiptHtmlHttpStatus !== 200) {
        rejectionCodes.push("electronic_receipt_contract_violation");
      }
    } else if (rawOrder.receiptHtmlHttpStatus === 200) {
      rejectionCodes.push("electronic_receipt_contract_violation");
    }
  }
  if (
    Object.hasOwn(rawOrder, "receiptPdfHttpStatus") &&
    rawOrder.receiptPdfHttpStatus !== undefined
  ) {
    if (electronicReceipt.verified === true) {
      if (rawOrder.receiptPdfHttpStatus !== 200) {
        rejectionCodes.push("electronic_receipt_contract_violation");
      }
    } else if (rawOrder.receiptPdfHttpStatus === 200) {
      rejectionCodes.push("electronic_receipt_contract_violation");
    }
  }
  if (
    Object.hasOwn(rawOrder, "receiptPdfMagicHeader") &&
    rawOrder.receiptPdfMagicHeader !== undefined
  ) {
    const expectedHeader = electronicReceipt.verified ? "%PDF-1.7" : null;
    if (
      rawOrder.receiptPdfMagicHeader !== expectedHeader ||
      rawOrder.receiptPdfMagicHeader !==
        (electronicReceipt.receiptPdfMagicHeader ?? null)
    ) {
      rejectionCodes.push("electronic_receipt_contract_violation");
    }
  }
  if (
    Object.hasOwn(rawOrder, "receiptHtmlPaymentMethodDisplay") &&
    rawOrder.receiptHtmlPaymentMethodDisplay !== undefined
  ) {
    if (electronicReceipt.verified === true) {
      const displayMatch =
        typeof rawOrder.receiptHtmlPaymentMethodDisplay === "string"
          ? RECEIPT_PAYMENT_METHOD_DISPLAY_REGEX.exec(
              rawOrder.receiptHtmlPaymentMethodDisplay,
            )
          : null;
      if (
        displayMatch === null ||
        typeof order.cardLast4 !== "string" ||
        displayMatch[1] !== order.cardLast4
      ) {
        rejectionCodes.push("electronic_receipt_contract_violation");
      }
    } else if (rawOrder.receiptHtmlPaymentMethodDisplay !== null) {
      rejectionCodes.push("electronic_receipt_contract_violation");
    }
  }

  if (
    Object.hasOwn(receipt, "environment") &&
    receipt.environment !== undefined
  ) {
    if (!isPlainObject(receipt.environment)) {
      rejectionCodes.push("pax_environment_isolation_mismatch");
    } else {
      const env = receipt.environment;
      if (
        Object.hasOwn(env, "passengerId") &&
        env.passengerId !== undefined &&
        !isNonEmptyString(env.passengerId)
      ) {
        rejectionCodes.push("pax_environment_correlation_mismatch");
      }
      if (
        Object.hasOwn(env, "merchantMemberId_sha12") &&
        env.merchantMemberId_sha12 !== undefined &&
        !isValidDigest12(env.merchantMemberId_sha12)
      ) {
        rejectionCodes.push("pax_environment_correlation_mismatch");
      }
      if (
        Object.hasOwn(env, "provider") &&
        env.provider !== undefined &&
        (!isNonEmptyString(env.provider) ||
          env.provider.trim().toLowerCase() !== "ecpay")
      ) {
        rejectionCodes.push("pax_environment_isolation_mismatch");
      }
      if (
        Object.hasOwn(env, "serverType") &&
        env.serverType !== undefined &&
        env.serverType !== "Stage"
      ) {
        rejectionCodes.push("production_or_non_isolated_environment_rejected");
        rejectionCodes.push("pax_environment_isolation_mismatch");
      }
      if (
        Object.hasOwn(env, "sandbox") &&
        env.sandbox !== undefined &&
        env.sandbox !== true
      ) {
        rejectionCodes.push("production_or_non_isolated_environment_rejected");
        rejectionCodes.push("pax_environment_isolation_mismatch");
      }
      if (
        Object.hasOwn(env, "isolatedPostgresDatabase") &&
        env.isolatedPostgresDatabase !== undefined &&
        env.isolatedPostgresDatabase !== true
      ) {
        rejectionCodes.push("production_or_non_isolated_environment_rejected");
        rejectionCodes.push("pax_environment_isolation_mismatch");
      }
      if (
        Object.hasOwn(env, "sharedDevDemoPreservedOnSim") &&
        env.sharedDevDemoPreservedOnSim !== undefined &&
        env.sharedDevDemoPreservedOnSim !== true
      ) {
        rejectionCodes.push("pax_environment_isolation_mismatch");
      }
      if (
        Object.hasOwn(env, "baseUrl") &&
        env.baseUrl !== undefined &&
        env.baseUrl !== ECPAY_STAGE_BASE_URL
      ) {
        rejectionCodes.push("production_or_non_isolated_environment_rejected");
        rejectionCodes.push("pax_environment_isolation_mismatch");
      }
      if (
        Object.hasOwn(env, "paymentBaseUrl") &&
        env.paymentBaseUrl !== undefined &&
        env.paymentBaseUrl !== ECPAY_STAGE_PAYMENT_BASE_URL
      ) {
        rejectionCodes.push("production_or_non_isolated_environment_rejected");
        rejectionCodes.push("pax_environment_isolation_mismatch");
      }
      if (
        Object.hasOwn(env, "sdkScriptUrl") &&
        env.sdkScriptUrl !== undefined &&
        env.sdkScriptUrl !== `${ECPAY_STAGE_BASE_URL}/Scripts/sdk-1.0.0.js`
      ) {
        rejectionCodes.push("production_or_non_isolated_environment_rejected");
        rejectionCodes.push("pax_environment_isolation_mismatch");
      }
      if (
        Object.hasOwn(env, "testCard_last4") &&
        env.testCard_last4 !== undefined &&
        env.testCard_last4 !== order.cardLast4
      ) {
        rejectionCodes.push("pax_environment_correlation_mismatch");
      }
      if (
        Object.hasOwn(env, "chargeAmountMinor") &&
        env.chargeAmountMinor !== undefined &&
        (!isSafeInt(env.chargeAmountMinor) ||
          env.chargeAmountMinor !== order.amountMinor)
      ) {
        rejectionCodes.push("ledger_amount_mismatch");
      }
      if (
        Object.hasOwn(env, "chargeAmountTwd") &&
        env.chargeAmountTwd !== undefined &&
        (!isSafeInt(env.chargeAmountTwd) ||
          !isSafeInt(order.amountMinor) ||
          env.chargeAmountTwd * 100 !== order.amountMinor)
      ) {
        rejectionCodes.push("ledger_amount_mismatch");
      }
    }
  }

  if (
    Object.hasOwn(receipt, "acceptance") &&
    receipt.acceptance !== undefined
  ) {
    if (!isPlainObject(receipt.acceptance)) {
      rejectionCodes.push("pax_source_acceptance_mismatch");
    } else {
      const acc = receipt.acceptance;
      if (
        Object.hasOwn(acc, "bind_completed") &&
        acc.bind_completed !== undefined &&
        acc.bind_completed !== true
      ) {
        rejectionCodes.push("pax_source_acceptance_mismatch");
      }
      if (
        Object.hasOwn(acc, "three_d_performed") &&
        acc.three_d_performed !== undefined &&
        acc.three_d_performed !== true &&
        cb.mode ===
          "runner_intercepted_browser_order_result_forwarded_to_mounted_controller"
      ) {
        rejectionCodes.push("pax_source_acceptance_mismatch");
      }
      if (
        Object.hasOwn(acc, "booking_idempotency_verified") &&
        acc.booking_idempotency_verified !== undefined &&
        acc.booking_idempotency_verified !== true
      ) {
        rejectionCodes.push("pax_source_acceptance_mismatch");
      }
      if (
        Object.hasOwn(acc, "callback_verified_by_product_controller") &&
        acc.callback_verified_by_product_controller !== undefined &&
        acc.callback_verified_by_product_controller !== true
      ) {
        rejectionCodes.push("callback_controller_verification_failed");
      }
      if (
        Object.hasOwn(acc, "binding_idempotency_verified") &&
        acc.binding_idempotency_verified !== undefined
      ) {
        if (acc.binding_idempotency_verified !== true) {
          rejectionCodes.push("binding_callback_replay_not_idempotent");
        } else if (!isSafeInt(cb.replayCount) || cb.replayCount < 1) {
          rejectionCodes.push("missing_or_invalid_replay_count");
          rejectionCodes.push("pax_source_acceptance_mismatch");
        }
      }
      if (
        Object.hasOwn(acc, "same_product_order_created") &&
        acc.same_product_order_created !== undefined &&
        acc.same_product_order_created !== true
      ) {
        rejectionCodes.push("cross_order_correlation_mismatch");
      }
      if (
        Object.hasOwn(acc, "dual_ledger_single_entry_verified") &&
        acc.dual_ledger_single_entry_verified !== undefined
      ) {
        if (!isBoolean(acc.dual_ledger_single_entry_verified)) {
          rejectionCodes.push("pax_source_ledger_mismatch");
          rejectionCodes.push("pax_source_acceptance_mismatch");
        } else if (expectedCaptureCompleted) {
          if (acc.dual_ledger_single_entry_verified !== true) {
            rejectionCodes.push("pax_source_ledger_mismatch");
          }
        } else if (acc.dual_ledger_single_entry_verified === true) {
          rejectionCodes.push("pax_source_acceptance_mismatch");
          rejectionCodes.push("pax_source_ledger_mismatch");
        } else {
          missingEvidence.push(
            "stage_dual_ledger_single_entry_unverified_on_non_captured_scenario",
          );
        }
      }
      if (
        Object.hasOwn(acc, "capture_idempotency_verified") &&
        acc.capture_idempotency_verified !== undefined
      ) {
        if (!isBoolean(acc.capture_idempotency_verified)) {
          rejectionCodes.push("capture_replay_extra_psp_call_detected");
          rejectionCodes.push("pax_source_acceptance_mismatch");
        } else if (expectedCaptureCompleted) {
          if (acc.capture_idempotency_verified !== true) {
            rejectionCodes.push("capture_replay_extra_psp_call_detected");
          }
        } else if (acc.capture_idempotency_verified === true) {
          rejectionCodes.push("pax_source_acceptance_mismatch");
        } else {
          missingEvidence.push(
            "stage_capture_idempotency_unverified_on_non_captured_scenario",
          );
        }
      }
      if (
        Object.hasOwn(acc, "electronic_receipt_verified") &&
        acc.electronic_receipt_verified !== undefined &&
        acc.electronic_receipt_verified !== electronicReceipt.verified
      ) {
        rejectionCodes.push("electronic_receipt_contract_violation");
      }
      if (
        Object.hasOwn(acc, "capture_completed") &&
        acc.capture_completed !== undefined
      ) {
        if (acc.capture_completed !== expectedCaptureCompleted) {
          rejectionCodes.push("pax_source_acceptance_mismatch");
        }
      }
    }
  }

  rejectionCodes.push(...validateRunProvenanceSelf(receipt));
  const stepSummary = validatePaxReceiptSteps(
    receipt,
    canonicalOrderId,
    expectedPaymentId,
    rejectionCodes,
    hasConfirmedSameOrderRefund,
  );
  validatePaxReceiptRefund(
    receipt,
    stepSummary.refundSteps,
    rejectionCodes,
    missingEvidence,
  );
  const expectedMerchantTradeNoSha12 = orderIdValid
    ? digest12(deriveEcpayMerchantTradeNo(expectedCaptureKey))
    : null;
  validatePaxReceiptCalls(
    receipt,
    expectedMerchantTradeNoSha12,
    stepSummary,
    rejectionCodes,
    missingEvidence,
    options,
  );

  if (isPlainObject(receipt.acceptance)) {
    const acc = receipt.acceptance;
    for (const boolKey of [
      "three_d_performed",
      "unsettled_card_delete_blocked_409",
      "refund_recorded",
      "stage_card_unbound",
      "stage_card_unbound_via_product_controller",
      "hosted_same_product_order_stage_binding_capture_and_ledger",
      "satisfied",
    ] as const) {
      if (
        Object.hasOwn(acc, boolKey) &&
        acc[boolKey] !== undefined &&
        !isBoolean(acc[boolKey])
      ) {
        rejectionCodes.push("pax_source_acceptance_mismatch");
      }
    }
    if (
      acceptanceClaimsThreeDPerformed(acc) &&
      stepSummary.step05IndicatesDirectBind
    ) {
      rejectionCodes.push("pax_source_acceptance_mismatch");
      rejectionCodes.push("pax_source_step_mismatch");
    }
    if (acceptanceClaimsRefundRecorded(acc)) {
      if (!isReceiptRefundEligible(receipt)) {
        rejectionCodes.push("refund_target_not_captured");
        rejectionCodes.push("pax_source_acceptance_mismatch");
      }
      const refundSummaryNorm =
        isPlainObject(receipt.refund) && Object.keys(receipt.refund).length > 0
          ? normalizePaxRefundClassification(
              (receipt.refund as Record<string, unknown>).classification,
            )
          : null;
      const hasActiveRefundSummary =
        refundSummaryNorm === "stage_refund_succeeded_via_product_controller" ||
        refundSummaryNorm ===
          "stage_refund_not_supported_or_unconfirmed_in_stage";
      const hasPassedStep09 = stepSummary.refundSteps.some(
        (rs) => rs.status === "passed",
      );
      const hasSameOrderActiveBundleRefundRecord =
        options?.hasSameOrderActiveBundleRefundRecord === true;
      if (
        !hasActiveRefundSummary &&
        !hasPassedStep09 &&
        !hasSameOrderActiveBundleRefundRecord
      ) {
        rejectionCodes.push("pax_source_acceptance_mismatch");
        rejectionCodes.push("pax_source_refund_mismatch");
        missingEvidence.push("same_order_refund_evidence_missing");
      }
    }
    if (
      acc.refund_recorded === false &&
      (chargeRecord.status === "refunded" ||
        billingPayment.status === "refunded")
    ) {
      rejectionCodes.push("pax_source_refund_mismatch");
      rejectionCodes.push("pax_source_acceptance_mismatch");
    }
    if (
      Object.hasOwn(acc, "unsettled_card_delete_blocked_409") &&
      acc.unsettled_card_delete_blocked_409 !== undefined &&
      acc.unsettled_card_delete_blocked_409 !== true
    ) {
      rejectionCodes.push("pax_source_acceptance_mismatch");
    }
    if (
      acc.stage_card_unbound_via_product_controller === true &&
      acc.stage_card_unbound === false
    ) {
      rejectionCodes.push("pax_source_acceptance_mismatch");
    }
    if (stepSummary.step10 !== null) {
      const s10 = stepSummary.step10;
      if (s10.status === "passed") {
        if (acc.stage_card_unbound === false) {
          rejectionCodes.push("pax_source_acceptance_mismatch");
        }
        if (
          s10.viaFallback &&
          acc.stage_card_unbound_via_product_controller === true
        ) {
          rejectionCodes.push("pax_source_acceptance_mismatch");
        }
        if (
          s10.viaController &&
          acc.stage_card_unbound_via_product_controller === false
        ) {
          rejectionCodes.push("pax_source_acceptance_mismatch");
        }
      } else if (
        acc.stage_card_unbound === true ||
        acc.stage_card_unbound_via_product_controller === true
      ) {
        rejectionCodes.push("pax_source_acceptance_mismatch");
      }
    }
    const hasHostedSatisfied =
      Object.hasOwn(
        acc,
        "hosted_same_product_order_stage_binding_capture_and_ledger",
      ) &&
      acc.hosted_same_product_order_stage_binding_capture_and_ledger !==
        undefined;
    const hasSatisfied =
      Object.hasOwn(acc, "satisfied") && acc.satisfied !== undefined;
    if (
      hasHostedSatisfied &&
      hasSatisfied &&
      acc.hosted_same_product_order_stage_binding_capture_and_ledger !==
        acc.satisfied
    ) {
      rejectionCodes.push("pax_source_acceptance_mismatch");
    }
    if (
      acc.hosted_same_product_order_stage_binding_capture_and_ledger === true ||
      acc.satisfied === true
    ) {
      const constituentKeys = [
        "bind_completed",
        "three_d_performed",
        "callback_verified_by_product_controller",
        "binding_idempotency_verified",
        "same_product_order_created",
        "booking_idempotency_verified",
        "unsettled_card_delete_blocked_409",
        "capture_completed",
        "capture_idempotency_verified",
        "dual_ledger_single_entry_verified",
        "electronic_receipt_verified",
        "refund_recorded",
        "stage_card_unbound",
        "stage_card_unbound_via_product_controller",
      ] as const;
      const anyFalseConstituent = constituentKeys.some(
        (k) => Object.hasOwn(acc, k) && acc[k] === false,
      );
      const step10BlocksSatisfied =
        stepSummary.step10 !== null &&
        (stepSummary.step10.status !== "passed" ||
          stepSummary.step10.viaFallback ||
          stepSummary.step10.outcome.unbound === false ||
          stepSummary.step10.outcome.controllerRemoved === false ||
          (Object.hasOwn(stepSummary.step10.outcome, "controllerHttpStatus") &&
            stepSummary.step10.outcome.controllerHttpStatus !== 200));
      const refundBlocksSatisfied =
        options?.hasSameOrderNotAttemptedBundleRefundRecord === true ||
        (isPlainObject(receipt.refund) &&
          normalizePaxRefundClassification(receipt.refund.classification) ===
            "not_attempted") ||
        stepSummary.refundSteps.some((rs) => rs.status !== "passed");
      if (
        anyFalseConstituent ||
        !expectedCaptureCompleted ||
        electronicReceipt.verified !== true ||
        step10BlocksSatisfied ||
        refundBlocksSatisfied ||
        stepSummary.step05IndicatesDirectBind
      ) {
        rejectionCodes.push("pax_source_acceptance_mismatch");
      }
    }
  }
  if (expectedMerchantTradeNoSha12 !== null) {
    if (
      !isValidDigest12(outcome.merchantTradeNo_sha12) ||
      outcome.merchantTradeNo_sha12 !== expectedMerchantTradeNoSha12
    ) {
      rejectionCodes.push("merchant_trade_no_correlation_mismatch");
    }
  }
  const requiresTradeNoDigest =
    receipt.scenario === "success" ||
    receipt.scenario === "duplicate_callback" ||
    (receipt.scenario === "timeout" &&
      receipt.timeoutResolution === "resolved_captured_via_readback");
  if (requiresTradeNoDigest) {
    if (!isValidDigest12(outcome.tradeNo_sha12)) {
      rejectionCodes.push("missing_or_invalid_trade_no_digest");
    }
  } else if (
    outcome.tradeNo_sha12 !== null &&
    !isValidDigest12(outcome.tradeNo_sha12)
  ) {
    rejectionCodes.push("missing_or_invalid_trade_no_digest");
  }

  if (!isBoolean(electronicReceipt.verified)) {
    rejectionCodes.push("electronic_receipt_contract_violation");
  } else if (electronicReceipt.verified) {
    if (
      electronicReceipt.receiptHtmlContainsMaskedCard !== true ||
      electronicReceipt.receiptPdfMagicHeader !== "%PDF-1.7"
    ) {
      rejectionCodes.push("electronic_receipt_contract_violation");
    }
  } else if (
    electronicReceipt.receiptHtmlContainsMaskedCard === true ||
    (electronicReceipt.receiptPdfMagicHeader !== undefined &&
      electronicReceipt.receiptPdfMagicHeader !== null)
  ) {
    rejectionCodes.push("electronic_receipt_contract_violation");
  }

  if (
    receipt.scenario !== "timeout" &&
    receipt.timeoutResolution !== undefined &&
    receipt.timeoutResolution !== null
  ) {
    rejectionCodes.push("unexpected_timeout_resolution_for_scenario");
  }

  if (receipt.scenario === "success") {
    if (cb.captureReplayZeroExtraPspCalls !== true) {
      rejectionCodes.push("capture_replay_extra_psp_call_detected");
    }
    if (!isSafeInt(cb.replayCount) || cb.replayCount < 1) {
      rejectionCodes.push("missing_success_callback_replay");
    }
    if (!isSafeInt(outcome.attemptCount) || outcome.attemptCount !== 1) {
      rejectionCodes.push("invalid_capture_attempt_count");
    }
    if (
      !isSafeInt(cb.replayCount) ||
      cb.replayCount < 1 ||
      outcome.status !== "completed" ||
      outcome.errorCode !== null ||
      !isValidDigest12(outcome.providerCaptureRef_sha12) ||
      chargeRecord.providerCaptureRef_sha12 !==
        outcome.providerCaptureRef_sha12 ||
      !validCapturedOrRefundedLedger ||
      chargeRecord.idempotencyOutcome !== "completed" ||
      electronicReceipt.verified !== true ||
      cb.bindingCallbackReplayIdempotent !== true ||
      cb.captureReplayZeroExtraPspCalls !== true ||
      cb.pspTokensRowCountAfterReplay !== 1 ||
      !isSafeInt(outcome.attemptCount) ||
      outcome.attemptCount !== 1 ||
      outcome.readbackCount !== 0 ||
      outcome.nextOperation !== null
    ) {
      rejectionCodes.push("success_scenario_contract_violation");
    }
  } else if (receipt.scenario === "declined") {
    if (cb.captureReplayZeroExtraPspCalls !== true) {
      rejectionCodes.push("capture_replay_extra_psp_call_detected");
    }
    if (!isSafeInt(outcome.attemptCount) || outcome.attemptCount !== 1) {
      rejectionCodes.push("invalid_capture_attempt_count");
    }
    // ECPay capture failures always return retryable=false, and ECPay policy
    // forbids retryDefinitiveDeclines=true, so captureDisposition always yields
    // manual_recovery / nextOperation=null.
    const expectedDeclinedDisposition = captureDisposition(
      effectivePolicy ?? PAX_STAGE_CAPTURE_POLICY,
      {
        result: {
          status: "failed",
          error:
            outcome.errorCode === "invalid_method"
              ? "invalid_method"
              : "card_declined",
          retryable: false,
        },
        attemptCount: 1,
        readbackCount: 0,
        now: new Date(0),
      },
    );
    const validDeclinedDisposition =
      chargeRecord.status === expectedDeclinedDisposition.status &&
      outcome.nextOperation === expectedDeclinedDisposition.nextOperation;
    if (
      outcome.status !== "failed" ||
      (outcome.errorCode !== "card_declined" &&
        outcome.errorCode !== "invalid_method") ||
      !validDeclinedDisposition ||
      chargeRecord.idempotencyOutcome !== "failed" ||
      outcome.providerCaptureRef_sha12 !== null ||
      chargeRecord.providerCaptureRef_sha12 !== null ||
      billingPayment.providerPaymentRef_sha12 !== null ||
      !isSafeInt(outcome.attemptCount) ||
      outcome.attemptCount !== 1 ||
      cb.captureReplayZeroExtraPspCalls !== true ||
      outcome.readbackCount !== 0 ||
      electronicReceipt.verified !== false
    ) {
      rejectionCodes.push("declined_scenario_contract_violation");
    }
    if (
      (!Object.hasOwn(receipt, "calls") ||
        receipt.calls === undefined ||
        receipt.calls === null) &&
      outcome.tradeNo_sha12 === null
    ) {
      const declinedTwd = isSafeInt(order.amountMinor)
        ? minorUnitsToWholeTwd(order.amountMinor)
        : null;
      if (declinedTwd === null) {
        missingEvidence.push(
          "declined_capture_local_pre_submit_no_psp_receipt",
        );
      } else {
        missingEvidence.push(
          "declined_capture_upstream_psp_receipt_unverified",
        );
      }
    }
  } else if (receipt.scenario === "timeout") {
    if (cb.captureReplayZeroExtraPspCalls !== true) {
      rejectionCodes.push("capture_replay_extra_psp_call_detected");
    }
    if (!isSafeInt(outcome.attemptCount) || outcome.attemptCount !== 1) {
      rejectionCodes.push("invalid_capture_attempt_count");
    }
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
      let validUnresolvedDisposition: boolean;
      if (
        effectivePolicy !== null &&
        isSafeInt(outcome.readbackCount) &&
        outcome.readbackCount >= 0
      ) {
        const withinSchedule =
          outcome.readbackCount <=
          effectivePolicy.unknownReadbackDelaysMs.length;
        const expectedUnresolved = captureDisposition(effectivePolicy, {
          result: {
            status: outcome.status === "pending" ? "pending" : "unknown",
          },
          attemptCount: 1,
          readbackCount: outcome.readbackCount,
          now: new Date(0),
        });
        validUnresolvedDisposition =
          withinSchedule &&
          chargeRecord.status === expectedUnresolved.status &&
          outcome.nextOperation === expectedUnresolved.nextOperation;
      } else {
        validUnresolvedDisposition =
          (chargeRecord.status === "failed" &&
            outcome.nextOperation === "readback") ||
          (chargeRecord.status === "manual_recovery" &&
            outcome.nextOperation === null);
      }
      if (
        (outcome.status !== "unknown" && outcome.status !== "pending") ||
        outcome.errorCode !== "unknown" ||
        chargeRecord.idempotencyOutcome !== "unknown" ||
        outcome.providerCaptureRef_sha12 !== null ||
        chargeRecord.providerCaptureRef_sha12 !== null ||
        billingPayment.providerPaymentRef_sha12 !== null ||
        !isSafeInt(outcome.attemptCount) ||
        outcome.attemptCount !== 1 ||
        cb.captureReplayZeroExtraPspCalls !== true ||
        !validUnresolvedDisposition ||
        electronicReceipt.verified !== false
      ) {
        rejectionCodes.push("timeout_unresolved_contract_violation");
      }
    } else if (receipt.timeoutResolution === "resolved_captured_via_readback") {
      if (!isSafeInt(outcome.readbackCount) || outcome.readbackCount < 1) {
        rejectionCodes.push("timeout_inferred_capture_forbidden");
      }
      if (
        cb.captureReplayZeroExtraPspCalls !== true ||
        !isSafeInt(outcome.attemptCount) ||
        outcome.attemptCount !== 1 ||
        (effectivePolicy !== null &&
          isSafeInt(outcome.readbackCount) &&
          outcome.readbackCount >
            effectivePolicy.unknownReadbackDelaysMs.length) ||
        outcome.status !== "completed" ||
        outcome.errorCode !== null ||
        outcome.nextOperation !== null ||
        !isValidDigest12(outcome.providerCaptureRef_sha12) ||
        chargeRecord.providerCaptureRef_sha12 !==
          outcome.providerCaptureRef_sha12 ||
        !validCapturedOrRefundedLedger ||
        chargeRecord.idempotencyOutcome !== "completed" ||
        electronicReceipt.verified !== true
      ) {
        rejectionCodes.push("timeout_readback_capture_contract_violation");
      }
    } else {
      // EcpayPaymentProvider.readCapture returns retryable=false on terminal
      // failure, so captureDisposition always yields manual_recovery / null.
      const validFailedReadbackDisposition =
        chargeRecord.status === "manual_recovery" &&
        outcome.nextOperation === null;
      if (
        !isSafeInt(outcome.readbackCount) ||
        outcome.readbackCount < 1 ||
        (effectivePolicy !== null &&
          outcome.readbackCount >
            effectivePolicy.unknownReadbackDelaysMs.length) ||
        !isSafeInt(outcome.attemptCount) ||
        outcome.attemptCount !== 1 ||
        cb.captureReplayZeroExtraPspCalls !== true ||
        outcome.status !== "failed" ||
        outcome.errorCode !== "card_declined" ||
        !validFailedReadbackDisposition ||
        chargeRecord.idempotencyOutcome !== "failed" ||
        outcome.providerCaptureRef_sha12 !== null ||
        chargeRecord.providerCaptureRef_sha12 !== null ||
        billingPayment.providerPaymentRef_sha12 !== null ||
        electronicReceipt.verified !== false
      ) {
        rejectionCodes.push("timeout_readback_failure_contract_violation");
      }
    }
  } else if (receipt.scenario === "duplicate_callback") {
    if (
      chargeRecord.rowCount !== 1 ||
      billingPayment.rowCount !== 1 ||
      cb.pspTokensRowCountAfterReplay !== 1 ||
      cb.bindingCallbackReplayIdempotent !== true ||
      cb.captureReplayZeroExtraPspCalls !== true ||
      outcome.attemptCount !== 1
    ) {
      rejectionCodes.push("duplicate_callback_ledger_duplication");
    }
    if (isSafeInt(outcome.attemptCount) && outcome.attemptCount > 1) {
      rejectionCodes.push("duplicate_callback_extra_capture_attempt");
    }
    if (!isSafeInt(cb.replayCount) || cb.replayCount < 1) {
      rejectionCodes.push("missing_duplicate_callback_replay");
    }
    if (
      !isSafeInt(cb.replayCount) ||
      cb.replayCount < 1 ||
      outcome.status !== "completed" ||
      outcome.errorCode !== null ||
      outcome.nextOperation !== null ||
      outcome.readbackCount !== 0 ||
      !isValidDigest12(outcome.providerCaptureRef_sha12) ||
      chargeRecord.providerCaptureRef_sha12 !==
        outcome.providerCaptureRef_sha12 ||
      !validCapturedOrRefundedLedger ||
      chargeRecord.idempotencyOutcome !== "completed" ||
      electronicReceipt.verified !== true
    ) {
      rejectionCodes.push("duplicate_callback_contract_violation");
    }
  }

  return {
    valid: rejectionCodes.length === 0,
    rejectionCodes: dedupe(rejectionCodes),
    missingEvidence: dedupe(missingEvidence),
  };
}

export function classifyIssuerEligibilityEvidence(
  record: IssuerEligibilityEvidence | null,
  expectedCandidateSha: string,
  expectedOrderId: string | null,
): IssuerClassificationResult {
  if (record === null || record === undefined) {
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
  if (!isPlainObject(record)) {
    return {
      category: "rejected_invalid_issuer_receipt",
      canSatisfyLiveGate: false,
      rejectionCodes: ["invalid_issuer_receipt_structure"],
      missingEvidence: ["issuer_vendor_contract_undefined_in_repo"],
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
  if (
    !isNonEmptyString(record.orderId) ||
    (expectedOrderId !== null && record.orderId !== expectedOrderId)
  ) {
    rejectionCodes.push("cross_order_correlation_mismatch");
  }
  if (!isNonEmptyString(record.adapterCode)) {
    rejectionCodes.push("invalid_issuer_adapter_code");
  }
  if (!PARTNER_ELIGIBILITY_STATUSES.includes(record.verificationStatus)) {
    rejectionCodes.push("invalid_issuer_verification_status");
  }
  if (!PARTNER_ELIGIBILITY_DECISION_SOURCES.includes(record.decisionSource)) {
    rejectionCodes.push("invalid_issuer_decision_source");
  }
  if (!isNonEmptyString(record.verificationReasonCode)) {
    rejectionCodes.push("invalid_issuer_reason_code");
  }
  if (
    record.referenceTokenHash !== null &&
    (typeof record.referenceTokenHash !== "string" ||
      !SHA256_PREF_REGEX.test(record.referenceTokenHash))
  ) {
    rejectionCodes.push("invalid_reference_token_hash");
  }
  if (
    record.issuerAuthorizationRef_sha12 !== null &&
    !isValidDigest12(record.issuerAuthorizationRef_sha12)
  ) {
    rejectionCodes.push("invalid_issuer_authorization_ref_digest");
  }
  if (
    record.upstreamHttpStatus !== null &&
    !isHttpStatus(record.upstreamHttpStatus)
  ) {
    rejectionCodes.push("invalid_issuer_upstream_http_status");
  }
  if (!isBoolean(record.liveUpstreamConfirmed)) {
    rejectionCodes.push("invalid_issuer_live_upstream_flag");
  }
  if (
    record.issuerVendorContractStatus !== "undefined_in_repo" &&
    record.issuerVendorContractStatus !== "contracted_and_verified"
  ) {
    rejectionCodes.push("invalid_issuer_contract_status");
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
    const bankCardDemoStatusByReason: Record<string, PartnerEligibilityStatus> =
      {
        DEMO_CARD_PROGRAM_MATCHED: "eligible",
        DEMO_CARD_PROGRAM_NOT_ELIGIBLE: "ineligible",
      };
    const referenceDemoStatusByReason: Record<
      string,
      PartnerEligibilityStatus
    > = {
      DEMO_REFERENCE_ACCEPTED: "eligible",
      DEMO_REFERENCE_PENDING_REVIEW: "manual_review",
      DEMO_REFERENCE_NOT_FOUND: "ineligible",
      DEMO_REFERENCE_EXPIRED: "ineligible",
      DEMO_REFERENCE_CANCELLED: "ineligible",
    };
    const isKnownBankReason = Object.hasOwn(
      bankCardDemoStatusByReason,
      record.verificationReasonCode,
    );
    const isKnownReferenceReason = Object.hasOwn(
      referenceDemoStatusByReason,
      record.verificationReasonCode,
    );
    let demoContractValid =
      record.liveUpstreamConfirmed === false &&
      record.issuerVendorContractStatus === "undefined_in_repo";
    if (
      demoContractValid &&
      (isKnownBankReason ||
        record.adapterCode === BANK_CARD_INLINE_ELIGIBILITY_ADAPTER_CODE)
    ) {
      demoContractValid =
        record.adapterCode === BANK_CARD_INLINE_ELIGIBILITY_ADAPTER_CODE &&
        isKnownBankReason &&
        record.verificationStatus ===
          bankCardDemoStatusByReason[record.verificationReasonCode] &&
        record.decisionSource === "issuer_realtime" &&
        record.referenceTokenHash === null &&
        isValidDigest12(record.issuerAuthorizationRef_sha12) &&
        record.upstreamHttpStatus === 200;
    } else if (
      demoContractValid &&
      (isKnownReferenceReason ||
        record.adapterCode === REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE)
    ) {
      const hasValidRefTokenHash =
        typeof record.referenceTokenHash === "string" &&
        SHA256_PREF_REGEX.test(record.referenceTokenHash);
      const expectedDemoRefAuthDigest = hasValidRefTokenHash
        ? digest12(`issuer-ref-${record.referenceTokenHash!.slice(-8)}`)
        : null;
      demoContractValid =
        record.adapterCode === REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE &&
        isKnownReferenceReason &&
        record.verificationStatus ===
          referenceDemoStatusByReason[record.verificationReasonCode] &&
        record.decisionSource === "issuer_reference_lookup" &&
        hasValidRefTokenHash &&
        expectedDemoRefAuthDigest !== null &&
        record.issuerAuthorizationRef_sha12 === expectedDemoRefAuthDigest &&
        record.upstreamHttpStatus === 200;
    }
    if (!demoContractValid) {
      return {
        category: "rejected_invalid_issuer_receipt",
        canSatisfyLiveGate: false,
        rejectionCodes: ["issuer_demo_contract_violation"],
        missingEvidence: ["issuer_vendor_contract_undefined_in_repo"],
      };
    }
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
    (ISSUER_UNCONFIGURED_REASON_CODES as readonly string[]).includes(
      record.verificationReasonCode,
    )
  ) {
    const expectedAdapterCode =
      record.verificationReasonCode ===
      "BANK_CARD_ISSUER_INTEGRATION_NOT_CONFIGURED"
        ? BANK_CARD_INLINE_ELIGIBILITY_ADAPTER_CODE
        : REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE;
    const strictContractValid =
      record.adapterCode === expectedAdapterCode &&
      record.verificationStatus === "manual_review" &&
      record.decisionSource === "manual_fallback" &&
      record.issuerAuthorizationRef_sha12 === null &&
      record.upstreamHttpStatus === null &&
      record.liveUpstreamConfirmed === false &&
      record.issuerVendorContractStatus === "undefined_in_repo" &&
      (expectedAdapterCode === BANK_CARD_INLINE_ELIGIBILITY_ADAPTER_CODE
        ? record.referenceTokenHash === null
        : typeof record.referenceTokenHash === "string" &&
          SHA256_PREF_REGEX.test(record.referenceTokenHash));
    if (!strictContractValid) {
      return {
        category: "rejected_invalid_issuer_receipt",
        canSatisfyLiveGate: false,
        rejectionCodes: ["issuer_strict_fail_closed_contract_violation"],
        missingEvidence: ["issuer_vendor_contract_undefined_in_repo"],
      };
    }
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

  if (
    record.isSynthetic === true ||
    SYNTHETIC_MARKER_REGEX.test(record.adapterCode) ||
    SYNTHETIC_MARKER_REGEX.test(record.verificationReasonCode)
  ) {
    return {
      category: "rejected_invalid_issuer_receipt",
      canSatisfyLiveGate: false,
      rejectionCodes: ["synthetic_data_cannot_satisfy_live_acceptance"],
      missingEvidence: ["issuer_vendor_contract_undefined_in_repo"],
    };
  }

  // Repo (#3703) defines no real external issuer vendor contract; self-reported
  // adapter names or booleans cannot satisfy the live gate offline.
  missingEvidence.push("issuer_vendor_contract_undefined_in_repo");
  if (
    !record.liveUpstreamConfirmed ||
    record.upstreamHttpStatus !== 200 ||
    !isValidDigest12(record.issuerAuthorizationRef_sha12) ||
    (record.decisionSource !== "issuer_realtime" &&
      record.decisionSource !== "issuer_reference_lookup")
  ) {
    missingEvidence.push("issuer_live_upstream_receipt_missing");
  }

  return {
    category: "missing_issuer_contract_or_evidence",
    canSatisfyLiveGate: false,
    rejectionCodes: [],
    missingEvidence: dedupe(missingEvidence),
  };
}

export function classifyPaymentRecoveryEvidence(
  record: PaymentRecoveryEvidence | null,
  expectedCandidateSha: string,
  expectedOrderId: string | null,
  expectedPaymentId: string | null,
  options?: {
    priorPaymentStatus?: PassengerPaymentStatus | null;
    priorProviderCaptureRef_sha12?: string | null;
  },
): PaymentRecoveryClassificationResult {
  if (record === null || record === undefined) {
    return {
      category: "missing_payment_recovery_evidence",
      canSatisfyLiveRetryCapture: false,
      rejectionCodes: [],
      missingEvidence: ["payment_recovery_receipt_missing"],
    };
  }
  if (!isPlainObject(record)) {
    return {
      category: "rejected_fabricated_retry_capture",
      canSatisfyLiveRetryCapture: false,
      rejectionCodes: ["invalid_payment_recovery_structure"],
      missingEvidence: ["retry_capture_psp_provider_not_provisioned"],
    };
  }

  const rejectionCodes: string[] = [];

  if (
    !isValidFullSha(record.candidateSha) ||
    record.candidateSha !== expectedCandidateSha
  ) {
    rejectionCodes.push("cross_version_candidate_sha_mismatch");
  }
  const canonicalOrderId = normalizeCanonicalUuid(record.orderId);
  const canonicalExpectedOrderId = normalizeOrderId(expectedOrderId);
  const expectedNormalizedPaymentId =
    normalizePrefixedUuidKey(expectedPaymentId, "pax-payment:") ??
    expectedPaymentId;
  if (
    canonicalOrderId === null ||
    (canonicalExpectedOrderId !== null &&
      canonicalOrderId !== canonicalExpectedOrderId) ||
    (expectedNormalizedPaymentId !== null &&
      normalizePrefixedUuidKey(record.paymentId, "pax-payment:") !==
        expectedNormalizedPaymentId) ||
    record.paymentId !== `pax-payment:${canonicalOrderId}`
  ) {
    rejectionCodes.push("cross_order_correlation_mismatch");
  }
  if (!PAYMENT_RECOVERY_ACTIONS.includes(record.action)) {
    rejectionCodes.push("invalid_payment_recovery_action");
  }
  if (
    !isNonEmptyString(record.idempotencyKey) ||
    record.idempotencyKey.trim().length > 255
  ) {
    rejectionCodes.push("missing_recovery_idempotency_key");
  }
  if (!isNonEmptyString(record.providerAdapterName)) {
    rejectionCodes.push("invalid_payment_recovery_adapter");
  }
  if (
    !isBoolean(record.pspContractProvisioned) ||
    !isHttpStatus(record.httpStatus) ||
    (record.resultStatus !== "accepted" &&
      record.resultStatus !== "completed" &&
      record.resultStatus !== "rejected") ||
    !isBoolean(record.idempotentReplayVerified) ||
    (record.resultingLedgerStatus !== null &&
      !VALID_PASSENGER_PAYMENT_STATUSES.has(record.resultingLedgerStatus)) ||
    (record.providerCaptureRef_sha12 !== null &&
      !isValidDigest12(record.providerCaptureRef_sha12)) ||
    (record.errorCode !== null && !isNonEmptyString(record.errorCode))
  ) {
    rejectionCodes.push("invalid_payment_recovery_structure");
  }

  if (rejectionCodes.length > 0) {
    return {
      category: "rejected_fabricated_retry_capture",
      canSatisfyLiveRetryCapture: false,
      rejectionCodes: dedupe(rejectionCodes),
      missingEvidence: [],
    };
  }

  const priorStatus = options?.priorPaymentStatus ?? null;
  const priorCaptureRef = options?.priorProviderCaptureRef_sha12 ?? null;

  // `BillingSettlementService.executeMultiTaxiPaymentRecovery` returns 503
  // PAYMENT_RECOVERY_AUTHORITY_UNAVAILABLE before reading payment status.
  if (
    record.resultStatus === "rejected" &&
    record.httpStatus === 503 &&
    record.errorCode === "PAYMENT_RECOVERY_AUTHORITY_UNAVAILABLE"
  ) {
    if (record.providerCaptureRef_sha12 !== null) {
      return {
        category: "rejected_fabricated_retry_capture",
        canSatisfyLiveRetryCapture: false,
        rejectionCodes: ["payment_recovery_contradictory_capture_ref"],
        missingEvidence: [],
      };
    }
    if (
      record.resultingLedgerStatus !== null &&
      ((priorStatus !== null && record.resultingLedgerStatus !== priorStatus) ||
        (priorStatus === null &&
          (record.resultingLedgerStatus === "captured" ||
            record.resultingLedgerStatus === "refunded")))
    ) {
      return {
        category: "rejected_fabricated_retry_capture",
        canSatisfyLiveRetryCapture: false,
        rejectionCodes: ["payment_recovery_state_transition_invalid"],
        missingEvidence: [],
      };
    }
    return {
      category: "payment_recovery_authority_unavailable",
      canSatisfyLiveRetryCapture: false,
      rejectionCodes: [],
      missingEvidence: ["payment_recovery_db_authority_unavailable"],
    };
  }

  // The port applies the policy hold before checking eligibility, and
  // rejects before claiming a command. A denial can never prove a charge.
  if (record.errorCode === PAYMENT_RECAPTURE_POLICY_NOT_APPROVED) {
    const denied =
      record.action === "retry_capture" &&
      record.providerAdapterName === "PassengerCoreManualPaymentRecoveryPort" &&
      record.pspContractProvisioned === true &&
      record.resultStatus === "rejected" &&
      record.httpStatus === 409 &&
      record.providerCaptureRef_sha12 === null &&
      record.resultingLedgerStatus !== null &&
      record.resultingLedgerStatus === (priorStatus ?? "failed");
    return {
      category: denied
        ? "retry_capture_policy_hold"
        : "rejected_fabricated_retry_capture",
      canSatisfyLiveRetryCapture: false,
      rejectionCodes: denied ? [] : ["invalid_retry_capture_receipt"],
      missingEvidence: [PAYMENT_RECAPTURE_POLICY_NOT_APPROVED],
    };
  }
  if (priorStatus !== null && priorStatus !== "failed") {
    return {
      category: "rejected_fabricated_retry_capture",
      canSatisfyLiveRetryCapture: false,
      rejectionCodes: ["payment_recovery_status_not_eligible"],
      missingEvidence:
        record.action === "retry_capture"
          ? ["retry_capture_psp_provider_not_provisioned"]
          : [],
    };
  }
  if (priorCaptureRef !== null) {
    return {
      category: "rejected_fabricated_retry_capture",
      canSatisfyLiveRetryCapture: false,
      rejectionCodes: ["payment_recovery_contradictory_capture_ref"],
      missingEvidence:
        record.action === "retry_capture"
          ? ["retry_capture_psp_provider_not_provisioned"]
          : [],
    };
  }

  if (record.action === "retry_capture") {
    const isHonestUnprovisionedDenial =
      record.resultStatus === "rejected" &&
      record.httpStatus === 409 &&
      record.errorCode === "payment_recovery_provider_not_provisioned";

    if (isHonestUnprovisionedDenial) {
      if (record.providerCaptureRef_sha12 !== null) {
        return {
          category: "rejected_fabricated_retry_capture",
          canSatisfyLiveRetryCapture: false,
          rejectionCodes: ["payment_recovery_contradictory_capture_ref"],
          missingEvidence: ["retry_capture_psp_provider_not_provisioned"],
        };
      }
      if (record.resultingLedgerStatus !== "failed") {
        return {
          category: "rejected_fabricated_retry_capture",
          canSatisfyLiveRetryCapture: false,
          rejectionCodes: ["payment_recovery_state_transition_invalid"],
          missingEvidence: ["retry_capture_psp_provider_not_provisioned"],
        };
      }
      if (record.pspContractProvisioned !== false) {
        return {
          category: "rejected_fabricated_retry_capture",
          canSatisfyLiveRetryCapture: false,
          rejectionCodes: ["invalid_retry_capture_receipt"],
          missingEvidence: ["retry_capture_psp_provider_not_provisioned"],
        };
      }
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
      record.resultStatus !== "completed" ||
      record.httpStatus !== PAYMENT_RECOVERY_POST_SUCCESS_HTTP_STATUS ||
      !record.pspContractProvisioned ||
      !record.idempotentReplayVerified ||
      record.resultingLedgerStatus !== "captured" ||
      !isValidDigest12(record.providerCaptureRef_sha12) ||
      record.errorCode !== null
    ) {
      return {
        category: "rejected_fabricated_retry_capture",
        canSatisfyLiveRetryCapture: false,
        rejectionCodes: ["invalid_retry_capture_receipt"],
        missingEvidence: ["retry_capture_psp_provider_not_provisioned"],
      };
    }

    if (
      record.isSynthetic === true ||
      SYNTHETIC_MARKER_REGEX.test(record.providerAdapterName) ||
      SYNTHETIC_MARKER_REGEX.test(record.idempotencyKey)
    ) {
      return {
        category: "rejected_fabricated_retry_capture",
        canSatisfyLiveRetryCapture: false,
        rejectionCodes: ["synthetic_data_cannot_satisfy_live_acceptance"],
        missingEvidence: ["retry_capture_psp_provider_not_provisioned"],
      };
    }

    // `payment-recovery.port.ts` has no integrated external retry_capture PSP
    // provider in this repo; arbitrary adapter names cannot satisfy the gate.
    return {
      category: "missing_payment_recovery_evidence",
      canSatisfyLiveRetryCapture: false,
      rejectionCodes: [],
      missingEvidence: ["retry_capture_psp_provider_not_provisioned"],
    };
  }

  if (record.providerCaptureRef_sha12 !== null) {
    return {
      category: "rejected_fabricated_retry_capture",
      canSatisfyLiveRetryCapture: false,
      rejectionCodes: [
        "payment_recovery_contradictory_capture_ref",
        "invalid_manual_recovery_receipt",
      ],
      missingEvidence: [],
    };
  }

  if (
    (UNAVAILABLE_PAYMENT_RECOVERY_ADAPTERS as readonly string[]).includes(
      record.providerAdapterName,
    )
  ) {
    if (
      record.resultStatus === "rejected" &&
      record.httpStatus === 409 &&
      record.errorCode === "payment_recovery_provider_not_provisioned" &&
      record.resultingLedgerStatus === "failed" &&
      record.pspContractProvisioned === false
    ) {
      return {
        category: "missing_payment_recovery_evidence",
        canSatisfyLiveRetryCapture: false,
        rejectionCodes: [],
        missingEvidence: ["manual_recovery_provider_not_provisioned"],
      };
    }
    return {
      category: "rejected_fabricated_retry_capture",
      canSatisfyLiveRetryCapture: false,
      rejectionCodes: [
        "unavailable_payment_recovery_adapter_claimed_success",
        "invalid_manual_recovery_receipt",
      ],
      missingEvidence: [],
    };
  }

  if (
    PROVISIONED_MANUAL_PAYMENT_RECOVERY_ADAPTERS.includes(
      record.providerAdapterName as (typeof PROVISIONED_MANUAL_PAYMENT_RECOVERY_ADAPTERS)[number],
    ) &&
    record.pspContractProvisioned === false &&
    record.resultStatus === "accepted" &&
    record.httpStatus === PAYMENT_RECOVERY_POST_SUCCESS_HTTP_STATUS &&
    record.resultingLedgerStatus === "manual_recovery" &&
    record.idempotentReplayVerified &&
    record.errorCode === null &&
    record.providerCaptureRef_sha12 === null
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
  options?: {
    priorPaymentStatus?: PassengerPaymentStatus | null;
    priorProviderCaptureRef_sha12?: string | null;
  },
): RefundClassificationResult {
  if (record === null || record === undefined) {
    return {
      category: "not_recorded",
      canSubstituteForRetryCapture: false,
      canSubstituteForIssuerEligibility: false,
      canSubstituteForErpReconciliation: false,
      rejectionCodes: [],
      missingEvidence: ["refund_record_not_provided"],
    };
  }
  if (!isPlainObject(record)) {
    return {
      category: "rejected_invalid_refund_receipt",
      canSubstituteForRetryCapture: false,
      canSubstituteForIssuerEligibility: false,
      canSubstituteForErpReconciliation: false,
      rejectionCodes: ["invalid_refund_receipt_structure"],
      missingEvidence: [],
    };
  }

  const rejectionCodes: string[] = [];

  if (
    !isValidFullSha(record.candidateSha) ||
    record.candidateSha !== expectedCandidateSha
  ) {
    rejectionCodes.push("cross_version_candidate_sha_mismatch");
  }
  const canonicalOrderId = normalizeCanonicalUuid(record.orderId);
  const canonicalExpectedOrderId = normalizeOrderId(expectedOrderId);
  const expectedNormalizedPaymentId =
    normalizePrefixedUuidKey(expectedPaymentId, "pax-payment:") ??
    expectedPaymentId;
  if (
    canonicalOrderId === null ||
    (canonicalExpectedOrderId !== null &&
      canonicalOrderId !== canonicalExpectedOrderId) ||
    (expectedNormalizedPaymentId !== null &&
      normalizePrefixedUuidKey(record.paymentId, "pax-payment:") !==
        expectedNormalizedPaymentId) ||
    record.paymentId !== `pax-payment:${canonicalOrderId}` ||
    record.refundIdempotencyKey !== `pax:refund:${canonicalOrderId}`
  ) {
    rejectionCodes.push("cross_order_correlation_mismatch");
  }
  if (
    record.controllerEndpoint !==
    "POST /api/passenger-app/platform/rides/:orderId/refund"
  ) {
    rejectionCodes.push("invalid_refund_controller_endpoint");
  }
  if (
    (record.controllerHttpStatus !== null &&
      !isHttpStatus(record.controllerHttpStatus)) ||
    (record.refundReplayHttpStatus !== null &&
      !isHttpStatus(record.refundReplayHttpStatus)) ||
    (record.dbChargeStatusAfterRefund !== null &&
      !VALID_PASSENGER_PAYMENT_STATUSES.has(
        record.dbChargeStatusAfterRefund,
      )) ||
    (record.dbBillingStatusAfterRefund !== null &&
      !VALID_PASSENGER_PAYMENT_STATUSES.has(
        record.dbBillingStatusAfterRefund,
      )) ||
    (record.dbRefundJournalOutcome !== null &&
      record.dbRefundJournalOutcome !== "unknown" &&
      record.dbRefundJournalOutcome !== "completed" &&
      record.dbRefundJournalOutcome !== "failed") ||
    (record.providerRefundRef_sha12 !== null &&
      !isValidDigest12(record.providerRefundRef_sha12)) ||
    (record.errorCode !== null && !isNonEmptyString(record.errorCode))
  ) {
    rejectionCodes.push("invalid_refund_receipt_structure");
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
    (options?.priorPaymentStatus !== undefined &&
      options.priorPaymentStatus !== null &&
      options.priorPaymentStatus !== "captured" &&
      options.priorPaymentStatus !== "refunded") ||
    (options?.priorProviderCaptureRef_sha12 !== undefined &&
      options.priorProviderCaptureRef_sha12 === null)
  ) {
    return {
      category: "rejected_invalid_refund_receipt",
      canSubstituteForRetryCapture: false,
      canSubstituteForIssuerEligibility: false,
      canSubstituteForErpReconciliation: false,
      rejectionCodes: ["refund_target_not_captured"],
      missingEvidence: [],
    };
  }

  if (
    isValidDigest12(record.providerRefundRef_sha12) &&
    isValidDigest12(options?.priorProviderCaptureRef_sha12) &&
    record.providerRefundRef_sha12 === options.priorProviderCaptureRef_sha12
  ) {
    return {
      category: "rejected_invalid_refund_receipt",
      canSubstituteForRetryCapture: false,
      canSubstituteForIssuerEligibility: false,
      canSubstituteForErpReconciliation: false,
      rejectionCodes: [
        "stage_refund_contract_violation",
        "ledger_provider_ref_mismatch",
      ],
      missingEvidence: [],
    };
  }

  if (
    record.classification === "stage_refund_succeeded_via_product_controller"
  ) {
    if (
      record.controllerHttpStatus !== 201 ||
      record.refundReplayHttpStatus !== 201 ||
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

  if (record.classification === "not_attempted") {
    const validNotAttempted =
      record.controllerHttpStatus === null &&
      record.refundReplayHttpStatus === null &&
      record.dbRefundJournalOutcome === null &&
      record.providerRefundRef_sha12 === null &&
      record.errorCode === null &&
      ((record.dbChargeStatusAfterRefund === null &&
        record.dbBillingStatusAfterRefund === null) ||
        (record.dbChargeStatusAfterRefund === "captured" &&
          record.dbBillingStatusAfterRefund === "captured"));
    if (!validNotAttempted) {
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
      category: "stage_refund_unconfirmed_or_unsupported",
      canSubstituteForRetryCapture: false,
      canSubstituteForIssuerEligibility: false,
      canSubstituteForErpReconciliation: false,
      rejectionCodes: [],
      missingEvidence: ["stage_refund_unconfirmed_or_not_attempted"],
    };
  }

  if (
    record.classification !==
    "stage_refund_not_supported_or_unconfirmed_in_stage"
  ) {
    return {
      category: "rejected_invalid_refund_receipt",
      canSubstituteForRetryCapture: false,
      canSubstituteForIssuerEligibility: false,
      canSubstituteForErpReconciliation: false,
      rejectionCodes: ["invalid_refund_classification"],
      missingEvidence: [],
    };
  }

  const unconfirmedViolations: string[] = [];
  if (record.dbChargeStatusAfterRefund !== record.dbBillingStatusAfterRefund) {
    unconfirmedViolations.push("stage_refund_ledger_mismatch");
  }
  const validUnconfirmedTuple =
    (record.controllerHttpStatus === 409 &&
      record.errorCode === "payment_refund_failed" &&
      record.dbRefundJournalOutcome === "failed") ||
    (record.controllerHttpStatus === 503 &&
      record.errorCode === "payment_processing_pending" &&
      record.dbRefundJournalOutcome === "unknown") ||
    (record.controllerHttpStatus === 503 &&
      record.errorCode === "payment_provider_unavailable" &&
      record.dbRefundJournalOutcome === null);
  if (
    record.dbChargeStatusAfterRefund !== "captured" ||
    record.dbBillingStatusAfterRefund !== "captured" ||
    record.providerRefundRef_sha12 !== null ||
    record.refundReplayHttpStatus !== null ||
    !validUnconfirmedTuple
  ) {
    unconfirmedViolations.push("stage_refund_contract_violation");
  }

  if (unconfirmedViolations.length > 0) {
    return {
      category: "rejected_invalid_refund_receipt",
      canSubstituteForRetryCapture: false,
      canSubstituteForIssuerEligibility: false,
      canSubstituteForErpReconciliation: false,
      rejectionCodes: dedupe(unconfirmedViolations),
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
  if (record === null || record === undefined) {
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
  if (!isPlainObject(record)) {
    return {
      category: "rejected_invalid_erp_receipt",
      canSatisfyLiveErpGate: false,
      rejectionCodes: ["invalid_erp_receipt_structure"],
      missingEvidence: ["erp_provider_contract_undefined_in_repo"],
    };
  }

  const rejectionCodes: string[] = [];

  if (
    record.kind !== "missing" &&
    record.kind !== "internal_c074_reconciliation_issue" &&
    record.kind !== "external_erp_receipt"
  ) {
    rejectionCodes.push("invalid_erp_receipt_kind");
  }
  if (
    record.erpContractStatus !== "undefined_in_repo" &&
    record.erpContractStatus !== "contracted_and_verified"
  ) {
    rejectionCodes.push("invalid_erp_contract_status");
  }
  if (
    record.candidateSha !== null &&
    !(record.kind === "missing" && record.candidateSha === undefined) &&
    (!isValidFullSha(record.candidateSha) ||
      record.candidateSha !== expectedCandidateSha)
  ) {
    rejectionCodes.push("cross_version_candidate_sha_mismatch");
  }
  const canonicalExpectedOrderId = normalizeOrderId(expectedOrderId);
  const canonicalRecordOrderId = normalizeOrderId(record.orderId);
  if (
    record.orderId !== null &&
    !(record.kind === "missing" && record.orderId === undefined) &&
    !isNonEmptyString(record.orderId)
  ) {
    rejectionCodes.push("cross_order_correlation_mismatch");
  } else if (
    canonicalExpectedOrderId !== null &&
    canonicalRecordOrderId !== null &&
    canonicalRecordOrderId !== canonicalExpectedOrderId
  ) {
    rejectionCodes.push("cross_order_correlation_mismatch");
  }
  if (
    record.reconciliationReceiptRef_sha12 !== undefined &&
    record.reconciliationReceiptRef_sha12 !== null &&
    !isValidDigest12(record.reconciliationReceiptRef_sha12)
  ) {
    rejectionCodes.push("invalid_erp_receipt_digest");
  }
  if (
    record.ledgerConsistent !== undefined &&
    !isBoolean(record.ledgerConsistent)
  ) {
    rejectionCodes.push("invalid_erp_receipt_structure");
  }

  if (record.kind === "missing") {
    if (rejectionCodes.length > 0) {
      return {
        category: "rejected_invalid_erp_receipt",
        canSatisfyLiveErpGate: false,
        rejectionCodes: dedupe(rejectionCodes),
        missingEvidence: [],
      };
    }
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

  if (record.kind === "internal_c074_reconciliation_issue") {
    if (!isNonEmptyString(record.internalIssueId)) {
      rejectionCodes.push("invalid_internal_reconciliation_issue_id");
    }
    if (
      typeof record.internalIssueType !== "string" ||
      !(RECONCILIATION_ISSUE_TYPES as readonly string[]).includes(
        record.internalIssueType,
      )
    ) {
      rejectionCodes.push("invalid_internal_reconciliation_issue_type");
    }
    if (
      typeof record.internalIssueStatus !== "string" ||
      !(RECONCILIATION_ISSUE_STATUSES as readonly string[]).includes(
        record.internalIssueStatus,
      )
    ) {
      rejectionCodes.push("invalid_internal_reconciliation_issue_status");
    }
    if (
      !isValidFullSha(record.candidateSha) ||
      record.candidateSha !== expectedCandidateSha
    ) {
      rejectionCodes.push("cross_version_candidate_sha_mismatch");
    }
    if (canonicalExpectedOrderId !== null && canonicalRecordOrderId === null) {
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
    return {
      category: "internal_reconciliation_issue_only",
      canSatisfyLiveErpGate: false,
      rejectionCodes: [],
      missingEvidence: [
        "internal_c074_issue_is_not_external_erp_receipt",
        ...(canonicalRecordOrderId === null
          ? ["internal_c074_issue_unlinked_to_order"]
          : []),
        "erp_provider_contract_undefined_in_repo",
      ],
    };
  }

  if (rejectionCodes.length > 0) {
    return {
      category: "rejected_invalid_erp_receipt",
      canSatisfyLiveErpGate: false,
      rejectionCodes: dedupe(rejectionCodes),
      missingEvidence: [],
    };
  }

  if (
    record.isSynthetic === true ||
    (isNonEmptyString(record.erpSystemContractRef) &&
      SYNTHETIC_MARKER_REGEX.test(record.erpSystemContractRef))
  ) {
    return {
      category: "rejected_invalid_erp_receipt",
      canSatisfyLiveErpGate: false,
      rejectionCodes: ["synthetic_data_cannot_satisfy_live_acceptance"],
      missingEvidence: ["erp_provider_contract_undefined_in_repo"],
    };
  }

  // C113 defines no external ERP contract in this repo; self-reported
  // `contracted_and_verified` or contract refs remain missing evidence.
  const missingEvidence: string[] = ["erp_provider_contract_undefined_in_repo"];
  if (
    !isValidFullSha(record.candidateSha) ||
    !isNonEmptyString(record.orderId) ||
    !isNonEmptyString(record.erpSystemContractRef) ||
    !isValidDigest12(record.reconciliationReceiptRef_sha12) ||
    record.ledgerConsistent !== true
  ) {
    missingEvidence.push("erp_reconciliation_receipt_missing");
  }

  return {
    category: "missing_erp_contract_or_receipt",
    canSatisfyLiveErpGate: false,
    rejectionCodes: [],
    missingEvidence: dedupe(missingEvidence),
  };
}

export function evaluateSrLiveFinanceEvidence(
  bundle: SrLiveFinanceEvidenceBundle,
  options: { expectedCandidateSha: string },
): SrLiveFinanceEvaluationReport {
  const expectedCandidateSha = isPlainObject(options)
    ? options.expectedCandidateSha
    : "";
  const leakFindings = scanDeidentifiedPayloadForLeaks(bundle);
  const isSynthetic = detectSyntheticIndicators(bundle);

  const rejectionCodes: string[] = [];
  const missingEvidence: string[] = [
    "external_live_sandbox_authorization_unverified_offline",
    "external_live_run_sha_unverified_offline",
  ];

  const scenarioResults: SrLiveFinanceEvaluationReport["scenarioResults"] = {
    success: { present: false, valid: false, rejectionCodes: [] },
    declined: { present: false, valid: false, rejectionCodes: [] },
    timeout: { present: false, valid: false, rejectionCodes: [] },
    duplicate_callback: { present: false, valid: false, rejectionCodes: [] },
  };

  if (!isPlainObject(bundle)) {
    const emptyGates = {
      authorized_financial_sandbox: buildGate(
        "authorized_financial_sandbox",
        true,
        leakFindings.length > 0,
        ["invalid_bundle_structure"],
        ["missing_sandbox_authorization"],
        false,
      ),
      issuer_eligibility_receipts: buildGate(
        "issuer_eligibility_receipts",
        true,
        leakFindings.length > 0,
        ["invalid_bundle_structure"],
        ["issuer_vendor_contract_undefined_in_repo"],
        false,
      ),
      payment_recovery_reconciliation: buildGate(
        "payment_recovery_reconciliation",
        true,
        leakFindings.length > 0,
        ["invalid_bundle_structure"],
        [
          "payment_recovery_receipt_missing",
          "erp_provider_contract_undefined_in_repo",
        ],
        false,
      ),
      live_candidate_sha: buildGate(
        "live_candidate_sha",
        true,
        leakFindings.length > 0,
        ["invalid_bundle_structure"],
        ["external_live_run_sha_unverified_offline"],
        false,
      ),
    };
    return {
      parentTaskId: SR_LIVE_FINANCE_PARENT_TASK_ID,
      devTaskId: SR_LIVE_FINANCE_DEV_TASK_ID,
      expectedCandidateSha,
      isSynthetic: true,
      offlineCorrelationPassed: false,
      liveAcceptancePassed: false,
      leakFindings,
      rejectionCodes: dedupe([
        "invalid_bundle_structure",
        ...(leakFindings.length > 0 ? ["deidentification_leak_detected"] : []),
        "synthetic_data_cannot_satisfy_live_acceptance",
      ]),
      missingEvidence: dedupe(missingEvidence),
      scenarioResults,
      issuerClassification: classifyIssuerEligibilityEvidence(
        null,
        expectedCandidateSha,
        null,
      ),
      paymentRecoveryClassification: classifyPaymentRecoveryEvidence(
        null,
        expectedCandidateSha,
        null,
        null,
      ),
      refundClassification: classifyRefundEvidence(
        null,
        expectedCandidateSha,
        null,
        null,
      ),
      erpClassification: classifyErpReconciliationEvidence(
        null,
        expectedCandidateSha,
        null,
      ),
      gates: emptyGates,
    };
  }

  if (leakFindings.length > 0) {
    rejectionCodes.push("deidentification_leak_detected");
    if (leakFindings.some((f) => f.kind === "unverified_nested_payload")) {
      missingEvidence.push("unverified_nested_payload_scan_depth_exceeded");
    }
  }
  if (bundle.schema !== SR_LIVE_FINANCE_EVIDENCE_SCHEMA) {
    rejectionCodes.push("invalid_bundle_schema");
  }
  if (bundle.parentTaskId !== SR_LIVE_FINANCE_PARENT_TASK_ID) {
    rejectionCodes.push("invalid_parent_task_id");
  }
  if (
    bundle.evidenceOrigin !== "live_sandbox_run" &&
    bundle.evidenceOrigin !== "synthetic_offline_fixture"
  ) {
    rejectionCodes.push("invalid_evidence_origin");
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

  const scenarios = Array.isArray(bundle.scenarios) ? bundle.scenarios : [];
  let hasInvalidScenarioEntry = !Array.isArray(bundle.scenarios);
  const scenariosMissingEvidence: string[] = [];

  const byOrder = new Map<string, RefundRecordEvidence>();
  const refundProblems: string[] = [];
  const multiple = bundle.refundRecords !== undefined;
  const refundEntries: readonly RefundRecordEvidence[] = multiple
    ? Array.isArray(bundle.refundRecords)
      ? bundle.refundRecords
      : []
    : bundle.refundRecord == null
      ? []
      : [bundle.refundRecord];
  if (
    multiple &&
    (bundle.refundRecord != null ||
      refundEntries.length === 0 ||
      refundEntries.length > SR_LIVE_FINANCE_PAYMENT_SCENARIOS.length)
  ) {
    refundProblems.push("invalid_refund_receipt_structure");
  }
  const providerRefundRefs = new Set<string>();
  for (const record of refundEntries) {
    if (!isPlainObject(record)) {
      refundProblems.push("invalid_refund_receipt_structure");
      continue;
    }
    const order = normalizeOrderId(record.orderId);
    if (!order || byOrder.has(order)) {
      refundProblems.push(
        "cross_order_correlation_mismatch",
        "stage_refund_contract_violation",
      );
      continue;
    }
    const ref = record.providerRefundRef_sha12;
    if (isValidDigest12(ref)) {
      if (providerRefundRefs.has(ref))
        refundProblems.push(
          "ledger_provider_ref_mismatch",
          "stage_refund_contract_violation",
        );
      providerRefundRefs.add(ref);
    }
    byOrder.set(order, record);
  }

  for (const receipt of scenarios) {
    const receiptOrderId =
      isPlainObject(receipt) && isPlainObject(receipt.productOrder)
        ? normalizeOrderId(receipt.productOrder.orderId)
        : null;
    const receiptPaymentId =
      isPlainObject(receipt) && isPlainObject(receipt.productOrder)
        ? normalizePrefixedUuidKey(
            receipt.productOrder.paymentId,
            "pax-payment:",
          )
        : null;
    const bundleRefundRec = receiptOrderId
      ? (byOrder.get(receiptOrderId) ?? null)
      : null;
    const bundleRefundOrderId = bundleRefundRec
      ? normalizeOrderId(bundleRefundRec.orderId)
      : null;
    const bundleRefundPaymentId = bundleRefundRec
      ? normalizePrefixedUuidKey(bundleRefundRec.paymentId, "pax-payment:")
      : null;
    const bundleRefundClass = bundleRefundRec
      ? normalizePaxRefundClassification(bundleRefundRec.classification)
      : null;
    const bundleRefundActive =
      bundleRefundRec !== null &&
      bundleRefundRec.candidateSha === expectedCandidateSha &&
      (bundleRefundClass === "stage_refund_succeeded_via_product_controller" ||
        bundleRefundClass ===
          "stage_refund_not_supported_or_unconfirmed_in_stage");
    const bundleRefundNotAttempted =
      bundleRefundRec !== null &&
      bundleRefundRec.candidateSha === expectedCandidateSha &&
      bundleRefundClass === "not_attempted";
    const bundleRefundPrePsp503 =
      bundleRefundActive &&
      bundleRefundRec !== null &&
      bundleRefundRec.controllerHttpStatus === 503 &&
      bundleRefundRec.errorCode === "payment_provider_unavailable" &&
      (bundleRefundRec.dbRefundJournalOutcome ?? null) === null;
    const bundleRefundConfirmed =
      bundleRefundRec !== null &&
      bundleRefundRec.candidateSha === expectedCandidateSha &&
      bundleRefundClass === "stage_refund_succeeded_via_product_controller" &&
      bundleRefundRec.controllerEndpoint === REFUND_CONTROLLER_ENDPOINT &&
      bundleRefundOrderId !== null &&
      normalizePrefixedUuidKey(
        bundleRefundRec.refundIdempotencyKey,
        "pax:refund:",
      ) === `pax:refund:${bundleRefundOrderId}` &&
      bundleRefundRec.controllerHttpStatus === 201 &&
      bundleRefundRec.refundReplayHttpStatus === 201 &&
      bundleRefundRec.dbChargeStatusAfterRefund === "refunded" &&
      bundleRefundRec.dbBillingStatusAfterRefund === "refunded" &&
      bundleRefundRec.dbRefundJournalOutcome === "completed" &&
      isValidDigest12(bundleRefundRec.providerRefundRef_sha12) &&
      bundleRefundRec.errorCode === null;

    const matchesBundleRefundOrder =
      bundleRefundOrderId !== null &&
      receiptOrderId === bundleRefundOrderId &&
      bundleRefundPaymentId !== null &&
      receiptPaymentId === bundleRefundPaymentId;
    const matchesBundleRefund = bundleRefundActive && matchesBundleRefundOrder;
    const outcome = validatePaymentScenarioReceipt(
      receipt,
      expectedCandidateSha,
      {
        hasSameOrderActiveBundleRefundRecord: matchesBundleRefund,
        hasSameOrderPrePsp503BundleRefundRecord:
          matchesBundleRefund && bundleRefundPrePsp503,
        hasSameOrderNotAttemptedBundleRefundRecord:
          bundleRefundNotAttempted && matchesBundleRefundOrder,
        hasSameOrderConfirmedBundleRefundRecord:
          bundleRefundConfirmed && matchesBundleRefundOrder,
      },
    );
    const scenarioKey =
      isPlainObject(receipt) &&
      typeof receipt.scenario === "string" &&
      (SR_LIVE_FINANCE_PAYMENT_SCENARIOS as readonly string[]).includes(
        receipt.scenario,
      )
        ? (receipt.scenario as SrLiveFinancePaymentScenario)
        : null;

    if (!scenarioKey) {
      hasInvalidScenarioEntry = true;
      rejectionCodes.push(...outcome.rejectionCodes);
      missingEvidence.push(...outcome.missingEvidence);
      scenariosMissingEvidence.push(...outcome.missingEvidence);
      continue;
    }

    const slot = scenarioResults[scenarioKey];
    const scenarioProvenanceRejections: string[] = [];
    if (isPlainObject(receipt) && isPlainObject(bundle.sandboxAuthorization)) {
      const auth = bundle.sandboxAuthorization;
      const parsedAuthRun = isNonEmptyString(auth.runUrl)
        ? parseTraceableRunUrl(auth.runUrl)
        : null;
      const parsedReceiptRun = isNonEmptyString(receipt.runUrl)
        ? parseTraceableRunUrl(receipt.runUrl)
        : null;

      if (
        isNonEmptyString(receipt.runUrl) &&
        isNonEmptyString(auth.runUrl) &&
        receipt.runUrl.trim() !== auth.runUrl.trim()
      ) {
        scenarioProvenanceRejections.push("run_url_run_id_mismatch");
      }
      if (isNonEmptyString(receipt.runId)) {
        const trimmedReceiptRunId = receipt.runId.trim();
        if (
          isNonEmptyString(auth.runId) &&
          trimmedReceiptRunId !== auth.runId.trim()
        ) {
          scenarioProvenanceRejections.push("run_url_run_id_mismatch");
        } else if (
          !isNonEmptyString(receipt.runUrl) &&
          parsedAuthRun !== null &&
          !doesRunIdMatchParsedUrl(parsedAuthRun, trimmedReceiptRunId)
        ) {
          scenarioProvenanceRejections.push("run_url_run_id_mismatch");
        }
      }
      if (isNonEmptyString(receipt.runAttempt)) {
        const trimmedReceiptAttempt = receipt.runAttempt.trim();
        if (
          isNonEmptyString(auth.runAttempt) &&
          trimmedReceiptAttempt !== auth.runAttempt.trim()
        ) {
          scenarioProvenanceRejections.push("run_url_run_attempt_mismatch");
        } else if (
          !isNonEmptyString(receipt.runUrl) &&
          parsedAuthRun !== null &&
          parsedAuthRun.githubActionsRunAttempt !== null &&
          trimmedReceiptAttempt !== parsedAuthRun.githubActionsRunAttempt
        ) {
          scenarioProvenanceRejections.push("run_url_run_attempt_mismatch");
        }
      } else if (
        isNonEmptyString(auth.runAttempt) &&
        parsedReceiptRun !== null &&
        parsedReceiptRun.githubActionsRunAttempt !== null &&
        auth.runAttempt.trim() !== parsedReceiptRun.githubActionsRunAttempt
      ) {
        scenarioProvenanceRejections.push("run_url_run_attempt_mismatch");
      }
    }
    if (slot.present) {
      slot.rejectionCodes = dedupe([
        ...slot.rejectionCodes,
        "duplicate_scenario_entry",
        ...outcome.rejectionCodes,
        ...scenarioProvenanceRejections,
      ]);
      slot.valid = false;
    } else {
      slot.present = true;
      slot.rejectionCodes = dedupe([
        ...outcome.rejectionCodes,
        ...scenarioProvenanceRejections,
      ]);
      slot.valid = outcome.valid && scenarioProvenanceRejections.length === 0;
    }
    rejectionCodes.push(...slot.rejectionCodes);
    missingEvidence.push(...outcome.missingEvidence);
    scenariosMissingEvidence.push(...outcome.missingEvidence);
  }

  for (const scenario of SR_LIVE_FINANCE_PAYMENT_SCENARIOS) {
    if (!scenarioResults[scenario].present) {
      missingEvidence.push(`missing_scenario:${scenario}`);
      rejectionCodes.push("incomplete_payment_scenarios");
    }
  }
  if (scenarios.length === 0) {
    missingEvidence.push("missing_payment_scenarios");
    rejectionCodes.push("incomplete_payment_scenarios");
  }

  const markScenarioViolation = (
    sk: SrLiveFinancePaymentScenario | null,
    code: string,
  ): void => {
    if (!sk) {
      return;
    }
    scenarioResults[sk].valid = false;
    scenarioResults[sk].rejectionCodes = dedupe([
      ...scenarioResults[sk].rejectionCodes,
      code,
    ]);
  };

  interface OwnerRecord {
    passengerId: string | null;
    passengerScenario: SrLiveFinancePaymentScenario | null;
    merchantMemberId_sha12: string | null;
    memberScenario: SrLiveFinancePaymentScenario | null;
  }

  const seenKeys = new Map<
    string,
    { scenarioKey: SrLiveFinancePaymentScenario | null; snapshot: string }
  >();
  const seenPaymentMethodLast4 = new Map<
    string,
    { cardLast4: string; scenarioKey: SrLiveFinancePaymentScenario | null }
  >();
  const seenPaymentMethodOwner = new Map<string, OwnerRecord>();
  const seenKeyOwners = new Map<string, OwnerRecord>();
  const seenPassengerToMember = new Map<
    string,
    {
      memberId: string;
      passengerScenario: SrLiveFinancePaymentScenario | null;
      memberScenario: SrLiveFinancePaymentScenario | null;
    }
  >();
  const seenMemberToPassenger = new Map<
    string,
    {
      passengerId: string;
      passengerScenario: SrLiveFinancePaymentScenario | null;
      memberScenario: SrLiveFinancePaymentScenario | null;
    }
  >();

  const recordAndCheckBijection = (
    passengerId: string,
    passengerScenario: SrLiveFinancePaymentScenario | null,
    memberId: string,
    memberScenario: SrLiveFinancePaymentScenario | null,
  ): void => {
    const existingMember = seenPassengerToMember.get(passengerId);
    if (!existingMember) {
      seenPassengerToMember.set(passengerId, {
        memberId,
        passengerScenario,
        memberScenario,
      });
    } else if (existingMember.memberId !== memberId) {
      rejectionCodes.push("payment_owner_mismatch");
      markScenarioViolation(
        existingMember.passengerScenario,
        "payment_owner_mismatch",
      );
      markScenarioViolation(
        existingMember.memberScenario,
        "payment_owner_mismatch",
      );
      markScenarioViolation(passengerScenario, "payment_owner_mismatch");
      markScenarioViolation(memberScenario, "payment_owner_mismatch");
    }

    const existingPassenger = seenMemberToPassenger.get(memberId);
    if (!existingPassenger) {
      seenMemberToPassenger.set(memberId, {
        passengerId,
        passengerScenario,
        memberScenario,
      });
    } else if (existingPassenger.passengerId !== passengerId) {
      rejectionCodes.push("payment_owner_mismatch");
      markScenarioViolation(
        existingPassenger.passengerScenario,
        "payment_owner_mismatch",
      );
      markScenarioViolation(
        existingPassenger.memberScenario,
        "payment_owner_mismatch",
      );
      markScenarioViolation(passengerScenario, "payment_owner_mismatch");
      markScenarioViolation(memberScenario, "payment_owner_mismatch");
    }
  };

  const recordAndCheckOwner = (
    map: Map<string, OwnerRecord>,
    mapKey: string,
    passengerId: string | null,
    memberId: string | null,
    currentScenario: SrLiveFinancePaymentScenario | null,
  ): void => {
    const existing = map.get(mapKey);
    if (!existing) {
      if (passengerId !== null || memberId !== null) {
        const created: OwnerRecord = {
          passengerId,
          passengerScenario: passengerId !== null ? currentScenario : null,
          merchantMemberId_sha12: memberId,
          memberScenario: memberId !== null ? currentScenario : null,
        };
        map.set(mapKey, created);
        if (
          created.passengerId !== null &&
          created.merchantMemberId_sha12 !== null
        ) {
          recordAndCheckBijection(
            created.passengerId,
            created.passengerScenario,
            created.merchantMemberId_sha12,
            created.memberScenario,
          );
        }
      }
      return;
    }
    if (passengerId !== null) {
      if (existing.passengerId === null) {
        existing.passengerId = passengerId;
        existing.passengerScenario = currentScenario;
      } else if (existing.passengerId !== passengerId) {
        rejectionCodes.push("payment_owner_mismatch");
        markScenarioViolation(
          existing.passengerScenario,
          "payment_owner_mismatch",
        );
        markScenarioViolation(currentScenario, "payment_owner_mismatch");
      }
    }
    if (memberId !== null) {
      if (existing.merchantMemberId_sha12 === null) {
        existing.merchantMemberId_sha12 = memberId;
        existing.memberScenario = currentScenario;
      } else if (existing.merchantMemberId_sha12 !== memberId) {
        rejectionCodes.push("payment_owner_mismatch");
        markScenarioViolation(
          existing.memberScenario,
          "payment_owner_mismatch",
        );
        markScenarioViolation(currentScenario, "payment_owner_mismatch");
      }
    }
    if (
      existing.passengerId !== null &&
      existing.merchantMemberId_sha12 !== null
    ) {
      recordAndCheckBijection(
        existing.passengerId,
        existing.passengerScenario,
        existing.merchantMemberId_sha12,
        existing.memberScenario,
      );
    }
  };
  const seenCaptureRefs = new Map<
    string,
    {
      scenarioKey: SrLiveFinancePaymentScenario | null;
      orderId: string | null;
      merchantTradeNo: string | null;
      snapshot: string;
    }
  >();
  const seenPaymentMethodBindCard = new Map<
    string,
    {
      bindCardId_sha12: string;
      scenarioKey: SrLiveFinancePaymentScenario | null;
    }
  >();
  const seenKeyRefunds = new Map<
    string,
    {
      scenarioKey: SrLiveFinancePaymentScenario | null;
      fact: ExtractedRefundFact;
    }
  >();
  const seenRefundRefs = new Map<
    string,
    {
      orderId: string | null;
      scenarioKeys: SrLiveFinancePaymentScenario[];
    }
  >();
  const seenOrderRefundRefs = new Map<
    string,
    {
      refSha12: string;
      scenarioKeys: SrLiveFinancePaymentScenario[];
    }
  >();
  const seenBindingMtns = new Map<string, Set<SrLiveFinancePaymentScenario>>();
  const seenBindingTradeNos = new Map<
    string,
    Set<SrLiveFinancePaymentScenario>
  >();
  const seenCaptureMtns = new Map<string, Set<SrLiveFinancePaymentScenario>>();
  const seenCaptureTradeNos = new Map<
    string,
    {
      orderId: string | null;
      scenarioKeys: SrLiveFinancePaymentScenario[];
    }
  >();
  const addScenarioDigest = (
    map: Map<string, Set<SrLiveFinancePaymentScenario>>,
    digest: string,
    sk: SrLiveFinancePaymentScenario | null,
  ): void => {
    let set = map.get(digest);
    if (!set) {
      set = new Set();
      map.set(digest, set);
    }
    if (sk) {
      set.add(sk);
    }
  };
  for (const [orderId, record] of byOrder) {
    if (!isValidDigest12(record.providerRefundRef_sha12)) continue;
    seenRefundRefs.set(record.providerRefundRef_sha12, {
      orderId,
      scenarioKeys: [],
    });
    seenOrderRefundRefs.set(orderId, {
      refSha12: record.providerRefundRef_sha12,
      scenarioKeys: [],
    });
  }
  for (const receipt of scenarios) {
    if (
      !isPlainObject(receipt) ||
      !isPlainObject(receipt.productOrder) ||
      !isPlainObject(receipt.paymentOutcome) ||
      !isPlainObject(receipt.dualLedger) ||
      !isPlainObject(receipt.dualLedger.chargeRecord) ||
      !isPlainObject(receipt.dualLedger.billingPayment)
    ) {
      continue;
    }
    const scenarioKey =
      typeof receipt.scenario === "string" &&
      (SR_LIVE_FINANCE_PAYMENT_SCENARIOS as readonly string[]).includes(
        receipt.scenario,
      )
        ? (receipt.scenario as SrLiveFinancePaymentScenario)
        : null;
    const orderId = normalizeOrderId(receipt.productOrder.orderId);
    const paymentId = normalizePrefixedUuidKey(
      receipt.productOrder.paymentId,
      "pax-payment:",
    );
    const captureKey = normalizePrefixedUuidKey(
      receipt.productOrder.captureIdempotencyKey,
      "pax:capture:",
    );
    const ledgerKey = normalizePrefixedUuidKey(
      receipt.dualLedger.chargeRecord.idempotencyKey,
      "pax:capture:",
    );
    const normalizedPaymentMethodId = normalizeOrderId(
      receipt.productOrder.paymentMethodId,
    );
    const cardLast4 = isNonEmptyString(receipt.productOrder.cardLast4)
      ? receipt.productOrder.cardLast4.trim()
      : null;
    const merchantTradeNo = isNonEmptyString(
      receipt.paymentOutcome.merchantTradeNo_sha12,
    )
      ? receipt.paymentOutcome.merchantTradeNo_sha12
      : null;

    if (normalizedPaymentMethodId && cardLast4 && /^\d{4}$/.test(cardLast4)) {
      const existingMethod = seenPaymentMethodLast4.get(
        normalizedPaymentMethodId,
      );
      if (!existingMethod) {
        seenPaymentMethodLast4.set(normalizedPaymentMethodId, {
          cardLast4,
          scenarioKey,
        });
      } else if (existingMethod.cardLast4 !== cardLast4) {
        rejectionCodes.push("payment_method_card_last4_mismatch");
        if (existingMethod.scenarioKey) {
          scenarioResults[existingMethod.scenarioKey].valid = false;
          scenarioResults[existingMethod.scenarioKey].rejectionCodes = dedupe([
            ...scenarioResults[existingMethod.scenarioKey].rejectionCodes,
            "payment_method_card_last4_mismatch",
          ]);
        }
        if (scenarioKey) {
          scenarioResults[scenarioKey].valid = false;
          scenarioResults[scenarioKey].rejectionCodes = dedupe([
            ...scenarioResults[scenarioKey].rejectionCodes,
            "payment_method_card_last4_mismatch",
          ]);
        }
      }
    }

    const receiptBindCardIds = extractReceiptBindCardIdDigests(receipt);
    if (receiptBindCardIds.length > 1) {
      rejectionCodes.push("payment_method_bind_card_mismatch");
      markScenarioViolation(scenarioKey, "payment_method_bind_card_mismatch");
    }
    if (normalizedPaymentMethodId && receiptBindCardIds.length > 0) {
      const existingBind = seenPaymentMethodBindCard.get(
        normalizedPaymentMethodId,
      );
      const currentBind = receiptBindCardIds[0]!;
      if (!existingBind) {
        seenPaymentMethodBindCard.set(normalizedPaymentMethodId, {
          bindCardId_sha12: currentBind,
          scenarioKey,
        });
      } else if (existingBind.bindCardId_sha12 !== currentBind) {
        rejectionCodes.push("payment_method_bind_card_mismatch");
        markScenarioViolation(
          existingBind.scenarioKey,
          "payment_method_bind_card_mismatch",
        );
        markScenarioViolation(scenarioKey, "payment_method_bind_card_mismatch");
      }
    }

    const keys: string[] = [];
    if (orderId) keys.push(`order:${orderId}`);
    if (paymentId) keys.push(`payment:${paymentId}`);
    if (captureKey) keys.push(`captureKey:${captureKey}`);
    if (ledgerKey) keys.push(`ledgerKey:${ledgerKey}`);
    if (merchantTradeNo) keys.push(`mtn:${merchantTradeNo}`);

    const receiptPassengerId =
      isPlainObject(receipt.environment) &&
      isNonEmptyString(receipt.environment.passengerId)
        ? receipt.environment.passengerId.trim()
        : null;
    const envMemberId =
      isPlainObject(receipt.environment) &&
      isValidDigest12(receipt.environment.merchantMemberId_sha12)
        ? receipt.environment.merchantMemberId_sha12
        : null;
    const step06MemberId = extractStep06MemberIdDigest(receipt);
    const callMemberIds = extractCallsMemberIdDigests(receipt);
    const distinctMemberIds = dedupe(
      [envMemberId, step06MemberId, ...callMemberIds].filter(
        (m): m is string => m !== null,
      ),
    );
    if (distinctMemberIds.length > 1) {
      rejectionCodes.push("payment_owner_mismatch");
      markScenarioViolation(scenarioKey, "payment_owner_mismatch");
    }
    const receiptMemberId = distinctMemberIds[0] ?? null;

    if (receiptPassengerId !== null && receiptMemberId !== null) {
      recordAndCheckBijection(
        receiptPassengerId,
        scenarioKey,
        receiptMemberId,
        scenarioKey,
      );
    }

    if (normalizedPaymentMethodId) {
      recordAndCheckOwner(
        seenPaymentMethodOwner,
        normalizedPaymentMethodId,
        receiptPassengerId,
        receiptMemberId,
        scenarioKey,
      );
    }
    for (const key of keys) {
      recordAndCheckOwner(
        seenKeyOwners,
        key,
        receiptPassengerId,
        receiptMemberId,
        scenarioKey,
      );
    }

    const snapshot = JSON.stringify({
      orderId,
      paymentId,
      captureKey,
      ledgerKey,
      paymentMethodId: normalizedPaymentMethodId,
      cardLast4,
      amountMinor: receipt.productOrder.amountMinor ?? null,
      currency: receipt.productOrder.currency ?? null,
      outcomeStatus: receipt.paymentOutcome.status ?? null,
      chargeStatus: receipt.dualLedger.chargeRecord.status ?? null,
      billingStatus: receipt.dualLedger.billingPayment.status ?? null,
      idempotencyOutcome:
        receipt.dualLedger.chargeRecord.idempotencyOutcome ?? null,
      outcomeCaptureRef:
        receipt.paymentOutcome.providerCaptureRef_sha12 ?? null,
      chargeCaptureRef:
        receipt.dualLedger.chargeRecord.providerCaptureRef_sha12 ?? null,
      billingPaymentRef:
        receipt.dualLedger.billingPayment.providerPaymentRef_sha12 ?? null,
      merchantTradeNo,
      tradeNo: receipt.paymentOutcome.tradeNo_sha12 ?? null,
      attemptCount: receipt.paymentOutcome.attemptCount ?? null,
      readbackCount: receipt.paymentOutcome.readbackCount ?? null,
      nextOperation: receipt.paymentOutcome.nextOperation ?? null,
      errorCode: receipt.paymentOutcome.errorCode ?? null,
    });

    for (const key of keys) {
      const existing = seenKeys.get(key);
      if (!existing) {
        seenKeys.set(key, { scenarioKey, snapshot });
        continue;
      }
      if (existing.snapshot !== snapshot) {
        rejectionCodes.push("conflicting_terminal_state_for_same_key");
        if (existing.scenarioKey) {
          scenarioResults[existing.scenarioKey].valid = false;
          scenarioResults[existing.scenarioKey].rejectionCodes = dedupe([
            ...scenarioResults[existing.scenarioKey].rejectionCodes,
            "conflicting_terminal_state_for_same_key",
          ]);
        }
        if (scenarioKey) {
          scenarioResults[scenarioKey].valid = false;
          scenarioResults[scenarioKey].rejectionCodes = dedupe([
            ...scenarioResults[scenarioKey].rejectionCodes,
            "conflicting_terminal_state_for_same_key",
          ]);
        }
      }
    }

    const rawReceiptOrder = receipt.productOrder as unknown as Record<
      string,
      unknown
    >;
    const captureRefs = dedupe(
      [
        receipt.paymentOutcome.providerCaptureRef_sha12,
        receipt.dualLedger.chargeRecord.providerCaptureRef_sha12,
        receipt.dualLedger.billingPayment.providerPaymentRef_sha12,
        rawReceiptOrder.providerCaptureRef_sha12,
        ...(Array.isArray(receipt.steps)
          ? receipt.steps
              .filter(
                (s) =>
                  isPlainObject(s) &&
                  typeof s.name === "string" &&
                  s.name.trim() === "08_capture_with_card_id" &&
                  isPlainObject(s.outcome),
              )
              .map(
                (s) =>
                  (s.outcome as Record<string, unknown>)
                    .providerCaptureRef_sha12,
              )
          : []),
      ].filter((ref): ref is string => isValidDigest12(ref)),
    );
    for (const ref of captureRefs) {
      const existingRef = seenCaptureRefs.get(ref);
      if (!existingRef) {
        seenCaptureRefs.set(ref, {
          scenarioKey,
          orderId,
          merchantTradeNo,
          snapshot,
        });
        continue;
      }
      if (
        existingRef.orderId !== orderId ||
        existingRef.merchantTradeNo !== merchantTradeNo
      ) {
        rejectionCodes.push("cross_order_capture_ref_reuse");
        if (existingRef.scenarioKey) {
          scenarioResults[existingRef.scenarioKey].valid = false;
          scenarioResults[existingRef.scenarioKey].rejectionCodes = dedupe([
            ...scenarioResults[existingRef.scenarioKey].rejectionCodes,
            "cross_order_capture_ref_reuse",
          ]);
        }
        if (scenarioKey) {
          scenarioResults[scenarioKey].valid = false;
          scenarioResults[scenarioKey].rejectionCodes = dedupe([
            ...scenarioResults[scenarioKey].rejectionCodes,
            "cross_order_capture_ref_reuse",
          ]);
        }
      } else if (existingRef.snapshot !== snapshot) {
        rejectionCodes.push("conflicting_terminal_state_for_same_key");
        if (existingRef.scenarioKey) {
          scenarioResults[existingRef.scenarioKey].valid = false;
          scenarioResults[existingRef.scenarioKey].rejectionCodes = dedupe([
            ...scenarioResults[existingRef.scenarioKey].rejectionCodes,
            "conflicting_terminal_state_for_same_key",
          ]);
        }
        if (scenarioKey) {
          scenarioResults[scenarioKey].valid = false;
          scenarioResults[scenarioKey].rejectionCodes = dedupe([
            ...scenarioResults[scenarioKey].rejectionCodes,
            "conflicting_terminal_state_for_same_key",
          ]);
        }
      }
    }

    const refundFact = extractReceiptRefundFact(receipt);
    if (refundFact !== null) {
      for (const key of keys) {
        const existingRefund = seenKeyRefunds.get(key);
        if (!existingRefund) {
          seenKeyRefunds.set(key, { scenarioKey, fact: refundFact });
          continue;
        }
        if (refundFactsConflict(existingRefund.fact, refundFact)) {
          rejectionCodes.push("conflicting_terminal_state_for_same_key");
          rejectionCodes.push("pax_source_refund_mismatch");
          markScenarioViolation(
            existingRefund.scenarioKey,
            "conflicting_terminal_state_for_same_key",
          );
          markScenarioViolation(
            existingRefund.scenarioKey,
            "pax_source_refund_mismatch",
          );
          markScenarioViolation(
            scenarioKey,
            "conflicting_terminal_state_for_same_key",
          );
          markScenarioViolation(scenarioKey, "pax_source_refund_mismatch");
        }
      }
    }
    const receiptRefundRefs = extractReceiptRefundRefDigests(receipt);
    for (const refSha12 of receiptRefundRefs) {
      const existingRefundRef = seenRefundRefs.get(refSha12);
      if (!existingRefundRef) {
        seenRefundRefs.set(refSha12, {
          orderId,
          scenarioKeys: scenarioKey ? [scenarioKey] : [],
        });
      } else if (
        existingRefundRef.orderId === null ||
        orderId === null ||
        existingRefundRef.orderId !== orderId
      ) {
        rejectionCodes.push("cross_order_correlation_mismatch");
        rejectionCodes.push("pax_source_refund_mismatch");
        for (const existingSk of existingRefundRef.scenarioKeys) {
          markScenarioViolation(existingSk, "cross_order_correlation_mismatch");
          markScenarioViolation(existingSk, "pax_source_refund_mismatch");
        }
        markScenarioViolation(scenarioKey, "cross_order_correlation_mismatch");
        markScenarioViolation(scenarioKey, "pax_source_refund_mismatch");
      } else if (
        scenarioKey &&
        !existingRefundRef.scenarioKeys.includes(scenarioKey)
      ) {
        existingRefundRef.scenarioKeys.push(scenarioKey);
      }

      if (orderId !== null) {
        const existingOrderRefundRef = seenOrderRefundRefs.get(orderId);
        if (!existingOrderRefundRef) {
          seenOrderRefundRefs.set(orderId, {
            refSha12,
            scenarioKeys: scenarioKey ? [scenarioKey] : [],
          });
        } else if (existingOrderRefundRef.refSha12 !== refSha12) {
          rejectionCodes.push("conflicting_terminal_state_for_same_key");
          rejectionCodes.push("pax_source_refund_mismatch");
          rejectionCodes.push("ledger_provider_ref_mismatch");
          for (const existingSk of existingOrderRefundRef.scenarioKeys) {
            markScenarioViolation(
              existingSk,
              "conflicting_terminal_state_for_same_key",
            );
            markScenarioViolation(existingSk, "pax_source_refund_mismatch");
            markScenarioViolation(existingSk, "ledger_provider_ref_mismatch");
          }
          markScenarioViolation(
            scenarioKey,
            "conflicting_terminal_state_for_same_key",
          );
          markScenarioViolation(scenarioKey, "pax_source_refund_mismatch");
          markScenarioViolation(scenarioKey, "ledger_provider_ref_mismatch");
        } else if (
          scenarioKey &&
          !existingOrderRefundRef.scenarioKeys.includes(scenarioKey)
        ) {
          existingOrderRefundRef.scenarioKeys.push(scenarioKey);
        }
      }
    }
    const receiptBindDigests = extractReceiptBindingTradeDigests(receipt);
    for (const mtn of receiptBindDigests.merchantTradeNos) {
      addScenarioDigest(seenBindingMtns, mtn, scenarioKey);
    }
    for (const tn of receiptBindDigests.tradeNos) {
      addScenarioDigest(seenBindingTradeNos, tn, scenarioKey);
    }
    const receiptCapDigests = extractReceiptCaptureReadbackTradeDigests(
      receipt,
      orderId,
    );
    for (const mtn of receiptCapDigests.merchantTradeNos) {
      addScenarioDigest(seenCaptureMtns, mtn, scenarioKey);
    }
    for (const tn of receiptCapDigests.tradeNos) {
      const existingCapTn = seenCaptureTradeNos.get(tn);
      if (!existingCapTn) {
        seenCaptureTradeNos.set(tn, {
          orderId,
          scenarioKeys: scenarioKey ? [scenarioKey] : [],
        });
      } else {
        if (
          existingCapTn.orderId === null ||
          orderId === null ||
          existingCapTn.orderId !== orderId
        ) {
          rejectionCodes.push("cross_order_correlation_mismatch");
          rejectionCodes.push("missing_or_invalid_trade_no_digest");
          for (const existingSk of existingCapTn.scenarioKeys) {
            markScenarioViolation(
              existingSk,
              "cross_order_correlation_mismatch",
            );
            markScenarioViolation(
              existingSk,
              "missing_or_invalid_trade_no_digest",
            );
          }
          markScenarioViolation(
            scenarioKey,
            "cross_order_correlation_mismatch",
          );
          markScenarioViolation(
            scenarioKey,
            "missing_or_invalid_trade_no_digest",
          );
        }
        if (scenarioKey && !existingCapTn.scenarioKeys.includes(scenarioKey)) {
          existingCapTn.scenarioKeys.push(scenarioKey);
        }
      }
    }
  }

  for (const [mtn, bindScenarios] of seenBindingMtns.entries()) {
    const capScenarios = seenCaptureMtns.get(mtn);
    if (!capScenarios) {
      continue;
    }
    rejectionCodes.push("merchant_trade_no_correlation_mismatch");
    rejectionCodes.push("cross_order_correlation_mismatch");
    for (const sk of [...bindScenarios, ...capScenarios]) {
      markScenarioViolation(sk, "merchant_trade_no_correlation_mismatch");
      markScenarioViolation(sk, "cross_order_correlation_mismatch");
    }
  }

  for (const [tn, bindScenarios] of seenBindingTradeNos.entries()) {
    const capEntry = seenCaptureTradeNos.get(tn);
    if (!capEntry) {
      continue;
    }
    rejectionCodes.push("missing_or_invalid_trade_no_digest");
    rejectionCodes.push("cross_order_correlation_mismatch");
    for (const sk of [...bindScenarios, ...capEntry.scenarioKeys]) {
      markScenarioViolation(sk, "missing_or_invalid_trade_no_digest");
      markScenarioViolation(sk, "cross_order_correlation_mismatch");
    }
  }

  for (const [refundRef, refundEntry] of seenRefundRefs.entries()) {
    const matchedCapture = seenCaptureRefs.get(refundRef);
    if (!matchedCapture) {
      continue;
    }
    rejectionCodes.push("ledger_provider_ref_mismatch");
    rejectionCodes.push("pax_source_refund_mismatch");
    const crossOrderCollision =
      matchedCapture.orderId !== null &&
      refundEntry.orderId !== null &&
      matchedCapture.orderId !== refundEntry.orderId;
    if (crossOrderCollision) {
      rejectionCodes.push("cross_order_correlation_mismatch");
    }
    markScenarioViolation(
      matchedCapture.scenarioKey,
      "ledger_provider_ref_mismatch",
    );
    markScenarioViolation(
      matchedCapture.scenarioKey,
      "pax_source_refund_mismatch",
    );
    for (const sk of refundEntry.scenarioKeys) {
      markScenarioViolation(sk, "ledger_provider_ref_mismatch");
      markScenarioViolation(sk, "pax_source_refund_mismatch");
      if (crossOrderCollision) {
        markScenarioViolation(sk, "cross_order_correlation_mismatch");
      }
    }
  }

  const anchorReceipt =
    scenarios.find((s) => isPlainObject(s) && s.scenario === "success") ??
    scenarios[0] ??
    null;
  const primaryOrderId =
    isPlainObject(anchorReceipt) && isPlainObject(anchorReceipt.productOrder)
      ? normalizeOrderId(anchorReceipt.productOrder.orderId)
      : null;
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

  const requestedRecoveryOrderId = isPlainObject(bundle.paymentRecovery)
    ? normalizeOrderId(bundle.paymentRecovery.orderId)
    : null;
  const matchedRecoveryScenario = requestedRecoveryOrderId
    ? (scenarios.find(
        (s) =>
          isPlainObject(s) &&
          isPlainObject(s.productOrder) &&
          normalizeOrderId(s.productOrder.orderId) === requestedRecoveryOrderId,
      ) ?? null)
    : null;
  const recoveryTargetOrderId =
    matchedRecoveryScenario &&
    isPlainObject(matchedRecoveryScenario.productOrder)
      ? normalizeOrderId(matchedRecoveryScenario.productOrder.orderId)
      : (primaryOrderId ?? "__no_matching_scenario__");
  const recoveryTargetPaymentId =
    matchedRecoveryScenario &&
    isPlainObject(matchedRecoveryScenario.productOrder)
      ? (normalizePrefixedUuidKey(
          matchedRecoveryScenario.productOrder.paymentId,
          "pax-payment:",
        ) ?? matchedRecoveryScenario.productOrder.paymentId)
      : (primaryPaymentId ?? "__no_matching_scenario__");
  const recoveryOptions =
    matchedRecoveryScenario &&
    isPlainObject(matchedRecoveryScenario.dualLedger) &&
    isPlainObject(matchedRecoveryScenario.dualLedger.chargeRecord)
      ? {
          priorPaymentStatus:
            matchedRecoveryScenario.dualLedger.chargeRecord.status,
          priorProviderCaptureRef_sha12:
            matchedRecoveryScenario.dualLedger.chargeRecord
              .providerCaptureRef_sha12,
        }
      : undefined;

  let paymentRecoveryClassification = classifyPaymentRecoveryEvidence(
    bundle.paymentRecovery,
    expectedCandidateSha,
    recoveryTargetOrderId,
    recoveryTargetPaymentId,
    recoveryOptions,
  );
  if (
    isPlainObject(bundle.paymentRecovery) &&
    isValidDigest12(bundle.paymentRecovery.providerCaptureRef_sha12)
  ) {
    const recoveryCapRef = bundle.paymentRecovery.providerCaptureRef_sha12;
    const recoveryOrderId = normalizeOrderId(bundle.paymentRecovery.orderId);
    const recoverySk =
      matchedRecoveryScenario &&
      typeof matchedRecoveryScenario.scenario === "string" &&
      (SR_LIVE_FINANCE_PAYMENT_SCENARIOS as readonly string[]).includes(
        matchedRecoveryScenario.scenario,
      )
        ? (matchedRecoveryScenario.scenario as SrLiveFinancePaymentScenario)
        : null;
    const collidedCapture = seenCaptureRefs.get(recoveryCapRef);
    const collidedRefund = seenRefundRefs.get(recoveryCapRef);
    if (collidedCapture || collidedRefund) {
      const extraRejectionCodes: string[] = [
        "payment_recovery_contradictory_capture_ref",
        "ledger_provider_ref_mismatch",
      ];
      if (collidedCapture) {
        if (
          collidedCapture.orderId === null ||
          recoveryOrderId === null ||
          collidedCapture.orderId !== recoveryOrderId
        ) {
          extraRejectionCodes.push("cross_order_capture_ref_reuse");
        }
        markScenarioViolation(
          collidedCapture.scenarioKey,
          "ledger_provider_ref_mismatch",
        );
        if (
          collidedCapture.orderId === null ||
          recoveryOrderId === null ||
          collidedCapture.orderId !== recoveryOrderId
        ) {
          markScenarioViolation(
            collidedCapture.scenarioKey,
            "cross_order_capture_ref_reuse",
          );
          markScenarioViolation(recoverySk, "cross_order_capture_ref_reuse");
        }
      }
      if (collidedRefund) {
        extraRejectionCodes.push("pax_source_refund_mismatch");
        const crossOrderRefundCollision =
          collidedRefund.orderId === null ||
          recoveryOrderId === null ||
          collidedRefund.orderId !== recoveryOrderId;
        if (crossOrderRefundCollision) {
          extraRejectionCodes.push("cross_order_correlation_mismatch");
        }
        for (const sk of collidedRefund.scenarioKeys) {
          markScenarioViolation(sk, "ledger_provider_ref_mismatch");
          markScenarioViolation(sk, "pax_source_refund_mismatch");
          if (crossOrderRefundCollision) {
            markScenarioViolation(sk, "cross_order_correlation_mismatch");
          }
        }
        if (crossOrderRefundCollision) {
          markScenarioViolation(recoverySk, "cross_order_correlation_mismatch");
        }
      }
      markScenarioViolation(recoverySk, "ledger_provider_ref_mismatch");
      paymentRecoveryClassification = {
        category: "rejected_fabricated_retry_capture",
        canSatisfyLiveRetryCapture: false,
        rejectionCodes: dedupe([
          ...paymentRecoveryClassification.rejectionCodes,
          ...extraRejectionCodes,
        ]),
        missingEvidence: paymentRecoveryClassification.missingEvidence,
      };
    }
    if (
      bundle.paymentRecovery.action === "retry_capture" &&
      !seenCaptureRefs.has(recoveryCapRef)
    ) {
      seenCaptureRefs.set(recoveryCapRef, {
        scenarioKey: recoverySk,
        orderId: recoveryOrderId,
        merchantTradeNo: null,
        snapshot: "",
      });
    }
  }
  rejectionCodes.push(...paymentRecoveryClassification.rejectionCodes);
  missingEvidence.push(...paymentRecoveryClassification.missingEvidence);

  const refundResults = new Map<string, RefundClassificationResult>();
  for (const [requestedRefundOrderId, record] of byOrder) {
    const matchedRefundScenario = requestedRefundOrderId
      ? (scenarios.find(
          (s) =>
            isPlainObject(s) &&
            isPlainObject(s.productOrder) &&
            normalizeOrderId(s.productOrder.orderId) === requestedRefundOrderId,
        ) ?? null)
      : null;
    if (!matchedRefundScenario)
      refundProblems.push("cross_order_correlation_mismatch");
    const refundTargetOrderId =
      matchedRefundScenario && isPlainObject(matchedRefundScenario.productOrder)
        ? normalizeOrderId(matchedRefundScenario.productOrder.orderId)
        : (primaryOrderId ?? "__no_matching_scenario__");
    const refundTargetPaymentId =
      matchedRefundScenario && isPlainObject(matchedRefundScenario.productOrder)
        ? (normalizePrefixedUuidKey(
            matchedRefundScenario.productOrder.paymentId,
            "pax-payment:",
          ) ?? matchedRefundScenario.productOrder.paymentId)
        : (primaryPaymentId ?? "__no_matching_scenario__");
    const refundOptions =
      matchedRefundScenario &&
      isPlainObject(matchedRefundScenario.dualLedger) &&
      isPlainObject(matchedRefundScenario.dualLedger.chargeRecord)
        ? {
            priorPaymentStatus:
              matchedRefundScenario.dualLedger.chargeRecord.status,
            priorProviderCaptureRef_sha12:
              matchedRefundScenario.dualLedger.chargeRecord
                .providerCaptureRef_sha12,
          }
        : undefined;

    let refundClassification = classifyRefundEvidence(
      record,
      expectedCandidateSha,
      refundTargetOrderId,
      refundTargetPaymentId,
      refundOptions,
    );
    if (
      isPlainObject(record) &&
      isValidDigest12(record.providerRefundRef_sha12) &&
      seenCaptureRefs.has(record.providerRefundRef_sha12)
    ) {
      refundClassification = {
        category: "rejected_invalid_refund_receipt",
        canSubstituteForRetryCapture: false,
        canSubstituteForIssuerEligibility: false,
        canSubstituteForErpReconciliation: false,
        rejectionCodes: dedupe([
          ...refundClassification.rejectionCodes,
          "stage_refund_contract_violation",
          "ledger_provider_ref_mismatch",
          "pax_source_refund_mismatch",
        ]),
        missingEvidence: [],
      };
      if (
        matchedRefundScenario &&
        typeof matchedRefundScenario.scenario === "string"
      ) {
        const mSk = (
          SR_LIVE_FINANCE_PAYMENT_SCENARIOS as readonly string[]
        ).includes(matchedRefundScenario.scenario)
          ? (matchedRefundScenario.scenario as SrLiveFinancePaymentScenario)
          : null;
        markScenarioViolation(mSk, "ledger_provider_ref_mismatch");
        markScenarioViolation(mSk, "pax_source_refund_mismatch");
      }
    }
    refundResults.set(requestedRefundOrderId, refundClassification);
  }
  for (const receipt of scenarios) {
    if (
      !isPlainObject(receipt) ||
      !isPlainObject(receipt.productOrder) ||
      !isPlainObject(receipt.dualLedger) ||
      !isPlainObject(receipt.dualLedger.chargeRecord) ||
      !isPlainObject(receipt.dualLedger.billingPayment)
    ) {
      continue;
    }
    const sk =
      typeof receipt.scenario === "string" &&
      (SR_LIVE_FINANCE_PAYMENT_SCENARIOS as readonly string[]).includes(
        receipt.scenario,
      )
        ? (receipt.scenario as SrLiveFinancePaymentScenario)
        : null;
    const receiptOrderId = normalizeOrderId(receipt.productOrder.orderId);

    const refundRec = receiptOrderId ? byOrder.get(receiptOrderId) : undefined;
    const result = receiptOrderId
      ? refundResults.get(receiptOrderId)
      : undefined;
    const confirmed =
      result?.category === "stage_refund_receipt_recorded" &&
      refundRec !== undefined &&
      normalizePrefixedUuidKey(refundRec.paymentId, "pax-payment:") !== null &&
      normalizePrefixedUuidKey(refundRec.paymentId, "pax-payment:") ===
        normalizePrefixedUuidKey(
          receipt.productOrder.paymentId,
          "pax-payment:",
        );

    if (
      receipt.dualLedger.chargeRecord.status === "refunded" ||
      receipt.dualLedger.billingPayment.status === "refunded"
    ) {
      if (
        receipt.dualLedger.chargeRecord.status !== "refunded" ||
        receipt.dualLedger.billingPayment.status !== "refunded"
      ) {
        rejectionCodes.push("stage_refund_ledger_mismatch");
        markScenarioViolation(sk, "stage_refund_ledger_mismatch");
      }
      if (!confirmed) {
        rejectionCodes.push("refunded_ledger_missing_refund_receipt");
        markScenarioViolation(sk, "refunded_ledger_missing_refund_receipt");
      }
    }

    if (
      isPlainObject(receipt.refund) &&
      normalizePaxRefundClassification(receipt.refund.classification) ===
        "stage_refund_succeeded_via_product_controller"
    ) {
      const hasPassingStep09 =
        Array.isArray(receipt.steps) &&
        receipt.steps.some(
          (step) =>
            isPlainObject(step) &&
            typeof step.name === "string" &&
            step.name.trim() === "09_refund_attempt" &&
            step.status === "passed",
        );
      if (!hasPassingStep09 && !confirmed) {
        rejectionCodes.push("stage_refund_contract_violation");
        markScenarioViolation(sk, "stage_refund_contract_violation");
      }
    }

    if (refundRec && result) {
      let hasPaxRefundMismatch = false;
      const extraRefundMismatchCodes: string[] = [];

      if (
        isPlainObject(receipt.refund) &&
        Object.keys(receipt.refund).length > 0
      ) {
        const ref = receipt.refund;
        if (
          Object.hasOwn(ref, "classification") &&
          ref.classification !== undefined &&
          normalizePaxRefundClassification(ref.classification) !==
            refundRec.classification
        ) {
          hasPaxRefundMismatch = true;
        }
        if (
          Object.hasOwn(ref, "controllerHttpStatus") &&
          ref.controllerHttpStatus !== undefined &&
          ref.controllerHttpStatus !== refundRec.controllerHttpStatus
        ) {
          hasPaxRefundMismatch = true;
        }
        if (
          Object.hasOwn(ref, "postRefundDbStatus") &&
          ref.postRefundDbStatus !== undefined &&
          (ref.postRefundDbStatus !== refundRec.dbChargeStatusAfterRefund ||
            ref.postRefundDbStatus !== refundRec.dbBillingStatusAfterRefund)
        ) {
          hasPaxRefundMismatch = true;
        }
        if (
          Object.hasOwn(ref, "controllerEndpoint") &&
          ref.controllerEndpoint !== undefined &&
          ref.controllerEndpoint !== refundRec.controllerEndpoint
        ) {
          hasPaxRefundMismatch = true;
        }
        if (
          Object.hasOwn(ref, "providerRefundRef_sha12") &&
          ref.providerRefundRef_sha12 !== undefined &&
          ref.providerRefundRef_sha12 !== refundRec.providerRefundRef_sha12
        ) {
          hasPaxRefundMismatch = true;
        }
        const isPrePspUnavailableRec =
          refundRec.classification ===
            "stage_refund_not_supported_or_unconfirmed_in_stage" &&
          refundRec.controllerHttpStatus === 503 &&
          refundRec.errorCode === "payment_provider_unavailable" &&
          (refundRec.dbRefundJournalOutcome ?? null) === null;
        if (
          isPrePspUnavailableRec &&
          (ref.doActionAttempted === true ||
            (ref.doActionHttp !== undefined && ref.doActionHttp !== null) ||
            (ref.doActionRtnCode !== undefined &&
              ref.doActionRtnCode !== null) ||
            (ref.queryTradeHttp !== undefined && ref.queryTradeHttp !== null) ||
            (ref.queryTradeRtnCode !== undefined &&
              ref.queryTradeRtnCode !== null) ||
            (ref.queryTradeCloseStatus !== undefined &&
              ref.queryTradeCloseStatus !== null) ||
            (ref.queryTradeTradeStatus !== undefined &&
              ref.queryTradeTradeStatus !== null))
        ) {
          hasPaxRefundMismatch = true;
        }
      }

      const rawCr = receipt.dualLedger.chargeRecord as unknown as Record<
        string,
        unknown
      >;
      const rawBp = receipt.dualLedger.billingPayment as unknown as Record<
        string,
        unknown
      >;
      if (
        (Object.hasOwn(rawCr, "providerRefundRef_sha12") &&
          rawCr.providerRefundRef_sha12 !== undefined &&
          rawCr.providerRefundRef_sha12 !==
            refundRec.providerRefundRef_sha12) ||
        (Object.hasOwn(rawBp, "providerRefundRef_sha12") &&
          rawBp.providerRefundRef_sha12 !== undefined &&
          rawBp.providerRefundRef_sha12 !== refundRec.providerRefundRef_sha12)
      ) {
        hasPaxRefundMismatch = true;
      }

      if (Array.isArray(receipt.steps)) {
        for (const step of receipt.steps) {
          if (
            !isPlainObject(step) ||
            typeof step.name !== "string" ||
            step.name.trim() !== "09_refund_attempt"
          ) {
            continue;
          }
          const expectedStepStatus =
            refundRec.classification === "not_attempted" ? "skipped" : "passed";
          if (step.status !== expectedStepStatus) {
            hasPaxRefundMismatch = true;
          }
          if (!isPlainObject(step.outcome)) {
            if (step.status === "passed") {
              hasPaxRefundMismatch = true;
            }
            continue;
          }
          const so = step.outcome;
          const stepPairs: Array<[string, unknown]> = [
            ["controllerEndpoint", refundRec.controllerEndpoint],
            ["controllerHttpStatus", refundRec.controllerHttpStatus],
            ["refundReplayHttpStatus", refundRec.refundReplayHttpStatus],
            ["dbChargeStatusAfterRefund", refundRec.dbChargeStatusAfterRefund],
            [
              "dbBillingStatusAfterRefund",
              refundRec.dbBillingStatusAfterRefund,
            ],
            ["dbRefundJournalOutcome", refundRec.dbRefundJournalOutcome],
            ["providerRefundRef_sha12", refundRec.providerRefundRef_sha12],
            ["errorCode", refundRec.errorCode],
          ];
          for (const [field, expected] of stepPairs) {
            if (
              Object.hasOwn(so, field) &&
              so[field] !== undefined &&
              so[field] !== expected
            ) {
              hasPaxRefundMismatch = true;
            }
          }
          if (
            step.status === "passed" &&
            refundRec.classification ===
              "stage_refund_succeeded_via_product_controller"
          ) {
            if (
              so.controllerEndpoint !== refundRec.controllerEndpoint ||
              so.controllerHttpStatus !== refundRec.controllerHttpStatus ||
              so.refundReplayHttpStatus !== refundRec.refundReplayHttpStatus ||
              so.dbChargeStatusAfterRefund !==
                refundRec.dbChargeStatusAfterRefund ||
              so.dbBillingStatusAfterRefund !==
                refundRec.dbBillingStatusAfterRefund ||
              so.dbRefundJournalOutcome !== refundRec.dbRefundJournalOutcome ||
              so.providerRefundRef_sha12 !== refundRec.providerRefundRef_sha12
            ) {
              hasPaxRefundMismatch = true;
            }
          }
        }
      }

      if (isPlainObject(receipt.acceptance)) {
        const expectedRecorded = refundRec.classification !== "not_attempted";
        if (
          Object.hasOwn(receipt.acceptance, "refund_recorded") &&
          receipt.acceptance.refund_recorded !== undefined &&
          receipt.acceptance.refund_recorded !== expectedRecorded
        ) {
          hasPaxRefundMismatch = true;
        }
        if (
          !expectedRecorded &&
          acceptanceClaimsRefundRecorded(receipt.acceptance)
        ) {
          hasPaxRefundMismatch = true;
          extraRefundMismatchCodes.push("pax_source_acceptance_mismatch");
        }
      }

      const hasAttachedCalls = Array.isArray(receipt.calls);
      const callsOutcome = extractReceiptRefundFact(receipt)?.callsOutcome;
      if (hasAttachedCalls && (!callsOutcome || callsOutcome.kind === "none")) {
        const isPrePspUnavailableRec =
          refundRec.classification ===
            "stage_refund_not_supported_or_unconfirmed_in_stage" &&
          refundRec.controllerHttpStatus === 503 &&
          refundRec.errorCode === "payment_provider_unavailable" &&
          (refundRec.dbRefundJournalOutcome ?? null) === null;
        if (
          refundRec.classification ===
          "stage_refund_succeeded_via_product_controller"
        ) {
          hasPaxRefundMismatch = true;
          extraRefundMismatchCodes.push(
            "pax_source_call_mismatch",
            "stage_refund_contract_violation",
          );
        } else if (
          refundRec.classification ===
            "stage_refund_not_supported_or_unconfirmed_in_stage" &&
          !isPrePspUnavailableRec
        ) {
          hasPaxRefundMismatch = true;
          extraRefundMismatchCodes.push("pax_source_call_mismatch");
        }
      } else if (callsOutcome && callsOutcome.kind !== "none") {
        const isValidCompletedRec =
          refundRec.classification ===
            "stage_refund_succeeded_via_product_controller" &&
          refundRec.controllerHttpStatus === 201 &&
          refundRec.refundReplayHttpStatus === 201 &&
          refundRec.dbChargeStatusAfterRefund === "refunded" &&
          refundRec.dbBillingStatusAfterRefund === "refunded" &&
          refundRec.dbRefundJournalOutcome === "completed" &&
          isValidDigest12(refundRec.providerRefundRef_sha12) &&
          refundRec.errorCode === null;
        const isValidUnknownRec =
          refundRec.classification ===
            "stage_refund_not_supported_or_unconfirmed_in_stage" &&
          refundRec.controllerHttpStatus === 503 &&
          refundRec.refundReplayHttpStatus === null &&
          refundRec.dbChargeStatusAfterRefund === "captured" &&
          refundRec.dbBillingStatusAfterRefund === "captured" &&
          refundRec.dbRefundJournalOutcome === "unknown" &&
          refundRec.providerRefundRef_sha12 === null &&
          refundRec.errorCode === "payment_processing_pending";
        const isValidFailedRec =
          refundRec.classification ===
            "stage_refund_not_supported_or_unconfirmed_in_stage" &&
          refundRec.controllerHttpStatus === 409 &&
          refundRec.refundReplayHttpStatus === null &&
          refundRec.dbChargeStatusAfterRefund === "captured" &&
          refundRec.dbBillingStatusAfterRefund === "captured" &&
          refundRec.dbRefundJournalOutcome === "failed" &&
          refundRec.providerRefundRef_sha12 === null &&
          refundRec.errorCode === "payment_refund_failed";

        if (callsOutcome.kind === "invalid_sequence") {
          hasPaxRefundMismatch = true;
        } else if (
          callsOutcome.kind === "ambiguous_refunded_masked_fields" ||
          callsOutcome.kind === "ambiguous_query_only"
        ) {
          if (!isValidCompletedRec && !isValidUnknownRec && !isValidFailedRec) {
            hasPaxRefundMismatch = true;
          }
        } else {
          const expectedClass =
            callsOutcome.kind === "completed"
              ? "stage_refund_succeeded_via_product_controller"
              : "stage_refund_not_supported_or_unconfirmed_in_stage";
          if (
            refundRec.classification !== expectedClass ||
            refundRec.controllerHttpStatus !== callsOutcome.httpStatus ||
            refundRec.dbChargeStatusAfterRefund !== callsOutcome.dbStatus ||
            refundRec.dbBillingStatusAfterRefund !== callsOutcome.dbStatus ||
            refundRec.dbRefundJournalOutcome !== callsOutcome.journalOutcome ||
            refundRec.errorCode !== callsOutcome.errorCode
          ) {
            hasPaxRefundMismatch = true;
          }
        }
      }

      if (hasPaxRefundMismatch) {
        const allMismatchCodes = dedupe([
          "pax_source_refund_mismatch",
          ...extraRefundMismatchCodes,
        ]);
        for (const code of allMismatchCodes) {
          rejectionCodes.push(code);
          markScenarioViolation(sk, code);
        }
        refundProblems.push(...allMismatchCodes);
      }
    }
  }

  // A successful order never erases an invalid or unconfirmed sibling.
  const classifications = [...refundResults.values()];
  const allRefundErrors = dedupe([
    ...refundProblems,
    ...classifications.flatMap((r) => r.rejectionCodes),
  ]);
  const allRefundGaps = dedupe(
    classifications.flatMap((r) => r.missingEvidence),
  );
  const refundClassification: RefundClassificationResult = {
    ...(classifications[0] ??
      classifyRefundEvidence(null, expectedCandidateSha, null, null)),
    category: allRefundErrors.length
      ? "rejected_invalid_refund_receipt"
      : (classifications.find(
          (r) => r.category !== "stage_refund_receipt_recorded",
        )?.category ??
        (classifications.length
          ? "stage_refund_receipt_recorded"
          : "not_recorded")),
    rejectionCodes: allRefundErrors,
    missingEvidence: classifications.length
      ? allRefundGaps
      : ["refund_record_not_provided"],
  };
  rejectionCodes.push(...refundClassification.rejectionCodes);
  if (
    classifications.some(
      (r) => r.category === "stage_refund_unconfirmed_or_unsupported",
    )
  )
    missingEvidence.push(...allRefundGaps);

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

  const allScenariosPassed =
    !hasInvalidScenarioEntry &&
    SR_LIVE_FINANCE_PAYMENT_SCENARIOS.every(
      (scenario) =>
        scenarioResults[scenario].present && scenarioResults[scenario].valid,
    );

  const gates: Record<SrLiveFinanceRequiredAcceptanceKey, GateEvaluation> = {
    authorized_financial_sandbox: buildGate(
      "authorized_financial_sandbox",
      isSynthetic,
      leakFindings.length > 0,
      authOutcome.rejectionCodes,
      [
        ...authOutcome.missingEvidence,
        "external_live_sandbox_authorization_unverified_offline",
      ],
      false,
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
        ...scenariosMissingEvidence,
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
          (c) =>
            c === "cross_version_candidate_sha_mismatch" ||
            c === "invalid_run_url" ||
            c === "run_url_run_id_mismatch" ||
            c === "run_url_run_attempt_mismatch",
        ),
        ...SR_LIVE_FINANCE_PAYMENT_SCENARIOS.flatMap((s) =>
          scenarioResults[s].rejectionCodes.filter(
            (c) =>
              c === "cross_version_candidate_sha_mismatch" ||
              c === "invalid_run_url" ||
              c === "run_url_run_id_mismatch" ||
              c === "run_url_run_attempt_mismatch",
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
        "external_live_run_sha_unverified_offline",
      ],
      false,
    ),
  };

  const uniqueRejections = dedupe(rejectionCodes);
  const uniqueMissing = dedupe(missingEvidence);

  const structuralRejectionCodes = uniqueRejections.filter(
    (code) => code !== "synthetic_data_cannot_satisfy_live_acceptance",
  );

  const offlineCorrelationPassed =
    leakFindings.length === 0 &&
    structuralRejectionCodes.length === 0 &&
    authOutcome.valid &&
    allScenariosPassed;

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
