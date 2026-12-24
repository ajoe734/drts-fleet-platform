import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { buildSmokePlan, loadSmokePlan } from "./smoke-plan.mjs";

const { smoke } = loadCaseMap();

test("the ten ordered steps retain all 27 formal checks without running anything", () => {
  const input = loadCaseMap();
  input.smoke.reverse();
  const plan = buildSmokePlan(input);
  assert.deepEqual(plan, loadSmokePlan());
  assert.equal(plan.length, 10);
  assert.equal(plan.flatMap((step) => step.checks).length, 27);
  for (const [index, step] of plan.entries()) {
    assert.equal(step.order, index + 1);
    assert.equal(step.id, smoke[index].id);
    assert.deepEqual(step.checks, smoke[index].checks);
    for (const entry of [
      step,
      ...step.cases,
      ...step.support_cases,
      ...step.variants,
    ]) {
      assert.equal(entry.execution_status, "not_run", step.id);
    }
  }
});

// The tool loop and receipt bindings have more specific diagnostics.
const bindingErrors = {
  non_mutating_tool_loop: "missing_non_mutating_tool_loop",
  booking_receipt: "missing_booking_receipt_step",
  same_booking_receipt_as_step_2: "invalid_receipt_binding:dispatch_readback",
};

for (const { order, id, checks } of smoke) {
  for (const [index, check] of checks.entries()) {
    test(`step ${order} rejects removal of ${check}`, () => {
      const input = loadCaseMap();
      input.smoke[order - 1].checks.splice(index, 1);
      assert.throws(() => buildSmokePlan(input), {
        message: bindingErrors[check] ?? `missing_checks:${id}`,
      });
    });
  }
}

test("swapping booking confirmation and dispatch readback preserves counts but breaks step 2", () => {
  const input = loadCaseMap();
  const booking = input.smoke[1].checks;
  const dispatch = input.smoke[2].checks;
  [booking[1], dispatch[1]] = [dispatch[1], booking[1]];
  assert.throws(() => buildSmokePlan(input), {
    message: "missing_checks:booking_happy_path",
  });
});

test("a duplicate handoff check cannot replace teardown even when step 1 covers it", () => {
  const input = loadCaseMap();
  const { checks } = input.smoke[6];
  checks[checks.indexOf("clean_teardown")] = checks[0];
  assert.throws(() => buildSmokePlan(input), {
    message: "missing_checks:handoff",
  });
});

test("step 4 can add a valid receipt reference in any check order", () => {
  const input = loadCaseMap();
  const { checks } = input.smoke[3];
  checks.reverse().unshift("same_booking_receipt_as_step_2");
  assert.deepEqual(buildSmokePlan(input)[3].checks, checks);
});

test("a valid receipt reference cannot replace a required step 4 check", () => {
  const input = loadCaseMap();
  input.smoke[3].checks[0] = "same_booking_receipt_as_step_2";
  assert.throws(() => buildSmokePlan(input), {
    message: "missing_checks:barge_in",
  });
});

for (const [message, mutate] of [
  [
    "unexpected_variant:barge_in",
    (steps) => {
      steps[3].d2_variants = steps[8].d2_variants;
    },
  ],
  [
    "invalid_case_coverage:barge_in",
    (steps) => {
      steps[3].d2_case_ids = [];
    },
  ],
  [
    "missing_checks:provider_api_fault",
    (steps) => {
      steps[8].checks.pop();
    },
  ],
]) {
  test(`an omission in step 4 does not mask ${message}`, () => {
    const input = loadCaseMap();
    input.smoke[3].checks.pop();
    mutate(input.smoke);
    assert.throws(() => buildSmokePlan(input), { message });
  });
}
