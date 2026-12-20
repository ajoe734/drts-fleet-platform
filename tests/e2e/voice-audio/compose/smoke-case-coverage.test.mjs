import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { buildSmokePlan } from "./smoke-plan.mjs";

const caseMap = loadCaseMap();

test("the plan preserves the formal D2 and support selections for all ten steps", () => {
  const plan = buildSmokePlan(structuredClone(caseMap));
  assert.equal(plan.length, 10);
  for (const step of plan) {
    const source = caseMap.smoke[step.order - 1];
    assert.deepEqual(
      step.cases.map((entry) => entry.case_id),
      source.d2_case_ids,
    );
    assert.deepEqual(
      step.support_cases.map((entry) => entry.case_id),
      source.d1_support_case_ids,
    );
  }
});

function rejectsCoverage(order, reason, mutate) {
  test(`step ${order} rejects ${reason}`, () => {
    const input = structuredClone(caseMap);
    const step = input.smoke[order - 1];
    mutate(step, input.cases);
    assert.throws(() => buildSmokePlan(input), {
      message: `invalid_case_coverage:${step.id}`,
    });
  });
}

for (const order of [4, 5, 6, 7, 8, 10]) {
  const ids = caseMap.smoke[order - 1].d2_case_ids;
  const [otherId] = caseMap.smoke[1].d2_case_ids;

  rejectsCoverage(order, "an empty selection", (step) => {
    step.d2_case_ids = [];
  });

  rejectsCoverage(order, "an appended duplicate", (step) => {
    step.d2_case_ids.push(ids[0]);
  });

  rejectsCoverage(order, "a case from another step", (step) => {
    step.d2_case_ids[0] = otherId;
  });

  rejectsCoverage(order, "a missing reverse reference", (step, cases) => {
    const [selected] = step.d2_case_ids;
    cases.find((row) => row.case_id === selected).smoke_orders = [];
  });

  rejectsCoverage(order, "an extra reverse reference", (step, cases) => {
    cases.find((row) => row.case_id === otherId).smoke_orders.push(step.order);
  });

  if (ids.length > 1) {
    rejectsCoverage(order, "one omitted case", (step) => {
      step.d2_case_ids.pop();
    });

    rejectsCoverage(order, "a duplicate replacing another case", (step) => {
      step.d2_case_ids[1] = ids[0];
    });

    test(`step ${order} accepts the same cases in a different order`, () => {
      const input = structuredClone(caseMap);
      input.smoke[order - 1].d2_case_ids.reverse();
      const step = buildSmokePlan(input)[order - 1];
      assert.deepEqual(
        step.cases.map((entry) => entry.case_id),
        ids.toReversed(),
      );
    });
  }
}

rejectsCoverage(4, "both directions cleared", (step, cases) => {
  const [id] = step.d2_case_ids;
  step.d2_case_ids = [];
  cases.find((row) => row.case_id === id).smoke_orders = [];
});

for (const order of [1, 2, 3, 4, 5, 6, 7, 8, 10]) {
  rejectsCoverage(order, "unexpected D1 support", (step) => {
    step.d1_support_case_ids = [...caseMap.smoke[8].d1_support_case_ids];
  });
}

rejectsCoverage(4, "a D1-only reverse reference", (step, cases) => {
  const extra = cases.find(
    (row) =>
      row.smoke_orders.length === 0 &&
      row.prerequisites.d1_real_db &&
      !row.prerequisites.d2,
  );
  extra.smoke_orders.push(step.order);
});

rejectsCoverage(1, "a case on standalone SIP basic", (step) => {
  step.d2_case_ids = [...caseMap.smoke[3].d2_case_ids];
});

rejectsCoverage(
  1,
  "a reverse reference to standalone SIP basic",
  (step, cases) => {
    const [id] = caseMap.smoke[3].d2_case_ids;
    cases.find((row) => row.case_id === id).smoke_orders.push(step.order);
  },
);

rejectsCoverage(1, "a case added in both directions", (step, cases) => {
  const [id] = caseMap.smoke[3].d2_case_ids;
  step.d2_case_ids.push(id);
  cases.find((row) => row.case_id === id).smoke_orders.push(step.order);
});
