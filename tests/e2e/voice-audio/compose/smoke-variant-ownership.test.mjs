import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { buildSmokePlan } from "./smoke-plan.mjs";

test("only step 9 selects the API-timeout variant in the formal ten-step plan", () => {
  const plan = buildSmokePlan(loadCaseMap());
  assert.equal(plan.length, 10);
  assert.equal(plan[8].id, "provider_api_fault");
  for (const step of plan) {
    assert.deepEqual(
      step.variants.map((variant) => variant.id),
      step.order === 9 ? ["d2_api_timeout_fault_variant"] : [],
      step.id,
    );
  }
});

function rejectsVariants(order, reason, modify) {
  test(`step ${order} rejects ${reason}`, () => {
    const input = loadCaseMap();
    const step = input.smoke[order - 1];
    step.d2_variants = structuredClone(input.smoke[8].d2_variants);
    modify?.(step.d2_variants);
    assert.throws(() => buildSmokePlan(input), {
      message: `unexpected_variant:${step.id}`,
    });
  });
}

for (const order of [1, 2, 3, 4, 5, 6, 7, 8, 10]) {
  rejectsVariants(order, "a copy of the step 9 timeout variant");

  rejectsVariants(order, "an unrelated variant", ([variant]) => {
    variant.id = "custom_booking_variant";
    variant.reference_case_id = "VA-B01";
  });

  rejectsVariants(order, "duplicate variants", (variants) => {
    variants.push(structuredClone(variants[0]));
  });
}
