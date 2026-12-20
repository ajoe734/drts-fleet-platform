import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { buildSmokePlan, loadSmokePlan } from "./smoke-plan.mjs";

const source = loadCaseMap();
const plan = buildSmokePlan(structuredClone(source));
// Steps 2 and 3 share VA-B01. Mutate its source row only once per key.
const selectedIds = new Set(
  plan.flatMap((step) => step.cases.map((entry) => entry.case_id)),
);

function approvals(input, id) {
  return input.cases.find((row) => row.case_id === id).unverified_approvals;
}

function checkProjection(steps, input) {
  assert.equal(steps.length, 10);
  for (const step of steps) {
    const formal = input.smoke[step.order - 1];
    assert.equal(step.execution_status, "not_run");
    assert.deepEqual(
      step.cases.map((entry) => entry.case_id),
      formal.d2_case_ids,
    );
    for (const entry of step.cases) {
      assert.equal(entry.execution_status, "not_run");
      assert.deepEqual(
        entry.pending_approvals,
        approvals(input, entry.case_id).d2,
      );
    }
  }
  const fault = steps[8];
  const [support] = fault.support_cases;
  const [variant] = fault.variants;
  assert.equal(support.case_id, "VA-R04");
  assert.equal(support.execution_status, "not_run");
  assert.deepEqual(support.pending_approvals, approvals(input, "VA-R04").d1);
  assert.equal(variant.reference_case_id, support.case_id);
  assert.equal(variant.execution_status, "not_run");
  assert.deepEqual(
    variant.pending_approvals,
    input.smoke[8].d2_variants[0].unverified_approvals,
  );
}

test("ten not_run steps retain all 75 D2 approvals across 15 distinct cases", () => {
  assert.equal(selectedIds.size, 15);
  assert.equal(
    [...selectedIds].flatMap((id) => approvals(source, id).d2).length,
    75,
  );
  assert.deepEqual(plan, loadSmokePlan());
  checkProjection(plan, source);
});

for (const id of selectedIds) {
  for (const [index, key] of approvals(source, id).d2.entries()) {
    test(`${id} rejects removal of D2 ${key}`, () => {
      const input = structuredClone(source);
      approvals(input, id).d2.splice(index, 1);
      const message =
        id === "VA-B01" && key === "isolated_dispatch_pool"
          ? "invalid_receipt_binding:dispatch_readback"
          : `missing_approval:${id}:d2`;
      assert.throws(() => buildSmokePlan(input), { message });
    });
  }
}

test("reordering rows and each role's approvals preserves the supplied key order", () => {
  const input = structuredClone(source);
  input.cases.reverse();
  for (const id of selectedIds) approvals(input, id).d2.reverse();
  approvals(input, "VA-R04").d1.reverse();
  input.smoke[8].d2_variants[0].unverified_approvals.reverse();
  const expected = structuredClone(input);
  checkProjection(buildSmokePlan(input), expected);
});

test("the same budget key in D3 and other cases cannot cover VA-B01 in D2", () => {
  const input = structuredClone(source);
  const booking = approvals(input, "VA-B01");
  assert.ok(booking.d3.includes("live_provider_budget"));
  booking.d2[booking.d2.indexOf("live_provider_budget")] = "carrier_pstn";
  assert.throws(() => buildSmokePlan(input), {
    message: "missing_approval:VA-B01:d2",
  });
});

test("a duplicate cannot replace independent evaluation at the same length", () => {
  const input = structuredClone(source);
  const keys = approvals(input, "VA-C04").d2;
  keys[keys.indexOf("independent_evaluators")] = "audio_provenance";
  assert.throws(() => buildSmokePlan(input), {
    message: "missing_approval:VA-C04:d2",
  });
});

test("swapping Geo and agent SIP between cases preserves totals but breaks both scopes", () => {
  const input = structuredClone(source);
  const geo = approvals(input, "VA-G01").d2;
  const agent = approvals(input, "VA-H08").d2;
  geo[geo.indexOf("live_geo_and_site_data")] = "isolated_agent_sip";
  agent[agent.indexOf("isolated_agent_sip")] = "live_geo_and_site_data";
  assert.throws(() => buildSmokePlan(input), {
    message: "missing_approval:VA-G01:d2",
  });
});

test("a caller-defined catalog alias with the same description cannot replace a key", () => {
  const input = structuredClone(source);
  input.approval_requirements.alias =
    input.approval_requirements.audio_provenance;
  const keys = approvals(input, "VA-M02").d2;
  keys[keys.indexOf("audio_provenance")] = "alias";
  assert.throws(() => buildSmokePlan(input), {
    message: "missing_approval:VA-M02:d2",
  });
});

test("an empty list cannot imply that all D2 approvals have been granted", () => {
  const input = structuredClone(source);
  approvals(input, "VA-R09").d2 = [];
  assert.throws(() => buildSmokePlan(input), {
    message: "missing_approval:VA-R09:d2",
  });
});

for (const key of ["isolated_hosted_runner", "isolated_dispatch_outbox_only"]) {
  test(`VA-H01 rejects extra D2 approval ${key}`, () => {
    const input = structuredClone(source);
    approvals(input, "VA-H01").d2.push(key);
    assert.throws(() => buildSmokePlan(input), {
      message: "missing_approval:VA-H01:d2",
    });
  });
}

test("editing a returned list cannot change the input, the shared case or later plans", () => {
  const input = structuredClone(source);
  const result = buildSmokePlan(input);
  result[1].cases[0].pending_approvals.pop();
  assert.deepEqual(result[2], plan[2]);
  assert.deepEqual(input, source);
  assert.deepEqual(buildSmokePlan(input), plan);
});

for (const [message, mutate] of [
  [
    "missing_checks:reservation_change_cancel",
    (input) => input.smoke[9].checks.pop(),
  ],
  [
    "d1_scope_drift:VA-R04",
    (input) => approvals(input, "VA-R04").d1.push("audio_provenance"),
  ],
  [
    "missing_approval:d2_api_timeout_fault_variant",
    (input) => input.smoke[8].d2_variants[0].unverified_approvals.pop(),
  ],
  [
    "unknown_reference:VA-H08:isolated_agent_sip",
    (input) => delete input.approval_requirements.isolated_agent_sip,
  ],
]) {
  test(`missing D2 approval on step 4 does not mask ${message}`, () => {
    const input = structuredClone(source);
    approvals(input, "VA-C04").d2.pop();
    mutate(input);
    assert.throws(() => buildSmokePlan(input), { message });
  });
}
