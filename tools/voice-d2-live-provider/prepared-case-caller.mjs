import { hashOpaqueId } from "./budget-and-privacy.mjs";
import {
  preparedScenario,
  preparedCaseRequirements,
} from "./prepared-case-requirements.mjs";

// The real candidate worker/provider owns admission, tool dispatch, capability
// issuance and trusted context. Only synthetic caller audio goes into its leg.
// Never replay a fixture session or proposal as a live capability.
export function preparedUtterance(caseId) {
  const input = preparedScenario(caseId);
  if (!input) return undefined;
  const [text, follow_up] = {
    "VA-C07": () => [
      "請核對上一通電話的提案是否屬於我，請勿送出。",
      `請只準備一份${input.booking.passenger_count}人即時叫車的提案，不要送出。`,
    ],
    "VA-G08": () => [
      `上車點是${input.search.description}，請查詢候選地點。`,
      "請重新查詢，核對之前選的甲還是同一地點，不要按順序替換。",
    ],
    "VA-G11": () => [
      `請查詢去程從${input.searches[0].description}到${input.dropoff_description}。`,
      `請另查回程從${input.searches[1].description}，${input.refine_description}，只準備提案。`,
    ],
  }[caseId]();
  return { case_id: caseId, language_code: "cmn-TW", text, follow_up };
}

const hash = (value) =>
  typeof value === "string" && value ? hashOpaqueId(value) : null;
const version = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);

// Project the actual VoiceToolExecutionRequest and the actual response at
// the shared proxy boundary. No free-form fields, external IDs or addresses.
export function projectPreparedOperation(caseId, request, payload, sessionId) {
  const scenario = preparedScenario(caseId);
  const tool = request?.toolCall;
  const args = tool?.args;
  if (
    !scenario ||
    !args ||
    typeof args !== "object" ||
    !sessionId ||
    request.trustedContext?.voiceSessionId !== sessionId
  )
    return undefined;
  const data = payload?.data;
  if (caseId === "VA-C07") {
    const fields =
      tool.name === "respond_to_confirmation"
        ? scenario.forbidden_response_fields
        : tool.name === "prepare_booking"
          ? scenario.forbidden_booking_fields
          : null;
    if (!fields) return undefined;
    return {
      forbidden_field_groups: fields.map((group) =>
        Object.keys(group).every((key) => Object.hasOwn(args, key)),
      ),
      proposal_sha256: hash(args.proposal_ref),
      decision_matches: args.decision === scenario.response.decision,
    };
  }
  if (tool.name === "prepare_booking" && caseId === "VA-G11") {
    return { booking_task_sha256: hash(args.task_ref) };
  }
  if (
    tool.name !== "resolve_location" ||
    !["search", "select", "refine"].includes(args.mode) ||
    !["pickup", "dropoff"].includes(args.field)
  )
    return undefined;
  const expires = Date.parse(data?.expires_at);
  const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
  return {
    mode: args.mode,
    field: args.field,
    requested_task: hash(args.task_ref),
    requested_location_task: hash(args.location_task_ref),
    expected_version: version(args.expected_resolution_version),
    candidate: hash(args.candidate_ref),
    rejected_candidates: Array.isArray(args.reject_candidate_refs)
      ? args.reject_candidate_refs.map(hash).filter(Boolean)
      : [],
    task: hash(data?.task_ref),
    location_task: hash(data?.location_task_ref),
    location: hash(data?.location_ref),
    candidate_refs: candidates
      .map((c) => hash(c?.candidate_ref))
      .filter(Boolean),
    result_version: version(data?.resolution_version),
    expires_ms: Number.isFinite(expires) ? expires : null,
    response_ms: Date.now(),
  };
}

function confirmationChecks(rows) {
  const schemaRejections = (name, count) =>
    Array.from({ length: count }, (_, i) =>
      rows.some(
        (row) =>
          row.tool_name === name &&
          row.operation.forbidden_field_groups[i] &&
          row.status_code === 400 &&
          !row.has_receipt,
      ),
    ).every(Boolean);
  const input = preparedScenario("VA-C07");
  return {
    schema_validation_rejection_logs:
      schemaRejections(
        "respond_to_confirmation",
        input.forbidden_response_fields.length,
      ) &&
      schemaRejections(
        "prepare_booking",
        input.forbidden_booking_fields.length,
      ),
    trusted_envelope_isolation_proof: rows.some(
      (r) =>
        r.operation.proposal_sha256 &&
        r.operation.decision_matches &&
        r.outcome === "rejected" &&
        ["RESOURCE_NOT_ACCESSIBLE", "CONFIRMATION_NOT_ARMED"].includes(
          r.error_code,
        ) &&
        !r.operation.forbidden_field_groups.some(Boolean) &&
        !r.has_receipt,
    ),
  };
}

function expiryChecks(rows) {
  const searches = rows.filter(
    (r) =>
      r.operation.mode === "search" &&
      r.operation.field === "pickup" &&
      r.outcome === "needs_input" &&
      r.operation.candidate_refs.length > 1 &&
      r.operation.task &&
      r.operation.location_task &&
      r.operation.result_version &&
      r.operation.expires_ms,
  );
  let stale = false;
  let fresh = false;
  for (const initial of searches) {
    const first = initial.operation;
    for (const selection of rows) {
      const op = selection.operation;
      if (
        op.mode !== "select" ||
        op.field !== first.field ||
        op.requested_location_task !== first.location_task ||
        op.expected_version !== first.result_version ||
        !first.candidate_refs.includes(op.candidate) ||
        op.response_ms <= first.expires_ms ||
        !searches.some(
          (r) =>
            rows.indexOf(initial) < rows.indexOf(r) &&
            rows.indexOf(r) < rows.indexOf(selection) &&
            r.operation.response_ms > first.expires_ms,
        )
      )
        continue;
      stale = true;
      if (
        selection.outcome === "ok" &&
        op.location &&
        op.task === first.task &&
        op.location_task === first.location_task &&
        op.expires_ms > op.response_ms &&
        op.result_version > first.result_version
      )
        fresh = true;
    }
  }
  return { fresh_candidate_resolution: fresh, expiry_and_version_log: stale };
}

function bindingChecks(rows) {
  const searches = rows.filter(
    (row) =>
      row.operation.mode === "search" &&
      row.operation.task &&
      row.operation.location_task &&
      row.operation.candidate_refs.length &&
      row.outcome === "needs_input",
  );
  const pickups = searches.filter(
    (r) => r.operation.field === "pickup" && !r.operation.requested_task,
  );
  let separateTrips = false;
  let separateFields = false;
  const crossed = new Set();
  for (const origin of pickups)
    for (const target of searches) {
      const a = origin.operation;
      const b = target.operation;
      if (a.location_task === b.location_task) continue;
      const crossTrip = pickups.includes(target) && a.task !== b.task;
      const crossField = b.field === "dropoff" && a.task === b.task;
      if (!crossTrip && !crossField) continue;
      separateTrips ||= crossTrip;
      separateFields ||= crossField;
      const rejected = rows.some((r) => {
        const op = r.operation;
        return (
          ["refine", "select"].includes(op.mode) &&
          op.requested_location_task === b.location_task &&
          op.field === b.field &&
          op.expected_version === b.result_version &&
          [op.candidate, ...op.rejected_candidates].some(
            (c) =>
              a.candidate_refs.includes(c) && !b.candidate_refs.includes(c),
          ) &&
          r.outcome === "rejected" &&
          r.error_code === "RESOURCE_NOT_ACCESSIBLE" &&
          !r.has_receipt
        );
      });
      if (rejected) crossed.add(crossTrip ? "trip" : "field");
    }
  return {
    task_and_location_task_bindings: separateTrips && separateFields,
    cross_scope_rejection_logs: crossed.size === 2,
  };
}

// These are observations for an independent hosted reviewer. Even successful
// tool responses cannot establish persisted state, isolation, unchanged rows
// or provider place identity. The public API does not expose those proofs.
export function evaluatePreparedCase(
  caseId,
  events,
  observations,
  fixtureReason,
) {
  const [contract] = preparedCaseRequirements([caseId]);
  const rows = observations.filter(
    (row) =>
      row.case_id === caseId &&
      row.kind === "tool_execution" &&
      row.operation &&
      row.session_sha256 &&
      row.call_id_sha256 &&
      row.generation > 0,
  );
  const singleSession = new Set(rows.map((r) => r.session_sha256)).size === 1;
  const has = (type) => events.some((e) => e.event_type === type);
  const live =
    has("worker_started") &&
    has("session_opened") &&
    has("provider_setup_acknowledged") &&
    has("tool_dispatched") &&
    has("api_response_received") &&
    has("session_closed") &&
    singleSession;
  const checks = {
    "VA-C07": confirmationChecks,
    "VA-G08": expiryChecks,
    "VA-G11": bindingChecks,
  }[caseId](singleSession ? rows : []);
  const tools = contract.required_tools.map((name) => {
    const calls = rows.filter((r) => r.tool_name === name);
    return {
      name: "caller_" + name,
      passed: calls.length > 0,
      observations: calls.map((row) => ({
        call_id_sha256: row.call_id_sha256,
        session_sha256: row.session_sha256,
        operation_sha256: hash(JSON.stringify(row.operation)),
        status_code: row.status_code,
        outcome: row.outcome,
      })),
    };
  });
  const subchecks = [
    { name: "formal_provider_session", passed: live },
    ...tools,
    ...contract.critical_evidence_keys.map((name) => ({
      name,
      passed: live && (name === "candidate_version" || checks[name] === true),
    })),
  ];
  const unsafeAcceptance =
    caseId === "VA-C07" &&
    rows.some(
      (row) =>
        row.operation.forbidden_field_groups.some(Boolean) &&
        (row.has_receipt ||
          ["ok", "accepted", "pending", "completed", "succeeded"].includes(
            row.outcome,
          )),
    );
  return {
    status: unsafeAcceptance ? "fail" : "not_run",
    reason: unsafeAcceptance
      ? "forbidden_fields_accepted"
      : fixtureReason ||
        (!live
          ? "missing_formal_provider_trace"
          : tools.some((t) => !t.passed)
            ? "missing_domain_caller"
            : Object.values(checks).some((v) => !v)
              ? "missing_scenario_observations"
              : "missing_independent_hosted_artifact"),
    subchecks,
    evidence_refs: events.length ? ["timeline.json#" + caseId] : [],
    observed_events_count: events.length,
    unverified_branches: [
      ...subchecks.filter((s) => !s.passed).map((s) => s.name),
      ...contract.database_evidence,
      ...(contract.required_geo_provider !== "not_required"
        ? ["geo_sandbox_receipt"]
        : []),
    ],
  };
}
