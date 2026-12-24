/**
 * SR-LIVE-FINANCE-001-DEV-2 — reads the submitted finance evidence file and the
 * independently supplied candidate SHA from the environment, then hands both to
 * `evaluateSrLiveFinanceEvidence`. All acceptance rules stay in `evidence.ts`;
 * this module only adds codes for unusable input.
 *
 * A raw ECPay Stage receipt (`pax-psp-sandbox-evidence/v1`) is also accepted as
 * the evidence file. `stage-receipt.ts` converts it first; the same evaluator
 * then judges it.
 *
 * Every value it returns is a fixed code, an acceptance key or a boolean. File
 * paths, SHAs, parser messages and evidence values are never returned.
 *
 * `live-finance.spec.ts` runs this file in a child process because Playwright's
 * shared config cannot compile the Nest parameter decorators that `evidence.ts`
 * pulls in through `payment-method.service.ts`.
 */
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
  SR_LIVE_FINANCE_PARENT_TASK_ID,
  SR_LIVE_FINANCE_PAYMENT_SCENARIOS,
  SR_LIVE_FINANCE_REQUIRED_ACCEPTANCE_KEYS,
  evaluateSrLiveFinanceEvidence,
  isValidFullSha,
  type GateEvaluation,
  type SrLiveFinanceEvaluationReport,
  type SrLiveFinanceEvidenceBundle,
  type SrLiveFinancePaymentScenario,
  type SrLiveFinanceRequiredAcceptanceKey,
} from "./evidence";
import {
  convertStageReceipt,
  isStageReceipt,
  type StageReceiptConversion,
  type StageReceiptRefusalCode,
} from "./stage-receipt";

export type SrLiveFinanceInputCode =
  | "candidate_sha_not_provided"
  | "candidate_sha_invalid_format"
  | "candidate_sha_conflict"
  | "evidence_path_not_provided"
  | "evidence_file_not_found"
  | "evidence_file_unreadable"
  | "evidence_json_invalid"
  | "evidence_evaluation_failed"
  | StageReceiptRefusalCode;

export type SrLiveFinanceLoadState =
  | "missing_input"
  | "rejected"
  | "offline_correlation_only"
  | "missing_evidence"
  | "live_accepted";

/** One line per kind of evidence, so a gap is not hidden behind its gate. */
export interface SrLiveFinanceItems {
  scenarios: Record<
    SrLiveFinancePaymentScenario,
    { status: "missing" | "rejected" | "correlated_offline"; codes: string[] }
  >;
  issuerEligibility: SrLiveFinanceEvaluationReport["issuerClassification"]["category"];
  paymentRecovery: SrLiveFinanceEvaluationReport["paymentRecoveryClassification"]["category"];
  refund: SrLiveFinanceEvaluationReport["refundClassification"]["category"];
  erpReconciliation: SrLiveFinanceEvaluationReport["erpClassification"]["category"];
}

export interface SrLiveFinanceLoadResult {
  state: SrLiveFinanceLoadState;
  /** True only when the evaluator itself reports live acceptance. */
  passed: boolean;
  inputCodes: SrLiveFinanceInputCode[];
  rejectionCodes: string[];
  missingEvidence: string[];
  gates: Record<
    SrLiveFinanceRequiredAcceptanceKey,
    { status: GateEvaluation["status"]; codes: string[] }
  >;
  items: SrLiveFinanceItems;
}

/** Exit code for "evaluated, not accepted"; any other non-zero code is a crash. */
export const NOT_ACCEPTED_EXIT_CODE = 3;

const MISSING_INPUT_CODES: ReadonlySet<SrLiveFinanceInputCode> = new Set([
  "candidate_sha_not_provided",
  "evidence_path_not_provided",
  "evidence_file_not_found",
]);

function readExpectedCandidateSha(env: NodeJS.ProcessEnv): {
  sha: string;
  codes: SrLiveFinanceInputCode[];
} {
  const financeSha = env.DRTS_LIVE_FINANCE_CANDIDATE_SHA?.trim() || "";
  const genericSha = env.CANDIDATE_SHA?.trim() || "";
  if (financeSha && genericSha && financeSha !== genericSha) {
    return { sha: "", codes: ["candidate_sha_conflict"] };
  }
  const sha = financeSha || genericSha;
  if (!sha) {
    return { sha: "", codes: ["candidate_sha_not_provided"] };
  }
  return isValidFullSha(sha)
    ? { sha, codes: [] }
    : { sha: "", codes: ["candidate_sha_invalid_format"] };
}

function readSubmittedEvidence(env: NodeJS.ProcessEnv): {
  submitted: boolean;
  value: unknown;
  codes: SrLiveFinanceInputCode[];
} {
  const evidencePath = env.DRTS_LIVE_FINANCE_EVIDENCE_PATH?.trim() || "";
  if (!evidencePath) {
    return {
      submitted: false,
      value: null,
      codes: ["evidence_path_not_provided"],
    };
  }

  let text: string;
  try {
    if (!statSync(evidencePath).isFile()) {
      return {
        submitted: true,
        value: null,
        codes: ["evidence_file_unreadable"],
      };
    }
    text = readFileSync(evidencePath, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { submitted: false, value: null, codes: ["evidence_file_not_found"] }
      : { submitted: true, value: null, codes: ["evidence_file_unreadable"] };
  }

  try {
    return { submitted: true, value: JSON.parse(text) as unknown, codes: [] };
  } catch {
    // V8 parser messages quote the input, so the error itself is dropped.
    return { submitted: true, value: null, codes: ["evidence_json_invalid"] };
  }
}

/**
 * Nothing was submitted: evaluating an empty inventory makes the evaluator list
 * what each acceptance key still needs. It can never be accepted, because an
 * input code is always present alongside it.
 */
function emptyInventory(candidateSha: string): SrLiveFinanceEvidenceBundle {
  return {
    schema: SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
    parentTaskId: SR_LIVE_FINANCE_PARENT_TASK_ID,
    candidateSha,
    evidenceOrigin: "live_sandbox_run",
    sandboxAuthorization: null,
    scenarios: [],
    issuerEligibility: null,
    paymentRecovery: null,
    refundRecord: null,
    erpReconciliation: null,
  };
}

function resolveState(
  report: SrLiveFinanceEvaluationReport,
  inputCodes: readonly SrLiveFinanceInputCode[],
  passed: boolean,
): SrLiveFinanceLoadState {
  if (passed) {
    return "live_accepted";
  }
  if (inputCodes.some((code) => !MISSING_INPUT_CODES.has(code))) {
    return "rejected";
  }
  if (inputCodes.length > 0) {
    return "missing_input";
  }
  if (report.rejectionCodes.length > 0) {
    return "rejected";
  }
  return report.offlineCorrelationPassed
    ? "offline_correlation_only"
    : "missing_evidence";
}

function toGapCodes(fields: readonly string[]): string[] {
  return fields.map((field) => `stage_receipt_field_missing:${field}`);
}

/** Where each evaluator field the Stage receipt lacks counts as a gap. */
function stageFieldGaps(
  stage: StageReceiptConversion | null,
): Partial<Record<SrLiveFinanceRequiredAcceptanceKey, string[]>> {
  return stage
    ? {
        payment_recovery_reconciliation: toGapCodes([
          ...stage.missingScenarioFields,
          ...stage.missingRefundFields,
        ]),
        live_candidate_sha: toGapCodes(stage.missingProvenanceFields),
      }
    : {};
}

function listItems(
  report: SrLiveFinanceEvaluationReport,
  successGaps: readonly string[],
): SrLiveFinanceItems {
  return {
    scenarios: Object.fromEntries(
      SR_LIVE_FINANCE_PAYMENT_SCENARIOS.map((scenario) => {
        const { present, valid, rejectionCodes } =
          report.scenarioResults[scenario];
        return [
          scenario,
          present
            ? {
                status: valid ? "correlated_offline" : "rejected",
                codes: [
                  ...rejectionCodes,
                  // A Stage receipt never fills any other scenario.
                  ...(scenario === "success" ? successGaps : []),
                ],
              }
            : { status: "missing", codes: [`missing_scenario:${scenario}`] },
        ];
      }),
    ) as SrLiveFinanceItems["scenarios"],
    issuerEligibility: report.issuerClassification.category,
    paymentRecovery: report.paymentRecoveryClassification.category,
    refund: report.refundClassification.category,
    erpReconciliation: report.erpClassification.category,
  };
}

export function loadAndEvaluateFinanceEvidenceFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): SrLiveFinanceLoadResult {
  const expected = readExpectedCandidateSha(env);
  const evidence = readSubmittedEvidence(env);
  const stage = isStageReceipt(evidence.value)
    ? convertStageReceipt(evidence.value, expected.sha)
    : null;
  const stageRefused = stage !== null && stage.refusalCodes.length > 0;
  const stageGaps = stageFieldGaps(stage);
  const inputCodes: SrLiveFinanceInputCode[] = [
    ...evidence.codes,
    ...(stage?.refusalCodes ?? []),
    ...expected.codes,
  ];
  const options = { expectedCandidateSha: expected.sha };

  let report: SrLiveFinanceEvaluationReport;
  try {
    report = evaluateSrLiveFinanceEvidence(
      evidence.submitted
        ? (stage?.bundle ?? (evidence.value as SrLiveFinanceEvidenceBundle))
        : emptyInventory(expected.sha),
      options,
    );
  } catch {
    // An uncaught error could print evidence values, so only a code survives.
    inputCodes.push("evidence_evaluation_failed");
    report = evaluateSrLiveFinanceEvidence(
      null as unknown as SrLiveFinanceEvidenceBundle,
      options,
    );
  }

  const passed = inputCodes.length === 0 && report.liveAcceptancePassed;
  const gates = Object.fromEntries(
    SR_LIVE_FINANCE_REQUIRED_ACCEPTANCE_KEYS.map((key) => {
      const gate = report.gates[key];
      return [
        key,
        {
          // Without a submission there is nothing to reject, only gaps. A
          // refused Stage receipt is rejected for every key.
          status: !evidence.submitted
            ? "missing_evidence"
            : stageRefused
              ? "rejected"
              : gate.status,
          codes: [...inputCodes, ...gate.reasons, ...(stageGaps[key] ?? [])],
        },
      ];
    }),
  ) as SrLiveFinanceLoadResult["gates"];

  return {
    state: resolveState(report, inputCodes, passed),
    passed,
    inputCodes,
    rejectionCodes: evidence.submitted ? report.rejectionCodes : [],
    missingEvidence: [
      ...report.missingEvidence,
      ...Object.values(stageGaps).flat(),
    ],
    gates,
    items: listItems(report, toGapCodes(stage?.missingScenarioFields ?? [])),
  };
}

const entryPath = process.argv[1];
if (entryPath && path.resolve(entryPath) === fileURLToPath(import.meta.url)) {
  const result = loadAndEvaluateFinanceEvidenceFromEnv();
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.passed ? 0 : NOT_ACCEPTED_EXIT_CODE;
}
