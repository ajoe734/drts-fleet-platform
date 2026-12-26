import { pathToFileURL } from "node:url";
import {
  PREPARED_CASE_IDS,
  preparedCaseRequirements,
  preparedBudget,
} from "./prepared-case-requirements.mjs";

export const D2_CASE_IDS = Object.freeze([
  "VA-R01",
  "VA-R03",
  "VA-R05",
  "VA-R06",
  "VA-A01",
  "VA-A02",
  "VA-A04",
  "VA-A05",
]);

// All errors crossing the public runner boundary are fixed codes. Inputs,
// provider exceptions, transcripts and identity values never enter a diagnostic.
function requireValue(condition, code) {
  if (!condition) throw new Error(code);
}

export function parseDispatchInputs({ candidate_sha, cases, dry_run = true }) {
  requireValue(
    typeof candidate_sha === "string" &&
      /^[a-f0-9]{40}$/.test(candidate_sha) &&
      candidate_sha.length === 40,
    "invalid_candidate_sha",
  );
  const requested = typeof cases === "string" ? cases.split(",") : cases;
  requireValue(
    Array.isArray(requested) && requested.length > 0,
    "invalid_case_list",
  );
  const unique = new Set();
  for (const input of requested) {
    requireValue(typeof input === "string", "invalid_case_list");
    const id = input.trim();
    requireValue(
      D2_CASE_IDS.includes(id) || PREPARED_CASE_IDS.includes(id),
      "invalid_case_list",
    );
    unique.add(id);
  }
  requireValue(
    dry_run === true ||
      dry_run === false ||
      dry_run === "true" ||
      dry_run === "false",
    "invalid_dry_run",
  );
  const isDryRun = dry_run === true || dry_run === "true";
  const selected = [...unique];
  const requirements = preparedCaseRequirements(selected);
  const budget =
    !isDryRun && requirements.length
      ? preparedBudget(candidate_sha, selected)
      : null;
  return {
    candidate_sha,
    cases: selected,
    dry_run: isDryRun,
    ...(budget ? { prepared_budget: budget } : {}),
    ...(requirements.length
      ? { prepared_case_requirements: requirements }
      : {}),
  };
}

const NOT_RUN_REASONS = new Set([
  "dry_run",
  "no_hosted_evidence",
  "missing_iam",
  "budget_unverified",
  "budget_exhausted",
  "fixture_unavailable",
  "provider_protocol_has_no_arguments_delta",
  "provider_unavailable",
  "missing_database",
  "schema_mismatch",
]);

// Keep all eight rows in the companion output, including cases omitted by the
// operator. This function never creates a provider pass, synthetic interaction
// count, artifact receipt or cohort denominator from a dispatch request.
export function buildNotRunCaseResults(inputs, reason = "no_hosted_evidence") {
  const selected = parseDispatchInputs(inputs);
  requireValue(NOT_RUN_REASONS.has(reason), "invalid_not_run_reason");
  return {
    candidate_sha: selected.candidate_sha,
    synthetic: true,
    dry_run: selected.dry_run,
    case_results: [
      ...D2_CASE_IDS,
      ...selected.cases.filter((id) => PREPARED_CASE_IDS.includes(id)),
    ].map((case_id) => ({
      case_id,
      status: "not_run",
      reason: selected.cases.includes(case_id) ? reason : "not_selected",
      evidence_refs: [],
    })),
  };
}

const EVENT_TYPES = new Set([
  "worker_started",
  "session_opened",
  "provider_setup_acknowledged",
  "argument_delta",
  "arguments_complete",
  "tool_dispatched",
  "api_response_received",
  "provider_schema_rejected",
  "tool_result_sent",
  "operation_accepted",
  "terminal_receipt_observed",
  "caller_interrupted",
  "output_fenced",
  "provider_disconnected",
  "session_reconnected",
  "snapshot_loaded",
  "proposal_revalidated",
  "stale_generation_rejected",
  "audio_output_observed",
  "handoff_event_observed",
  "configuration_rejected",
  "session_closed",
]);
const EVENT_FIELDS = new Set([
  "case_id",
  "event_type",
  "elapsed_ms",
  "correlation_sha256",
  "generation",
]);
// VA-R05 links four events across two sources. `correlation_sha256` names the
// provider call on the API events and the media connection on the call events,
// so it can never link one kind to the other. These named digests do.
const BINDING_FIELDS_BY_EVENT_TYPE = new Map([
  ["operation_accepted", ["session_sha256", "operation_ref_sha256"]],
  ["terminal_receipt_observed", ["session_sha256", "operation_ref_sha256"]],
  ["caller_interrupted", ["session_sha256"]],
  ["output_fenced", ["session_sha256"]],
]);
const HEX_DIGEST_RE = /^[a-f0-9]{64}$/;

// voiceOperationReceiptViewSchema.state (packages/contracts), split by whether
// the operation still has a result to come.
export const OPEN_OPERATION_STATUSES = new Set([
  "accepted",
  "pending",
  "unknown",
]);
const FINAL_OPERATION_STATUSES = new Set(["succeeded", "rejected", "failed"]);

function isToolAnswer(observation) {
  return (
    observation?.kind === "tool_execution" &&
    observation.status_code >= 200 &&
    observation.status_code < 300
  );
}

/**
 * Whether an answer states that this operation has its final result. Only the
 * operation's own state says so, never the answer's outcome: apps/api reports a
 * failed operation in "ok", "rejected" and "pending" answers alike, and reports
 * an open one as "ok" too. The answer may be about the other operation of the
 * same rebooking.
 */
export function statesFinalResult(observation, operationRefSha256) {
  return (
    isToolAnswer(observation) &&
    HEX_DIGEST_RE.test(operationRefSha256) &&
    [observation, ...(observation.related_operations ?? [])].some(
      (stated) =>
        stated.operation_ref_sha256 === operationRefSha256 &&
        FINAL_OPERATION_STATUSES.has(stated.operation_status),
    )
  );
}

/**
 * The answer that leaves a confirmed operation open. Outcome "pending" is not
 * enough: when the confirmation was stored but its COMMIT reply was lost,
 * apps/api answers "pending" together with the state of the stored receipt,
 * which can already be final (voice-domain-tool-ports.ts, uncertainFailure).
 */
export function isPendingOperationAnswer(observation) {
  return (
    isToolAnswer(observation) &&
    observation.tool_name === "respond_to_confirmation" &&
    observation.outcome === "pending" &&
    !statesFinalResult(observation, observation.operation_ref_sha256)
  );
}

// Validate the public timeline projection only. The hosted collector must hash
// opaque identifiers before calling this function. A valid envelope only
// describes its shape; a case verdict still needs independently observed events.
export function validateEvidenceEvent(event) {
  requireValue(
    event !== null && typeof event === "object" && !Array.isArray(event),
    "invalid_evidence_event",
  );
  const bindingFields =
    BINDING_FIELDS_BY_EVENT_TYPE.get(event.event_type) ?? [];
  requireValue(
    Object.keys(event).every(
      (key) => EVENT_FIELDS.has(key) || bindingFields.includes(key),
    ),
    "invalid_evidence_event",
  );
  requireValue(
    (D2_CASE_IDS.includes(event.case_id) ||
      PREPARED_CASE_IDS.includes(event.case_id)) &&
      EVENT_TYPES.has(event.event_type) &&
      Number.isSafeInteger(event.elapsed_ms) &&
      event.elapsed_ms >= 0 &&
      event.elapsed_ms <= 15 * 60 * 1000,
    "invalid_evidence_event",
  );
  requireValue(
    event.correlation_sha256 === undefined ||
      (typeof event.correlation_sha256 === "string" &&
        event.correlation_sha256.length === 64 &&
        HEX_DIGEST_RE.test(event.correlation_sha256)),
    "invalid_evidence_event",
  );
  const bindings = bindingFields.filter((key) => event[key] !== undefined);
  requireValue(
    bindings.every(
      (key) =>
        typeof event[key] === "string" &&
        event[key].length === 64 &&
        HEX_DIGEST_RE.test(event[key]),
    ),
    "invalid_evidence_event",
  );
  requireValue(
    event.generation === undefined ||
      (Number.isSafeInteger(event.generation) && event.generation >= 0),
    "invalid_evidence_event",
  );
  // Return only validated primitive fields, never caller-controlled JSON
  // serialization hooks, prototypes or unrelated properties.
  return {
    case_id: event.case_id,
    event_type: event.event_type,
    elapsed_ms: event.elapsed_ms,
    ...(event.correlation_sha256 === undefined
      ? {}
      : { correlation_sha256: event.correlation_sha256 }),
    ...(event.generation === undefined ? {} : { generation: event.generation }),
    ...Object.fromEntries(bindings.map((key) => [key, event[key]])),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const inputs = parseDispatchInputs({
      candidate_sha: process.env.CANDIDATE_SHA,
      cases: process.env.CASES,
      dry_run: process.env.DRY_RUN,
    });
    process.stdout.write(JSON.stringify(inputs) + "\n");
  } catch (error) {
    process.stderr.write(error.message + "\n");
    process.exitCode = 2;
  }
}
