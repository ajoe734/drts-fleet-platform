import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { buildSmokePlan, loadSmokePlan } from "./smoke-plan.mjs";

const formal = loadCaseMap();
const formalPlan = buildSmokePlan(formal);
// Derive the 15 unique D2 cases strictly from buildSmokePlan().
const selectedD2Ids = [
  ...new Set(
    formalPlan.flatMap((step) => step.cases.map((entry) => entry.case_id)),
  ),
];
const faultError = "invalid_provider_fault_case:provider_api_fault";
const officialFeatureCase = formal.cases.find(
  (row) => row.prerequisites.d2?.provider_protocol_features.length > 0,
);
const officialFeatures =
  officialFeatureCase.prerequisites.d2.provider_protocol_features;

function rowOf(input, id) {
  return input.cases.find((row) => row.case_id === id);
}

function d2Of(input, id) {
  return rowOf(input, id).prerequisites.d2;
}

function inheritField(object, key) {
  Object.setPrototypeOf(object, { [key]: object[key] });
  delete object[key];
}

function expectedError(id) {
  return {
    message: id === "VA-R06" ? faultError : `invalid_d2_profile:${id}`,
    case_id: id,
  };
}

function rejects(id, reason, change) {
  test(`${id} rejects ${reason}`, () => {
    const input = loadCaseMap();
    change(d2Of(input, id), input);
    assert.throws(() => buildSmokePlan(input), expectedError(id));
  });
}

const multiRefIds = selectedD2Ids.filter(
  (id) => d2Of(formal, id).audio_input.utterance_refs.length > 1,
);
const singleRefIds = selectedD2Ids.filter(
  (id) => d2Of(formal, id).audio_input.utterance_refs.length === 1,
);
const triggerOnlyIds = selectedD2Ids.filter(
  (id) => d2Of(formal, id).audio_input.utterance_refs.length === 0,
);

test("formal case-map preserves ten ordered not_run steps, per-case D2 input rules, and VA-R04 D1 boundary", () => {
  assert.equal(selectedD2Ids.length, 15);
  assert.ok(multiRefIds.length >= 2);
  assert.ok(singleRefIds.length >= 2);
  assert.ok(triggerOnlyIds.length >= 2);
  assert.equal(formalPlan.length, 10);
  assert.deepEqual(formalPlan, loadSmokePlan());

  for (const [index, step] of formalPlan.entries()) {
    assert.equal(step.order, index + 1);
    assert.equal(step.id, formal.smoke[index].id);
    for (const item of [
      step,
      ...step.cases,
      ...step.support_cases,
      ...step.variants,
    ]) {
      assert.equal(item.execution_status, "not_run");
    }
  }

  for (const id of selectedD2Ids) {
    const { audio_input: audioInput, provider_protocol_features: features } =
      d2Of(formal, id);
    assert.equal(typeof audioInput.needs_scenario_audio_trigger, "boolean", id);
    assert.equal(
      audioInput.needs_scenario_audio_trigger,
      audioInput.utterance_refs.length === 0,
      id,
    );
    assert.deepEqual(features, [], id);
  }

  const input = loadCaseMap();
  const before = structuredClone(input.cases);
  assert.deepEqual(buildSmokePlan(input), formalPlan);
  assert.deepEqual(input.cases, before);

  const support = formalPlan[8].support_cases[0];
  const r04Row = rowOf(formal, "VA-R04");
  assert.equal(support.case_id, "VA-R04");
  assert.equal(support.role, "d1_support");
  assert.equal(r04Row.prerequisites.d2, null);
  assert.ok(r04Row.prerequisites.d1_dispatch_outbox);
});

for (const id of selectedD2Ids) {
  rejects(id, "missing audio_input", (d2) => {
    delete d2.audio_input;
  });
  rejects(id, "missing provider_protocol_features", (d2) => {
    delete d2.provider_protocol_features;
  });
  rejects(id, "flipped needs_scenario_audio_trigger", (d2) => {
    d2.audio_input.needs_scenario_audio_trigger =
      !d2.audio_input.needs_scenario_audio_trigger;
  });
  rejects(
    id,
    `another case's official capability ${officialFeatures[0]}`,
    (d2) => {
      d2.provider_protocol_features = [officialFeatures[0]];
    },
  );
  rejects(id, "an unofficial capability", (d2) => {
    d2.provider_protocol_features = ["unofficial_protocol_feature"];
  });
}

for (const id of multiRefIds) {
  rejects(id, "reversed utterance_refs order", (d2) => {
    d2.audio_input.utterance_refs.reverse();
  });
  rejects(id, "duplicate utterance_refs entry", (d2) => {
    d2.audio_input.utterance_refs[1] = d2.audio_input.utterance_refs[0];
  });
  rejects(id, "sparse utterance_refs hole", (d2) => {
    delete d2.audio_input.utterance_refs[1];
  });
  rejects(id, "prototype-inherited utterance_refs slot", (d2) => {
    const refs = d2.audio_input.utterance_refs;
    Object.setPrototypeOf(refs, [...refs]);
    delete refs[1];
  });
  rejects(id, "truncated utterance_refs", (d2) => {
    d2.audio_input.utterance_refs.pop();
  });
  rejects(id, "extra duplicate utterance_refs entry", (d2) => {
    d2.audio_input.utterance_refs.push(d2.audio_input.utterance_refs[0]);
  });
}

for (const id of singleRefIds) {
  rejects(id, "duplicate utterance_refs entry", (d2) => {
    d2.audio_input.utterance_refs.push(d2.audio_input.utterance_refs[0]);
  });
  rejects(id, "sparse utterance_refs hole", (d2) => {
    delete d2.audio_input.utterance_refs[0];
  });
  rejects(id, "prototype-inherited utterance_refs slot", (d2) => {
    const refs = d2.audio_input.utterance_refs;
    Object.setPrototypeOf(refs, [...refs]);
    delete refs[0];
  });
  rejects(id, "emptied utterance_refs with false trigger", (d2) => {
    d2.audio_input.utterance_refs.length = 0;
  });
}

for (const id of triggerOnlyIds) {
  const borrowedRef = d2Of(formal, multiRefIds[0]).audio_input
    .utterance_refs[0];
  rejects(id, "unexpected utterance_refs entry on trigger-only case", (d2) => {
    d2.audio_input.utterance_refs.push(borrowedRef);
  });
  rejects(id, "sparse utterance_refs on trigger-only case", (d2) => {
    d2.audio_input.utterance_refs = new Array(1);
  });
  rejects(id, "string utterance_refs on trigger-only case", (d2) => {
    d2.audio_input.utterance_refs = "[]";
  });
}

// Cross-case replacements derived from the formal map.
const sameLengthPair = (() => {
  for (let i = 0; i < multiRefIds.length; i += 1) {
    for (let j = i + 1; j < multiRefIds.length; j += 1) {
      const a = multiRefIds[i];
      const b = multiRefIds[j];
      if (
        d2Of(formal, a).audio_input.utterance_refs.length ===
        d2Of(formal, b).audio_input.utterance_refs.length
      ) {
        return [a, b];
      }
    }
  }
  return null;
})();
assert.ok(sameLengthPair);

rejects(
  sameLengthPair[0],
  `cross-case same-length utterance_refs from ${sameLengthPair[1]}`,
  (d2, input) => {
    d2.audio_input.utterance_refs = [
      ...d2Of(input, sameLengthPair[1]).audio_input.utterance_refs,
    ];
  },
);
rejects(
  singleRefIds[0],
  `cross-case single utterance_refs from ${singleRefIds[1]}`,
  (d2, input) => {
    d2.audio_input.utterance_refs = [
      ...d2Of(input, singleRefIds[1]).audio_input.utterance_refs,
    ];
  },
);
rejects(
  multiRefIds[0],
  `cross-case audio_input replaced with ${triggerOnlyIds[0]}`,
  (d2, input) => {
    d2.audio_input = structuredClone(d2Of(input, triggerOnlyIds[0]).audio_input);
  },
);
for (const id of triggerOnlyIds) {
  rejects(
    id,
    `cross-case audio_input replaced with ${multiRefIds[0]}`,
    (d2, input) => {
      d2.audio_input = structuredClone(
        d2Of(input, multiRefIds[0]).audio_input,
      );
    },
  );
}

// Structural, type, and prototype-inheritance checks on representative cases.
const representativeIds = [multiRefIds[0], ...triggerOnlyIds];
for (const id of representativeIds) {
  const isTriggerOnly = d2Of(formal, id).audio_input
    .needs_scenario_audio_trigger;
  rejects(id, "inherited audio_input", (d2) => {
    inheritField(d2, "audio_input");
  });
  rejects(id, "null audio_input", (d2) => {
    d2.audio_input = null;
  });
  rejects(id, "array carrying audio_input fields", (d2) => {
    d2.audio_input = Object.assign([], d2.audio_input);
  });
  rejects(id, "missing utterance_refs", (d2) => {
    delete d2.audio_input.utterance_refs;
  });
  rejects(id, "inherited utterance_refs", (d2) => {
    inheritField(d2.audio_input, "utterance_refs");
  });
  rejects(id, "null utterance_refs", (d2) => {
    d2.audio_input.utterance_refs = null;
  });
  rejects(id, "joined string utterance_refs", (d2) => {
    d2.audio_input.utterance_refs = d2.audio_input.utterance_refs.join(",");
  });
  rejects(id, "array-like object utterance_refs", (d2) => {
    const refs = d2.audio_input.utterance_refs;
    d2.audio_input.utterance_refs = { ...refs, length: refs.length };
  });
  rejects(id, "missing needs_scenario_audio_trigger", (d2) => {
    delete d2.audio_input.needs_scenario_audio_trigger;
  });
  rejects(id, "inherited needs_scenario_audio_trigger", (d2) => {
    inheritField(d2.audio_input, "needs_scenario_audio_trigger");
  });
  for (const wrongTrigger of isTriggerOnly
    ? ["true", 1, [true]]
    : ["false", 0, null]) {
    rejects(
      id,
      `non-boolean needs_scenario_audio_trigger ${JSON.stringify(wrongTrigger)}`,
      (d2) => {
        d2.audio_input.needs_scenario_audio_trigger = wrongTrigger;
      },
    );
  }

  rejects(id, "inherited provider_protocol_features", (d2) => {
    inheritField(d2, "provider_protocol_features");
  });
  for (const [label, wrongFeatures] of [
    ["null", null],
    ["empty string", ""],
    ["JSON array string", "[]"],
    ["plain object", {}],
    ["boolean false", false],
    ["single official feature string", officialFeatures[0]],
    ["inherited empty array", Object.create([])],
    ["sparse array", new Array(1)],
    ["another case's full official feature pair", [...officialFeatures]],
    ["array with empty string", [""]],
    ["array with null", [null]],
  ]) {
    rejects(id, `provider_protocol_features set to ${label}`, (d2) => {
      d2.provider_protocol_features = wrongFeatures;
    });
  }
}

test("VA-R06 missing audio_input reports case_id before checking timeout variant", () => {
  const input = loadCaseMap();
  delete d2Of(input, "VA-R06").audio_input;
  input.smoke[8].d2_variants = [];
  assert.throws(() => buildSmokePlan(input), expectedError("VA-R06"));
});

test("VA-R06 missing provider_protocol_features reports case_id before checking timeout variant", () => {
  const input = loadCaseMap();
  delete d2Of(input, "VA-R06").provider_protocol_features;
  input.smoke[8].d2_variants = [];
  assert.throws(() => buildSmokePlan(input), expectedError("VA-R06"));
});

for (const field of ["audio_input", "provider_protocol_features"]) {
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
        rowOf(input, "VA-R04").prerequisites.d2 = d2Of(input, "VA-R06");
      },
    ],
    [
      "invalid_d1_support:provider_api_fault:VA-R04",
      (input) => {
        rowOf(input, "VA-R04").prerequisites.d1_dispatch_outbox.database =
          "shared_postgresql_postgis";
      },
    ],
    [
      faultError,
      (input) => {
        delete d2Of(input, "VA-R06").audio_input;
      },
    ],
    [
      "invalid_variant:provider_api_fault:d2_api_timeout_fault_variant",
      (input) => {
        input.smoke[8].d2_variants[0].profile = "D2_deterministic_media_only";
      },
    ],
    [
      "invalid_receipt_binding:dispatch_readback",
      (input) => {
        input.smoke[2].checks = input.smoke[2].checks.filter(
          (check) => check !== "same_booking_receipt_as_step_2",
        );
      },
    ],
  ]) {
    test(`step 4 missing ${field} cannot mask ${message}`, () => {
      const input = loadCaseMap();
      delete d2Of(input, "VA-C04")[field];
      change(input);
      assert.throws(() => buildSmokePlan(input), { message });
    });
  }
}

test("mutating a previously valid input cannot weaken the frozen per-case D2 snapshot", () => {
  const input = loadCaseMap();
  const plan = buildSmokePlan(input);
  const d2 = d2Of(input, multiRefIds[0]);

  d2.audio_input.utterance_refs.reverse();
  assert.throws(() => buildSmokePlan(input), expectedError(multiRefIds[0]));

  d2.audio_input.utterance_refs.reverse();
  d2.audio_input.needs_scenario_audio_trigger = true;
  assert.throws(() => buildSmokePlan(input), expectedError(multiRefIds[0]));

  d2.audio_input.needs_scenario_audio_trigger = false;
  d2.provider_protocol_features.push(officialFeatures[0]);
  assert.throws(() => buildSmokePlan(input), expectedError(multiRefIds[0]));

  assert.deepEqual(
    d2Of(loadCaseMap(), multiRefIds[0]),
    d2Of(formal, multiRefIds[0]),
  );
  assert.deepEqual(loadSmokePlan(), plan);
});
