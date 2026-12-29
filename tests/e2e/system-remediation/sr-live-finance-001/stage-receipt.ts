/**
 * SR-LIVE-FINANCE-001-DEV-3 and -DEV-5 — turns the ECPay Stage receipts of one
 * run (`pax-psp-sandbox-evidence/v1`) into the bundle
 * `evaluateSrLiveFinanceEvidence` reads. It holds no acceptance rules; those
 * stay in `evidence.ts`.
 *
 * - Fields are only moved. A field the receipt does not hold stays absent and is
 *   reported by its fixed evaluator path, never guessed, computed or defaulted.
 * - A receipt fills only the scenario it records: `evidence.json` records
 *   `success`, the scenario receipts name theirs. A scenario without its own
 *   receipt stays missing.
 * - Receipts are judged together only when they state the same candidate SHA,
 *   run and attempt. One refused receipt refuses the whole set.
 * - The refund of the success receipt is the refund record; other refunds stay
 *   inside their scenario. No refund ever becomes retry_capture, issuer
 *   eligibility or ERP evidence.
 */
import { STAGE_SCENARIOS } from "../../pax-psp-sandbox/evidence";
import {
  PAX_PSP_STAGE_RECEIPT_SCHEMA,
  SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
  SR_LIVE_FINANCE_PARENT_TASK_ID,
  extractCaptureResponseAmounts,
  type PaymentScenarioReceipt,
  type RefundRecordEvidence,
  type SrLiveFinanceEvidenceBundle,
  type SrLiveFinancePaymentScenario,
} from "./evidence";

/** Written by `writeJsonArtifact` in place of a file that failed its leak scan. */
const WITHHELD_ARTIFACT_ERROR = "artifact_withheld_leak_detected";

export type StageReceiptRefusalCode =
  | "stage_receipt_withheld_leak_detected"
  | "stage_receipt_run_not_successful"
  | "stage_receipt_candidate_sha_mismatch"
  | "stage_receipt_scenario_unknown"
  | "stage_receipt_scenario_duplicated"
  | "stage_receipt_set_candidate_sha_differs"
  | "stage_receipt_set_run_id_differs"
  | "stage_receipt_set_run_attempt_differs";

export interface StageReceiptRefusal {
  code: StageReceiptRefusalCode;
  /** `null` when the code concerns the set, or a receipt that names none. */
  scenario: SrLiveFinancePaymentScenario | null;
}

/** Evaluator fields one receipt lacks. */
export interface StageReceiptGaps {
  scenarioFields: string[];
  /** For the separate refund record. */
  refundFields: string[];
  /** For tying the receipt to a run and a commit. */
  provenanceFields: string[];
}

export interface StageReceiptConversion {
  bundle: SrLiveFinanceEvidenceBundle;
  /** Any entry here means no receipt of the set counts for a scenario. */
  refusals: StageReceiptRefusal[];
  gaps: Partial<Record<SrLiveFinancePaymentScenario, StageReceiptGaps>>;
}

interface FieldMove {
  /** Path inside the evaluator's `PaymentScenarioReceipt`. */
  to: string;
  /**
   * Paths in `evidence.json`, latest snapshot first. An earlier one is read only
   * when the later step did not run. Empty: the recorder never saves the field.
   * The other scenario receipts already hold the value at `to`.
   */
  from: readonly string[];
  /** Receipt flag that must be `true` for the value to describe this field. */
  statedBy?: string;
  /** When a recorded `null` is the answer rather than a missing value. */
  nullIsAnswer?: "always" | "captured" | "uncaptured";
  /** Without a capture the product issues no electronic receipt to describe. */
  capturedOnly?: true;
}

const SAME_ORDER = "productOrder/sameOrderAndPaymentLinked";
const SAME_CAPTURE_REF = "productOrder/providerCaptureRefMatchesBillingRef";
const STEP_3DS = "steps/06_three_d_verification";
const STEP_CARD = "steps/07_bound_card_masked";
const CAPTURE_STEP = "08_capture_with_card_id";
const STEP_CAPTURE = `steps/${CAPTURE_STEP}`;
const STEP_REFUND = "steps/09_refund_attempt";

const SCENARIO_FIELDS: readonly FieldMove[] = [
  { to: "productOrder/orderId", from: ["productOrder/orderId"] },
  { to: "productOrder/paymentId", from: ["productOrder/paymentId"] },
  {
    to: "productOrder/paymentMethodId",
    from: ["productOrder/paymentMethodId"],
  },
  { to: "productOrder/cardLast4", from: [`${STEP_CARD}/card_last4`] },
  { to: "productOrder/currency", from: ["productOrder/currency"] },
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
  {
    to: "callbackDelivery/replayCount",
    from: ["callbackDelivery/replayCount"],
  },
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
  { to: "paymentOutcome/status", from: ["paymentOutcome/status"] },
  {
    to: "paymentOutcome/errorCode",
    from: ["paymentOutcome/errorCode"],
    nullIsAnswer: "captured",
  },
  {
    to: "paymentOutcome/providerCaptureRef_sha12",
    from: [`${STEP_CAPTURE}/providerCaptureRef_sha12`],
    nullIsAnswer: "uncaptured",
  },
  {
    to: "paymentOutcome/merchantTradeNo_sha12",
    from: [`${STEP_CAPTURE}/merchantTradeNo_sha12`],
  },
  {
    to: "paymentOutcome/tradeNo_sha12",
    from: [`${STEP_CAPTURE}/tradeNo_sha12`],
    nullIsAnswer: "uncaptured",
  },
  {
    to: "paymentOutcome/attemptCount",
    from: [`${STEP_CAPTURE}/attemptCount`],
  },
  {
    to: "paymentOutcome/readbackCount",
    from: ["paymentOutcome/readbackCount"],
  },
  {
    to: "paymentOutcome/nextOperation",
    from: ["paymentOutcome/nextOperation"],
    nullIsAnswer: "always",
  },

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
    nullIsAnswer: "uncaptured",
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
    nullIsAnswer: "uncaptured",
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
    capturedOnly: true,
  },
  {
    to: "dualLedger/electronicReceipt/receiptPdfMagicHeader",
    from: ["productOrder/receiptPdfMagicHeader"],
    capturedOnly: true,
  },
];

/** Read by the evaluator from the kept `calls` section, so checked in place. */
const CAPTURE_CALL_FIELDS: readonly {
  reportAs: string;
  step: string;
  scenarios: readonly SrLiveFinancePaymentScenario[];
  present: (call: JsonObject) => boolean;
}[] = [
  {
    reportAs: "calls.08_capture_with_card_id.totalAmount",
    step: CAPTURE_STEP,
    // A timed-out capture has no answer to read; its result comes from readback.
    scenarios: ["success", "duplicate_callback"],
    present: ({ fields }) =>
      isJsonObject(fields) &&
      extractCaptureResponseAmounts(fields).hasPrimaryAmount,
  },
  {
    reportAs: "calls.08_capture_with_card_id.rtnCode",
    step: CAPTURE_STEP,
    scenarios: ["declined"],
    present: ({ rtnCode }) => (rtnCode ?? null) !== null,
  },
];

/**
 * Fields the evaluator needs for a separate refund record, read from
 * each scenario that recorded one. A refund cannot replace retry_capture, issuer
 * or ERP.
 */
const REFUND_FIELDS: readonly FieldMove[] = [
  { to: "candidateSha", from: ["candidateSha"] },
  { to: "orderId", from: ["productOrder/orderId"] },
  { to: "paymentId", from: ["productOrder/paymentId"] },
  {
    to: "controllerEndpoint",
    from: [`${STEP_REFUND}/controllerEndpoint`, "refund/controllerEndpoint"],
  },
  {
    to: "refundIdempotencyKey",
    from: [
      `${STEP_REFUND}/refundIdempotencyKey`,
      "refund/refundIdempotencyKey",
    ],
  },
  {
    to: "controllerHttpStatus",
    from: [
      `${STEP_REFUND}/controllerHttpStatus`,
      "refund/controllerHttpStatus",
    ],
    nullIsAnswer: "always",
  },
  {
    to: "refundReplayHttpStatus",
    from: [`${STEP_REFUND}/refundReplayHttpStatus`],
    nullIsAnswer: "always",
  },
  {
    to: "dbChargeStatusAfterRefund",
    from: [`${STEP_REFUND}/dbChargeStatusAfterRefund`],
    nullIsAnswer: "always",
  },
  {
    to: "dbBillingStatusAfterRefund",
    from: [`${STEP_REFUND}/dbBillingStatusAfterRefund`],
    nullIsAnswer: "always",
  },
  {
    to: "dbRefundJournalOutcome",
    from: [`${STEP_REFUND}/dbRefundJournalOutcome`],
    nullIsAnswer: "always",
  },
  {
    to: "providerRefundRef_sha12",
    from: [`${STEP_REFUND}/providerRefundRef_sha12`],
    nullIsAnswer: "always",
  },
  {
    to: "errorCode",
    from: [`${STEP_REFUND}/errorCode`],
    nullIsAnswer: "always",
  },
  { to: "classification", from: ["refund/classification"] },
];

const PROVENANCE_FIELDS = [
  "candidateSha",
  "runUrl",
  "runId",
  "runAttempt",
  "environment/runner",
] as const;

export type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function child(value: unknown, key: string): unknown {
  return isJsonObject(value) && Object.hasOwn(value, key)
    ? value[key]
    : undefined;
}

/** Entry of `steps` or `calls` for one step; needs exactly one match. */
function singleEntry(
  receipt: JsonObject,
  list: "steps" | "calls",
  stepName: string | undefined,
): unknown {
  const entries = receipt[list];
  const nameKey = list === "steps" ? "name" : "step";
  const matches = Array.isArray(entries)
    ? entries.filter((entry) => child(entry, nameKey) === stepName)
    : [];
  return matches.length === 1 ? matches[0] : undefined;
}

/** `steps/<step>/<field>` reads that step's outcome. */
function read(receipt: JsonObject, fieldPath: string): unknown {
  const [head, ...rest] = fieldPath.split("/");
  if (head !== "steps") {
    return rest.reduce(child, child(receipt, head!));
  }
  const [stepName, field] = rest;
  return child(
    child(singleEntry(receipt, "steps", stepName), "outcome"),
    field!,
  );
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

function isWithheld(receipt: unknown): boolean {
  return child(receipt, "error") === WITHHELD_ARTIFACT_ERROR;
}

export function isStageReceipt(value: unknown): value is JsonObject {
  return (
    child(value, "schema") === PAX_PSP_STAGE_RECEIPT_SCHEMA || isWithheld(value)
  );
}

function recordsCapture(receipt: JsonObject): boolean {
  return (
    read(receipt, "acceptance/capture_completed") === true &&
    read(receipt, "productOrder/chargeRecordStatus") === "captured"
  );
}

/**
 * `evidence.json` records the successful payment and has no `scenario` field;
 * every other receipt names its scenario.
 */
function statedScenario(
  receipt: JsonObject,
): SrLiveFinancePaymentScenario | null {
  return Object.hasOwn(receipt, "scenario")
    ? (STAGE_SCENARIOS.find((name) => name === receipt.scenario) ?? null)
    : "success";
}

function isCaptured(
  receipt: JsonObject,
  scenario: SrLiveFinancePaymentScenario,
): boolean {
  return scenario === "timeout"
    ? receipt.timeoutResolution === "resolved_captured_via_readback"
    : scenario !== "declined";
}

function didRunSucceed(
  receipt: JsonObject,
  scenario: SrLiveFinancePaymentScenario,
): boolean {
  const { steps, finishedAt, scenarioFailures } = receipt;
  const checksPassed =
    scenario === "success"
      ? read(receipt, "acceptance/satisfied") === true
      : read(receipt, "acceptance/scenario_checks_passed") === true &&
        Array.isArray(scenarioFailures) &&
        scenarioFailures.length === 0;
  return (
    checksPassed &&
    typeof finishedAt === "string" &&
    Array.isArray(steps) &&
    steps.length > 0 &&
    steps.every(
      (step) =>
        isJsonObject(step) &&
        // The recorder marks the refused charge this scenario asked for as failed.
        ((scenario === "declined" && step.name === CAPTURE_STEP) ||
          (step.status !== "failed" &&
            (step.error === null || step.error === undefined))),
    )
  );
}

function baseOfSuccessScenario(receipt: JsonObject): JsonObject {
  // Whole sections are kept so the evaluator can cross-check the raw steps,
  // provider calls and snapshots against the fields moved into it.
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
  return scenario;
}

function buildScenario(
  receipt: JsonObject,
  name: SrLiveFinancePaymentScenario,
): { scenario: PaymentScenarioReceipt; missingFields: string[] } {
  // The other receipts are recorded in the evaluator's own layout already.
  const needsMoving = name === "success";
  const scenario = needsMoving ? baseOfSuccessScenario(receipt) : receipt;
  const captured = isCaptured(receipt, name);

  const missingFields: string[] = [];
  for (const move of SCENARIO_FIELDS) {
    if (move.capturedOnly && !captured) {
      continue;
    }
    const value = needsMoving
      ? readMove(receipt, move)
      : read(receipt, move.to);
    const nullIsAnswer =
      move.nullIsAnswer === "always" ||
      move.nullIsAnswer === (captured ? "captured" : "uncaptured");
    if (value === undefined || (value === null && !nullIsAnswer)) {
      missingFields.push(toDotted(move.to));
    } else if (needsMoving) {
      write(scenario, move.to, value);
    }
  }
  if (name === "timeout" && isAbsent(receipt, "timeoutResolution")) {
    missingFields.push("timeoutResolution");
  }
  for (const { reportAs, step, scenarios, present } of CAPTURE_CALL_FIELDS) {
    const call = singleEntry(receipt, "calls", step);
    if (scenarios.includes(name) && !(isJsonObject(call) && present(call))) {
      missingFields.push(reportAs);
    }
  }
  return {
    scenario: scenario as unknown as PaymentScenarioReceipt,
    missingFields,
  };
}

function readMove(receipt: JsonObject, move: FieldMove): unknown {
  const stated =
    move.statedBy === undefined || read(receipt, move.statedBy) === true;
  const source = move.from.find((candidate) => didStepRun(receipt, candidate));
  return stated && source ? read(receipt, source) : undefined;
}

function buildRefundRecord(receipt: JsonObject): {
  refundRecord: RefundRecordEvidence | null;
  missingFields: string[];
} {
  const record: JsonObject = {};
  const missingFields: string[] = [];
  for (const move of REFUND_FIELDS) {
    const value = readMove(receipt, move);
    if (value === undefined || (value === null && !move.nullIsAnswer)) {
      missingFields.push(`refundRecord.${toDotted(move.to)}`);
    } else {
      write(record, move.to, value);
    }
  }
  return {
    refundRecord:
      missingFields.length === 0
        ? (record as unknown as RefundRecordEvidence)
        : null,
    missingFields,
  };
}

function refuseReceipt(
  receipt: JsonObject,
  expectedCandidateSha: string,
): StageReceiptRefusal[] {
  if (isWithheld(receipt)) {
    return [{ code: "stage_receipt_withheld_leak_detected", scenario: null }];
  }
  const scenario = statedScenario(receipt);
  const refusals: StageReceiptRefusal[] = [];
  if (scenario === null) {
    refusals.push({ code: "stage_receipt_scenario_unknown", scenario });
  } else if (!didRunSucceed(receipt, scenario)) {
    refusals.push({ code: "stage_receipt_run_not_successful", scenario });
  }
  if (expectedCandidateSha && receipt.candidateSha !== expectedCandidateSha) {
    refusals.push({ code: "stage_receipt_candidate_sha_mismatch", scenario });
  }
  return refusals;
}

/** What makes several receipts one run. An unstated value matches nothing. */
const SET_IDENTITY = [
  ["candidateSha", "stage_receipt_set_candidate_sha_differs"],
  ["runId", "stage_receipt_set_run_id_differs"],
  ["runAttempt", "stage_receipt_set_run_attempt_differs"],
] as const;

function refuseSet(receipts: readonly JsonObject[]): StageReceiptRefusal[] {
  const refusals: StageReceiptRefusal[] = [];
  const [first, ...others] = receipts;
  if (first && others.length > 0) {
    for (const [field, code] of SET_IDENTITY) {
      if (
        isAbsent(first, field) ||
        others.some((other) => other[field] !== first[field])
      ) {
        refusals.push({ code, scenario: null });
      }
    }
  }
  const seen = new Set<SrLiveFinancePaymentScenario>();
  for (const scenario of receipts.map(statedScenario)) {
    if (scenario !== null && seen.has(scenario)) {
      refusals.push({ code: "stage_receipt_scenario_duplicated", scenario });
    }
    if (scenario !== null) {
      seen.add(scenario);
    }
  }
  return refusals;
}

/**
 * Converts the receipts of one run, or a single receipt.
 * `expectedCandidateSha` is empty when the caller supplied no usable SHA.
 */
export function convertStageReceipts(
  receipts: readonly JsonObject[],
  expectedCandidateSha: string,
): StageReceiptConversion {
  const refusals = [
    ...receipts.flatMap((receipt) =>
      refuseReceipt(receipt, expectedCandidateSha),
    ),
    ...refuseSet(receipts.filter((receipt) => !isWithheld(receipt))),
  ];

  const gaps: StageReceiptConversion["gaps"] = {};
  const scenarios: PaymentScenarioReceipt[] = [];
  const refunds: RefundRecordEvidence[] = [];
  let isTraceable = true;
  for (const receipt of receipts) {
    const provenanceFields = PROVENANCE_FIELDS.filter((field) =>
      isAbsent(receipt, field),
    ).map(toDotted);
    isTraceable &&= provenanceFields.length === 0;

    const name = isWithheld(receipt) ? null : statedScenario(receipt);
    if (name === null) {
      continue;
    }
    const gap: StageReceiptGaps = {
      scenarioFields: [],
      refundFields: [],
      provenanceFields,
    };
    gaps[name] = gap;
    if (
      refusals.length > 0 ||
      (name === "success" && !recordsCapture(receipt))
    ) {
      continue;
    }
    const { scenario, missingFields } = buildScenario(receipt, name);
    scenarios.push(scenario);
    gap.scenarioFields = missingFields;
    if (read(receipt, "acceptance/refund_recorded") === true) {
      const refund = buildRefundRecord(receipt);
      if (refund.refundRecord) refunds.push(refund.refundRecord);
      gap.refundFields = refund.missingFields;
    }
  }

  const bundle = {
    schema: SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
    parentTaskId: SR_LIVE_FINANCE_PARENT_TASK_ID,
    candidateSha: receipts[0]?.candidateSha,
    // Left out for a run that cannot be traced, which the evaluator rejects.
    ...(isTraceable ? { evidenceOrigin: "live_sandbox_run" } : {}),
    sandboxAuthorization: null,
    scenarios,
    issuerEligibility: null,
    paymentRecovery: null,
    refundRecord: refunds.length === 1 ? refunds[0] : null,
    ...(refunds.length > 1 ? { refundRecords: refunds } : {}),
    erpReconciliation: null,
    // Keeps the parts that are not moved inside the evaluator's leak scan.
    stageReceipts: receipts,
  } as unknown as SrLiveFinanceEvidenceBundle;

  return { bundle, refusals, gaps };
}
