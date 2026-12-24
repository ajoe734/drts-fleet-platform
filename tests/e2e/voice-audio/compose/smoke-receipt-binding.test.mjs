// VOICE-E2E-COMPOSE-001-DEV-9 exercises receipt-reuse binding enforcement
// directly through the formal loadCaseMap() / buildSmokePlan() / loadSmokePlan()
// path. Parent task VOICE-E2E-COMPOSE-001 retains its own delivery, run.mjs
// entry point, and hosted acceptance; run.mjs consumes these exports without a
// second case registry or entry point.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCaseMap } from "../case-map/case-map.mjs";
import {
  buildSmokePlan,
  loadSmokePlan,
  SMOKE_STEP_IDS,
} from "./smoke-plan.mjs";

const caseMap = loadCaseMap();

test("formal loadCaseMap output projects the exact ten-step not_run plan with step 3 bound to step 2", () => {
  const fromClone = buildSmokePlan(structuredClone(caseMap));
  const fromLoader = loadSmokePlan();

  assert.deepEqual(
    fromLoader.map(({ order, id }) => ({ order, id })),
    SMOKE_STEP_IDS.map((id, index) => ({ order: index + 1, id })),
  );
  assert.deepEqual(fromClone, fromLoader);

  const booking = fromLoader[1];
  const dispatch = fromLoader[2];
  assert.equal(booking.id, "booking_happy_path");
  assert.ok(booking.checks.includes("booking_receipt"));
  assert.deepEqual(
    booking.cases.map((entry) => entry.case_id),
    ["VA-B01"],
  );
  assert.equal(dispatch.id, "dispatch_readback");
  assert.deepEqual(
    dispatch.checks.filter((check) =>
      check.includes("same_booking_receipt_as_step_"),
    ),
    ["same_booking_receipt_as_step_2"],
  );
  assert.ok(!dispatch.checks.includes("booking_receipt"));
  assert.deepEqual(
    dispatch.cases.map((entry) => entry.case_id),
    booking.cases.map((entry) => entry.case_id),
  );
  const formalB01 = caseMap.cases.find((row) => row.case_id === "VA-B01");
  assert.ok(formalB01);
  assert.deepEqual(formalB01.smoke_orders, [2, 3]);
  for (const entry of [booking.cases[0], dispatch.cases[0]]) {
    assert.deepEqual(
      entry.pending_approvals,
      formalB01.unverified_approvals.d2,
    );
    assert.ok(entry.pending_approvals.includes("isolated_dispatch_pool"));
    assert.ok(entry.pending_approvals.includes("live_geo_and_site_data"));
    assert.ok(
      entry.required_evidence_levels.includes(
        "D2_formal_composition_live_provider",
      ),
    );
  }

  for (const step of fromLoader) {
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
      for (const key of entry.pending_approvals) {
        assert.ok(
          Object.hasOwn(caseMap.approval_requirements, key),
          `${step.id}:${entry.case_id ?? entry.id}:${key}`,
        );
      }
    }
  }
});

/** @type {Array<[name: string, mutate: (input: typeof caseMap) => void, error: RegExp]>} */
const rejectionCases = [
  // Brief's three explicit baseline counterexamples
  [
    "step 3 receipt reuse check deleted (smoke[2].checks.shift())",
    (input) => {
      input.smoke[2].checks.shift();
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 receipt reuse check duplicated (smoke[2].checks.unshift(checks[0]))",
    (input) => {
      input.smoke[2].checks.unshift(input.smoke[2].checks[0]);
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 bound to a different case (smoke[2].d2_case_ids = ['VA-C04'])",
    (input) => {
      input.smoke[2].d2_case_ids = ["VA-C04"];
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],

  // Case consistency & non-empty booking case binding
  [
    "step 3 d2_case_ids emptied",
    (input) => {
      input.smoke[2].d2_case_ids = [];
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 2 d2_case_ids emptied",
    (input) => {
      input.smoke[1].d2_case_ids = [];
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "both step 2 and step 3 d2_case_ids emptied",
    (input) => {
      input.smoke[1].d2_case_ids = [];
      input.smoke[2].d2_case_ids = [];
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 carries an extra unrelated case",
    (input) => {
      input.smoke[2].d2_case_ids = ["VA-B01", "VA-C04"];
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 duplicates the booking case",
    (input) => {
      input.smoke[2].d2_case_ids = ["VA-B01", "VA-B01"];
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "both step 2 and step 3 duplicate the booking case",
    (input) => {
      input.smoke[1].d2_case_ids = ["VA-B01", "VA-B01"];
      input.smoke[2].d2_case_ids = ["VA-B01", "VA-B01"];
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],

  // Finding 1: both steps mutated to wrong/non-booking/D1-only cases or attribution drift
  [
    "both step 2 and step 3 reassigned to non-booking case VA-C04",
    (input) => {
      input.smoke[1].d2_case_ids = ["VA-C04"];
      input.smoke[2].d2_case_ids = ["VA-C04"];
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "both step 2 and step 3 reassigned to D1-only case VA-R04",
    (input) => {
      input.smoke[1].d2_case_ids = ["VA-R04"];
      input.smoke[2].d2_case_ids = ["VA-R04"];
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "both step 2 and step 3 reassigned to another D2 booking case VA-B02",
    (input) => {
      input.smoke[1].d2_case_ids = ["VA-B02"];
      input.smoke[2].d2_case_ids = ["VA-B02"];
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "both step 2 and step 3 carry extra unrelated case VA-C04",
    (input) => {
      input.smoke[1].d2_case_ids = ["VA-B01", "VA-C04"];
      input.smoke[2].d2_case_ids = ["VA-B01", "VA-C04"];
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "formal VA-B01 drops step 3 from smoke_orders",
    (input) => {
      input.cases.find((row) => row.case_id === "VA-B01").smoke_orders = [2];
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "formal VA-B01 loses isolated_dispatch_pool approval",
    (input) => {
      const b01 = input.cases.find((row) => row.case_id === "VA-B01");
      b01.unverified_approvals.d2 = b01.unverified_approvals.d2.filter(
        (key) => key !== "isolated_dispatch_pool",
      );
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],

  // Finding 2: sparse arrays and empty slots on one or both sides
  [
    "step 2 d2_case_ids has sparse slot at index 0",
    (input) => {
      delete input.smoke[1].d2_case_ids[0];
    },
    /missing_case:booking_happy_path/,
  ],
  [
    "step 3 d2_case_ids has sparse slot at index 0",
    (input) => {
      delete input.smoke[2].d2_case_ids[0];
    },
    /missing_case:dispatch_readback/,
  ],
  [
    "both step 2 and step 3 d2_case_ids have sparse slot at index 0",
    (input) => {
      delete input.smoke[1].d2_case_ids[0];
      delete input.smoke[2].d2_case_ids[0];
    },
    /missing_case:booking_happy_path/,
  ],
  [
    "both step 2 and step 3 d2_case_ids have trailing sparse slot",
    (input) => {
      input.smoke[1].d2_case_ids.length = 2;
      input.smoke[2].d2_case_ids.length = 2;
    },
    /missing_case:booking_happy_path/,
  ],
  [
    "both step 2 and step 3 d2_case_ids contain explicit undefined",
    (input) => {
      input.smoke[1].d2_case_ids = [undefined];
      input.smoke[2].d2_case_ids = [undefined];
    },
    /missing_case:undefined/,
  ],
  [
    "step 3 checks has sparse slot at index 0",
    (input) => {
      delete input.smoke[2].checks[0];
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 checks has trailing sparse slot alongside formal reference",
    (input) => {
      input.smoke[2].checks.length += 1;
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],

  // Malformed receipt references on step 3
  [
    "step 3 leading-zero reference same_booking_receipt_as_step_02",
    (input) => {
      input.smoke[2].checks[0] = "same_booking_receipt_as_step_02";
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 zero reference same_booking_receipt_as_step_0",
    (input) => {
      input.smoke[2].checks[0] = "same_booking_receipt_as_step_0";
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 negative reference same_booking_receipt_as_step_-2",
    (input) => {
      input.smoke[2].checks[0] = "same_booking_receipt_as_step_-2";
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 non-numeric reference same_booking_receipt_as_step_two",
    (input) => {
      input.smoke[2].checks[0] = "same_booking_receipt_as_step_two";
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 empty-suffix reference same_booking_receipt_as_step_",
    (input) => {
      input.smoke[2].checks[0] = "same_booking_receipt_as_step_";
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 trailing-space reference 'same_booking_receipt_as_step_2 '",
    (input) => {
      input.smoke[2].checks[0] = "same_booking_receipt_as_step_2 ";
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 trailing-suffix reference same_booking_receipt_as_step_2_extra",
    (input) => {
      input.smoke[2].checks[0] = "same_booking_receipt_as_step_2_extra";
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 appends malformed reference alongside valid step 2 reference",
    (input) => {
      input.smoke[2].checks.push("same_booking_receipt_as_step_02");
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 replaces receipt reuse reference with non-string null",
    (input) => {
      input.smoke[2].checks[0] = null;
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],

  // Finding 3: non-string malformed references rejected while preserving formal string contracts
  [
    "step 3 appends array-wrapped nonexistent receipt reference alongside valid step 2 ref",
    (input) => {
      input.smoke[2].checks.push(["same_booking_receipt_as_step_99"]);
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 4 appends array-wrapped forward receipt reference",
    (input) => {
      input.smoke[3].checks.push(["same_booking_receipt_as_step_5"]);
    },
    /invalid_receipt_binding:barge_in/,
  ],
  [
    "step 3 appends array-wrapped step 2 receipt reference alongside valid step 2 ref",
    (input) => {
      input.smoke[2].checks.push(["same_booking_receipt_as_step_2"]);
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 appends object with toString returning receipt reference",
    (input) => {
      input.smoke[2].checks.push({
        toString: () => "same_booking_receipt_as_step_2",
      });
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 appends null alongside valid step 2 ref",
    (input) => {
      input.smoke[2].checks.push(null);
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 4 appends null check entry",
    (input) => {
      input.smoke[3].checks.push(null);
    },
    /invalid_receipt_binding:barge_in/,
  ],
  [
    "step 3 appends formal string nonexistent step 99 alongside valid step 2 ref (preserves unknown_reference contract)",
    (input) => {
      input.smoke[2].checks.push("same_booking_receipt_as_step_99");
    },
    /unknown_reference:receipt_step_99/,
  ],

  // Out-of-order, nonexistent, non-booking target, and step-3 self-booking
  [
    "step 3 references nonexistent step 99 (preserves unknown_reference contract)",
    (input) => {
      input.smoke[2].checks[0] = "same_booking_receipt_as_step_99";
    },
    /unknown_reference:receipt_step_99/,
  ],
  [
    "step 3 references itself (step 3)",
    (input) => {
      input.smoke[2].checks[0] = "same_booking_receipt_as_step_3";
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 references forward step 4",
    (input) => {
      input.smoke[2].checks[0] = "same_booking_receipt_as_step_4";
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 references earlier non-booking step 1",
    (input) => {
      input.smoke[2].checks[0] = "same_booking_receipt_as_step_1";
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "booking_receipt moved off step 2 onto step 5",
    (input) => {
      input.smoke[1].checks = input.smoke[1].checks.filter(
        (check) => check !== "booking_receipt",
      );
      input.smoke[4].checks.push("booking_receipt");
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 appends its own booking_receipt alongside reuse reference",
    (input) => {
      input.smoke[2].checks.push("booking_receipt");
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
  [
    "step 3 replaces reuse reference with its own booking_receipt",
    (input) => {
      input.smoke[2].checks[0] = "booking_receipt";
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],

  // Other steps' receipt-reuse validation preserved
  [
    "step 4 duplicates a valid receipt reuse reference",
    (input) => {
      input.smoke[3].checks.push(
        "same_booking_receipt_as_step_2",
        "same_booking_receipt_as_step_2",
      );
    },
    /invalid_receipt_binding:barge_in/,
  ],
  [
    "step 4 carries malformed receipt reuse reference",
    (input) => {
      input.smoke[3].checks.push("same_booking_receipt_as_step_02");
    },
    /invalid_receipt_binding:barge_in/,
  ],
  [
    "step 4 references nonexistent step 99",
    (input) => {
      input.smoke[3].checks.push("same_booking_receipt_as_step_99");
    },
    /unknown_reference:receipt_step_99/,
  ],
  [
    "step 4 references forward step 5",
    (input) => {
      input.smoke[3].checks.push("same_booking_receipt_as_step_5");
    },
    /invalid_receipt_binding:barge_in/,
  ],
  [
    "step 4 mixes valid receipt reuse with its own booking_receipt",
    (input) => {
      input.smoke[3].checks.push(
        "same_booking_receipt_as_step_2",
        "booking_receipt",
      );
    },
    /invalid_receipt_binding:barge_in/,
  ],
];

for (const [name, mutate, error] of rejectionCases) {
  test(`rejects ${name}`, () => {
    const input = structuredClone(caseMap);
    mutate(input);
    assert.throws(() => buildSmokePlan(input), error);
  });
}

test("other step carrying a single valid earlier booking receipt reuse reference still succeeds", () => {
  const input = structuredClone(caseMap);
  input.smoke[3].checks.push("same_booking_receipt_as_step_2");
  const plan = buildSmokePlan(input);
  assert.equal(plan.length, SMOKE_STEP_IDS.length);
  assert.ok(plan[3].checks.includes("same_booking_receipt_as_step_2"));
});
