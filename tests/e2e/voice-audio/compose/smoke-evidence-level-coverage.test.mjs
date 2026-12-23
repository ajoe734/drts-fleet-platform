import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { buildSmokePlan, loadSmokePlan } from "./smoke-plan.mjs";

const source = loadCaseMap();
const D2 = "D2_formal_composition_live_provider";
const D4 = "D4_pilot_cutover";
// Steps 2 and 3 use the same VA-B01 row.
const d2Ids = new Set(source.smoke.flatMap((step) => step.d2_case_ids));

function levelsOf(input, id) {
  return input.cases.find((row) => row.case_id === id).required_evidence_levels;
}

test("the ten not_run steps keep every required and D1 support level in supplied order", () => {
  assert.equal(d2Ids.size, 15);
  const input = structuredClone(source);
  const expected = loadSmokePlan();
  assert.equal(expected.length, 10);
  for (const step of expected) {
    assert.equal(step.execution_status, "not_run");
    for (const variant of step.variants) {
      assert.equal(variant.execution_status, "not_run");
    }
    for (const entry of [...step.cases, ...step.support_cases]) {
      assert.equal(entry.execution_status, "not_run");
      assert.deepEqual(
        entry.required_evidence_levels,
        levelsOf(source, entry.case_id),
      );
      entry.required_evidence_levels.reverse();
    }
  }
  input.cases.reverse();
  for (const row of input.cases) row.required_evidence_levels.reverse();
  assert.deepEqual(buildSmokePlan(input), expected);
});

function rejectsLevels(
  id,
  reason,
  change,
  message = `invalid_evidence_levels:${id}`,
) {
  test(`${id} rejects ${reason}`, () => {
    const input = structuredClone(source);
    change(levelsOf(input, id));
    assert.throws(() => buildSmokePlan(input), { message });
  });
}

for (const id of d2Ids) {
  const step = source.smoke.find((item) => item.d2_case_ids.includes(id));
  const faultError = "invalid_provider_fault_case:provider_api_fault";
  const missingD2 =
    id === "VA-B01"
      ? "invalid_receipt_binding:dispatch_readback"
      : id === "VA-R06"
        ? faultError
        : `invalid_case_coverage:${step.id}`;

  rejectsLevels(id, "D2 alone", (levels) =>
    levels.splice(0, levels.length, D2),
  );
  rejectsLevels(
    id,
    "extra D4",
    (levels) => levels.push(D4),
    id === "VA-R06" ? faultError : undefined,
  );

  const formal = levelsOf(source, id);
  // Use a real obligation from a different case without changing the count.
  const other = formal.includes("D1_real_db")
    ? "D3_human_audio_stratified"
    : "D1_real_db";
  for (const [index, level] of formal.entries()) {
    const message = level === D2 ? missingD2 : undefined;
    rejectsLevels(
      id,
      `removing ${level}`,
      (levels) => levels.splice(index, 1),
      message,
    );
    rejectsLevels(
      id,
      `replacing ${level} with ${other}`,
      (levels) => levels.splice(index, 1, other),
      message,
    );
  }
}

for (const id of ["VA-C04", "VA-R06", "VA-R04"]) {
  rejectsLevels(id, "a duplicate at the same length", (levels) => {
    levels[0] = levels[1];
  });
  rejectsLevels(id, "a sparse list", (levels) => {
    delete levels[0];
  });
}

for (const [index, level] of levelsOf(source, "VA-R04").entries()) {
  rejectsLevels(
    "VA-R04",
    `removing ${level}`,
    (levels) => levels.splice(index, 1),
    "invalid_d1_support:provider_api_fault:VA-R04",
  );
  rejectsLevels(
    "VA-R04",
    `replacing ${level} with D3`,
    (levels) => levels.splice(index, 1, "D3_live_telephony_pstn"),
    "invalid_d1_support:provider_api_fault:VA-R04",
  );
}
rejectsLevels(
  "VA-R04",
  "extra D2",
  (levels) => levels.push(D2),
  "d1_scope_drift:VA-R04",
);

test("editing a booking result cannot change the receipt copy, input or later requirements", () => {
  const input = structuredClone(source);
  const plan = buildSmokePlan(input);
  plan[1].cases[0].required_evidence_levels.pop();
  assert.deepEqual(
    plan[2].cases[0].required_evidence_levels,
    levelsOf(source, "VA-B01"),
  );
  assert.deepEqual(input, source);
  assert.deepEqual(buildSmokePlan(input), loadSmokePlan());
});

for (const [id, message] of [
  ["VA-B01", "invalid_receipt_binding:dispatch_readback"],
  ["VA-R06", "invalid_provider_fault_case:provider_api_fault"],
]) {
  test(`a missing VA-C04 level cannot mask ${message}`, () => {
    const input = structuredClone(source);
    levelsOf(input, "VA-C04").pop();
    const levels = levelsOf(input, id);
    levels.splice(levels.indexOf(D2), 1);
    assert.throws(() => buildSmokePlan(input), { message });
  });
}
