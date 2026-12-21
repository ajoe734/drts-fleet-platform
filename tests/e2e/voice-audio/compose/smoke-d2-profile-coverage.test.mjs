import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { buildSmokePlan, loadSmokePlan } from "./smoke-plan.mjs";

const source = loadCaseMap();
// Steps 2 and 3 share VA-B01. The step 9 variant has its own profile.
const d2Ids = new Set(source.smoke.flatMap((step) => step.d2_case_ids));
const faultError = "invalid_provider_fault_case:provider_api_fault";

function prerequisites(input, id) {
  return input.cases.find((row) => row.case_id === id).prerequisites;
}

test("all 15 formal live cases remain selectable in ten not_run steps after reordering", () => {
  assert.equal(d2Ids.size, 15);
  for (const id of d2Ids) {
    assert.equal(
      prerequisites(source, id).d2.profile,
      "D2_sip_audio_live_provider",
      id,
    );
  }

  const plan = loadSmokePlan();
  assert.equal(plan.length, 10);
  assert.deepEqual(buildSmokePlan(source), plan);
  const reordered = loadCaseMap();
  reordered.cases.reverse();
  reordered.smoke.reverse();
  for (const step of plan) {
    assert.deepEqual(
      step.cases.map((entry) => entry.case_id),
      source.smoke[step.order - 1].d2_case_ids,
    );
    for (const item of [
      step,
      ...step.cases,
      ...step.support_cases,
      ...step.variants,
    ]) {
      assert.equal(item.execution_status, "not_run");
    }
    step.cases.reverse();
  }
  for (const step of reordered.smoke) step.d2_case_ids.reverse();
  assert.deepEqual(buildSmokePlan(reordered), plan);
});

function rejectsProfile(id, reason, change) {
  test(`${id} rejects ${reason}`, () => {
    const input = loadCaseMap();
    change(prerequisites(input, id));
    const message = id === "VA-R06" ? faultError : `invalid_d2_profile:${id}`;
    assert.throws(() => buildSmokePlan(input), { message });
  });
}

for (const id of d2Ids) {
  rejectsProfile(id, "null D2 prerequisites", (requirements) => {
    requirements.d2 = null;
  });
  rejectsProfile(id, "deterministic media only", ({ d2 }) => {
    d2.profile = "D2_deterministic_media_only";
  });
  rejectsProfile(id, "a missing profile", ({ d2 }) => {
    delete d2.profile;
  });
  rejectsProfile(id, "an array wrapping the live profile", ({ d2 }) => {
    d2.profile = [d2.profile];
  });
  rejectsProfile(id, "the evidence level as a profile", ({ d2 }) => {
    d2.profile = "D2_formal_composition_live_provider";
  });
}

for (const id of ["VA-B01", "VA-R06"]) {
  rejectsProfile(id, "a missing D2 key", (requirements) => {
    delete requirements.d2;
  });
  rejectsProfile(id, "an array carrying the live profile", (requirements) => {
    requirements.d2 = Object.assign([], requirements.d2);
  });
  rejectsProfile(id, "an inherited profile", (requirements) => {
    requirements.d2 = Object.create(requirements.d2);
  });
}

test("VA-R06 profile errors identify the case before checking the timeout variant", () => {
  const input = loadCaseMap();
  prerequisites(input, "VA-R06").d2 = null;
  input.smoke[8].d2_variants = [];
  assert.throws(() => buildSmokePlan(input), {
    message: faultError,
    case_id: "VA-R06",
  });
});

for (const [message, change] of [
  [
    "invalid_provider_fault_scope:provider_api_fault",
    (input) => {
      input.d2_profile.evidence_class = "D2_deterministic_media_only";
    },
  ],
  [
    "d1_scope_drift:VA-R04",
    (input) => {
      prerequisites(input, "VA-R04").d2 = prerequisites(input, "VA-R06").d2;
    },
  ],
  [
    faultError,
    (input) => {
      prerequisites(input, "VA-R06").d2 = null;
    },
  ],
  [
    "invalid_variant:provider_api_fault:d2_api_timeout_fault_variant",
    (input) => {
      input.smoke[8].d2_variants[0].profile = "D2_deterministic_media_only";
    },
  ],
]) {
  test(`a step 4 profile error cannot mask ${message}`, () => {
    const input = loadCaseMap();
    prerequisites(input, "VA-C04").d2.profile = "D2_deterministic_media_only";
    change(input);
    assert.throws(() => buildSmokePlan(input), { message });
  });
}
