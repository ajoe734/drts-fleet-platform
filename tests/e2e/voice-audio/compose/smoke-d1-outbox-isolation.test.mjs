import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { buildSmokePlan, loadSmokePlan } from "./smoke-plan.mjs";

function r04(input) {
  return input.cases.find((row) => row.case_id === "VA-R04").prerequisites;
}

function rejects(reason, change) {
  test(`VA-R04 rejects ${reason}`, () => {
    const input = loadCaseMap();
    const prerequisites = r04(input);
    change(prerequisites.d1_dispatch_outbox, prerequisites);
    assert.throws(() => buildSmokePlan(input), {
      message: "invalid_d1_support:provider_api_fault:VA-R04",
    });
  });
}

rejects("an empty outbox contract", (_, prerequisites) => {
  prerequisites.d1_dispatch_outbox = {};
});

for (const field of [
  "database",
  "execution",
  "disabled_consumers",
  "cleanup",
]) {
  rejects(`null ${field}`, (outbox) => {
    outbox[field] = null;
  });
  rejects(`missing ${field}`, (outbox) => {
    delete outbox[field];
  });
  rejects(`inherited ${field}`, (outbox) => {
    Object.setPrototypeOf(outbox, { [field]: outbox[field] });
    delete outbox[field];
  });
}

for (const [field, value] of [
  ["database", "shared_postgresql_postgis"],
  ["execution", "live_provider"],
  ["cleanup", "remove_run_scoped_booking_and_outbox_after_consumers_resume"],
  ["disabled_consumers", "request_dispatch"],
]) {
  rejects(`${field} set to ${value}`, (outbox) => {
    outbox[field] = value;
  });
}

const consumers = r04(loadCaseMap()).d1_dispatch_outbox.disabled_consumers;
for (const [index, name] of consumers.entries()) {
  rejects(`removing ${name}`, ({ disabled_consumers }) => {
    disabled_consumers.splice(index, 1);
  });
  rejects(`replacing ${name} with a duplicate`, ({ disabled_consumers }) => {
    disabled_consumers[index] = consumers[(index + 1) % consumers.length];
  });
  rejects(`a hole at ${name}`, ({ disabled_consumers }) => {
    delete disabled_consumers[index];
  });
}

rejects(
  "a consumer inherited through a sparse slot",
  ({ disabled_consumers }) => {
    Object.setPrototypeOf(disabled_consumers, consumers);
    delete disabled_consumers[1];
  },
);

rejects("an unknown consumer in place of a required one", (outbox) => {
  outbox.disabled_consumers[0] = "other_consumer";
});

rejects("an extra copy of a required consumer", (outbox) => {
  outbox.disabled_consumers.push(consumers[0]);
});

rejects("an extra unrelated consumer", (outbox) => {
  outbox.disabled_consumers.push("other_consumer");
});

rejects("an array carrying the outbox fields", (outbox, prerequisites) => {
  prerequisites.d1_dispatch_outbox = Object.assign([], outbox);
});

rejects("inherited outbox prerequisites", (outbox, prerequisites) => {
  Object.setPrototypeOf(prerequisites, { d1_dispatch_outbox: outbox });
  delete prerequisites.d1_dispatch_outbox;
});

test("reordering disabled consumers preserves the ten steps and step 9 roles", () => {
  const input = loadCaseMap();
  const outbox = r04(input).d1_dispatch_outbox;
  outbox.disabled_consumers.reverse();
  const plan = buildSmokePlan(input);
  assert.deepEqual(outbox.disabled_consumers, [...consumers].reverse());
  assert.deepEqual(plan, loadSmokePlan());
  assert.equal(plan.length, 10);
  assert.ok(plan.every((step) => step.execution_status === "not_run"));
  const fault = plan[8];
  assert.equal(fault.id, "provider_api_fault");
  assert.equal(fault.support_cases[0].case_id, "VA-R04");
  assert.equal(fault.support_cases[0].role, "d1_support");
  assert.equal(fault.cases[0].case_id, "VA-R06");
  assert.equal(fault.cases[0].role, "required");
  assert.equal(fault.variants[0].id, "d2_api_timeout_fault_variant");
  assert.equal(fault.variants[0].reference_case_id, "VA-R04");
  assert.equal(fault.variants[0].role, "selectable");
});
