import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { buildSmokePlan, loadSmokePlan } from "./smoke-plan.mjs";

const source = loadCaseMap();
const multiCaseSteps = source.smoke.filter(
  (step) => step.d2_case_ids.length > 1,
);

// Change both directions so that checking the input against itself still passes.
function changeSelection(input, order, caseId, replacementId) {
  const step = input.smoke[order - 1];
  const row = input.cases.find((item) => item.case_id === caseId);
  assert.ok(step.d2_case_ids.includes(caseId));
  assert.ok(row.smoke_orders.includes(order));
  step.d2_case_ids = step.d2_case_ids.filter((id) => id !== caseId);
  row.smoke_orders = row.smoke_orders.filter((value) => value !== order);
  if (replacementId) {
    const replacement = input.cases.find(
      (item) => item.case_id === replacementId,
    );
    step.d2_case_ids.push(replacementId);
    replacement.smoke_orders.push(order);
  }
}

for (const { order, id, d2_case_ids } of multiCaseSteps) {
  for (const caseId of d2_case_ids) {
    test(`step ${order} rejects removing ${caseId} in both directions`, () => {
      const input = structuredClone(source);
      changeSelection(input, order, caseId);
      assert.throws(() => buildSmokePlan(input), {
        message: `invalid_case_coverage:${id}`,
      });
    });
  }
}

test("reordering all 11 selections preserves each case and its approvals in supplied order", () => {
  assert.deepEqual(
    multiCaseSteps.map((step) => [step.order, step.d2_case_ids.length]),
    [
      [5, 3],
      [6, 2],
      [7, 3],
      [10, 3],
    ],
  );
  const input = structuredClone(source);
  const expected = loadSmokePlan();
  for (const step of input.smoke) {
    step.d2_case_ids.reverse();
    expected[step.order - 1].cases.reverse();
  }
  input.cases.reverse();
  input.smoke.reverse();
  assert.deepEqual(buildSmokePlan(input), expected);
});

test("step 10 rejects substituting an unselected D2 case with the same approvals", () => {
  const input = structuredClone(source);
  changeSelection(input, 10, "VA-B04", "VA-B05");
  assert.throws(() => buildSmokePlan(input), {
    message: "invalid_case_coverage:reservation_change_cancel",
  });
});

test("swapping cases between steps 4 and 7 preserves the global set but breaks step 4", () => {
  const input = structuredClone(source);
  changeSelection(input, 4, "VA-C04", "VA-H01");
  changeSelection(input, 7, "VA-H01", "VA-C04");
  assert.throws(() => buildSmokePlan(input), {
    message: "invalid_case_coverage:barge_in",
  });
});

test("replacing both uses of the booking case still breaks receipt binding", () => {
  const input = structuredClone(source);
  changeSelection(input, 2, "VA-B01", "VA-B02");
  changeSelection(input, 3, "VA-B01", "VA-B02");
  assert.throws(() => buildSmokePlan(input), {
    message: "invalid_receipt_binding:dispatch_readback",
  });
});
