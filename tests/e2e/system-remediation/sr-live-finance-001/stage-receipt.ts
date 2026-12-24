/**
 * SR-LIVE-FINANCE-001-DEV-3 — turns one recorded ECPay Stage `evidence.json`
 * (`pax-psp-sandbox-evidence/v1`) into the bundle `evaluateSrLiveFinanceEvidence`
 * reads. It holds no acceptance rules; those stay in `evidence.ts`.
 *
 * - Fields are only moved. A field the receipt does not hold stays absent and is
 *   reported by its fixed evaluator path, never guessed, computed or defaulted.
 * - One receipt is one run on one commit. It fills at most the `success`
 *   scenario and is never merged with another receipt.
 * - A refund stays inside that scenario. It never becomes retry_capture, issuer
 *   eligibility or ERP evidence.
 */
import {
  PAX_PSP_STAGE_RECEIPT_SCHEMA,
  SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
  SR_LIVE_FINANCE_PARENT_TASK_ID,
  type PaymentScenarioReceipt,
  type SrLiveFinanceEvidenceBundle,
} from "./evidence";

/** Written by `writeJsonArtifact` in place of a file that failed its leak scan. */
const WITHHELD_ARTIFACT_ERROR = "artifact_withheld_leak_detected";

export type StageReceiptRefusalCode =
  | "stage_receipt_withheld_leak_detected"
  | "stage_receipt_run_not_successful"
  | "stage_receipt_candidate_sha_mismatch";

export interface StageReceiptConversion {
  bundle: SrLiveFinanceEvidenceBundle;
  /** Any code here means the receipt counts for no scenario. */
  refusalCodes: StageReceiptRefusalCode[];
  /** Fields the evaluator needs for `success` that the receipt lacks. */
  missingScenarioFields: string[];
  /** The same, for a separate refund record. */
  missingRefundFields: string[];
  /** The same, for tying the receipt to a run and a commit. */
  missingProvenanceFields: string[];
}

interface FieldMove {
  /** Path inside the evaluator's `PaymentScenarioReceipt`. */
  to: string;
  /**
   * Receipt paths, latest snapshot first. An earlier one is read only when the
   * later step did not run. Empty: the recorder never saves the field.
   */
  from: readonly string[];
  /** Receipt flag that must be `true` for the value to describe this field. */
  statedBy?: string;
}

const SAME_ORDER = "productOrder/sameOrderAndPaymentLinked";
const SAME_CAPTURE_REF = "productOrder/providerCaptureRefMatchesBillingRef";
const STEP_3DS = "steps/06_three_d_verification";
const STEP_CARD = "steps/07_bound_card_masked";
const STEP_CAPTURE = "steps/08_capture_with_card_id";
const STEP_REFUND = "steps/09_refund_attempt";

const SUCCESS_FIELDS: readonly FieldMove[] = [
  { to: "productOrder/orderId", from: ["productOrder/orderId"] },
  { to: "productOrder/paymentId", from: ["productOrder/paymentId"] },
  {
    to: "productOrder/paymentMethodId",
    from: ["productOrder/paymentMethodId"],
  },
  { to: "productOrder/cardLast4", from: [`${STEP_CARD}/card_last4`] },
  { to: "productOrder/currency", from: [] },
  { to: "productOrder/amountMinor", from: [`${STEP_CAPTURE}/amountMinor`] },
  { to: "productOrder/amountTwd", from: [`${STEP_CAPTURE}/amountTwd`] },
  {
    to: "productOrder/captureIdempotencyKey",
    from: ["productOrder/captureIdempotencyKey"],
  },

  { to: "callbackDelivery/mode", from: ["callbackDelivery/mode"] },
  {
    to: "callbackDelivery/fabricatedCallbackUsed",
    from: ["callbackDelivery/fabricatedCallbackUsed"],
  },
  {
    to: "callbackDelivery/verifiedByProductController",
    from: ["acceptance/callback_verified_by_product_controller"],
  },
  {
    to: "callbackDelivery/forwardedControllerHttpStatus",
    from: ["callbackDelivery/forwardedControllerHttpStatus"],
  },
  {
    to: "callbackDelivery/diagDecryptOk",
    from: [`${STEP_3DS}/diag_decrypt_ok`],
  },
  {
    to: "callbackDelivery/diagMerchantIdMatches",
    from: [`${STEP_3DS}/diag_merchantId_matches`],
  },
  {
    to: "callbackDelivery/merchantMemberIdMatches",
    from: [`${STEP_3DS}/merchantMemberId_matches`],
  },
  { to: "callbackDelivery/replayCount", from: [] },
  {
    to: "callbackDelivery/bindingCallbackReplayIdempotent",
    from: [`${STEP_CARD}/bindingCallbackReplayIdempotent`],
  },
  {
    to: "callbackDelivery/pspTokensRowCountAfterReplay",
    from: [`${STEP_CARD}/pspTokensRowCountAfterReplay`],
  },
  {
    to: "callbackDelivery/captureReplayZeroExtraPspCalls",
    from: ["productOrder/captureReplayZeroExtraPspCalls"],
  },

  // The capture journal outcome is not a substitute for `status`: the product
  // derives it from the ledger decision and stores `pending` as `unknown`.
  { to: "paymentOutcome/status", from: [] },
  { to: "paymentOutcome/errorCode", from: [] },
  {
    to: "paymentOutcome/providerCaptureRef_sha12",
    from: [`${STEP_CAPTURE}/providerCaptureRef_sha12`],
  },
  {
    to: "paymentOutcome/merchantTradeNo_sha12",
    from: [`${STEP_CAPTURE}/merchantTradeNo_sha12`],
  },
  {
    to: "paymentOutcome/tradeNo_sha12",
    from: [`${STEP_CAPTURE}/tradeNo_sha12`],
  },
  {
    to: "paymentOutcome/attemptCount",
    from: [`${STEP_CAPTURE}/attemptCount`],
  },
  { to: "paymentOutcome/readbackCount", from: [] },
  { to: "paymentOutcome/nextOperation", from: [] },

  {
    to: "dualLedger/chargeRecord/orderId",
    from: ["productOrder/orderId"],
    statedBy: SAME_ORDER,
  },
  {
    to: "dualLedger/chargeRecord/paymentId",
    from: ["productOrder/paymentId"],
    statedBy: SAME_ORDER,
  },
  {
    to: "dualLedger/chargeRecord/status",
    from: [
      `${STEP_REFUND}/dbChargeStatusAfterRefund`,
      "productOrder/chargeRecordStatus",
    ],
  },
  {
    to: "dualLedger/chargeRecord/amountMinor",
    from: ["productOrder/chargeRecordAmountMinor"],
  },
  {
    to: "dualLedger/chargeRecord/providerCaptureRef_sha12",
    from: ["productOrder/providerCaptureRef_sha12"],
  },
  {
    to: "dualLedger/chargeRecord/rowCount",
    from: ["productOrder/chargeRecordsRowCount"],
  },
  {
    to: "dualLedger/chargeRecord/idempotencyKey",
    from: ["productOrder/captureIdempotencyKey"],
  },
  {
    to: "dualLedger/chargeRecord/idempotencyOutcome",
    from: ["productOrder/captureIdempotencyOutcome"],
  },
  {
    to: "dualLedger/billingPayment/orderId",
    from: ["productOrder/orderId"],
    statedBy: SAME_ORDER,
  },
  {
    to: "dualLedger/billingPayment/paymentId",
    from: ["productOrder/paymentId"],
    statedBy: SAME_ORDER,
  },
  {
    to: "dualLedger/billingPayment/status",
    from: [
      `${STEP_REFUND}/dbBillingStatusAfterRefund`,
      "productOrder/billingLedgerStatus",
    ],
  },
  {
    to: "dualLedger/billingPayment/amountMinor",
    from: ["productOrder/billingLedgerAmountMinor"],
  },
  {
    to: "dualLedger/billingPayment/providerPaymentRef_sha12",
    from: ["productOrder/providerCaptureRef_sha12"],
    statedBy: SAME_CAPTURE_REF,
  },
  {
    to: "dualLedger/billingPayment/rowCount",
    from: ["productOrder/billingPaymentsRowCount"],
  },
  // The recorder keeps the receipt download results in the same `productOrder`
  // record, so they belong to that record's order.
  {
    to: "dualLedger/electronicReceipt/orderId",
    from: ["productOrder/orderId"],
  },
  {
    to: "dualLedger/electronicReceipt/verified",
    from: ["acceptance/electronic_receipt_verified"],
  },
  {
    to: "dualLedger/electronicReceipt/receiptHtmlContainsMaskedCard",
    from: [`${STEP_CAPTURE}/receiptHtmlContainsMaskedCard`],
  },
  {
    to: "dualLedger/electronicReceipt/receiptPdfMagicHeader",
    from: ["productOrder/receiptPdfMagicHeader"],
  },
];

/** Read by the evaluator from the kept `calls` section, so checked in place. */
const CAPTURE_CALL_FIELDS = ["calls/08_capture_with_card_id/totalAmount"];

/**
 * The evaluator accepts a refund record only with this key, which the recorder
 * never saves. The refund facts stay in the scenario's steps, calls and summary.
 */
const UNRECORDED_REFUND_FIELD = "refundRecord/refundIdempotencyKey";

const PROVENANCE_FIELDS = [
  "candidateSha",
  "runUrl",
  "runId",
  "runAttempt",
  "environment/runner",
] as const;

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function child(value: unknown, key: string): unknown {
  return isJsonObject(value) && Object.hasOwn(value, key)
    ? value[key]
    : undefined;
}

/**
 * `steps/<step>/<field>` reads that step's outcome and `calls/<step>/<field>`
 * the masked fields of its provider call. Both need exactly one match.
 */
function read(receipt: JsonObject, fieldPath: string): unknown {
  const [head, ...rest] = fieldPath.split("/");
  if (head !== "steps" && head !== "calls") {
    return rest.reduce(child, child(receipt, head!));
  }
  const [stepName, field] = rest;
  const [nameKey, valuesKey] =
    head === "steps" ? ["name", "outcome"] : ["step", "fields"];
  const entries = receipt[head];
  const matches = Array.isArray(entries)
    ? entries.filter((entry) => child(entry, nameKey!) === stepName)
    : [];
  return matches.length === 1
    ? child(child(matches[0], valuesKey!), field!)
    : undefined;
}

/** True for every path outside `steps`. */
function didStepRun(receipt: JsonObject, fieldPath: string): boolean {
  const [head, stepName] = fieldPath.split("/");
  return (
    head !== "steps" ||
    (Array.isArray(receipt.steps) &&
      receipt.steps.some((step) => child(step, "name") === stepName))
  );
}

function isAbsent(receipt: JsonObject, fieldPath: string): boolean {
  return (read(receipt, fieldPath) ?? null) === null;
}

function write(target: JsonObject, fieldPath: string, value: unknown): void {
  const segments = fieldPath.split("/");
  const field = segments.pop()!;
  let node = target;
  for (const segment of segments) {
    node = node[segment] as JsonObject;
  }
  node[field] = value;
}

function copyOf(value: unknown): JsonObject {
  return isJsonObject(value) ? { ...value } : {};
}

function toDotted(fieldPath: string): string {
  return fieldPath.replaceAll("/", ".");
}

export function isStageReceipt(value: unknown): value is JsonObject {
  return (
    child(value, "schema") === PAX_PSP_STAGE_RECEIPT_SCHEMA ||
    child(value, "error") === WITHHELD_ARTIFACT_ERROR
  );
}

function didRunSucceed(receipt: JsonObject): boolean {
  const { steps, finishedAt } = receipt;
  return (
    read(receipt, "acceptance/satisfied") === true &&
    typeof finishedAt === "string" &&
    Array.isArray(steps) &&
    steps.length > 0 &&
    steps.every(
      (step) =>
        isJsonObject(step) &&
        step.status !== "failed" &&
        (step.error === null || step.error === undefined),
    )
  );
}

function buildSuccessScenario(receipt: JsonObject): {
  scenario: PaymentScenarioReceipt;
  missingFields: string[];
} {
  // Whole sections are kept so the evaluator can cross-check the raw steps,
  // provider calls and snapshots against the fields moved below.
  const scenario: JsonObject = {
    scenario: "success",
    productOrder: copyOf(receipt.productOrder),
    callbackDelivery: copyOf(receipt.callbackDelivery),
    paymentOutcome: {},
    dualLedger: { chargeRecord: {}, billingPayment: {}, electronicReceipt: {} },
  };
  for (const section of [
    "schema",
    "candidateSha",
    "runUrl",
    "runId",
    "runAttempt",
    "environment",
    "acceptance",
    "steps",
    "calls",
    "refund",
  ]) {
    if (Object.hasOwn(receipt, section)) {
      scenario[section] = receipt[section];
    }
  }

  const missingFields: string[] = [];
  for (const { to, from, statedBy } of SUCCESS_FIELDS) {
    const stated = statedBy === undefined || read(receipt, statedBy) === true;
    const source = from.find((candidate) => didStepRun(receipt, candidate));
    const value = stated && source ? read(receipt, source) : undefined;
    if (value === undefined || value === null) {
      missingFields.push(toDotted(to));
    } else {
      write(scenario, to, value);
    }
  }
  missingFields.push(
    ...CAPTURE_CALL_FIELDS.filter((field) => isAbsent(receipt, field)).map(
      toDotted,
    ),
  );
  return {
    scenario: scenario as unknown as PaymentScenarioReceipt,
    missingFields,
  };
}

/** `expectedCandidateSha` is empty when the caller supplied no usable SHA. */
export function convertStageReceipt(
  receipt: JsonObject,
  expectedCandidateSha: string,
): StageReceiptConversion {
  const refusalCodes: StageReceiptRefusalCode[] = [];
  if (child(receipt, "error") === WITHHELD_ARTIFACT_ERROR) {
    refusalCodes.push("stage_receipt_withheld_leak_detected");
  } else {
    if (!didRunSucceed(receipt)) {
      refusalCodes.push("stage_receipt_run_not_successful");
    }
    if (expectedCandidateSha && receipt.candidateSha !== expectedCandidateSha) {
      refusalCodes.push("stage_receipt_candidate_sha_mismatch");
    }
  }

  const missingProvenanceFields = PROVENANCE_FIELDS.filter((field) =>
    isAbsent(receipt, field),
  ).map(toDotted);

  const recordsCapture =
    read(receipt, "acceptance/capture_completed") === true &&
    read(receipt, "productOrder/chargeRecordStatus") === "captured";
  const success =
    refusalCodes.length === 0 && recordsCapture
      ? buildSuccessScenario(receipt)
      : null;

  const bundle = {
    schema: SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
    parentTaskId: SR_LIVE_FINANCE_PARENT_TASK_ID,
    candidateSha: receipt.candidateSha,
    // Left out for a run that cannot be traced, which the evaluator rejects.
    ...(missingProvenanceFields.length === 0
      ? { evidenceOrigin: "live_sandbox_run" }
      : {}),
    sandboxAuthorization: null,
    scenarios: success ? [success.scenario] : [],
    issuerEligibility: null,
    paymentRecovery: null,
    refundRecord: null,
    erpReconciliation: null,
    // Keeps the parts that are not moved inside the evaluator's leak scan.
    stageReceipt: receipt,
  } as unknown as SrLiveFinanceEvidenceBundle;

  return {
    bundle,
    refusalCodes,
    missingScenarioFields: success?.missingFields ?? [],
    missingRefundFields:
      success && read(receipt, "acceptance/refund_recorded") === true
        ? [toDotted(UNRECORDED_REFUND_FIELD)]
        : [],
    missingProvenanceFields,
  };
}
