/**
 * SR-LIVE-FINANCE-001-DEV-2 — reads the submitted finance evidence and the
 * independently supplied candidate SHA from the environment, then hands both to
 * `evaluateSrLiveFinanceEvidence`. All acceptance rules stay in `evidence.ts`;
 * this module only adds codes for unusable input.
 *
 * The evidence path may also name raw ECPay Stage receipts
 * (`pax-psp-sandbox-evidence/v1`): the unpacked artifact directory of one run,
 * or a single receipt. `stage-receipt.ts` converts them first; the same
 * evaluator then judges all of them at once.
 *
 * Every value it returns is a fixed code, an acceptance key or a boolean. File
 * paths, SHAs, parser messages and evidence values are never returned.
 *
 * `live-finance.spec.ts` runs this file in a child process because Playwright's
 * shared config cannot compile the Nest parameter decorators that `evidence.ts`
 * pulls in through `payment-method.service.ts`.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SR_LIVE_FINANCE_EVIDENCE_SCHEMA,
  SR_LIVE_FINANCE_PARENT_TASK_ID,
  SR_LIVE_FINANCE_PAYMENT_SCENARIOS,
  SR_LIVE_FINANCE_REQUIRED_ACCEPTANCE_KEYS,
  evaluateSrLiveFinanceEvidence,
  isValidFullSha,
  validatePaymentScenarioReceipt,
  type GateEvaluation,
  type SrLiveFinanceEvaluationReport,
  type SrLiveFinanceEvidenceBundle,
  type SrLiveFinancePaymentScenario,
  type SrLiveFinanceRequiredAcceptanceKey,
} from "./evidence";
import {
  convertStageReceipts,
  isStageReceipt,
  type JsonObject,
  type StageReceiptConversion,
  type StageReceiptGaps,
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
  | "stage_receipt_unrecognized"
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

interface SubmittedEvidence {
  submitted: boolean;
  value: unknown;
  /** Set when the submission consists of Stage receipts, not a bundle. */
  stageReceipts: readonly JsonObject[] | null;
  codes: SrLiveFinanceInputCode[];
}

/** The recorder names its receipts `evidence.json` and `evidence-<scenario>.json`. */
const STAGE_RECEIPT_FILE_NAME = /^evidence(?:-.+)?\.json$/;

function noEvidence(
  code: SrLiveFinanceInputCode,
  submitted: boolean,
): SubmittedEvidence {
  return { submitted, value: null, stageReceipts: null, codes: [code] };
}

function readJsonFile(
  file: string,
): { value: unknown } | { code: SrLiveFinanceInputCode } {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return { code: "evidence_file_unreadable" };
  }
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    // V8 parser messages quote the input, so the error itself is dropped.
    return { code: "evidence_json_invalid" };
  }
}

/** One unusable receipt file makes the directory unusable as a whole. */
function readStageReceiptDirectory(files: readonly string[]) {
  const stageReceipts: JsonObject[] = [];
  for (const file of files) {
    const read = readJsonFile(file);
    if ("code" in read) {
      return noEvidence(read.code, true);
    }
    if (!isStageReceipt(read.value)) {
      return noEvidence("stage_receipt_unrecognized", true);
    }
    stageReceipts.push(read.value);
  }
  return stageReceipts.length > 0
    ? { submitted: true, value: null, stageReceipts, codes: [] }
    : noEvidence("evidence_file_not_found", false);
}

function readSubmittedEvidence(env: NodeJS.ProcessEnv): SubmittedEvidence {
  const evidencePath = env.DRTS_LIVE_FINANCE_EVIDENCE_PATH?.trim() || "";
  if (!evidencePath) {
    return noEvidence("evidence_path_not_provided", false);
  }

  try {
    const stats = statSync(evidencePath);
    if (stats.isDirectory()) {
      return readStageReceiptDirectory(
        readdirSync(evidencePath)
          .filter((name) => STAGE_RECEIPT_FILE_NAME.test(name))
          .sort()
          .map((name) => path.join(evidencePath, name)),
      );
    }
    if (!stats.isFile()) {
      return noEvidence("evidence_file_unreadable", true);
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? noEvidence("evidence_file_not_found", false)
      : noEvidence("evidence_file_unreadable", true);
  }

  const read = readJsonFile(evidencePath);
  if ("code" in read) {
    return noEvidence(read.code, true);
  }
  return {
    submitted: true,
    value: read.value,
    stageReceipts: isStageReceipt(read.value) ? [read.value] : null,
    codes: [],
  };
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

type ScenarioCodes = Partial<Record<SrLiveFinancePaymentScenario, string[]>>;

function toGapCodes(
  stage: StageReceiptConversion | null,
  ...kinds: readonly (keyof StageReceiptGaps)[]
): ScenarioCodes {
  return Object.fromEntries(
    Object.entries(stage?.gaps ?? {}).map(([scenario, gaps]) => [
      scenario,
      kinds.flatMap((kind) =>
        gaps[kind].map(
          (field) => `stage_receipt_field_missing:${scenario}:${field}`,
        ),
      ),
    ]),
  );
}

/** Where each evaluator field a Stage receipt lacks counts as a gap. */
function stageFieldGaps(
  stage: StageReceiptConversion | null,
): Partial<Record<SrLiveFinanceRequiredAcceptanceKey, string[]>> {
  return {
    payment_recovery_reconciliation: Object.values(
      toGapCodes(stage, "scenarioFields", "refundFields"),
    ).flat(),
    live_candidate_sha: Object.values(
      toGapCodes(stage, "provenanceFields"),
    ).flat(),
  };
}

/**
 * The evaluator lists missing evidence for all scenarios together, so each
 * receipt is read once more to say which scenario a code belongs to. A code the
 * joint report does not hold is dropped: that report stays the only judgement.
 */
function missingEvidenceByScenario(
  bundle: SrLiveFinanceEvidenceBundle,
  report: SrLiveFinanceEvaluationReport,
): ScenarioCodes {
  const codes: ScenarioCodes = {};
  const scenarios: unknown = bundle?.scenarios;
  for (const receipt of Array.isArray(scenarios) ? scenarios : []) {
    const scenario = SR_LIVE_FINANCE_PAYMENT_SCENARIOS.find(
      (name) => name === receipt?.scenario,
    );
    if (scenario) {
      codes[scenario] = validatePaymentScenarioReceipt(
        receipt,
        report.expectedCandidateSha,
      ).missingEvidence.filter((code) => report.missingEvidence.includes(code));
    }
  }
  return codes;
}

function listItems(
  report: SrLiveFinanceEvaluationReport,
  stage: StageReceiptConversion | null,
  scenarioMissingEvidence: ScenarioCodes,
): SrLiveFinanceItems {
  const scenarioGaps = toGapCodes(stage, "scenarioFields");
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
                  ...(scenarioMissingEvidence[scenario] ?? []),
                  ...(scenarioGaps[scenario] ?? []),
                ],
              }
            : {
                status: "missing",
                codes: [
                  `missing_scenario:${scenario}`,
                  // Says which receipt of a refused set was at fault.
                  ...(stage?.refusals ?? [])
                    .filter((refusal) => refusal.scenario === scenario)
                    .map((refusal) => refusal.code),
                ],
              },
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
  const stage = evidence.stageReceipts
    ? convertStageReceipts(evidence.stageReceipts, expected.sha)
    : null;
  const refusalCodes = [
    ...new Set((stage?.refusals ?? []).map(({ code }) => code)),
  ];
  const stageGaps = stageFieldGaps(stage);
  const inputCodes: SrLiveFinanceInputCode[] = [
    ...evidence.codes,
    ...refusalCodes,
    ...expected.codes,
  ];
  const options = { expectedCandidateSha: expected.sha };

  const bundle = evidence.submitted
    ? (stage?.bundle ?? (evidence.value as SrLiveFinanceEvidenceBundle))
    : emptyInventory(expected.sha);

  let report: SrLiveFinanceEvaluationReport;
  let scenarioMissingEvidence: ScenarioCodes = {};
  try {
    report = evaluateSrLiveFinanceEvidence(bundle, options);
    scenarioMissingEvidence = missingEvidenceByScenario(bundle, report);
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
            : refusalCodes.length > 0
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
    items: listItems(report, stage, scenarioMissingEvidence),
  };
}

const entryPath = process.argv[1];
if (entryPath && path.resolve(entryPath) === fileURLToPath(import.meta.url)) {
  const result = loadAndEvaluateFinanceEvidenceFromEnv();
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.passed ? 0 : NOT_ACCEPTED_EXIT_CODE;
}
