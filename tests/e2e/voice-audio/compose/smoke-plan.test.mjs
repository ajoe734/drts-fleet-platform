import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCaseMap } from "../case-map/case-map.mjs";
import {
  buildSmokePlan,
  loadSmokePlan,
  SMOKE_STEP_IDS,
} from "./smoke-plan.mjs";

const caseMap = loadCaseMap();
const plan = loadSmokePlan();

test("loadSmokePlan reads the formal loadCaseMap output and is repeatable", () => {
  assert.deepEqual(
    plan.map(({ order, id }) => ({ order, id })),
    SMOKE_STEP_IDS.map((id, index) => ({ order: index + 1, id })),
  );
  assert.deepEqual(plan, buildSmokePlan(loadCaseMap()));
  assert.deepEqual(plan, loadSmokePlan());
  for (const step of plan) {
    assert.equal(step.execution_status, "not_run", step.id);
    for (const entry of [
      ...step.cases,
      ...step.support_cases,
      ...step.variants,
    ]) {
      assert.equal(
        entry.execution_status,
        "not_run",
        entry.case_id ?? entry.id,
      );
    }
  }
});

test("every pending approval key resolves in the formal approval_requirements catalog", () => {
  for (const step of plan) {
    for (const entry of [
      ...step.cases,
      ...step.support_cases,
      ...step.variants,
    ]) {
      for (const key of entry.pending_approvals) {
        assert.ok(
          Object.hasOwn(caseMap.approval_requirements, key),
          `${step.id}:${entry.case_id ?? entry.id}:${key}`,
        );
      }
    }
  }
});

test("step 1 is a non-mutating tool loop with no case identities and precedes booking", () => {
  const sipBasic = plan[0];
  assert.equal(sipBasic.id, "sip_basic");
  assert.deepEqual(sipBasic.cases, []);
  assert.deepEqual(sipBasic.support_cases, []);
  assert.ok(sipBasic.checks.includes("non_mutating_tool_loop"));
  const booking = plan[1];
  assert.equal(booking.id, "booking_happy_path");
  assert.ok(booking.checks.includes("booking_receipt"));
  assert.ok(sipBasic.order < booking.order);
});

test("step 3 only reuses step 2's booking receipt and never creates a second order", () => {
  const dispatchReadback = plan[2];
  assert.equal(dispatchReadback.id, "dispatch_readback");
  assert.ok(dispatchReadback.checks.includes("same_booking_receipt_as_step_2"));
  assert.ok(!dispatchReadback.checks.includes("booking_receipt"));
  assert.deepEqual(
    dispatchReadback.cases.map((entry) => entry.case_id),
    plan[1].cases.map((entry) => entry.case_id),
  );
});

test("step 9 keeps the R06 provider fault, the R04 D1 support, and the API-timeout variant distinct", () => {
  const fault = plan[8];
  assert.equal(fault.id, "provider_api_fault");
  assert.deepEqual(
    fault.cases.map((entry) => entry.case_id),
    ["VA-R06"],
  );
  assert.deepEqual(
    fault.support_cases.map((entry) => entry.case_id),
    ["VA-R04"],
  );
  const [support] = fault.support_cases;
  assert.deepEqual(support.required_evidence_levels, [
    "D1_contract_unit",
    "D1_real_db",
  ]);
  assert.ok(
    fault.cases[0].required_evidence_levels.includes(
      "D2_formal_composition_live_provider",
    ),
  );
  const [variant] = fault.variants;
  assert.equal(variant.id, "d2_api_timeout_fault_variant");
  assert.equal(variant.role, "selectable");
  assert.equal(variant.reference_case_id, "VA-R04");
  assert.notDeepEqual(variant.pending_approvals, support.pending_approvals);
  assert.ok(!support.pending_approvals.includes("isolated_dispatch_pool"));
  assert.ok(variant.pending_approvals.includes("isolated_dispatch_pool"));
});

/** @type {Array<[name: string, mutate: (input: typeof caseMap) => void, error: RegExp]>} */
const mutations = [
  [
    "missing case referenced by a smoke step",
    (input) => {
      input.cases = input.cases.filter((row) => row.case_id !== "VA-R06");
    },
    /missing_case:VA-R06/,
  ],
  [
    "duplicate smoke order",
    (input) => {
      input.smoke[1].order = input.smoke[0].order;
    },
    /duplicate_order:1/,
  ],
  [
    "smoke step count drift",
    (input) => {
      input.smoke.pop();
    },
    /invalid_smoke_count/,
  ],
  [
    "smoke id reassigned to the wrong position",
    (input) => {
      input.smoke[0].id = "booking_happy_path";
    },
    /unexpected_smoke_id:1:booking_happy_path/,
  ],
  [
    "unknown approval key injected into a referenced case",
    (input) => {
      input.cases
        .find((row) => row.case_id === "VA-B01")
        .unverified_approvals.d2.push("totally_unapproved_key");
    },
    /unknown_reference:VA-B01:totally_unapproved_key/,
  ],
  [
    "receipt reuse pointing at a nonexistent step",
    (input) => {
      const step = input.smoke.find((item) => item.id === "dispatch_readback");
      step.checks = step.checks.map((check) =>
        check === "same_booking_receipt_as_step_2"
          ? "same_booking_receipt_as_step_99"
          : check,
      );
    },
    /unknown_reference:receipt_step_99/,
  ],
  [
    "receipt reuse pointing at a step that never books",
    (input) => {
      const step = input.smoke.find((item) => item.id === "dispatch_readback");
      step.checks = step.checks.map((check) =>
        check === "same_booking_receipt_as_step_2"
          ? "same_booking_receipt_as_step_4"
          : check,
      );
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 recreates its own booking instead of only reusing step 2's receipt",
    (input) => {
      const step = input.smoke.find((item) => item.id === "dispatch_readback");
      step.checks.push("booking_receipt");
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 1's non-mutating tool loop check is dropped",
    (input) => {
      const step = input.smoke.find((item) => item.id === "sip_basic");
      step.checks = step.checks.filter(
        (check) => check !== "non_mutating_tool_loop",
      );
    },
    /missing_non_mutating_tool_loop/,
  ],
  [
    "missing unverified_approvals record on a referenced case",
    (input) => {
      delete input.cases.find((row) => row.case_id === "VA-R06")
        .unverified_approvals.d2;
    },
    /missing_approval:VA-R06:d2/,
  ],
  [
    "missing unverified_approvals on the API-timeout variant",
    (input) => {
      const step = input.smoke.find((item) => item.id === "provider_api_fault");
      delete step.d2_variants[0].unverified_approvals;
    },
    /missing_approval:d2_api_timeout_fault_variant/,
  ],
  [
    "the API-timeout variant is dropped from step 9",
    (input) => {
      const step = input.smoke.find((item) => item.id === "provider_api_fault");
      step.d2_variants = [];
    },
    /missing_variant:provider_api_fault/,
  ],
  [
    "the variant is retargeted away from its own D1 support case",
    (input) => {
      const step = input.smoke.find((item) => item.id === "provider_api_fault");
      step.d2_variants[0].reference_case_id = "VA-R06";
    },
    /invalid_receipt_binding:d2_api_timeout_fault_variant/,
  ],
  [
    "R04's D1-only scope drifts into the D2 obligation",
    (input) => {
      input.cases
        .find((row) => row.case_id === "VA-R04")
        .required_evidence_levels.push("D2_formal_composition_live_provider");
    },
    /d1_scope_drift:VA-R04/,
  ],
  [
    "a case harness_status is forged as already run",
    (input) => {
      input.cases.find((row) => row.case_id === "VA-B01").harness_status =
        "pass";
    },
    /unexpected_execution_status:VA-B01/,
  ],
  [
    "a smoke step harness_status is forged as a call success",
    (input) => {
      input.smoke.find((item) => item.id === "sip_basic").harness_status =
        "pass";
    },
    /unexpected_execution_status:sip_basic/,
  ],
];

for (const [name, mutate, error] of mutations) {
  test(`rejects ${name}`, () => {
    const input = structuredClone(caseMap);
    mutate(input);
    assert.throws(() => buildSmokePlan(input), error);
  });
}
