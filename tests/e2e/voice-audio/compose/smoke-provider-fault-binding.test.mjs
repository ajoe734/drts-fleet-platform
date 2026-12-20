// VOICE-E2E-COMPOSE-001-DEV-10 exercises step-9 (provider_api_fault) scope,
// D2 eligibility, D1-only support, and API-timeout variant binding directly
// through the formal loadCaseMap() / buildSmokePlan() / loadSmokePlan() path.
// Parent task VOICE-E2E-COMPOSE-001 retains its own delivery, run.mjs entry
// point, and hosted acceptance; run.mjs consumes these exports without a
// second case registry or entry point.
import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { loadCaseMap } from "../case-map/case-map.mjs";
import {
  buildSmokePlan,
  loadSmokePlan,
  SMOKE_STEP_IDS,
} from "./smoke-plan.mjs";

const caseMap = loadCaseMap();

test("formal loadCaseMap output projects the exact ten-step not_run plan with step 9 R06/R04/variant roles intact", () => {
  const fromClone = buildSmokePlan(structuredClone(caseMap));
  const fromLoader = loadSmokePlan();

  assert.deepEqual(
    fromLoader.map(({ order, id }) => ({ order, id })),
    SMOKE_STEP_IDS.map((id, index) => ({ order: index + 1, id })),
  );
  assert.deepEqual(fromClone, fromLoader);

  const fault = fromLoader[8];
  assert.equal(fault.order, 9);
  assert.equal(fault.id, "provider_api_fault");
  assert.deepEqual(
    fault.cases.map((entry) => entry.case_id),
    ["VA-R06"],
  );
  assert.deepEqual(
    fault.support_cases.map((entry) => entry.case_id),
    ["VA-R04"],
  );
  assert.deepEqual(
    fault.variants.map((entry) => entry.id),
    ["d2_api_timeout_fault_variant"],
  );
  assert.deepEqual(fault.checks, [
    "live_provider_disconnect_and_recovery",
    "d2_api_timeout_fault_variant",
    "no_duplicate_side_effect",
  ]);

  const formalR06 = caseMap.cases.find((row) => row.case_id === "VA-R06");
  const formalR04 = caseMap.cases.find((row) => row.case_id === "VA-R04");
  assert.ok(formalR06);
  assert.ok(formalR04);
  assert.deepEqual(formalR06.smoke_orders, [9]);
  assert.deepEqual(formalR04.smoke_orders, [9]);

  const [requiredCase] = fault.cases;
  assert.equal(requiredCase.role, "required");
  assert.ok(
    requiredCase.required_evidence_levels.includes(
      "D2_formal_composition_live_provider",
    ),
  );
  assert.deepEqual(
    requiredCase.pending_approvals,
    formalR06.unverified_approvals.d2,
  );
  assert.deepEqual(requiredCase.pending_approvals, [
    "isolated_hosted_runner",
    "audio_provenance",
    "live_provider_budget",
  ]);
  assert.ok(!requiredCase.pending_approvals.includes("isolated_dispatch_pool"));

  const [supportCase] = fault.support_cases;
  assert.equal(supportCase.role, "d1_support");
  assert.deepEqual(supportCase.required_evidence_levels, [
    "D1_contract_unit",
    "D1_real_db",
  ]);
  assert.deepEqual(
    supportCase.pending_approvals,
    formalR04.unverified_approvals.d1,
  );
  assert.deepEqual(supportCase.pending_approvals, [
    "isolated_hosted_runner",
    "isolated_dispatch_outbox_only",
  ]);
  assert.ok(!supportCase.pending_approvals.includes("isolated_dispatch_pool"));

  const [variant] = fault.variants;
  assert.equal(variant.role, "selectable");
  assert.equal(variant.reference_case_id, "VA-R04");
  assert.equal(variant.profile, "D2_sip_audio_live_provider");
  assert.deepEqual(variant.pending_approvals, [
    "isolated_hosted_runner",
    "audio_provenance",
    "live_provider_budget",
    "isolated_dispatch_pool",
  ]);
  assert.ok(
    !variant.pending_approvals.includes("isolated_dispatch_outbox_only"),
  );

  // Confirm step 3 receipt-reuse binding to step 2 remains intact.
  const booking = fromLoader[1];
  const dispatch = fromLoader[2];
  assert.equal(booking.id, "booking_happy_path");
  assert.ok(booking.checks.includes("booking_receipt"));
  assert.equal(dispatch.id, "dispatch_readback");
  assert.ok(dispatch.checks.includes("same_booking_receipt_as_step_2"));
  assert.ok(!dispatch.checks.includes("booking_receipt"));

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

test("86-case sweep into step 9 d2_case_ids accepts only VA-R06", () => {
  assert.equal(caseMap.cases.length, 86);
  const accepted = [];
  for (const row of caseMap.cases) {
    const input = structuredClone(caseMap);
    input.smoke[8].d2_case_ids = [row.case_id];
    try {
      buildSmokePlan(input);
      accepted.push(row.case_id);
    } catch {
      // Expected rejection for every non-R06 case.
    }
  }
  assert.deepEqual(accepted, ["VA-R06"]);
});

test("86-case mutual-reference sweep into step 9 d1_support_case_ids and variant reference accepts only VA-R04", () => {
  assert.equal(caseMap.cases.length, 86);
  const accepted = [];
  for (const row of caseMap.cases) {
    const input = structuredClone(caseMap);
    input.smoke[8].d1_support_case_ids = [row.case_id];
    input.smoke[8].d2_variants[0].reference_case_id = row.case_id;
    try {
      buildSmokePlan(input);
      accepted.push(row.case_id);
    } catch {
      // Expected rejection for every non-R04 case.
    }
  }
  assert.deepEqual(accepted, ["VA-R04"]);
});

test("86-case sweep into step 9 variant reference_case_id accepts only VA-R04", () => {
  assert.equal(caseMap.cases.length, 86);
  const accepted = [];
  for (const row of caseMap.cases) {
    const input = structuredClone(caseMap);
    input.smoke[8].d2_variants[0].reference_case_id = row.case_id;
    try {
      buildSmokePlan(input);
      accepted.push(row.case_id);
    } catch {
      // Expected rejection for every non-R04 case.
    }
  }
  assert.deepEqual(accepted, ["VA-R04"]);
});

test("empty, shared receipt and single fault smoke orders survive case reordering", () => {
  const input = structuredClone(caseMap);
  input.cases.reverse();
  for (const [id, orders] of [
    ["VA-R02", []],
    ["VA-B01", [2, 3]],
    ["VA-R04", [9]],
    ["VA-R06", [9]],
  ]) {
    assert.deepEqual(
      input.cases.find((row) => row.case_id === id).smoke_orders,
      orders,
    );
  }
  assert.deepEqual(buildSmokePlan(input), loadSmokePlan());
});

// A malformed neighbor must not erase an actual step reference. Match the
// same binding error as the corresponding dense, well-formed conflict.
const invalidD2 = /invalid_provider_fault_case:provider_api_fault/;
const invalidD1 = /invalid_d1_support:provider_api_fault:VA-R04/;
const invalidReceipt = /invalid_receipt_binding:dispatch_readback/;
const sparseD2 = [4, 9];
sparseD2.length += 1;
const sparseD1 = [0, 9];
delete sparseD1[0];
const sparseReceipt = [4, 2];
sparseReceipt.length += 1;
for (const [caseId, orders, error] of [
  ["VA-C04", [4, 9], invalidD2],
  ["VA-C04", [4, 9, 0], invalidD2],
  ["VA-C04", sparseD2, invalidD2],
  ["VA-C04", [4, 11, 9], invalidD2],
  ["VA-R02", [9, null], invalidD1],
  ["VA-R02", sparseD1, invalidD1],
  ["VA-C04", [4, 3], invalidReceipt],
  ["VA-C04", [4, 3, 0], invalidReceipt],
  ["VA-C04", sparseReceipt, invalidReceipt],
  ["VA-R02", [3], invalidReceipt],
  ["VA-B01", [2, 3, 0], invalidReceipt],
  ["VA-B01", [2, 3, 3], invalidReceipt],
  ["VA-R04", [9, 9], invalidD1],
  ["VA-R06", [9, 9], invalidD2],
  ["VA-R04", [9, 4], invalidD1],
  ["VA-R06", [4, 9], invalidD2],
  ["VA-R04", [9, "9"], invalidD1],
  ["VA-R06", [9, 1.5], invalidD2],
  ["VA-C04", [4, 0], /invalid_smoke_orders:VA-C04/],
  ["VA-R02", null, /invalid_smoke_orders:VA-R02/],
]) {
  test(`rejects ${caseId} smoke_orders ${inspect(orders)}`, () => {
    const input = structuredClone(caseMap);
    input.cases.find((row) => row.case_id === caseId).smoke_orders = orders;
    assert.throws(() => buildSmokePlan(input), error);
  });
}

for (const order of [2, 3, 9]) {
  test(`missing evidence levels cannot hide a reverse reference to step ${order}`, () => {
    const input = structuredClone(caseMap);
    const extra = input.cases.find((row) => row.case_id === "VA-R02");
    extra.smoke_orders = [order];
    extra.required_evidence_levels = null;
    assert.throws(
      () => buildSmokePlan(input),
      /invalid_evidence_levels:VA-R02/,
    );
  });
}

test("step 9 preserves each role's formal approvals in any order", () => {
  const input = structuredClone(caseMap);
  const live = input.cases.find((row) => row.case_id === "VA-R06")
    .unverified_approvals.d2;
  const support = input.cases.find((row) => row.case_id === "VA-R04")
    .unverified_approvals.d1;
  const timeout = input.smoke[8].d2_variants[0].unverified_approvals;
  for (const keys of [live, support, timeout]) keys.reverse();
  const fault = buildSmokePlan(input)[8];
  assert.deepEqual(fault.cases[0].pending_approvals, live);
  assert.deepEqual(fault.support_cases[0].pending_approvals, support);
  assert.deepEqual(fault.variants[0].pending_approvals, timeout);
});

for (const [caseId, layer, key, error] of [
  ["VA-R06", "d2", "isolated_dispatch_outbox_only", invalidD2],
  ["VA-R04", "d1", "live_provider_budget", /d1_scope_drift:VA-R04/],
  ["VA-R04", "d1", "audio_provenance", /d1_scope_drift:VA-R04/],
  ["VA-R06", "d2", "carrier_pstn", invalidD2],
]) {
  test(`rejects cross-layer approval ${key} on ${caseId} ${layer}`, () => {
    const input = structuredClone(caseMap);
    input.cases
      .find((row) => row.case_id === caseId)
      .unverified_approvals[layer].push(key);
    assert.throws(() => buildSmokePlan(input), error);
  });
}

/** @type {Array<[name: string, mutate: (input: typeof caseMap) => void, error: RegExp]>} */
const rejectionCases = [
  // Brief's three explicit baseline counterexamples
  [
    "step 9 d2_case_ids emptied",
    (input) => {
      input.smoke[8].d2_case_ids = [];
    },
    /invalid_provider_fault_case:provider_api_fault/,
  ],
  [
    "step 9 d2_case_ids replaced with VA-R04",
    (input) => {
      input.smoke[8].d2_case_ids = ["VA-R04"];
    },
    /invalid_provider_fault_case:provider_api_fault/,
  ],
  [
    "step 9 d2_case_ids duplicates VA-R06",
    (input) => {
      input.smoke[8].d2_case_ids = ["VA-R06", "VA-R06"];
    },
    /invalid_provider_fault_case:provider_api_fault/,
  ],

  // Required D2 case (VA-R06) identity, eligibility, attribution, and approvals
  [
    "step 9 d2_case_ids replaced with VA-B01",
    (input) => {
      input.smoke[8].d2_case_ids = ["VA-B01"];
    },
    /invalid_provider_fault_case:provider_api_fault/,
  ],
  [
    "step 9 d2_case_ids replaced with VA-R09",
    (input) => {
      input.smoke[8].d2_case_ids = ["VA-R09"];
    },
    /invalid_provider_fault_case:provider_api_fault/,
  ],
  [
    "step 9 d2_case_ids carries extra case VA-C04",
    (input) => {
      input.smoke[8].d2_case_ids = ["VA-R06", "VA-C04"];
    },
    /invalid_provider_fault_case:provider_api_fault/,
  ],
  [
    "step 9 d2_case_ids has sparse slot at index 0",
    (input) => {
      delete input.smoke[8].d2_case_ids[0];
    },
    /missing_case:provider_api_fault/,
  ],
  [
    "step 9 d2_case_ids contains explicit undefined",
    (input) => {
      input.smoke[8].d2_case_ids = [undefined];
    },
    /missing_case:undefined/,
  ],
  [
    "VA-R06 loses D2_formal_composition_live_provider level",
    (input) => {
      const r06 = input.cases.find((row) => row.case_id === "VA-R06");
      r06.required_evidence_levels = r06.required_evidence_levels.filter(
        (level) => level !== "D2_formal_composition_live_provider",
      );
    },
    /invalid_provider_fault_case:provider_api_fault/,
  ],
  [
    "VA-R06 promoted to D4_pilot_cutover",
    (input) => {
      input.cases
        .find((row) => row.case_id === "VA-R06")
        .required_evidence_levels.push("D4_pilot_cutover");
    },
    /invalid_provider_fault_case:provider_api_fault/,
  ],
  [
    "VA-R06 required_evidence_levels has sparse slot",
    (input) => {
      const r06 = input.cases.find((row) => row.case_id === "VA-R06");
      delete r06.required_evidence_levels[0];
    },
    /invalid_evidence_levels:VA-R06/,
  ],
  [
    "VA-R06 required_evidence_levels has duplicate entry",
    (input) => {
      const r06 = input.cases.find((row) => row.case_id === "VA-R06");
      r06.required_evidence_levels.push("D1_contract_unit");
    },
    /invalid_evidence_levels:VA-R06/,
  ],
  [
    "VA-R06 prerequisites.d2 is null",
    (input) => {
      input.cases.find((row) => row.case_id === "VA-R06").prerequisites.d2 =
        null;
    },
    /invalid_provider_fault_case:provider_api_fault/,
  ],
  [
    "VA-R06 prerequisites.d2.profile drifts",
    (input) => {
      input.cases.find(
        (row) => row.case_id === "VA-R06",
      ).prerequisites.d2.profile = "wrong_profile";
    },
    /invalid_provider_fault_case:provider_api_fault/,
  ],
  [
    "VA-R06 drops step 9 from smoke_orders",
    (input) => {
      input.cases.find((row) => row.case_id === "VA-R06").smoke_orders = [];
    },
    /invalid_provider_fault_case:provider_api_fault/,
  ],
  [
    "VA-R06 smoke_orders has sparse slot",
    (input) => {
      const r06 = input.cases.find((row) => row.case_id === "VA-R06");
      r06.smoke_orders = [9, undefined];
      delete r06.smoke_orders[1];
    },
    /invalid_provider_fault_case:provider_api_fault/,
  ],
  [
    "another D2 case (VA-B01) adds step 9 to smoke_orders",
    (input) => {
      input.cases.find((row) => row.case_id === "VA-B01").smoke_orders.push(9);
    },
    /invalid_provider_fault_case:provider_api_fault/,
  ],
  [
    "VA-R06 drops live_provider_budget approval",
    (input) => {
      const r06 = input.cases.find((row) => row.case_id === "VA-R06");
      r06.unverified_approvals.d2 = r06.unverified_approvals.d2.filter(
        (key) => key !== "live_provider_budget",
      );
    },
    /missing_approval:VA-R06:d2/,
  ],
  [
    "VA-R06 duplicates a D2 approval",
    (input) => {
      const r06 = input.cases.find((row) => row.case_id === "VA-R06");
      r06.unverified_approvals.d2.push("live_provider_budget");
    },
    /missing_approval:VA-R06:d2/,
  ],
  [
    "VA-R06 gains isolated_dispatch_pool approval",
    (input) => {
      input.cases
        .find((row) => row.case_id === "VA-R06")
        .unverified_approvals.d2.push("isolated_dispatch_pool");
    },
    /invalid_provider_fault_case:provider_api_fault/,
  ],
  [
    "VA-R06 carries an unknown D2 approval key",
    (input) => {
      input.cases
        .find((row) => row.case_id === "VA-R06")
        .unverified_approvals.d2.push("totally_unknown_gate");
    },
    /unknown_reference:VA-R06:totally_unknown_gate/,
  ],
  [
    "duplicate VA-R06 row injected into cases",
    (input) => {
      const r06 = input.cases.find((row) => row.case_id === "VA-R06");
      input.cases.push(structuredClone(r06));
    },
    /duplicate_case_id:VA-R06/,
  ],

  // D1 support case (VA-R04) tampering and mutual-reference bypasses
  [
    "step 9 d1_support_case_ids emptied",
    (input) => {
      input.smoke[8].d1_support_case_ids = [];
    },
    /missing_d1_support:provider_api_fault/,
  ],
  [
    "step 9 d1_support_case_ids duplicates VA-R04",
    (input) => {
      input.smoke[8].d1_support_case_ids = ["VA-R04", "VA-R04"];
    },
    /missing_d1_support:provider_api_fault/,
  ],
  [
    "step 9 d1_support_case_ids carries extra D1 case VA-R02",
    (input) => {
      input.smoke[8].d1_support_case_ids = ["VA-R04", "VA-R02"];
    },
    /missing_d1_support:provider_api_fault/,
  ],
  [
    "step 9 d1_support_case_ids has sparse slot",
    (input) => {
      delete input.smoke[8].d1_support_case_ids[0];
    },
    /missing_case:provider_api_fault/,
  ],
  [
    "mutual-reference swap replaces VA-R04 with D1-only VA-R02 on both support and variant",
    (input) => {
      input.smoke[8].d1_support_case_ids = ["VA-R02"];
      input.smoke[8].d2_variants[0].reference_case_id = "VA-R02";
    },
    /invalid_d1_support:provider_api_fault:VA-R02/,
  ],
  [
    "mutual-reference swap replaces VA-R04 with D2 VA-R06 on both support and variant",
    (input) => {
      input.smoke[8].d1_support_case_ids = ["VA-R06"];
      input.smoke[8].d2_variants[0].reference_case_id = "VA-R06";
    },
    /d1_scope_drift:VA-R06/,
  ],
  [
    "VA-R04 adds D2_formal_composition_live_provider",
    (input) => {
      input.cases
        .find((row) => row.case_id === "VA-R04")
        .required_evidence_levels.push("D2_formal_composition_live_provider");
    },
    /d1_scope_drift:VA-R04/,
  ],
  [
    "VA-R04 gains non-null prerequisites.d2",
    (input) => {
      input.cases.find((row) => row.case_id === "VA-R04").prerequisites.d2 = {
        profile: "D2_sip_audio_live_provider",
      };
    },
    /d1_scope_drift:VA-R04/,
  ],
  [
    "VA-R04 gains non-empty unverified_approvals.d2",
    (input) => {
      input.cases
        .find((row) => row.case_id === "VA-R04")
        .unverified_approvals.d2.push("live_provider_budget");
    },
    /d1_scope_drift:VA-R04/,
  ],
  [
    "VA-R04 gains isolated_dispatch_pool in unverified_approvals.d1",
    (input) => {
      input.cases
        .find((row) => row.case_id === "VA-R04")
        .unverified_approvals.d1.push("isolated_dispatch_pool");
    },
    /d1_scope_drift:VA-R04/,
  ],
  [
    "VA-R04 drops D1_real_db",
    (input) => {
      const r04 = input.cases.find((row) => row.case_id === "VA-R04");
      r04.required_evidence_levels = r04.required_evidence_levels.filter(
        (level) => level !== "D1_real_db",
      );
    },
    /invalid_d1_support:provider_api_fault:VA-R04/,
  ],
  [
    "VA-R04 adds D3_live_telephony_pstn",
    (input) => {
      input.cases
        .find((row) => row.case_id === "VA-R04")
        .required_evidence_levels.push("D3_live_telephony_pstn");
    },
    /invalid_d1_support:provider_api_fault:VA-R04/,
  ],
  [
    "VA-R04 prerequisites.d1_real_db becomes false",
    (input) => {
      input.cases.find(
        (row) => row.case_id === "VA-R04",
      ).prerequisites.d1_real_db = false;
    },
    /invalid_d1_support:provider_api_fault:VA-R04/,
  ],
  [
    "VA-R04 prerequisites.d1_dispatch_outbox becomes null",
    (input) => {
      input.cases.find(
        (row) => row.case_id === "VA-R04",
      ).prerequisites.d1_dispatch_outbox = null;
    },
    /invalid_d1_support:provider_api_fault:VA-R04/,
  ],
  [
    "VA-R04 drops step 9 from smoke_orders",
    (input) => {
      input.cases.find((row) => row.case_id === "VA-R04").smoke_orders = [];
    },
    /invalid_d1_support:provider_api_fault:VA-R04/,
  ],
  [
    "another D1 case (VA-R02) adds step 9 to smoke_orders",
    (input) => {
      input.cases.find((row) => row.case_id === "VA-R02").smoke_orders.push(9);
    },
    /invalid_d1_support:provider_api_fault:VA-R04/,
  ],
  [
    "VA-R04 drops isolated_dispatch_outbox_only approval",
    (input) => {
      const r04 = input.cases.find((row) => row.case_id === "VA-R04");
      r04.unverified_approvals.d1 = r04.unverified_approvals.d1.filter(
        (key) => key !== "isolated_dispatch_outbox_only",
      );
    },
    /missing_approval:VA-R04:d1/,
  ],
  [
    "VA-R04 drops isolated_hosted_runner D1 approval",
    (input) => {
      const r04 = input.cases.find((row) => row.case_id === "VA-R04");
      r04.unverified_approvals.d1 = r04.unverified_approvals.d1.filter(
        (key) => key !== "isolated_hosted_runner",
      );
    },
    /missing_approval:VA-R04:d1/,
  ],
  [
    "VA-R04 duplicates a D1 approval",
    (input) => {
      input.cases
        .find((row) => row.case_id === "VA-R04")
        .unverified_approvals.d1.push("isolated_dispatch_outbox_only");
    },
    /missing_approval:VA-R04:d1/,
  ],

  // API-timeout variant identity, reference, profile, and approvals
  [
    "step 9 d2_variants emptied",
    (input) => {
      input.smoke[8].d2_variants = [];
    },
    /missing_variant:provider_api_fault/,
  ],
  [
    "step 9 d2_variants deleted",
    (input) => {
      delete input.smoke[8].d2_variants;
    },
    /missing_variant:provider_api_fault/,
  ],
  [
    "step 9 d2_variants duplicated",
    (input) => {
      const variant = input.smoke[8].d2_variants[0];
      input.smoke[8].d2_variants.push(structuredClone(variant));
    },
    /missing_variant:provider_api_fault/,
  ],
  [
    "step 9 d2_variants has sparse slot",
    (input) => {
      delete input.smoke[8].d2_variants[0];
    },
    /missing_variant:provider_api_fault/,
  ],
  [
    "step 9 variant id renamed",
    (input) => {
      input.smoke[8].d2_variants[0].id = "custom_timeout_variant";
    },
    /invalid_variant:provider_api_fault:custom_timeout_variant/,
  ],
  [
    "step 9 variant retargeted to VA-R06",
    (input) => {
      input.smoke[8].d2_variants[0].reference_case_id = "VA-R06";
    },
    /invalid_receipt_binding:d2_api_timeout_fault_variant/,
  ],
  [
    "step 9 variant retargeted to VA-R02",
    (input) => {
      input.smoke[8].d2_variants[0].reference_case_id = "VA-R02";
    },
    /invalid_receipt_binding:d2_api_timeout_fault_variant/,
  ],
  [
    "step 9 variant reference_case_id is non-string object with toString",
    (input) => {
      input.smoke[8].d2_variants[0].reference_case_id = {
        toString: () => "VA-R04",
      };
    },
    /missing_case:/,
  ],
  [
    "step 9 variant profile set to D1_contract_unit",
    (input) => {
      input.smoke[8].d2_variants[0].profile = "D1_contract_unit";
    },
    /invalid_variant:provider_api_fault:d2_api_timeout_fault_variant/,
  ],
  [
    "step 9 variant profile deleted",
    (input) => {
      delete input.smoke[8].d2_variants[0].profile;
    },
    /invalid_variant:provider_api_fault:d2_api_timeout_fault_variant/,
  ],
  [
    "step 9 variant profile wrapped in array",
    (input) => {
      input.smoke[8].d2_variants[0].profile = ["D2_sip_audio_live_provider"];
    },
    /invalid_variant:provider_api_fault:d2_api_timeout_fault_variant/,
  ],
  [
    "step 9 variant drops isolated_dispatch_pool approval",
    (input) => {
      const variant = input.smoke[8].d2_variants[0];
      variant.unverified_approvals = variant.unverified_approvals.filter(
        (key) => key !== "isolated_dispatch_pool",
      );
    },
    /missing_approval:d2_api_timeout_fault_variant/,
  ],
  [
    "step 9 variant drops live_provider_budget approval",
    (input) => {
      const variant = input.smoke[8].d2_variants[0];
      variant.unverified_approvals = variant.unverified_approvals.filter(
        (key) => key !== "live_provider_budget",
      );
    },
    /missing_approval:d2_api_timeout_fault_variant/,
  ],
  [
    "step 9 variant empties unverified_approvals",
    (input) => {
      input.smoke[8].d2_variants[0].unverified_approvals = [];
    },
    /missing_approval:d2_api_timeout_fault_variant/,
  ],
  [
    "step 9 variant duplicates an approval",
    (input) => {
      input.smoke[8].d2_variants[0].unverified_approvals.push(
        "isolated_dispatch_pool",
      );
    },
    /missing_approval:d2_api_timeout_fault_variant/,
  ],
  [
    "step 9 variant injects isolated_dispatch_outbox_only approval",
    (input) => {
      input.smoke[8].d2_variants[0].unverified_approvals.push(
        "isolated_dispatch_outbox_only",
      );
    },
    /invalid_variant:provider_api_fault:d2_api_timeout_fault_variant/,
  ],
  [
    "step 9 variant injects pilot_cutover approval",
    (input) => {
      input.smoke[8].d2_variants[0].unverified_approvals.push("pilot_cutover");
    },
    /invalid_variant:provider_api_fault:d2_api_timeout_fault_variant/,
  ],
  [
    "caseMap d2_profile.evidence_class tampered",
    (input) => {
      input.d2_profile.evidence_class = "wrong_d2_profile";
    },
    /invalid_provider_fault_scope:provider_api_fault/,
  ],

  // Step 9 required checks
  [
    "step 9 drops live_provider_disconnect_and_recovery check",
    (input) => {
      input.smoke[8].checks = input.smoke[8].checks.filter(
        (check) => check !== "live_provider_disconnect_and_recovery",
      );
    },
    /missing_checks:provider_api_fault/,
  ],
  [
    "step 9 drops d2_api_timeout_fault_variant check",
    (input) => {
      input.smoke[8].checks = input.smoke[8].checks.filter(
        (check) => check !== "d2_api_timeout_fault_variant",
      );
    },
    /missing_checks:provider_api_fault/,
  ],
  [
    "step 9 drops no_duplicate_side_effect check",
    (input) => {
      input.smoke[8].checks = input.smoke[8].checks.filter(
        (check) => check !== "no_duplicate_side_effect",
      );
    },
    /missing_checks:provider_api_fault/,
  ],
  [
    "step 9 duplicates a required check",
    (input) => {
      input.smoke[8].checks.push("no_duplicate_side_effect");
    },
    /missing_checks:provider_api_fault/,
  ],

  // Preserved receipt reuse regression
  [
    "step 3 drops receipt reuse reference (preserved)",
    (input) => {
      input.smoke[2].checks.shift();
    },
    /invalid_receipt_binding:dispatch_readback/,
  ],
];

for (const [name, mutate, error] of rejectionCases) {
  test(`rejects ${name}`, () => {
    const input = structuredClone(caseMap);
    mutate(input);
    assert.throws(() => buildSmokePlan(input), error);
  });
}
