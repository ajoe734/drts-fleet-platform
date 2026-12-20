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
const DISPATCH_POOL = "isolated_dispatch_pool";
const PROVIDER_API_FAULT_STEP = "provider_api_fault";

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
  const approvals = approvalsFor(row, layer);
  requireKnownApprovals(approvals, approvalRequirements, caseId);
  requireNotRun(row.harness_status, caseId);
  return {
    case_id: caseId,
    role,
    required_evidence_levels: [...row.required_evidence_levels],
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
    byId.has(variant.reference_case_id),
    `missing_case:${variant.reference_case_id}`,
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

function hasSmokeOrder(row, order) {
  if (!Array.isArray(row?.smoke_orders)) return false;
  for (let index = 0; index < row.smoke_orders.length; index += 1) {
    if (
      Object.hasOwn(row.smoke_orders, index) &&
      row.smoke_orders[index] === order
    ) {
      return true;
    }
  }
  return false;
}

function formalD2CaseIdsForOrder(byId, order) {
  const ids = [];
  for (const row of byId.values()) {
    if (
      hasSmokeOrder(row, order) &&
      Array.isArray(row?.required_evidence_levels) &&
      row.required_evidence_levels.includes(D2_LIVE)
    ) {
      ids.push(row.case_id);
    }
  }
  return ids;
}

function sameCaseIdSet(actualIds, expectedIds) {
  if (expectedIds.length === 0 || actualIds.length !== expectedIds.length) {
    return false;
  }
  const expected = new Set(expectedIds);
  if (expected.size !== expectedIds.length) return false;
  for (let index = 0; index < actualIds.length; index += 1) {
    if (!expected.has(actualIds[index])) return false;
  }
  return true;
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
      !bookingEntry.required_evidence_levels.includes(D2_LIVE) ||
      !dispatchEntry.required_evidence_levels.includes(D2_LIVE) ||
      !bookingEntry.pending_approvals.includes(DISPATCH_POOL) ||
      !dispatchEntry.pending_approvals.includes(DISPATCH_POOL)
    ) {
      return false;
    }
  }
  const formalBookingIds = formalD2CaseIdsForOrder(byId, bookingStep.order);
  const formalDispatchIds = formalD2CaseIdsForOrder(byId, dispatchStep.order);
  return (
    sameCaseIdSet(bookingIds, formalBookingIds) &&
    sameCaseIdSet(dispatchIds, formalDispatchIds)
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
function requireProviderFaultScopePreserved(plan) {
  const fault = plan.find((step) => step.id === PROVIDER_API_FAULT_STEP);
  requireValue(fault, `missing_smoke_step:${PROVIDER_API_FAULT_STEP}`);
  requireValue(
    fault.support_cases.length === 1,
    `missing_d1_support:${PROVIDER_API_FAULT_STEP}`,
  );
  const [support] = fault.support_cases;
  requireValue(
    !support.required_evidence_levels.includes(D2_LIVE),
    `d1_scope_drift:${support.case_id}`,
  );
  requireValue(
    fault.variants.length === 1,
    `missing_variant:${PROVIDER_API_FAULT_STEP}`,
  );
  const [variant] = fault.variants;
  requireValue(
    variant.reference_case_id === support.case_id,
    `invalid_receipt_binding:${variant.id}`,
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
  requireProviderFaultScopePreserved(plan);

  return plan;
}

export function loadSmokePlan() {
  return buildSmokePlan(loadCaseMap());
}
