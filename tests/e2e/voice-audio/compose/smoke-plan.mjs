import { loadCaseMap } from "../case-map/case-map.mjs";
import { STATUSES } from "../evidence/format.mjs";

// Acceptance §4.2 / case-map.mjs SMOKE_PLAN. COMPOSE's run.mjs selects and
// schedules exactly these ten steps in this order; this module only reads
// the formal loadCaseMap() output and never executes a call, so every
// status produced here must remain the canonical "not_run".
export const SMOKE_STEP_IDS = Object.freeze([
  "sip_basic",
  "booking_happy_path",
  "dispatch_readback",
  "barge_in",
  "ambiguous_location",
  "mixed_language",
  "handoff",
  "hangup_recovery",
  "provider_api_fault",
  "reservation_change_cancel",
]);

const NOT_RUN = "not_run";
const NON_MUTATING_TOOL_LOOP_CHECK = "non_mutating_tool_loop";
const BOOKING_RECEIPT_CHECK = "booking_receipt";
const BOOKING_HAPPY_PATH_STEP = "booking_happy_path";
const DISPATCH_READBACK_STEP = "dispatch_readback";
const RECEIPT_REUSE_CANDIDATE_PATTERN = /same_booking_receipt/i;
const RECEIPT_REUSE_PATTERN = /^same_booking_receipt_as_step_([1-9]\d*)$/;
const D2_LIVE = "D2_formal_composition_live_provider";
const D4_PILOT = "D4_pilot_cutover";
const D2_PROFILE_EVIDENCE_CLASS = "D2_sip_audio_live_provider";
const DISPATCH_POOL = "isolated_dispatch_pool";
const DISPATCH_OUTBOX_ONLY = "isolated_dispatch_outbox_only";
const PROVIDER_API_FAULT_STEP = "provider_api_fault";
const PROVIDER_FAULT_D2_CASE_ID = "VA-R06";
const PROVIDER_FAULT_D1_SUPPORT_CASE_ID = "VA-R04";
const API_TIMEOUT_FAULT_VARIANT_ID = "d2_api_timeout_fault_variant";
const PROVIDER_FAULT_D1_SUPPORT_APPROVALS = Object.freeze([
  "isolated_hosted_runner",
  DISPATCH_OUTBOX_ONLY,
]);
const PROVIDER_FAULT_VARIANT_APPROVALS = Object.freeze([
  "isolated_hosted_runner",
  "audio_provenance",
  "live_provider_budget",
  DISPATCH_POOL,
]);

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function requireNotRun(status, path) {
  requireValue(STATUSES.includes(status), `invalid_execution_status:${path}`);
  requireValue(status === NOT_RUN, `unexpected_execution_status:${path}`);
}

function approvalsFor(row, layer) {
  const approvals = row?.unverified_approvals?.[layer];
  requireValue(
    Array.isArray(approvals),
    `missing_approval:${row?.case_id ?? "unknown"}:${layer}`,
  );
  return approvals;
}

function mapDense(list, errorMessage, mapper) {
  requireValue(Array.isArray(list), errorMessage);
  const items = [];
  for (let index = 0; index < list.length; index += 1) {
    requireValue(Object.hasOwn(list, index), errorMessage);
    items.push(mapper(list[index], index));
  }
  return items;
}

function requireKnownApprovals(approvals, approvalRequirements, path) {
  for (let index = 0; index < approvals.length; index += 1) {
    const key = approvals[index];
    requireValue(
      Object.hasOwn(approvals, index) &&
        typeof key === "string" &&
        Object.hasOwn(approvalRequirements, key),
      `unknown_reference:${path}:${String(key)}`,
    );
  }
}

function referenceEntry(caseId, layer, role, byId, approvalRequirements) {
  requireValue(
    typeof caseId === "string" && caseId.length > 0 && byId.has(caseId),
    `missing_case:${String(caseId)}`,
  );
  const row = byId.get(caseId);
  const requiredEvidenceLevels = mapDense(
    row.required_evidence_levels,
    `invalid_evidence_levels:${caseId}`,
    (level) => {
      requireValue(
        typeof level === "string" && level.length > 0,
        `invalid_evidence_levels:${caseId}`,
      );
      return level;
    },
  );
  requireValue(
    new Set(requiredEvidenceLevels).size === requiredEvidenceLevels.length,
    `invalid_evidence_levels:${caseId}`,
  );
  const approvals = approvalsFor(row, layer);
  requireKnownApprovals(approvals, approvalRequirements, caseId);
  requireNotRun(row.harness_status, caseId);
  return {
    case_id: caseId,
    role,
    required_evidence_levels: requiredEvidenceLevels,
    execution_status: row.harness_status,
    pending_approvals: [...approvals],
  };
}

function variantEntry(variant, byId, approvalRequirements) {
  requireValue(
    typeof variant?.id === "string" && variant.id.length > 0,
    "unknown_reference:variant_id",
  );
  requireValue(
    typeof variant.reference_case_id === "string" &&
      variant.reference_case_id.length > 0 &&
      byId.has(variant.reference_case_id),
    `missing_case:${String(variant.reference_case_id)}`,
  );
  requireValue(
    Array.isArray(variant.unverified_approvals),
    `missing_approval:${variant.id}`,
  );
  requireKnownApprovals(
    variant.unverified_approvals,
    approvalRequirements,
    variant.id,
  );
  requireNotRun(variant.harness_status, variant.id);
  return {
    id: variant.id,
    role: "selectable",
    reference_case_id: variant.reference_case_id,
    profile: variant.profile,
    execution_status: variant.harness_status,
    pending_approvals: [...variant.unverified_approvals],
  };
}

function receiptReuseOrders(step) {
  const orders = [];
  for (let index = 0; index < step.checks.length; index += 1) {
    requireValue(
      Object.hasOwn(step.checks, index),
      `invalid_receipt_binding:${step.id}`,
    );
    const check = step.checks[index];
    requireValue(
      typeof check === "string" && check.trim().length > 0,
      `invalid_receipt_binding:${step.id}`,
    );
    if (!RECEIPT_REUSE_CANDIDATE_PATTERN.test(check)) {
      continue;
    }
    const match = RECEIPT_REUSE_PATTERN.exec(check);
    requireValue(match !== null, `invalid_receipt_binding:${step.id}`);
    const order = Number(match[1]);
    requireValue(
      Number.isSafeInteger(order),
      `invalid_receipt_binding:${step.id}`,
    );
    orders.push(order);
  }
  return orders;
}

function orderedSteps(smoke) {
  requireValue(
    Array.isArray(smoke) && smoke.length === SMOKE_STEP_IDS.length,
    "invalid_smoke_count",
  );
  const byOrder = new Map();
  for (const step of smoke) {
    requireValue(
      Number.isInteger(step?.order) &&
        step.order >= 1 &&
        step.order <= SMOKE_STEP_IDS.length,
      `invalid_order_value:${step?.id ?? "unknown"}`,
    );
    requireValue(!byOrder.has(step.order), `duplicate_order:${step.order}`);
    byOrder.set(step.order, step);
  }
  const ordered = [];
  for (let order = 1; order <= SMOKE_STEP_IDS.length; order += 1) {
    const step = byOrder.get(order);
    requireValue(step, `missing_smoke_step:${order}`);
    requireValue(
      step.id === SMOKE_STEP_IDS[order - 1],
      `unexpected_smoke_id:${order}:${step.id}`,
    );
    ordered.push(step);
  }
  return ordered;
}

function snapshotD1Outbox(outbox) {
  if (outbox === null) return null;
  return Object.freeze({
    ...outbox,
    disabled_consumers: Object.freeze([...outbox.disabled_consumers]),
  });
}

function snapshotD2Profile({ rtp, transcoding_evidence, ...fields }) {
  return Object.freeze({
    fields: Object.freeze(fields),
    rtp: Object.freeze({ ...rtp }),
    transcodingEvidence: Object.freeze([...transcoding_evidence]),
  });
}

function snapshotD2Prerequisites(d2) {
  if (d2 === null) return null;
  return Object.freeze({
    profile: d2.profile,
    audioInput: Object.freeze({
      utteranceRefs: Object.freeze([...d2.audio_input.utterance_refs]),
      needsScenarioAudioTrigger: d2.audio_input.needs_scenario_audio_trigger,
    }),
    providerProtocolFeatures: Object.freeze([...d2.provider_protocol_features]),
  });
}

// Keep the formal requirements independent of the caller's mutable case map.
// Steps own checks and selections. Cases own levels, prerequisites and approvals.
const {
  smoke: formalSmoke,
  cases: formalCases,
  d2_profile: formalD2Profile,
} = loadCaseMap();
const REQUIRED_D2_PROFILE = snapshotD2Profile(formalD2Profile);
const REQUIRED_STEPS = orderedSteps(formalSmoke).map((step) => ({
  checks: Object.freeze(step.checks),
  d2: Object.freeze(step.d2_case_ids),
}));
const REQUIRED_CASES = new Map(
  formalCases.map((row) => [
    row.case_id,
    Object.freeze({
      evidenceLevels: Object.freeze([...row.required_evidence_levels]),
      d1Outbox: snapshotD1Outbox(row.prerequisites.d1_dispatch_outbox),
      d2: snapshotD2Prerequisites(row.prerequisites.d2),
      d2Approvals: Object.freeze([...approvalsFor(row, "d2")]),
    }),
  ]),
);

function requireStepChecks(step) {
  const { checks } = REQUIRED_STEPS[step.order - 1];
  requireValue(
    checks.every((check) => step.checks.includes(check)),
    `missing_checks:${step.id}`,
  );
}

function stepsByCheck(plan, check) {
  return plan.filter((step) => step.checks.includes(check));
}

// Acceptance item 2: step 1's non-mutating tool loop must precede isolated
// booking creation (any step whose checks actually create a receipt).
function requireToolLoopPrecedesBooking(plan) {
  const toolLoopSteps = stepsByCheck(plan, NON_MUTATING_TOOL_LOOP_CHECK);
  requireValue(toolLoopSteps.length === 1, "missing_non_mutating_tool_loop");
  const bookingSteps = stepsByCheck(plan, BOOKING_RECEIPT_CHECK);
  requireValue(bookingSteps.length > 0, "missing_booking_receipt_step");
  const toolLoopOrder = toolLoopSteps[0].order;
  for (const bookingStep of bookingSteps) {
    requireValue(
      toolLoopOrder < bookingStep.order,
      `invalid_step_order:${bookingStep.id}`,
    );
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Catalog membership alone cannot establish a role's exact set of keys.
function requireRoleApprovals(approvals, required, path, scopeError) {
  requireValue(
    approvals.every((key) => required.includes(key)),
    scopeError,
  );
  requireValue(
    approvals.length === required.length &&
      required.every((key) => approvals.includes(key)),
    `missing_approval:${path}`,
  );
}

function requireD2Approvals(entry, scopeError) {
  const required = REQUIRED_CASES.get(entry.case_id)?.d2Approvals;
  const path = `${entry.case_id}:d2`;
  const missing = `missing_approval:${path}`;
  requireValue(required?.length > 0, missing);
  requireRoleApprovals(
    entry.pending_approvals,
    required,
    path,
    scopeError ?? missing,
  );
}

function hasValidSmokeOrders(orders) {
  if (!Array.isArray(orders)) return false;
  const seen = new Set();
  for (let index = 0; index < orders.length; index += 1) {
    if (!Object.hasOwn(orders, index)) return false;
    const value = orders[index];
    if (
      !Number.isInteger(value) ||
      value < 1 ||
      value > SMOKE_STEP_IDS.length ||
      seen.has(value)
    ) {
      return false;
    }
    seen.add(value);
  }
  return true;
}

// Count conflicting references even if another slot is malformed. The
// binding checks take precedence over the general format error below.
function hasSmokeOrder(row, order) {
  const orders = row.smoke_orders;
  if (!Array.isArray(orders)) return false;
  for (let index = 0; index < orders.length; index += 1) {
    if (Object.hasOwn(orders, index) && orders[index] === order) return true;
  }
  return false;
}

function reverseCaseIdsForOrder(byId, order) {
  const d2 = [];
  const support = [];
  for (const row of byId.values()) {
    if (!hasSmokeOrder(row, order)) continue;
    // Classify every reverse reference, including rows the step omitted.
    requireValue(
      Array.isArray(row.required_evidence_levels),
      `invalid_evidence_levels:${row.case_id}`,
    );
    const ids = row.required_evidence_levels.includes(D2_LIVE) ? d2 : support;
    ids.push(row.case_id);
  }
  return { d2, support };
}

function sameSet(actual, expected) {
  if (
    !Array.isArray(actual) ||
    !Array.isArray(expected) ||
    actual.length !== expected.length
  ) {
    return false;
  }
  const remaining = new Set(expected);
  if (remaining.size !== expected.length) return false;
  for (let index = 0; index < actual.length; index += 1) {
    // Each expected value can satisfy only one slot, even at equal lengths.
    if (!Object.hasOwn(actual, index) || !remaining.delete(actual[index])) {
      return false;
    }
  }
  return true;
}

function sameNonEmptySet(actual, expected) {
  return Boolean(expected?.length) && sameSet(actual, expected);
}

function sameOrderedList(actual, expected) {
  if (
    !Array.isArray(actual) ||
    !Array.isArray(expected) ||
    actual.length !== expected.length
  ) {
    return false;
  }
  for (let index = 0; index < expected.length; index += 1) {
    if (!Object.hasOwn(actual, index) || actual[index] !== expected[index]) {
      return false;
    }
  }
  return true;
}

function matchesRequiredEvidenceLevels(entry) {
  return sameNonEmptySet(
    entry.required_evidence_levels,
    REQUIRED_CASES.get(entry.case_id)?.evidenceLevels,
  );
}

function matchesRequiredD1Isolation(row) {
  const expected = REQUIRED_CASES.get(row.case_id)?.d1Outbox;
  const { prerequisites } = row;
  const outbox = prerequisites?.d1_dispatch_outbox;
  return (
    expected != null &&
    Object.hasOwn(row, "prerequisites") &&
    isPlainObject(prerequisites) &&
    Object.hasOwn(prerequisites, "d1_real_db") &&
    prerequisites.d1_real_db === true &&
    Object.hasOwn(prerequisites, "d1_dispatch_outbox") &&
    isPlainObject(outbox) &&
    ["database", "execution", "cleanup"].every(
      (key) => Object.hasOwn(outbox, key) && outbox[key] === expected[key],
    ) &&
    Object.hasOwn(outbox, "disabled_consumers") &&
    sameNonEmptySet(outbox.disabled_consumers, expected.disabled_consumers)
  );
}

function matchesRequiredFields(value, expected) {
  return (
    isPlainObject(value) &&
    Object.keys(expected).every(
      (key) => Object.hasOwn(value, key) && value[key] === expected[key],
    )
  );
}

function matchesRequiredD2Environment(caseMap) {
  const profile = caseMap.d2_profile;
  const { fields, rtp, transcodingEvidence } = REQUIRED_D2_PROFILE;
  return (
    Object.hasOwn(caseMap, "d2_profile") &&
    matchesRequiredFields(profile, fields) &&
    Object.hasOwn(profile, "rtp") &&
    matchesRequiredFields(profile.rtp, rtp) &&
    Object.hasOwn(profile, "transcoding_evidence") &&
    sameNonEmptySet(profile.transcoding_evidence, transcodingEvidence)
  );
}

function matchesRequiredD2AudioInput(audioInput, expected) {
  return (
    isPlainObject(audioInput) &&
    Object.hasOwn(audioInput, "utterance_refs") &&
    sameOrderedList(audioInput.utterance_refs, expected.utteranceRefs) &&
    Object.hasOwn(audioInput, "needs_scenario_audio_trigger") &&
    typeof audioInput.needs_scenario_audio_trigger === "boolean" &&
    audioInput.needs_scenario_audio_trigger ===
      expected.needsScenarioAudioTrigger &&
    audioInput.needs_scenario_audio_trigger ===
      (expected.utteranceRefs.length === 0)
  );
}

function requireD2Prerequisites(
  row,
  message = `invalid_d2_profile:${row.case_id}`,
) {
  const expected = REQUIRED_CASES.get(row.case_id)?.d2;
  const { prerequisites } = row;
  const d2 = prerequisites?.d2;
  if (
    expected?.profile !== D2_PROFILE_EVIDENCE_CLASS ||
    !Object.hasOwn(row, "prerequisites") ||
    !isPlainObject(prerequisites) ||
    !Object.hasOwn(prerequisites, "d2") ||
    !isPlainObject(d2) ||
    !Object.hasOwn(d2, "profile") ||
    d2.profile !== expected.profile ||
    !Object.hasOwn(d2, "audio_input") ||
    !matchesRequiredD2AudioInput(d2.audio_input, expected.audioInput) ||
    !Object.hasOwn(d2, "provider_protocol_features") ||
    !sameSet(d2.provider_protocol_features, expected.providerProtocolFeatures)
  ) {
    // Step 9 keeps its existing diagnostic while still identifying VA-R06.
    throw Object.assign(new Error(message), { case_id: row.case_id });
  }
}

// Both directions can agree after the same case is removed or replaced.
function matchesRequiredD2Cases(order, selectedIds, reverseIds) {
  const required = REQUIRED_STEPS[order - 1].d2;
  // Standalone SIP basic is the only step without a D2 selection.
  if (order === 1) {
    return (
      required.length === 0 &&
      selectedIds.length === 0 &&
      reverseIds.length === 0
    );
  }
  return (
    sameNonEmptySet(selectedIds, required) &&
    sameNonEmptySet(reverseIds, required)
  );
}

function requireCaseCoverage(plan, byId) {
  for (const step of plan) {
    // Only the provider fault step can select a variant or use D1 support.
    if (step.id === PROVIDER_API_FAULT_STEP) continue;
    requireValue(step.variants.length === 0, `unexpected_variant:${step.id}`);
    const error = `invalid_case_coverage:${step.id}`;
    requireValue(step.support_cases.length === 0, error);

    // Receipt binding already checks both D2 selections and reverse references.
    if (
      step.id === BOOKING_HAPPY_PATH_STEP ||
      step.id === DISPATCH_READBACK_STEP
    ) {
      continue;
    }
    const { d2, support } = reverseCaseIdsForOrder(byId, step.order);
    const ids = step.cases.map((entry) => entry.case_id);
    requireValue(
      support.length === 0 && matchesRequiredD2Cases(step.order, ids, d2),
      error,
    );
  }
}

function denseNonEmptyCaseIds(step) {
  if (!Array.isArray(step?.cases) || step.cases.length === 0) return null;
  const ids = [];
  const seen = new Set();
  for (let index = 0; index < step.cases.length; index += 1) {
    if (!Object.hasOwn(step.cases, index)) return null;
    const entry = step.cases[index];
    const caseId = entry?.case_id;
    if (typeof caseId !== "string" || caseId.length === 0 || seen.has(caseId)) {
      return null;
    }
    seen.add(caseId);
    ids.push(caseId);
  }
  return ids;
}

function sameNonEmptyBookingCases(bookingStep, dispatchStep, byId) {
  const bookingIds = denseNonEmptyCaseIds(bookingStep);
  const dispatchIds = denseNonEmptyCaseIds(dispatchStep);
  if (!bookingIds || !dispatchIds || bookingIds.length !== dispatchIds.length) {
    return false;
  }
  for (let index = 0; index < bookingIds.length; index += 1) {
    if (bookingIds[index] !== dispatchIds[index]) return false;
    const bookingEntry = bookingStep.cases[index];
    const dispatchEntry = dispatchStep.cases[index];
    if (
      !hasValidSmokeOrders(byId.get(bookingIds[index]).smoke_orders) ||
      !bookingEntry.required_evidence_levels.includes(D2_LIVE) ||
      !dispatchEntry.required_evidence_levels.includes(D2_LIVE) ||
      !bookingEntry.pending_approvals.includes(DISPATCH_POOL) ||
      !dispatchEntry.pending_approvals.includes(DISPATCH_POOL)
    ) {
      return false;
    }
  }
  const booking = reverseCaseIdsForOrder(byId, bookingStep.order);
  const dispatch = reverseCaseIdsForOrder(byId, dispatchStep.order);
  return (
    booking.support.length === 0 &&
    dispatch.support.length === 0 &&
    matchesRequiredD2Cases(bookingStep.order, bookingIds, booking.d2) &&
    matchesRequiredD2Cases(dispatchStep.order, dispatchIds, dispatch.d2)
  );
}

// Acceptance item 2: step 3 (dispatch_readback) must carry exactly one formal
// receipt reuse reference pointing at step 2 (booking_happy_path), bind the
// same non-empty booking case(s) as step 2, and never create its own booking.
// Any other step carrying receipt reuse checks must likewise avoid creating
// its own booking, duplicate references, malformed tokens, or out-of-order /
// non-booking targets.
function requireReceiptReuseIsBinding(plan, byId) {
  const byOrder = new Map(plan.map((step) => [step.order, step]));
  const bookingStep = plan.find((step) => step.id === BOOKING_HAPPY_PATH_STEP);
  requireValue(bookingStep, `missing_smoke_step:${BOOKING_HAPPY_PATH_STEP}`);
  const dispatchStep = plan.find((step) => step.id === DISPATCH_READBACK_STEP);
  requireValue(dispatchStep, `missing_smoke_step:${DISPATCH_READBACK_STEP}`);

  for (const step of plan) {
    const reuses = receiptReuseOrders(step);
    const isDispatchReadback = step.id === DISPATCH_READBACK_STEP;
    if (!isDispatchReadback && reuses.length === 0) continue;
    requireValue(
      !step.checks.includes(BOOKING_RECEIPT_CHECK),
      `invalid_receipt_binding:${step.id}`,
    );
    for (const referencedOrder of reuses) {
      const referenced = byOrder.get(referencedOrder);
      requireValue(
        referenced,
        `unknown_reference:receipt_step_${referencedOrder}`,
      );
      requireValue(
        referencedOrder < step.order &&
          referenced.checks.includes(BOOKING_RECEIPT_CHECK),
        `invalid_receipt_binding:${step.id}`,
      );
    }
    requireValue(
      new Set(reuses).size === reuses.length,
      `invalid_receipt_binding:${step.id}`,
    );
    if (isDispatchReadback) {
      requireValue(
        reuses.length === 1 &&
          reuses[0] === bookingStep.order &&
          bookingStep.order === step.order - 1 &&
          sameNonEmptyBookingCases(bookingStep, step, byId),
        `invalid_receipt_binding:${step.id}`,
      );
    }
  }
}

// Acceptance item 3: step 9 must keep the R06 live-provider disconnect case,
// the R04 D1-only support evidence, and the API-timeout variant distinct,
// and must not let R04 drift into the D2 obligation it does not carry.
function requireProviderFaultScopePreserved(plan, byId, caseMap) {
  const fault = plan.find((step) => step.id === PROVIDER_API_FAULT_STEP);
  requireValue(fault, `missing_smoke_step:${PROVIDER_API_FAULT_STEP}`);
  requireValue(
    matchesRequiredD2Environment(caseMap),
    `invalid_provider_fault_scope:${PROVIDER_API_FAULT_STEP}`,
  );

  // 1. Check VA-R04 first so a D2 promotion still reports d1_scope_drift.
  requireValue(
    fault.support_cases.length === 1,
    `missing_d1_support:${PROVIDER_API_FAULT_STEP}`,
  );
  const [support] = fault.support_cases;
  const supportRow = byId.get(support.case_id);
  requireValue(
    !support.required_evidence_levels.includes(D2_LIVE) &&
      supportRow?.prerequisites?.d2 === null &&
      Array.isArray(supportRow?.unverified_approvals?.d2) &&
      supportRow.unverified_approvals.d2.length === 0,
    `d1_scope_drift:${support.case_id}`,
  );
  requireValue(
    support.case_id === PROVIDER_FAULT_D1_SUPPORT_CASE_ID &&
      supportRow.smoke_orders?.length === 1 &&
      matchesRequiredEvidenceLevels(support) &&
      matchesRequiredD1Isolation(supportRow),
    `invalid_d1_support:${PROVIDER_API_FAULT_STEP}:${support.case_id}`,
  );
  requireRoleApprovals(
    support.pending_approvals,
    PROVIDER_FAULT_D1_SUPPORT_APPROVALS,
    `${support.case_id}:d1`,
    `d1_scope_drift:${support.case_id}`,
  );

  // 2. Unique required D2 live-provider disconnect case (VA-R06)
  const faultCaseError = `invalid_provider_fault_case:${PROVIDER_API_FAULT_STEP}`;
  requireValue(fault.cases.length === 1, faultCaseError);
  const [requiredCase] = fault.cases;
  const requiredRow = byId.get(requiredCase.case_id);
  const reverse = reverseCaseIdsForOrder(byId, fault.order);
  requireValue(
    requiredCase.case_id === PROVIDER_FAULT_D2_CASE_ID &&
      requiredRow.smoke_orders?.length === 1 &&
      requiredCase.case_id !== support.case_id &&
      requiredCase.required_evidence_levels.includes(D2_LIVE) &&
      !requiredCase.required_evidence_levels.includes(D4_PILOT) &&
      matchesRequiredD2Cases(fault.order, [requiredCase.case_id], reverse.d2),
    faultCaseError,
  );
  requireD2Prerequisites(requiredRow, faultCaseError);
  requireValue(
    sameNonEmptySet([support.case_id], reverse.support),
    `invalid_d1_support:${PROVIDER_API_FAULT_STEP}:${support.case_id}`,
  );
  requireD2Approvals(requiredCase, faultCaseError);

  // 3. Unique selectable API-timeout D2 variant bound to VA-R04 (not VA-R06)
  requireValue(
    fault.variants.length === 1,
    `missing_variant:${PROVIDER_API_FAULT_STEP}`,
  );
  const [variant] = fault.variants;
  requireValue(
    variant.id === API_TIMEOUT_FAULT_VARIANT_ID,
    `invalid_variant:${PROVIDER_API_FAULT_STEP}:${variant.id}`,
  );
  requireValue(
    variant.reference_case_id === support.case_id &&
      variant.reference_case_id === PROVIDER_FAULT_D1_SUPPORT_CASE_ID &&
      variant.reference_case_id !== requiredCase.case_id,
    `invalid_receipt_binding:${variant.id}`,
  );
  requireValue(
    variant.profile === REQUIRED_D2_PROFILE.fields.evidence_class,
    `invalid_variant:${PROVIDER_API_FAULT_STEP}:${variant.id}`,
  );
  requireRoleApprovals(
    variant.pending_approvals,
    PROVIDER_FAULT_VARIANT_APPROVALS,
    variant.id,
    `invalid_variant:${PROVIDER_API_FAULT_STEP}:${variant.id}`,
  );

  // Step 9 also forbids duplicate checks, including any additional checks.
  requireStepChecks(fault);
  requireValue(
    new Set(fault.checks).size === fault.checks.length,
    `missing_checks:${PROVIDER_API_FAULT_STEP}`,
  );
}

// Pure projection from the formal loadCaseMap() output to the ten smoke
// steps run.mjs schedules. caseMap must come from loadCaseMap() /
// buildCaseMap(); this module does not define a second case registry and
// never marks anything as run.
export function buildSmokePlan(caseMap) {
  requireValue(Array.isArray(caseMap?.cases), "missing_cases");
  requireValue(
    caseMap.approval_requirements &&
      typeof caseMap.approval_requirements === "object",
    "missing_approval_requirements",
  );
  const byId = new Map();
  for (let index = 0; index < caseMap.cases.length; index += 1) {
    requireValue(Object.hasOwn(caseMap.cases, index), "missing_cases");
    const row = caseMap.cases[index];
    requireValue(
      typeof row?.case_id === "string" && row.case_id.length > 0,
      "missing_cases",
    );
    requireValue(!byId.has(row.case_id), `duplicate_case_id:${row.case_id}`);
    byId.set(row.case_id, row);
  }
  const ordered = orderedSteps(caseMap.smoke);

  const plan = ordered.map((step) => {
    requireNotRun(step.harness_status, step.id);
    requireValue(
      Array.isArray(step.checks) && step.checks.length > 0,
      `missing_checks:${step.id}`,
    );
    const cases = mapDense(
      step.d2_case_ids,
      `missing_case:${step.id}`,
      (caseId) =>
        referenceEntry(
          caseId,
          "d2",
          "required",
          byId,
          caseMap.approval_requirements,
        ),
    );
    const supportCases = mapDense(
      step.d1_support_case_ids,
      `missing_case:${step.id}`,
      (caseId) =>
        referenceEntry(
          caseId,
          "d1",
          "d1_support",
          byId,
          caseMap.approval_requirements,
        ),
    );
    const variants = mapDense(
      step.d2_variants ?? [],
      `missing_variant:${step.id}`,
      (variant) => variantEntry(variant, byId, caseMap.approval_requirements),
    );
    return {
      order: step.order,
      id: step.id,
      checks: [...step.checks],
      execution_status: step.harness_status,
      cases,
      support_cases: supportCases,
      variants,
    };
  });

  requireToolLoopPrecedesBooking(plan);
  requireReceiptReuseIsBinding(plan, byId);
  requireProviderFaultScopePreserved(plan, byId, caseMap);
  requireCaseCoverage(plan, byId);
  for (const row of byId.values()) {
    requireValue(
      hasValidSmokeOrders(row.smoke_orders),
      `invalid_smoke_orders:${row.case_id}`,
    );
  }

  // Preserve existing diagnostics when a missing check accompanies another
  // error. Step 9 was already checked with its provider fault bindings.
  for (const step of plan) {
    if (step.id !== PROVIDER_API_FAULT_STEP) requireStepChecks(step);
  }

  // Keep receipt, fault and step diagnostics ahead of general D2 omissions.
  for (const step of plan) {
    if (step.id === PROVIDER_API_FAULT_STEP) continue;
    for (const entry of step.cases) requireD2Approvals(entry);
  }

  // Check all D2 selections, including VA-R06, after the specific diagnostics.
  // Step 9 already checked its D2 prerequisites and D1 support with its own errors.
  for (const step of plan) {
    for (const entry of step.cases) {
      requireValue(
        matchesRequiredEvidenceLevels(entry),
        `invalid_evidence_levels:${entry.case_id}`,
      );
      if (step.id !== PROVIDER_API_FAULT_STEP) {
        requireD2Prerequisites(byId.get(entry.case_id));
      }
    }
  }

  return plan;
}

export function loadSmokePlan() {
  return buildSmokePlan(loadCaseMap());
}
